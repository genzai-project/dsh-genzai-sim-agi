#!/usr/bin/env node
// @domain main
// @fast
/** test-context-p74.mjs — P74-S7 R23：单会话停用固定线、DSH 原生提前压缩策略、轻量工作台账（保存/注入/隔离/超限/持久）。临时目录，不碰真实 data。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeSubsystemsConfig, autoHandoffEnabled, DEFAULT_SUBSYSTEMS_CONFIG } from '../src/subsystems/config.js';
import { COMPACTION_POLICY, COMPACTION_WINDOWS, resolveCompactionPlan, validateCompactionPolicy } from '../src/prompt-compaction.js';
import { mutateWorkLedger, readWorkLedger, renderWorkLedgerBlock, ledgerPath, WORK_LEDGER_VERSION } from '../src/work-ledger.js';
import { buildMainBootstrapPrompt, buildMainTickPrompt } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/main-runtime.js';

let passed = 0; let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const eq = (a, b, label) => ok(a === b, label, `（实际 ${JSON.stringify(a)} / 期望 ${JSON.stringify(b)}）`);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p74-context-'));

try {
  // ── 1. 单会话默认 + 旧显式 300k/350k 不再触发自动强制交接 ────────────────
  const def = normalizeSubsystemsConfig({});
  for (const face of ['main', 'qq', 'wechat', 'bili', 'paint']) ok(DEFAULT_SUBSYSTEMS_CONFIG[face].singleSession === true && def[face].singleSession === true, `默认 ${face}.singleSession=true（单会话持续）`);
  const oldCfg = normalizeSubsystemsConfig({ main: { contextBudgetTokens: 300000, forceAtTokens: 350000 }, qq: { contextBudgetTokens: 300000, forceAtTokens: 350000, handoffEnabled: true }, wechat: { contextBudgetTokens: 300000, forceAtTokens: 350000 }, bili: { contextBudgetTokens: 300000, forceAtTokens: 350000 }, paint: { contextBudgetTokens: 300000, forceAtTokens: 350000 } });
  for (const face of ['main', 'qq', 'wechat', 'bili', 'paint']) {
    ok(oldCfg[face].contextBudgetTokens === 300000 && oldCfg[face].forceAtTokens === 350000 && oldCfg[face].singleSession === true && autoHandoffEnabled(oldCfg[face]) === false, `显式旧 300k/350k 的 ${face} 仍单会话、不触发固定线强制交接`);
  }
  ok(autoHandoffEnabled({ singleSession: false, handoffEnabled: true }) === true && autoHandoffEnabled({ singleSession: false, handoffEnabled: false }) === false, '回退开关 singleSession:false 才恢复旧自动交接，且尊重 handoffEnabled');
  // 代码执行路径都读 singleSession（静态核对 + 手动路径保留）。
  const guardFiles = [
    ['plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor/handoff.js', 'if (main.singleSession !== false) return false;'],
    ['src/bridge.js', 'if (!desired?.summary && qqCfg.singleSession !== false) return null;'],
    ['src/bridge/wechat/runtime.js', "if (!desired?.summary && wsys.singleSession !== false) return { handoffBlock: '', nudge: '' };"],
    ['plugins/dsh-genzai-sim-agi/lib/scheduler.js', 'const autoHandoff = handoffOn && cfgBili.singleSession === false;'],
    ['plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor/paint.js', 'paintCfg.singleSession === false'],
  ];
  for (const [file, marker] of guardFiles) ok(fs.readFileSync(path.resolve(file), 'utf8').includes(marker), `${path.basename(file)} 自动交接受 singleSession 门控（手动 desired/handoff 保留）`);
  const handoffSrc = fs.readFileSync(path.resolve('plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor/handoff.js'), 'utf8');
  ok(handoffSrc.includes('async function handoffMain') && handoffSrc.includes('performHandoff({ summary, by: \'owner\''), '主循环手动交接 handoffMain 仍保留');
  // 工作：一任务一会话（没有按日/单会话改动）。
  const workRuntime = fs.readFileSync(path.resolve('plugins/dsh-genzai-sim-agi/lib/subsystems/work-runtime.js'), 'utf8');
  ok(workRuntime.includes('buildWorkBootstrapPrompt') && !workRuntime.includes('prompt-daily'), '工作仍一任务一会话（不走常驻单会话/按日手册）');

  // ── 2. DSH 原生 compaction-basic 提前压缩策略 ────────────────────────────
  ok(validateCompactionPolicy(COMPACTION_POLICY).ok === true && COMPACTION_POLICY.auto === true, '压缩策略校验通过且 auto=true（原生自动压缩，不重造摘要）');
  ok(COMPACTION_POLICY.thresholdRatio < 0.8 && COMPACTION_POLICY.headroomTokens < 65536 && COMPACTION_POLICY.retainRatio < 0.16, '阈值/余量/保留比例均早于 DSH 出厂默认');
  ok(validateCompactionPolicy({ ...COMPACTION_POLICY, auto: false }).ok === false && validateCompactionPolicy({ ...COMPACTION_POLICY, retainRatio: 0.7 }).ok === false, '校验拒绝 auto=false / retain≥threshold 的坏配置');
  for (const w of COMPACTION_WINDOWS) {
    const p = resolveCompactionPlan(w);
    ok(p.valid === true && p.thresholdTokens > 0 && p.thresholdTokens < w.windowTokens && p.retainTokens < p.thresholdTokens && p.tokensBeforeHardLimit > 0, `${w.label}：触发阈值 ${p.thresholdTokens}/保留 ${p.retainTokens}/距硬上限余量 ${p.tokensBeforeHardLimit}`);
    ok(p.thresholdTokens <= Math.floor(w.windowTokens * 0.62) && p.thresholdTokens < p.windowTokens - w.outputReserveTokens, `${w.label}：阈值 ≤ 0.62W 且 ≤ W−输出预留`);
    ok(p.thresholdTokens <= w.windowTokens - w.outputReserveTokens - 0 + 0 || p.headroomLineTokens === 0, `${w.label}：headroom 公式生效`);
  }
  const plans = Object.fromEntries(COMPACTION_WINDOWS.map((w) => [w.windowTokens, resolveCompactionPlan(w)]));
  ok(plans[1000000].thresholdTokens === 620000 && plans[200000].thresholdTokens === 124000 && plans[128000].thresholdTokens === 79232 && plans[64000].thresholdTokens === 23232, '实测公式：1M→620k、200k→124k、128k→79232、64k→23232（小窗口 headroom 收紧）');
  const tiny = resolveCompactionPlan({ windowTokens: 16000, outputReserveTokens: 8000 });
  ok(tiny.valid === false && tiny.fallbackHint.includes('modelPolicies'), '极小窗口/余量冲突 → 明确 fallback 建议（modelPolicies），不假装适配');
  for (const preset of ['genzai-main', 'qq-chat-v2', 'genzai-wechat', 'genzai-bili', 'genzai-paint']) {
    const src = fs.readFileSync(path.resolve(`dsh/agent-presets/${preset}/agent.cordis.yml`), 'utf8');
    const patch = fs.readFileSync(path.resolve(`plugins/dsh-genzai-sim-agi/presets/${preset}.patch.yml`), 'utf8');
    for (const [label, text] of [['源预设', src], ['生成 patch', patch]]) {
      ok(text.includes('thresholdRatio: 0.62') && text.includes('headroomTokens: 32768') && text.includes('retainRatio: 0.12') && text.includes('maxTokens: 8192') && text.includes('auto: true'), `${preset} ${label}：compaction-basic 提前压缩策略已生效`);
      ok(text.includes('tool-result-pruner') && text.includes('thresholdChars: 50000') && text.includes('headChars: 45000') && text.includes('tailChars: 2000'), `${preset} ${label}：工具输出裁剪配置保留`);
    }
  }

  // ── 3. 轻量工作台账：保存/注入/隔离/超限/持久/备份 ────────────────────────
  const charDir = path.join(tmp, 'char-a');
  fs.mkdirSync(path.join(charDir, 'subsystems'), { recursive: true });
  const add = (text, extra = {}) => mutateWorkLedger(charDir, { op: 'add', text, ...extra }, { now: 1_800_000_000_000 });
  const a1 = add('主线：把 P74 文档收口', { kind: 'todo', key: 'main', by: 'main' });
  ok(a1.ok && a1.items.some((it) => it.text === '主线：把 P74 文档收口' && it.kind === 'todo' && it.state === 'open'), '主循环新增待办事项');
  const dup = add('主线：把 P74 文档收口', { kind: 'promise', key: 'main' });
  ok(dup.ok && dup.items.filter((it) => it.text === '主线：把 P74 文档收口').length === 1 && dup.items.find((it) => it.text === '主线：把 P74 文档收口').kind === 'promise', '重复 add 合并去重并更新 kind，不膨胀');
  ok(add('共同约定：先备份再改', { kind: 'agreement', key: 'shared' }).ok, 'shared 约定可写');
  ok(add('私聊承诺：今晚给答复', { kind: 'promise', key: 'private:10001', by: 'qq' }).ok, 'QQ 私聊自己的台账条目可写');
  ok(add('群约定：周五发动态', { kind: 'agreement', key: 'group:9', by: 'qq' }).ok, 'QQ 群自己的台账条目可写');
  const mainView = renderWorkLedgerBlock(charDir, 'main');
  ok(mainView.startsWith('【工作台账】') && mainView.includes('主线：把 P74 文档收口') && mainView.includes('私聊承诺：今晚给答复') && mainView.includes('群约定：周五发动态') && mainView.includes('共同约定：先备份再改'), '主循环注入看到本角色全部 open 台账');
  const priView = renderWorkLedgerBlock(charDir, 'private:10001');
  ok(priView.includes('私聊承诺：今晚给答复') && priView.includes('共同约定：先备份再改') && !priView.includes('主线：把 P74 文档收口') && !priView.includes('群约定：周五发动态'), 'QQ 私聊只看到自己 key + shared，不看 main/别的群（隔离）');
  const grpView = renderWorkLedgerBlock(charDir, 'group:9');
  ok(grpView.includes('群约定：周五发动态') && !grpView.includes('私聊承诺：今晚给答复') && !grpView.includes('主线：把 P74 文档收口'), '群只看到本群公开条目 + shared，不串私聊/主线（隔离）');
  ok(mainView.length <= 600 && /^【工作台账】/.test(mainView), `台账注入块精简 ≤600 字（${mainView.length}）`);
  // 持久：换进程重读
  ok(readWorkLedger(charDir).items.length === 4 && readWorkLedger(charDir).version === WORK_LEDGER_VERSION, '台账落盘 work-ledger.json，重读仍在（跨日/重启）');
  // done：完成的不再注入，但保留在文件里
  const targetId = a1.items.find((it) => it.text === '主线：把 P74 文档收口').id;
  const done = mutateWorkLedger(charDir, { op: 'done', id: targetId, key: 'main' });
  ok(done.ok && !renderWorkLedgerBlock(charDir, 'main').includes('主线：把 P74 文档收口') && readWorkLedger(charDir).items.find((it) => it.id === targetId)?.state === 'done', 'done 后不再注入但保留记录');
  ok(mutateWorkLedger(charDir, { op: 'remove', text: '共同约定：先备份再改', key: 'main' }).ok && !readWorkLedger(charDir).items.some((it) => it.text === '共同约定：先备份再改'), 'remove 可移除');
  const backups = fs.existsSync(path.join(charDir, 'backups', 'work-ledger')) ? fs.readdirSync(path.join(charDir, 'backups', 'work-ledger')) : [];
  ok(backups.length >= 1, '台账写前备份旧文件到 backups/work-ledger/');
  const rawLedger = fs.readFileSync(ledgerPath(charDir), 'utf8');
  ok(!rawLedger.includes('TOKEN') && !rawLedger.includes('password'), '台账不写令牌/密码');
  // 隔离：别的 key 不能 done/remove 我的条目
  const evil = mutateWorkLedger(charDir, { op: 'done', text: '私聊承诺：今晚给答复', key: 'group:9' });
  ok(evil.ok === false && evil.code === 'LEDGER_NOT_FOUND', '别的群 key 不能改私聊条目（执行层隔离）');
  // 注入到主循环提示词（bootstrap/tick 都带）
  const promptCfg = { timezone: 'Asia/Shanghai' };
  const bPrompt = buildMainBootstrapPrompt({ characterName: '甲', owner: '主人', characterDir: charDir, characterId: 'c', token: 'T', config: promptCfg });
  const tPrompt = buildMainTickPrompt({ reason: 'manual', characterName: '甲', owner: '主人', characterDir: charDir, token: 'T', config: promptCfg });
  ok(bPrompt.includes('【工作台账】') && bPrompt.includes('私聊承诺：今晚给答复') && bPrompt.includes('群约定：周五发动态'), '主循环 bootstrap 提示词注入精简工作台账');
  ok(tPrompt.includes('【工作台账】') && tPrompt.includes('私聊承诺：今晚给答复'), '主循环 tick 醒来也注入工作台账（跨轮/压缩后保留）');
  ok(!buildMainBootstrapPrompt({ characterName: '甲', owner: '主人', characterDir: path.join(tmp, 'nochar'), characterId: 'n', token: 'T', config: promptCfg }).includes('【工作台账】\n- ['), '无台账不注入空块（规则里提到台账名不算）');
  // 超限/预算：另建干净角色目录
  const limitDir = path.join(tmp, 'char-limit');
  let full = null;
  for (let i = 0; i < 21; i += 1) {
    const r = mutateWorkLedger(limitDir, { op: 'add', text: `事项${i}`, key: 'main' });
    if (!r.ok) { full = r; break; }
  }
  ok(full && full.code === 'LEDGER_FULL' && readWorkLedger(limitDir).items.length === 20, '未完成事项超 20 条 → LEDGER_FULL 拒绝，不悄悄丢未完成事项');
  const long = mutateWorkLedger(path.join(tmp, 'char-long'), { op: 'add', text: '长'.repeat(260), key: 'main' });
  ok(long.ok && long.items[0].text.length === 200, '单条正文超 200 字截断到预算内');
  const over = mutateWorkLedger(limitDir, { op: 'add', text: '', key: 'main' });
  ok(over.ok === false && over.code === 'LEDGER_TEXT', 'add 缺 text → 结构化错误');
  ok(mutateWorkLedger(limitDir, { op: 'nope', key: 'main' }).code === 'LEDGER_OP' && mutateWorkLedger(limitDir, { op: 'list', key: 'main' }).ok, '非法 op 拒绝；list 只读');
  // 工具 schema/route 同步
  const mcpSrc = fs.readFileSync(path.resolve('src/mcp-snowluma-safe.js'), 'utf8');
  ok(mcpSrc.includes("'checkpoint'") && mcpSrc.includes('轻量台账'), 'home_subsystem schema 已加入 checkpoint（动作枚举/描述）');
  const routeSrc = fs.readFileSync(path.resolve('src/bridge/routes/subsystems.js'), 'utf8');
  ok(routeSrc.includes("if (action === 'checkpoint')") && routeSrc.includes('mutateWorkLedger'), '桥接 subsystems 路由处理 checkpoint（按 principal 限定 key）');
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}
console.log(`\n${failures ? '❌' : '✅'} test-context-p74: ${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
