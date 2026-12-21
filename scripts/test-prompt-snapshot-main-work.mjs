// P7：主循环 + 工作按段合成——主循环瘦身后，工作各阶段/验证码预览保持打码。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildMainBootstrapPrompt, buildMainTickPrompt } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/main-runtime.js';
import { buildWorkBootstrapPrompt } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/work-runtime.js';
import { composePrompt } from '../src/prompt-compose.js';
import { saveSegment } from '../src/prompt-modules.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-main-work-'));

try {
  // ── 1. 主循环引导：只有常驻一套启动步骤 ───────────────────────────────
  {
    const bootstrap = buildMainBootstrapPrompt({
      characterName: '小鲸鱼', owner: '主人', characterId: 'c1', characterDir: tmp,
      token: 'TOK_MAIN', config: { kernel: { spinePrompt: false } },
    });
    ok(bootstrap.includes('【主循环】'), '身份在');
    ok(bootstrap.includes('home://prompt/project-map') && bootstrap.includes('home://prompt/main-framework'),
      '项目地图/主循环框架地址在');
    ok(bootstrap.includes('home://prompt/main-tools'), '工具速查地址在');
    ok(!bootstrap.includes('【项目地图】') && !bootstrap.includes('【主循环框架】') && !bootstrap.includes('【主循环工具速查】'),
      '地图/框架/工具不内联');
    ok(bootstrap.includes('【我的循环】') && bootstrap.includes('【恢复与交接】'), '循环/恢复在');
    ok(!bootstrap.includes('【这轮先做什么】') && !bootstrap.includes('【常驻模式】'), '不再有一次性/常驻两套');
    ok(!bootstrap.includes('【内心与规划】') && bootstrap.includes('【主循环边界】'), '边界在；内心只在 tick');
    ok(bootstrap.includes('【会话令牌】TOK_MAIN'), '令牌在');
    ok(!bootstrap.includes('【当前开关】') && !bootstrap.includes('【主循环 · 引导】'), '旧重复段不再出现');
    ok((bootstrap.match(/【现在】/g) ?? []).length === 1, '时间只一处');
  }

  // ── 2. 主循环 tick：状态四行 + 五步动作 ──────────────────────────────
  {
    const tick = buildMainTickPrompt({
      reason: 'command', detail: '命令表有变化', characterName: '小鲸鱼', owner: '主人',
      characterDir: tmp, token: 'TOK_MAIN', config: { kernel: { spinePrompt: false } },
      commands: [{ state: 'planned' }, { state: 'running' }],
      revision: 5, previousRevision: 2, innerSummary: '心里有点期待',
      heartbeatText: '【心跳】命令：活跃 2（planned 1 / running 1）；记忆：有更新（+3）；内心：心里有点期待；这次：命令表有变化',
    });
    ok(tick.includes('【醒来】原因：命令表有变化'), '醒来原因在');
    ok(tick.includes('【心跳】') && tick.includes('命令：活跃 2（planned 1 / running 1）'), '心跳命令行');
    ok(tick.includes('记忆：有更新（+3）') && tick.includes('内心：心里有点期待'), '心跳记忆/内心行');
    ok(tick.includes('这次：命令表有变化'), '心跳由头行');
    ok(!tick.includes('【任务台账】') && tick.includes('【精简开场】'), 'P74-R21：tick 是精简续接，不重发台账');
    ok(tick.includes('【内心与规划】') && tick.includes('有变化再写'), 'P74-R21：tick 内心/规划提醒在');
    ok(!tick.includes('【第一次启动】'), 'tick 不混入首次启动');
    ok(!tick.includes('【项目地图】') && !tick.includes('【主循环框架】') && !tick.includes('【主循环工具速查】'), 'tick 不内联地图/框架/完整工具表');
    ok(tick.includes('【主循环边界】'), 'P74-R20/R21：tick 每轮仍带安全边界（地址簿可按需读）');
    ok(!tick.includes('home_prompt(action="read", id="main-status")'), 'tick 不再回读 main-status');
  }

  // ── 3. 主循环段覆盖生效（内心与规划只在 tick） ───────────────────────
  {
    saveSegment(tmp, { platform: 'main', id: 'main-expression', body: '【内心与规划】我的自定义表达。' });
    const tick = buildMainTickPrompt({
      reason: 'tick', characterName: '小鲸鱼', owner: '主人', characterDir: tmp, token: 'T', config: { kernel: { spinePrompt: false } },
    });
    ok(tick.includes('【内心与规划】我的自定义表达。'), '主循环段覆盖生效');
    saveSegment(tmp, { platform: 'main', id: 'main-expression', body: '' });
  }

  // ── 4. 工作：计划阶段 ───────────────────────────────────────────────
  {
    const command = {
      id: 'cmd-1', taskCode: 'T1', effort: 'high', level: 2, state: 'planned', risk: 'R2',
      goal: '改一个文件', plan: '先备份再改', files: ['a.txt'],
      commands: [{ risk: 'R2', shell: 'node x' }], verify: ['看输出'], rollback: '还原备份',
      constraints: '不改源码', dangerApproved: null,
    };
    const prompt = buildWorkBootstrapPrompt({
      command, phase: 'plan', characterName: '小鲸鱼', owner: '主人', characterDir: tmp,
      token: 'TOK_WORK', workDir: 'D:/_work/T1', workspaceRoot: 'D:/_work',
      allowedRoots: ['_work'], maxFiles: 20, maxCommands: 10, commandTimeoutMs: 120000,
      backupDir: 'D:/_work/backups', backedUpFiles: ['a.txt'],
    });
    ok(prompt.includes('【GENZAI · 工作子系统】'), '工作头在');
    ok(prompt.includes('【任务】cmd-1｜代号 T1｜effort=high｜2 级'), '任务单');
    ok(prompt.includes('【状态】计划阶段：只写计划，不执行'), '阶段状态');
    ok(prompt.includes('【目标】改一个文件'), '目标');
    ok(prompt.includes('【计划】先备份再改'), '计划');
    ok(prompt.includes('【文件】') && prompt.includes('a.txt'), '文件');
    ok(prompt.includes('【命令') && prompt.includes('node x'), '命令');
    ok(prompt.includes('【验证】') && prompt.includes('看输出'), '验证');
    ok(prompt.includes('【回滚】还原备份'), '回滚');
    ok(prompt.includes('【允许改的根】_work'), '允许根');
    ok(prompt.includes('【写前备份】已备份到 D:/_work/backups'), '备份信息');
    ok(prompt.includes('【最多文件】20 个'), '上限');
    ok(prompt.includes('【现在】我只做计划'), 'phase=plan 的现在');
    ok(!prompt.includes('【验证码】') && !prompt.includes('【工作区外码】'), '计划阶段不带码');
    ok(!prompt.includes('【通用/板块补充】'), '工作不再有旧 extraRules');
  }

  // ── 5. 工作：验证码/危险码只在该阶段出现 ────────────────────────────
  {
    const base = {
      id: 'cmd-2', taskCode: 'T2', level: 2, state: 'planned', risk: 'R2', goal: 'g',
      files: [], commands: [], verify: [], rollback: '',
    };
    const reviewPrompt = buildWorkBootstrapPrompt({
      command: { ...base, state: 'draft' }, phase: 'review', characterDir: tmp, token: 'T',
    });
    ok(reviewPrompt.includes('【现在】我只审阅'), 'review 阶段只审阅');

    const codePrompt = buildWorkBootstrapPrompt({
      command: base, phase: 'code', characterDir: tmp, token: 'T',
      code: '123456',
    });
    ok(codePrompt.includes('【验证码】123456'), 'code 阶段出现 6 位码');
    ok(codePrompt.includes('【现在】我只把【验证码】'), 'code 阶段只报码');
    ok(!codePrompt.includes('【工作区外码】'), 'code 阶段不出现 12 位码');

    const dangerPrompt = buildWorkBootstrapPrompt({
      command: base, phase: 'danger', characterDir: tmp, token: 'T',
      code: '123456',
    });
    // P33-R2（R-5）：12 位码不再进提示词，只提示"等主人私聊发码"。
    ok(dangerPrompt.includes('【工作区外码】') && dangerPrompt.includes('私聊'), 'danger 阶段只提示等主人私聊码');
    ok(!/\b\d{12}\b/.test(dangerPrompt), 'danger 阶段不含 12 位明文');
    ok(!dangerPrompt.includes('【验证码】'), 'danger 阶段不出现 6 位码');

    const execute = buildWorkBootstrapPrompt({
      command: { ...base, state: 'main_approved' }, phase: 'execute', characterDir: tmp, token: 'T',
    });
    ok(execute.includes('【现在】我开始执行'), 'execute 阶段开始执行');

    const waiting = buildWorkBootstrapPrompt({
      command: { ...base, state: 'running' }, phase: 'waiting_approval', characterDir: tmp, token: 'T',
    });
    ok(waiting.includes('【现在】我停在关键节点'), 'waiting 阶段停在关键节点');
  }

  // ── 6. 工作预览：6/12 位码打码 ──────────────────────────────────────
  {
    const preview = composePrompt({
      characterDir: tmp, scope: 'work', preview: true,
      providers: { 'work-code': '123456', 'work-outside-code': 'ABCDEF123456' },
    });
    ok(preview.text.includes('******'), '6 位码预览打码');
    // P33-R2（R-5）：12 位码不再生成/不再进提示词，预览只显示"等主人私聊发码"。
    ok(preview.text.includes('私聊') && !preview.text.includes('*'.repeat(12)), '12 位码预览不再暗示藏着一串码');
    ok(!preview.text.includes('123456') && !preview.text.includes('ABCDEF123456'), '预览不含真实码');
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-prompt-snapshot-main-work 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-prompt-snapshot-main-work 通过');
