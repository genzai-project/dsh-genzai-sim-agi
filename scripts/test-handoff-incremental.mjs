#!/usr/bin/env node
// @domain main
/**
 * 标签：gate（纯逻辑 + 临时角色目录 + 假 sessionController；不启 DSH、不发 QQ、不写真实数据）
 *
 * P63-R10（F-C2）：同会话二次交接只给增量。
 *
 * 现象（改前）：`kernelResumePromptFor` 与 startMain 的「恢复旧会话」分支都**无条件**把 handoff.json
 * 传进续接提示，于是同一个会话里每恢复一次就把 ≤600 字的交接全文再灌一遍——这段话在会话开头
 * （bootstrap/换段首条）已经给过，纯重复（P62 诊断 F-C2：34 分钟后 1,612 字 vs 首次 4,966 字）。
 *
 * 钉住：
 *   · `handoffInjectionPlan`：没交接→none；没消费/换会话/没有会话 id/关掉开关→full；
 *     已消费且就是当前会话→incremental；旧数据（时间戳对不上）→full（安全回退）；
 *   · `compactHandoffSummary`：优先取「在做什么/卡在哪/下一步」结构化行，超长截断；
 *   · `renderHandoffIncrementalBlock`：≤260 字、带「不重放全文」和「没活就 wait」，显著短于全套（≤600）；
 *   · `buildMainResumePrompt`：传增量就用增量块，不传就照旧全套；
 *   · 新会话/换段仍全套：`buildMainBootstrapPrompt` 仍有脊梁/地址簿，换段提示仍带【上一段交接】；
 *   · 真 supervisor：bootstrap 后重启（同一会话恢复）→ 续接提示是增量；`performHandoff`（换段）→ 新会话全套；
 *   · 不新增提示词 registry 段（PROMPT_SEGMENTS 仍 100 段）。
 */
import { readSupervisorSource } from './lib/supervisor-source.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  handoffInjectionPlan, compactHandoffSummary, renderHandoffIncrementalBlock, renderHandoffBlock,
  writeHandoff, readHandoff, HANDOFF_INCREMENTAL_MAX_CHARS,
} from '../src/subsystems/handoff.js';
import { PROMPT_SEGMENTS } from '../src/prompt-modules.js';
import { buildMainBootstrapPrompt, buildMainResumePrompt } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/main-runtime.js';
import { createSubsystemSupervisor } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor.js';
import { patchKernelState, patchSubsystemState, readSubsystemState } from '../src/subsystems/state.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let checks = 0;
function ok(cond, label, extra = '') {
  checks += 1;
  if (cond) console.log(`✅ ${label}`);
  else { console.error(`❌ ${label} ${extra}`); process.exitCode = 1; }
}
function eq(actual, expected, label) {
  ok(actual === expected, label, `（实际 ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}）`);
}

const at = '2026-12-11T02:00:00.000Z';
const summary = [
  '【上次还在跑的命令】',
  '- cmd-9 running 修群聊输入框布局',
  '- cmd-10 planned 补同步兜底',
  '【进行中的规划】',
  '- 把 P63 阶段四收口',
  '【最后一条心念】先把退避跑通',
  '【下一步】接着最上面的未完成项做；没有就继续 wait。',
].join('\n');
const handoff = { version: 1, at, by: 'main', summary, fromSession: 'genzai-main-x-old', tokens: 1234 };
// 长摘要：全套块会被续接提示截到 600，增量块仍 ≤260，用来量「省了多少」。
const longHandoff = { ...handoff, summary: `${summary}\n【过程记录】${'这一段是过程记录，重复内容。'.repeat(60)}` };

// ── 1) 该给全套还是增量 ────────────────────────────────────────────────────
eq(handoffInjectionPlan({}).mode, 'none', '没有交接 → none');
eq(handoffInjectionPlan({ handoff: { at, summary: '' } }).mode, 'none', '空摘要 → none');
eq(handoffInjectionPlan({ handoff }).mode, 'full', '有交接但没消费过 → full（旧行为）');
eq(handoffInjectionPlan({ handoff, lastHandoffAt: 'other', sessionId: 's1', bootstrappedSessionId: 's1' }).mode,
  'full', '时间戳对不上（旧数据/新交接）→ full');
eq(handoffInjectionPlan({ handoff, lastHandoffAt: at, sessionId: 's2', bootstrappedSessionId: 's1' }).mode,
  'full', '交接是别的会话消费的（换段/新会话）→ full');
eq(handoffInjectionPlan({ handoff, lastHandoffAt: at, sessionId: '', bootstrappedSessionId: '' }).mode,
  'full', '没有会话 id（状态缺失）→ full');
eq(handoffInjectionPlan({ handoff, lastHandoffAt: at, sessionId: 's1', bootstrappedSessionId: 's1' }).mode,
  'incremental', '已消费且就是当前会话 → incremental');
eq(handoffInjectionPlan({ handoff, lastHandoffAt: at, sessionId: 's1', bootstrappedSessionId: 's1', incremental: false }).mode,
  'full', '开关关掉（可回退）→ full');
eq(handoffInjectionPlan({ handoff, lastHandoffAt: ` ${at} `, sessionId: 's1', bootstrappedSessionId: ' s1 ' }).mode,
  'incremental', '首尾空白不影响判定');

// ── 2) 摘要压缩 ────────────────────────────────────────────────────────────
const compact = compactHandoffSummary(summary);
ok(compact.includes('cmd-9') && compact.includes('下一步'), '压缩摘要保留「在做什么/卡在哪/下一步」',
  compact);
ok(!compact.includes('\n'), '压缩摘要压成一行（用「；」连）');
ok(compact.length <= 200, '压缩摘要 ≤200 字', String(compact.length));
eq(compactHandoffSummary(''), '', '空摘要 → 空串');
eq(compactHandoffSummary('第一行\n第二行\n第三行\n第四行'), '第一行；第二行；第三行', '没有结构化行就取前 3 行');
ok(compactHandoffSummary('x'.repeat(500)).length <= 200, '超长摘要被截断');
ok(compactHandoffSummary('x'.repeat(500)).endsWith('…'), '截断带省略号');

// ── 3) 增量块 vs 全套块 ────────────────────────────────────────────────────
const fullBlock = renderHandoffBlock(handoff);
const incBlock = renderHandoffIncrementalBlock(handoff);
ok(incBlock.includes('【交接·增量】'), '增量块有标记');
ok(incBlock.includes('不重放全文'), '增量块说明不重放全文');
ok(incBlock.includes('home_subsystem(wait)'), '增量块给「没活就 wait」的下一步');
ok(incBlock.length <= HANDOFF_INCREMENTAL_MAX_CHARS, '增量块 ≤260 字', String(incBlock.length));
ok(HANDOFF_INCREMENTAL_MAX_CHARS <= 300, '增量上限比全套的 600 上限小一半以上');
ok(fullBlock.length > incBlock.length, '全套块比增量块长', `${fullBlock.length} vs ${incBlock.length}`);
ok(fullBlock.startsWith('【上一段交接】') && !incBlock.includes('【上一段交接】'), '两个块标记不同，能区分');
eq(renderHandoffIncrementalBlock({ summary: '' }), '', '没摘要 → 不给增量块');

// ── 4) 续接提示词：传增量就用增量，不传照旧全套 ──────────────────────────────
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-handoff-inc-'));
process.on('exit', () => {
  if (dir.startsWith(os.tmpdir()) && /genzai-handoff-inc-/.test(dir)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
const config = { kernel: { residentMain: true, spinePrompt: true, spinePlatforms: ['main'] } };
const resumeArgs = {
  characterDir: dir, config, token: 'T', characterName: '小鲸鱼', owner: '主人',
  heartbeatText: '【心跳】恢复', commands: [], revision: 0, previousRevision: 0,
};
try {
  const resumeFull = buildMainResumePrompt({ ...resumeArgs, handoff: longHandoff });
  ok(resumeFull.includes('【上一段交接】'), '不传增量 → 续接带全套交接块（旧行为）');
  ok(resumeFull.includes('上一段我收在'), '全套块有「接着上一段」的说明');
  const resumeInc = buildMainResumePrompt({ ...resumeArgs, handoffIncremental: longHandoff });
  ok(resumeInc.includes('【交接·增量】'), '传增量 → 续接用增量块');
  ok(!resumeInc.includes('【上一段交接】'), '传增量 → 不再出现全套交接块');
  ok(resumeInc.length < resumeFull.length, '增量续接比全套续接短', `${resumeInc.length} vs ${resumeFull.length}`);
  ok(resumeFull.length - resumeInc.length >= 200, '差 ≥200 字（省的是实打实的 token）',
    String(resumeFull.length - resumeInc.length));
  ok(resumeInc.includes('【心跳】恢复') && resumeInc.includes('【续接】'), '增量续接其它段照旧（心跳/续接纪律）');
  ok(!resumeInc.includes('【我的循环】') && !resumeInc.includes('【任务台账】'), '续接本来就不含脊梁（两版都是）');

  // 新会话/换段：bootstrap 仍是全套脊梁 + 地址簿 + 交接全文
  const boot = buildMainBootstrapPrompt({
    characterDir: dir, config, token: 'T', characterId: 'char-x', characterName: '小鲸鱼', owner: '主人',
    handoff,
  });
  ok(boot.includes('【我的循环】') && boot.includes('【恢复与交接】') && boot.includes('【任务台账】'),
    '新会话 bootstrap 仍含脊梁');
  ok(boot.includes('【地址簿】'), '新会话 bootstrap 仍含地址簿');
  ok(boot.includes('【上一段交接】') && boot.includes('cmd-9'), '新会话 bootstrap 仍带交接全文');
  ok(!boot.includes('【交接·增量】'), '新会话 bootstrap 不用增量块');
} finally {
  // 目录留给 supervisor 段复用（退出时统一清）
}

// ── 5) 真 supervisor：同会话恢复 → 增量；换段 → 全新会话全套 ─────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-handoff-inc-sup-'));
process.on('exit', () => {
  if (tmp.startsWith(os.tmpdir()) && /genzai-handoff-inc-sup-/.test(tmp)) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
});
const character = { id: 'char-inc', name: '测试', dir: tmp };
const prompts = [];
const known = new Set();
const ctx = {
  get(name) {
    if (name === 'workspaceController') {
      return { create: async () => ({ workspaceId: 'ws-inc' }), rename: async () => ({}), archiveSession: async () => ({}) };
    }
    if (name === 'sessionController') {
      return {
        inspect: async (id) => { if (!known.has(id)) throw new Error('unknown'); return { ok: true, info: {} }; },
        create: async ({ sessionId }) => { known.add(sessionId); return {}; },
        rename: async () => ({}),
        selectModel: async () => ({ ok: true, selected: { provider: 'p', model: 'm' } }),
        prompt: async (request) => { prompts.push(request); return { ok: true }; },
        cancel: async () => ({ ok: true }),
        clearInbox: async () => ({ ok: true, cleared: 0, pending: 0 }),
      };
    }
    return null;
  },
};
const promptText = (item) => {
  const content = item?.content;
  if (Array.isArray(content)) return String(content[0]?.text ?? '');
  return String(content ?? '');
};

try {
  const saved = writeHandoff(tmp, { summary, by: 'main', fromSession: 'genzai-main-inc-old' });
  ok(saved.ok === true && saved.handoff?.at, '先写一份交接（模拟上一段留下的）');
  const sup = createSubsystemSupervisor({
    ctx,
    dshHome: tmp,
    workRoot: tmp,
    readQqConfig: () => ({
      config: {
        subsystems: { main: { enabled: true, mode: 'always' } },
        kernel: { residentMain: true },
        dsh: { provider: 'deepseek-official', model: 'deepseek-flash' },
      },
    }),
    readCurrentCharacter: () => character,
    characterPaths: () => ({ dir: tmp, innerState: path.join(tmp, 'inner-state.json') }),
    pluginLog: () => {},
    bridgeStatus: async () => ({ running: true }),
    startBridge: null,
    getSchedulerStatus: () => ({ running: false }),
    tokenBudget: {
      snapshot: () => ({
        usage: { main: { cost: 0, tokens: 0 }, total: { cost: 0, tokens: 0 } },
        limits: { main: { cny: null, tokens: null }, total: { cny: null, tokens: null } },
        peak: { known: false, peak: false, label: '' },
      }),
    },
    innerStateService: {
      snapshot: () => ({ state: { plans: { short: [], medium: [], long: [] }, thoughts: { pinned: [], stream: [] } } }),
      appendHandoffThought: () => ({ ok: true }),
    },
  });
  try {
    await sup.reconcile();
    const sessionId = sup.status().main.sessionId;
    ok(Boolean(sessionId), '首次启动建会话（bootstrap）');
    const bootPrompt = prompts.map(promptText).find((text) => text.includes('【我的循环】')) || '';
    ok(bootPrompt.includes('【上一段交接】') && bootPrompt.includes('cmd-9'), '首次 bootstrap 带全套交接');
    const state1 = readSubsystemState(tmp, character.id);
    eq(String(state1.mainBootstrapped), String(sessionId), '这个会话已标记 bootstrapped');
    eq(String(state1.lastHandoffAt), String(saved.handoff.at), 'lastHandoffAt = 交接自己的 at（R10 修正：原来写此刻时间）');

    // 同一会话「重新启动」（进程重启/开关重开）→ 恢复旧会话，不该再灌全文。
    sup.stop('test-restart');
    prompts.length = 0;
    await sup.reconcile();
    const resumePrompt = prompts.map(promptText).find((text) => text.includes('【续接】')) || '';
    ok(Boolean(resumePrompt), '重开后走恢复旧会话（续接提示已投）', prompts.length ? '' : '没有 prompt');
    ok(resumePrompt.includes('【交接·增量】'), '同会话第二次 → 只给增量交接');
    ok(!resumePrompt.includes('【上一段交接】'), '同会话第二次 → 不再重放全套交接');
    ok(resumePrompt.includes('home_subsystem(wait)'), '增量块照旧给下一步');
    ok(!resumePrompt.includes('【我的循环】') && !resumePrompt.includes('【地址簿】'), '恢复不重发脊梁/地址簿');
    ok(resumePrompt.length < bootPrompt.length, '恢复提示比首启短', `${resumePrompt.length} vs ${bootPrompt.length}`);

    // 换段（performHandoff）→ 全新会话，仍全套。
    prompts.length = 0;
    const ho = await sup.performHandoff({ summary: '换段测试：心跳退避已做完，接着做交接增量', by: 'main', reason: 'test', force: true });
    ok(ho.ok === true, '换段成功', JSON.stringify(ho));
    const newPrompt = prompts.map(promptText).find((text) => text.includes('换段测试')) || '';
    ok(newPrompt.includes('【上一段交接】'), '换段后的新会话仍带全套交接');
    ok(newPrompt.includes('【主循环边界】') && !newPrompt.includes('【地址簿】'), 'P74-R20：换段后同日新会话只给精简开场（仍带交接与安全边界）');
    ok(!newPrompt.includes('【交接·增量】'), '换段后的新会话不用增量块');
    const state2 = readSubsystemState(tmp, character.id);
    eq(String(state2.mainBootstrapped), String(ho.sessionId), '换段后 mainBootstrapped 指向新会话');
    eq(String(state2.lastHandoffAt), String(readHandoff(tmp)?.at), '换段后 lastHandoffAt = 新交接的 at');
  } finally {
    try { sup.stop('test-cleanup'); } catch {}
  }
} finally {
  // 退出时统一清
}

// ── 6) 静态契约：不新增提示词段、只走现有调用点 ──────────────────────────────
eq(PROMPT_SEGMENTS.length, 118, 'P73-S2 追加微信 18 段（100 → 118；本迁移不新增段）');
const supervisorSource = readSupervisorSource(path.join(root, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'subsystems'));
ok(/function handoffBlocksFor\([\s\S]{0,900}handoffInjectionPlan\(\{/.test(supervisorSource),
  'supervisor 的同会话交接判定交给纯函数 handoffInjectionPlan');
ok(/handoff: handoffBlocks\.handoff,\s*\n\s*handoffIncremental: handoffBlocks\.handoffIncremental,/.test(supervisorSource),
  'kernelResumePromptFor 同时传全套/增量两个入口');
ok(/const resumeHandoff = handoffBlocksFor\(chDir, character\.id, readHandoff\(chDir\), saved\);/.test(supervisorSource),
  'startMain 的恢复分支也走同一个判定');
ok(/state\.lastHandoffAt = saved\.handoff\.at;/.test(supervisorSource),
  'performHandoff 记「已消费版本」= handoff.at（同会话判定才判得出来）');
const runtimeSource = fs.readFileSync(
  path.join(root, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'subsystems', 'main-runtime.js'), 'utf8');
ok(/handoffIncremental\s*\n?\s*\? renderHandoffIncrementalBlock\(handoffIncremental\)/.test(runtimeSource),
  'buildMainResumePrompt 支持增量块');
ok(/HANDOFF_INCREMENTAL_MAX_CHARS/.test(runtimeSource), '增量块用统一上限常量');
ok(!/buildMainBootstrapPrompt[\s\S]{0,200}handoffIncremental/.test(runtimeSource),
  'bootstrap（新会话/换段）不接受增量，永远全套');

if (process.exitCode) {
  console.error(`\n❌ test-handoff-incremental 失败（${checks} 项检查）`);
  process.exit(1);
}
console.log(`\n✅ test-handoff-incremental 通过（${checks} 项检查）`);
