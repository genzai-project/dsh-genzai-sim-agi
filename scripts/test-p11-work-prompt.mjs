// P11-R3：工作 16 段 / 3 预设 2 节 / 六阶段 / 预算 / 退役与全局段契约。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadPresetYaml } from './preset-yaml.mjs';
import {
  DEFAULT_LAYOUTS, PROMPT_SEGMENTS, REGISTRY_VERSION, SPINE_LAYOUTS, listPromptSegments,
} from '../src/prompt-modules.js';
import { TYPE_SPECS } from '../src/prompt-types.js';
import { planFor } from '../src/prompt-plan.js';
import { composePrompt } from '../src/prompt-compose.js';
import { splitPresetSections } from '../src/preset-sections.js';
import { buildWorkBootstrapPrompt } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/work-runtime.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const EXPECTED_LAYOUT = [...SPINE_LAYOUTS.work];
const GLOBALS = ['identity', 'safety', 'tool-protocol', 'pointer-address', 'source', 'admin', 'memory-rules', 'token-usage', 'global-style'];
const RETIRED_WORK = [
  'work-status', 'work-goal', 'work-constraints', 'work-risk', 'work-files', 'work-commands',
  'work-verify', 'work-rollback', 'work-allowed-roots', 'work-backup', 'work-limits',
  'work-review-writeback', 'work-levels', 'work-danger', 'work-review', 'work-execute', 'work-safety',
];
const LEAD = ['self-who', 'self-unity', 'work-head', 'spine-loop', 'spine-recovery', 'work-framework', 'work-tools', 'work-boundary', 'backend-capabilities', 'work-checklist', 'work-time', 'work-token', 'work-task', 'work-plan', 'work-dirs'];
const TAIL = ['spine-address-book'];
const STAGE_IDS = {
  execute: [...LEAD, 'work-now', ...TAIL],
  review: [...LEAD, 'work-now-review', ...TAIL],
  plan: [...LEAD, 'work-now-plan', ...TAIL],
  code: [...LEAD, 'work-code', 'work-now-code', ...TAIL],
  danger: [...LEAD, 'work-outside-code', 'work-now', ...TAIL],
  waiting_approval: [...LEAD, 'work-now-waiting', ...TAIL],
};
const STAGE_STATE = {
  execute: 'main_approved', review: 'draft', plan: 'reviewed',
  code: 'planned', danger: 'main_approved', waiting_approval: 'waiting_approval',
};
// P45-R9：九节脊梁（循环/恢复/地址簿）常驻，预算按实测 +约 5% 放宽。
const BUDGET = { execute: 3750, review: 3850, plan: 3850, code: 3850, danger: 3900, waiting_approval: 3800 };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p11-work-'));
const readPreset = (name) => {
  const file = new URL(`../dsh/agent-presets/${name}/agent.cordis.yml`, import.meta.url);
  const rows = loadPresetYaml(fs.readFileSync(file, 'utf8'));
  return rows.find((row) => row.id === 'persona').config;
};

try {
  // ── 1. 注册表 / 类型 / 布局 ─────────────────────────────────────────────
  {
    ok(REGISTRY_VERSION >= 30, 'registry 30', String(REGISTRY_VERSION));
ok(PROMPT_SEGMENTS.length === 130, '130 段（P80-S6 加游戏 12 段）', String(PROMPT_SEGMENTS.length));
    ok(DEFAULT_LAYOUTS.work.length === 23, '工作默认布局 23 段', String(DEFAULT_LAYOUTS.work.length));
    ok(DEFAULT_LAYOUTS.work.every((id, index) => id === EXPECTED_LAYOUT[index]), '工作布局顺序逐位一致');
    ok(GLOBALS.every((id) => !DEFAULT_LAYOUTS.work.includes(id)), '工作不再内联 9 个全局段');
    ok(RETIRED_WORK.every((id) => !DEFAULT_LAYOUTS.work.includes(id)), '退役工作段不在布局');
    ok(DEFAULT_LAYOUTS.work.includes('work-framework'), '布局含 work-framework');
    ok(TYPE_SPECS['work-framework']?.type === 1, 'work-framework 是类型 1');
    ok(TYPE_SPECS['work-task']?.type === 3 && TYPE_SPECS['work-plan']?.type === 3, 'work-task/work-plan 是类型 3');
    const counts = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    for (const item of PROMPT_SEGMENTS) {
      const type = TYPE_SPECS[item.id]?.type;
      ok(Boolean(type), `段 ${item.id} 有类型`);
      if (type) counts[type] += 1;
    }
ok(counts[1] === 47 && counts[2] === 2 && counts[3] === 55 && counts[4] === 21 && counts[5] === 5,
  '类型计数 47/2/55/21/5（P80-S6 游戏 +5 全文/+5 模板/+2 值；上代 42/2/50/19/5）', JSON.stringify(counts));
    ok(!PROMPT_SEGMENTS.find((item) => item.id === 'global-style'), 'global-style 定义已删');
    ok(!PROMPT_SEGMENTS.find((item) => item.id === 'token-usage'), 'token-usage 定义已删');
    ok(PROMPT_SEGMENTS.filter((item) => item.retired).length === 0, '退役段已删除');
  }

  // ── 2. 3 个预设：2 节中文 ──────────────────────────────────────────────
  {
    const expected = { 'genzai-work': 118, 'genzai-work-safe': 146, 'genzai-work-danger': 146 };
    for (const [name, total] of Object.entries(expected)) {
      const config = readPreset(name);
      const prefix = String(config.prefix ?? '');
      const suffix = String(config.suffix ?? '');
      const split = splitPresetSections(prefix);
      ok(!prefix.includes('You are a coding agent'), `${name} 无英文 preamble`);
      ok(split.sections.length === 1, `${name} 1 节`, String(split.sections.length));
      ok(split.sections[0]?.title === '身份', `${name} 只有身份`);
      ok(!prefix.includes('【硬边界】'), `${name} 硬边界走共用块`);
      ok(prefix.length + suffix.length === total, `${name} 总字数 ${total}`, String(prefix.length + suffix.length));
      ok(!/[A-Za-z]{20,}/.test(suffix), `${name} suffix 是中文`);
    }
  }

  // ── 3. 六阶段：只收自己的动作段 ─────────────────────────────────────────
  {
    for (const [stage, expected] of Object.entries(STAGE_IDS)) {
      const plan = planFor({ characterDir: tmp, platform: 'work', stage });
      ok(plan.ok === true, `${stage} plan ok`);
      ok(plan.ids.length === expected.length, `${stage} 段数 ${expected.length}`, String(plan.ids.length));
      ok(plan.ids.every((id, index) => id === expected[index]), `${stage} 顺序一致`, plan.ids.join(','));
      ok(!plan.ids.some((id) => GLOBALS.includes(id) || RETIRED_WORK.includes(id)), `${stage} 不含全局/退役段`);
      if (stage === 'code') ok(plan.ids.includes('work-code') && !plan.ids.includes('work-outside-code'), 'code 只带验证码');
      else if (stage === 'danger') ok(plan.ids.includes('work-outside-code') && !plan.ids.includes('work-code'), 'danger 只带工作区外码');
      else ok(!plan.ids.includes('work-code') && !plan.ids.includes('work-outside-code'), `${stage} 不带码段`);
    }
  }

  // ── 4. 实际 prompt：标签/码/预算/无占位 ────────────────────────────────
  {
    const base = {
      id: 'cmd-1', taskCode: 'T1', level: 2, risk: 'R2', goal: '改一个文件',
      plan: '先备份再改', files: ['a.txt'], commands: [{ risk: 'R2', shell: 'node x' }],
      verify: ['看输出'], rollback: '还原备份', constraints: '不改源码', dangerApproved: { codeHash: 'x' },
    };
    for (const [stage, limit] of Object.entries(BUDGET)) {
      const prompt = buildWorkBootstrapPrompt({
        command: { ...base, state: STAGE_STATE[stage] }, phase: stage,
        characterName: '小鲸鱼', owner: '主人', characterDir: tmp, token: 'TOK_DEMO',
        config: { kernel: { spinePrompt: false } },
        code: stage === 'code' ? '123456' : '',
        workDir: 'D:/_work/T1', workspaceRoot: 'D:/_work', allowedRoots: ['_work'],
        maxFiles: 20, maxCommands: 10, commandTimeoutMs: 120000,
        backupDir: 'D:/_work/backups', backedUpFiles: ['a.txt'],
      });
      ok(prompt.includes('【GENZAI · 工作子系统】'), `${stage} 工作头`);
      ok(prompt.includes('【工作边界】') && prompt.includes('home://prompt/work-framework') && prompt.includes('home://prompt/work-tools'),
        `${stage} 边界 + 框架/工具地址`);
      ok(prompt.includes('【任务】cmd-1｜代号 T1｜effort=low｜2 级'), `${stage} 任务单`);
      ok(prompt.includes('【状态】') && prompt.includes('【风险】R2') && prompt.includes('【目标】改一个文件'), `${stage} 状态/风险/目标`);
      ok(prompt.includes('【计划】先备份再改') && prompt.includes('【文件】') && prompt.includes('【回滚】还原备份'), `${stage} 计划/文件/回滚`);
      ok(prompt.includes('【允许改的根】_work') && prompt.includes('【最多文件】20 个'), `${stage} 目录/上限`);
      ok(!prompt.includes('（未提供）'), `${stage} 无占位`);
      ok(prompt.length <= limit, `${stage} 字数 ≤ ${limit}`, String(prompt.length));
      if (stage === 'code') ok(prompt.includes('【验证码】123456') && !prompt.includes('【工作区外码】'), 'code 只出现验证码');
      else if (stage === 'danger') ok(prompt.includes('【工作区外码】') && prompt.includes('私聊') && !/\b\d{12}\b/.test(prompt) && !prompt.includes('【验证码】'), 'danger 只提示等主人私聊码（不含 12 位明文）');
      else ok(!prompt.includes('【验证码】') && !prompt.includes('【工作区外码】'), `${stage} 不带码`);
    }
  }

  // ── 5. 预览打码 ───────────────────────────────────────────────────────
  {
    const preview = composePrompt({
      characterDir: tmp, scope: 'work', preview: true,
      providers: { 'work-code': '123456', 'work-outside-code': 'ABCDEF123456' },
    });
    ok(preview.text.includes('******') && preview.text.includes('私聊'), '预览：6 位码打码，12 位码显示"等主人私聊码"');
    ok(!preview.text.includes('123456') && !preview.text.includes('ABCDEF123456'), '预览不含真实码');
  }

  // ── 6. 关键正文仍在 ───────────────────────────────────────────────────
  {
    const framework = PROMPT_SEGMENTS.find((item) => item.id === 'work-framework')?.factoryBody ?? '';
    const tools = PROMPT_SEGMENTS.find((item) => item.id === 'work-tools')?.factoryBody ?? '';
    const boundary = PROMPT_SEGMENTS.find((item) => item.id === 'work-boundary')?.factoryBody ?? '';

    for (const text of ['生命周期', '6 位计划码', '12 位危险码']) {
      ok(framework.includes(text), `work-framework 含 ${text}`);
    }
    for (const text of ['home_work_fs', 'home_command(action="status"']) {
      ok(tools.includes(text), `work-tools 含 ${text}`);
    }
    for (const text of ['不发 QQ', '不操作 B站', 'config.json', 'state/', '~/.dsh']) {
      ok(boundary.includes(text), `work-boundary 含 ${text}`);
    }
    const map = String(PROMPT_SEGMENTS.find((item) => item.id === 'project-map')?.factoryBody ?? '');
    ok(map.includes('短时') && map.includes('长时') && map.includes('关键'), '项目地图含三记忆');
    ok(!PROMPT_SEGMENTS.find((item) => item.id === 'work-writeback'), 'work-writeback 定义已删除（正文并入 framework）');
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-p11-work-prompt 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p11-work-prompt 通过');
