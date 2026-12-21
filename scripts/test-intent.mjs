#!/usr/bin/env node
// @domain main
/**
 * 标签：gate（临时角色目录；不写真实数据、不启服务）
 *
 * P63-R4：自主意图（每天最多 1 件「今天想做的小事」）纯逻辑 + 文档形状。钉住：
 *   1. 默认关：enabled=false；关着不 due、不读盘/不写盘（read 不建目录）；
 *   2. 到点判定：triggerHour 前/后、retryUntilHour 后、当天已提/已接受/已拒绝/已完成、
 *      skipped 冷却重试、attempts 上限、sleeping/gateBlocked/mainRunning=false/idle 太短；
 *   3. 文档安全：坏 JSON/旧形状当空文档、换行压平、80 字按码点截断、history 只留最近 7 天；
 *   4. 状态迁移：propose → proposed；accept/decline；done；非法迁移带 code/hint；
 *   5. 提示词块 ≤300 字、带正确工具调用示例、不含绝对路径/令牌；
 *   6. 存储：锁内读改写 + 原子写 + 写前备份；坏 JSON 不整份删。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

// 临时数据根：intent-store 依赖 state.js/data-home，测试绝不能写真实 data/。
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-intent-'));
if (!tmp.startsWith(os.tmpdir())) throw new Error(`临时目录越界：${tmp}`);
process.env.GENZAI_DATA_HOME = path.join(tmp, 'datahome');

const {
  DEFAULT_INTENT_CONFIG, INTENT_STATUSES, INTENT_STATUS_LABELS,
  normalizeIntentConfig, normalizeIntentDoc, emptyIntentDoc, localDayOf, rollIntentDay,
  planIntentWake, proposeIntent, acceptIntent, declineIntent, doneIntent,
  intentPromptBlock, intentStatusSummary,
} = await import(pathToFileURL(path.join(root, 'src/subsystems/intent.js')).href);
const store = await import(pathToFileURL(path.join(root, 'src/subsystems/intent-store.js')).href);
const activeGate = await import(pathToFileURL(path.join(root, 'src/subsystems/intent-active.js')).href);
const toolScope = await import(pathToFileURL(path.join(root, 'src/tool-scope.js')).href);
const { createSubsystemSupervisor } = await import(pathToFileURL(path.join(root, 'plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor.js')).href);
const { createSubsystemRoutes } = await import(pathToFileURL(path.join(root, 'src/bridge/routes/subsystems.js')).href);
const { apply: applyGuard } = await import(pathToFileURL(path.join(root, 'plugins/dsh-genzai-sim-agi/genzai-tool-restrict.mjs')).href);
const { buildMainTickPrompt } = await import(pathToFileURL(path.join(root, 'plugins/dsh-genzai-sim-agi/lib/subsystems/main-runtime.js')).href);
const { issuePrincipalToken } = await import(pathToFileURL(path.join(root, 'src/subsystems/principal.js')).href);
const { principalForKey } = await import(pathToFileURL(path.join(root, 'src/subsystems/principal.js')).href);
const { patchSubsystemState, readSubsystemState } = await import(pathToFileURL(path.join(root, 'src/subsystems/state.js')).href);

/** 本地时间固定值（不依赖机器时钟；用本地构造器，避免时区影响）。 */
const local = (y, m, d, h = 10, min = 0) => new Date(y, m - 1, d, h, min, 0, 0).getTime();
const enabled = (patch = {}) => normalizeIntentConfig({ enabled: true, ...patch });
const P = (patch = {}) => enabled(patch);

try {
  // ── 1) 配置默认值/归一 ───────────────────────────────────────────────────
  eq(DEFAULT_INTENT_CONFIG.enabled, false, '默认关：enabled=false');
  eq(DEFAULT_INTENT_CONFIG.triggerHour, 10, '默认 10 点后提');
  eq(DEFAULT_INTENT_CONFIG.retryUntilHour, 22, '默认 22 点后作废');
  eq(DEFAULT_INTENT_CONFIG.maxPerDay, 1, '默认每天 1 件');
  eq(DEFAULT_INTENT_CONFIG.textMaxChars, 80, '默认 80 字');
  eq(DEFAULT_INTENT_CONFIG.minIdleMinutes, 30, '默认闲置 30 分钟');
  eq(DEFAULT_INTENT_CONFIG.retryCooldownMs, 2 * 60 * 60_000, '默认重试冷却 2 小时');
  eq(DEFAULT_INTENT_CONFIG.maxAttempts, 2, '默认最多尝试 2 次');
  eq(normalizeIntentConfig({}).enabled, false, '缺配置 → 关');
  eq(normalizeIntentConfig({ triggerHour: 99 }).triggerHour, 23, '小时上限夹取 23');
  eq(normalizeIntentConfig({ triggerHour: -1 }).triggerHour, 0, '小时下限夹取 0');
  eq(normalizeIntentConfig({ textMaxChars: 5 }).textMaxChars, 20, '字数夹到 20');
  eq(normalizeIntentConfig({ textMaxChars: 999 }).textMaxChars, 200, '字数夹到 200');
  eq(normalizeIntentConfig({ minIdleMinutes: 999 }).minIdleMinutes, 180, '闲置夹到 180');
  eq(normalizeIntentConfig({ maxAttempts: 9 }).maxAttempts, 3, '尝试次数夹到 3');
  eq(normalizeIntentConfig({ retryCooldownMs: 1 }).retryCooldownMs, 30 * 60_000, '冷却下限 30 分钟');
  eq(normalizeIntentConfig({ retryCooldownMs: 99 * 60 * 60_000 }).retryCooldownMs, 24 * 60 * 60_000, '冷却上限 24 小时');
  eq(INTENT_STATUSES.join(','), 'proposed,accepted,declined,done,skipped', '状态白名单');
  eq(INTENT_STATUS_LABELS[''], '还没提', '空状态说法');
  eq(INTENT_STATUS_LABELS.proposed, '等你点头', 'proposed 说法');

  // ── 2) 文档形状：坏 JSON/旧形状/换行/截断/history ──────────────────────
  const empty = emptyIntentDoc('char-x');
  eq(empty.status, '', '空文档 status 为空（今天还没提）');
  eq(empty.attempts, 0, '空文档 attempts=0');
  ok(Array.isArray(empty.history) && empty.history.length === 0, '空文档 history=[]');
  const bad = normalizeIntentDoc({ text: '想做点事', status: 'hacked', attempts: 'x', day: '2026-13-40' }, { characterId: 'c' });
  eq(bad.status, '', '未知状态当空');
  eq(bad.attempts, 0, '非法 attempts 归 0');
  eq(bad.day, '', '非法日期当空');
  const flat = normalizeIntentDoc({ text: '想写\n一封信\t给主人', status: 'proposed', day: '2026-12-11' }, { characterId: 'c' });
  ok(!/[\r\n\t]/.test(flat.text) && flat.text.includes('想写 一封信 给主人'), '换行/制表压平为空格', JSON.stringify(flat.text));
  const longText = '字'.repeat(120);
  eq(Array.from(normalizeIntentDoc({ text: longText }, { characterId: 'c' }).text).length, 80, '80 字按码点截断');
  const emoji = normalizeIntentDoc({ text: '🙂'.repeat(100) }, { characterId: 'c' });
  eq(Array.from(emoji.text).length, 80, 'emoji 按码点截断（不劈半）');
  const nowHist = local(2026, 12, 11, 9);
  const historyRaw = [];
  for (let i = 0; i < 12; i += 1) {
    const d = new Date(nowHist - i * 86_400_000);
    historyRaw.push({
      day: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
      text: `第 ${i} 天`, status: 'done', at: new Date(d).toISOString(),
    });
  }
  const hist = normalizeIntentDoc({ history: historyRaw }, { characterId: 'c', now: nowHist });
  ok(hist.history.length <= 7 && hist.history.length > 0, 'history 只留最近 7 天', String(hist.history.length));
  ok(hist.history.every((item) => item.day >= localDayOf(nowHist - 6 * 86_400_000)), 'history 没有超过 7 天的条目');
  eq(rollIntentDay({ ...empty, day: '2026-12-10', text: '昨天想做的', status: 'accepted', at: new Date(local(2026, 12, 10, 11)).toISOString() }, nowHist).text, '', '换日清空今天正文');
  const rolled = rollIntentDay({ ...empty, day: '2026-12-10', text: '昨天想做的', status: 'accepted', at: new Date(local(2026, 12, 10, 11)).toISOString() }, nowHist);
  eq(rolled.history.at(-1)?.text, '昨天想做的', '换日把上一件放进 history');

  // ── 3) 到点判定 ─────────────────────────────────────────────────────────
  const ten = local(2026, 12, 11, 10, 30);
  const base = { ...emptyIn('char-intent') };
  function emptyIn(id) { return { ...emptyIntentDoc(id) }; }
  const planOff = planIntentWake({ doc: base, config: DEFAULT_INTENT_CONFIG, now: ten });
  ok(planOff.due === false && planOff.reason === 'disabled', '默认关 → 不 wake');
  const planNoRun = planIntentWake({ doc: base, config: P(), now: ten, mainRunning: false });
  ok(planNoRun.due === false && planNoRun.reason === 'not-running', '主循环没跑 → 不 wake');
  const planSleep = planIntentWake({ doc: base, config: P(), now: ten, sleeping: true });
  ok(planSleep.due === false && planSleep.reason === 'sleep-defer', '睡着 → 不硬叫醒');
  const planGate = planIntentWake({ doc: base, config: P(), now: ten, gateBlocked: true });
  ok(planGate.due === false && planGate.reason === 'budget-blocked', '额度闸 → 不 wake');
  const planGateStr = planIntentWake({ doc: base, config: P(), now: ten, gateBlocked: 'budget' });
  ok(planGateStr.due === false && planGateStr.reason === 'budget-blocked', '额度闸字符串 → 不 wake');
  const planEarly = planIntentWake({ doc: base, config: P(), now: local(2026, 12, 11, 9, 0) });
  ok(planEarly.due === false && planEarly.reason === 'before-trigger', 'triggerHour 前 → 不提');
  const planDue = planIntentWake({ doc: base, config: P(), now: ten });
  ok(planDue.due === true && planDue.reason === 'due' && planDue.day === '2026-12-11', '到点 → due');
  const planTooSoon = planIntentWake({ doc: base, config: P(), now: ten, idleMs: 5 * 60_000 });
  ok(planTooSoon.due === false && planTooSoon.reason === 'too-soon', '主人刚说话（闲置太短）→ 先不提');
  eq(planIntentWake({ doc: base, config: P(), now: ten, idleMs: 0 }).due, true, 'idleMs=0 表示不限');
  const planLate = planIntentWake({ doc: base, config: P(), now: local(2026, 12, 11, 23, 0) });
  ok(planLate.due === false && planLate.reason === 'expired', '过了 retryUntilHour → 当天作废');
  // 当天各终态 → already。
  for (const status of ['proposed', 'accepted', 'declined', 'done']) {
    const doc = { ...emptyIn('c'), day: '2026-12-11', at: new Date(ten).toISOString(), text: '想做的小事', status };
    const plan = planIntentWake({ doc, config: P(), now: ten });
    ok(plan.due === false && plan.reason === 'already', `当天 ${status} → already`);
  }
  // skipped：冷却内不重试，过了冷却可重试，attempts 到上限不重试。
  const skippedDoc = (attempts, atMs) => ({ ...emptyIn('c'), day: '2026-12-11', at: new Date(atMs).toISOString(), text: '想做的小事', status: 'skipped', attempts });
  const planSkipCool = planIntentWake({ doc: skippedDoc(1, ten - 30 * 60_000), config: P(), now: ten });
  ok(planSkipCool.due === false && planSkipCool.reason === 'retry-cooldown', 'skipped 冷却内 → 不重试');
  const planSkipReady = planIntentWake({ doc: skippedDoc(1, ten - 3 * 60 * 60_000), config: P(), now: ten });
  ok(planSkipReady.due === true && planSkipReady.reason === 'retry', 'skipped 过了冷却 → 可重试');
  const planSkipMax = planIntentWake({ doc: skippedDoc(2, ten - 3 * 60 * 60_000), config: P(), now: ten });
  ok(planSkipMax.due === false && planSkipMax.reason === 'attempts-exhausted', 'attempts 到上限 → 不重试');
  // 叫醒过但还没提：冷却内不重复。
  const wokenDoc = { ...emptyIn('c'), day: '2026-12-11', at: new Date(ten - 10 * 60_000).toISOString(), attempts: 1 };
  const planRecent = planIntentWake({ doc: wokenDoc, config: P(), now: ten });
  ok(planRecent.due === false && planRecent.reason === 'recently-woken', '叫醒过还没提 → 冷却内不重复');
  // 一天上限：今天 history 里已有一件（终态）→ 不再提。
  const dailyDoc = { ...emptyIn('c'), history: [{ day: '2026-12-11', text: '今天已有一件', status: 'accepted', at: new Date(ten - 3 * 60 * 60_000).toISOString() }] };
  const planDaily = planIntentWake({ doc: dailyDoc, config: P(), now: ten });
  ok(planDaily.due === false && planDaily.reason === 'daily-max', '一天最多 maxPerDay 件');

  // ── 4) 状态迁移 ─────────────────────────────────────────────────────────
  const proposeOff = proposeIntent(emptyIn('c'), { text: '  ', config: P(), now: ten });
  ok(proposeOff.ok === false && proposeOff.code === 'INTENT_EMPTY', '空正文 → INTENT_EMPTY');
  const proposeLong = proposeIntent(emptyIn('c'), { text: '字'.repeat(81), config: P(), now: ten });
  ok(proposeLong.ok === false && proposeLong.code === 'INTENT_TEXT_LONG', '超过 80 字 → INTENT_TEXT_LONG');
  const proposeOk = proposeIntent({ ...emptyIn('c'), day: '2026-12-10', text: '昨天', status: 'done' }, { text: '想给主人写一张便签', config: P(), now: ten });
  ok(proposeOk.ok === true && proposeOk.doc.status === 'proposed', 'propose 成功');
  eq(proposeOk.doc.attempts, 1, 'propose attempts+1');
  eq(proposeOk.doc.day, '2026-12-11', 'propose 写当天日期');
  eq(proposeOk.doc.announcedAt, 0, 'propose 重置 announcedAt');
  eq(proposeOk.doc.history.at(-1)?.text, '昨天', 'propose 换日把昨天归档');
  const proposeAgain = proposeIntent(proposeOk.doc, { text: '再提一件', config: P(), now: ten });
  ok(proposeAgain.ok === false && proposeAgain.code === 'INTENT_ALREADY', '当天已提 → INTENT_ALREADY');
  const acceptBad = acceptIntent(emptyIn('c'), { now: ten });
  ok(acceptBad.ok === false && acceptBad.code === 'INTENT_STATE', '空文档不能 accept → INTENT_STATE');
  const accepted = acceptIntent(proposeOk.doc, { now: ten + 1000 });
  ok(accepted.ok === true && accepted.doc.status === 'accepted' && accepted.doc.acceptedAt > 0, 'accepted 状态 + acceptedAt');
  const done = doneIntent(accepted.doc, { now: ten + 2000 });
  ok(done.ok === true && done.doc.status === 'done', 'accepted → done');
  const doneAgain = doneIntent(done.doc, { now: ten + 3000 });
  ok(doneAgain.ok === false && doneAgain.code === 'INTENT_STATE', 'done 不能再 done（非法迁移）');
  const declined = declineIntent(proposeOk.doc, { now: ten + 1000 });
  ok(declined.ok === true && declined.doc.status === 'declined', 'proposed → declined');
  const doneFromProposed = doneIntent(proposeOk.doc, { now: ten + 1000 });
  ok(doneFromProposed.ok === true, '主人点头后直接做完也能记 done');
  eq(doneFromProposed.doc.attempts, 1, '状态迁移不改 attempts');

  // ── 5) 提示词块 ─────────────────────────────────────────────────────────
  const block = intentPromptBlock({ doc: proposeOk.doc, config: P() });
  ok(block.length <= 300, '提示词块 ≤300 字', String(block.length));
  ok(block.includes('【自主意图】'), '提示词块有【自主意图】标题');
  ok(block.includes('home_subsystem(action="intent", intentAction="propose"'), '带正确的工具调用示例');
  ok(block.includes('只写提议') && block.includes('不直接做'), '写清只提议不直接做');
  ok(block.includes('home_inner_state'), '附内心指针');
  ok(!/[A-Za-z]:[\\/]/.test(block), '不含盘符绝对路径');
  ok(!block.includes('data/') && !block.includes('token'), '不含数据路径/令牌字样');
  const block2 = intentPromptBlock({ config: P({ textMaxChars: 200 }) });
  ok(block2.length <= 300 && block2.includes('≤200字'), '字数上限跟着配置走且仍 ≤300');

  // ── 6) 状态摘要 ─────────────────────────────────────────────────────────
  const sumOff = intentStatusSummary(emptyIn('c'), DEFAULT_INTENT_CONFIG, ten);
  eq(sumOff.enabled, false, '摘要默认 enabled=false');
  eq(sumOff.statusLabel, '还没提', '摘要空状态说法');
  const sumOn = intentStatusSummary(proposeOk.doc, P(), ten);
  eq(sumOn.enabled, true, '摘要开');
  eq(sumOn.text, '想给主人写一张便签', '摘要带正文');
  eq(sumOn.statusLabel, '等你点头', '摘要 proposed 说法');
  eq(sumOn.announced, false, '摘要 announced=false');
  const sumOld = intentStatusSummary({ ...proposeOk.doc, day: '2026-12-10' }, P(), ten);
  eq(sumOld.status, '', '摘要跨日不显示昨天状态');

  // ── 7) 存储：锁内读写 + 备份 + 坏 JSON 不删 ────────────────────────────
  const chDir = path.join(tmp, 'character');
  fs.mkdirSync(path.join(chDir, 'subsystems'), { recursive: true });
  eq(store.readIntent(chDir, { characterId: 'c' }).text, '', '文件不存在 → 空文档');
  ok(!fs.existsSync(store.intentPath(chDir)), '读不建文件（默认关不写盘）');
  const patched = store.patchIntent(chDir, 'c', (doc) => proposeIntent(doc, { text: '想给主人做一张便签', config: P(), now: ten }).doc);
  eq(patched.status, 'proposed', 'patchIntent 写入 proposed');
  ok(fs.existsSync(store.intentPath(chDir)), '写入后文件存在');
  eq(JSON.parse(fs.readFileSync(store.intentPath(chDir), 'utf8')).text, '想给主人做一张便签', '落盘正文正确');
  store.patchIntent(chDir, 'c', (doc) => acceptIntent(doc, { now: ten + 1000 }).doc);
  ok(fs.existsSync(`${store.intentPath(chDir)}.bak`), '第二次写前留了备份');
  // 坏 JSON：读回空文档，但文件不能被删。
  fs.writeFileSync(store.intentPath(chDir), '{坏掉的 JSON', 'utf8');
  eq(store.readIntent(chDir, { characterId: 'c' }).text, '', '坏 JSON → 空文档');
  ok(fs.existsSync(store.intentPath(chDir)), '坏 JSON 不整份删');
  // 写回一份好文档，验证换日归档 + 备份继续工作。
  fs.writeFileSync(store.intentPath(chDir), JSON.stringify(proposeOk.doc), 'utf8');
  // patchIntent 的 history 裁剪也要按"换日后的那一天"算，否则真实日期一过 7 天就会把夹具里的 12-11 裁掉（日期敏感基线问题）。
const rerolled = store.patchIntent(chDir, 'c', (doc) => rollIntentDay(doc, local(2026, 12, 12, 9)), { now: local(2026, 12, 12, 9) });
  eq(rerolled.text, '', '换日后正文清空');
  eq(rerolled.history.at(-1)?.text, '想给主人写一张便签', '换日后历史里有上一件');
  // 默认关的 store 读取不创建目录。
  const freshDir = path.join(tmp, 'no-such-character');
  eq(store.readIntent(freshDir, { characterId: 'n' }).text, '', '不存在的角色目录 → 空文档');
  ok(!fs.existsSync(path.join(freshDir, 'subsystems')), '默认关读不建目录');
  // ── 8) 接线：总控（maybeIntent/maybeAnnounceIntent/finalizeIntentTurn）──────────
  const character = { id: 'char-in', name: '测试角色', dir: path.join(tmp, 'characters', 'char-in') };
  fs.mkdirSync(character.dir, { recursive: true });
  const mainToken = issuePrincipalToken(character.dir, 'main');
  const supCfg = {
    ownerQQ: '10001',
    subsystems: { main: { enabled: true, mode: 'always', intent: { enabled: false } } },
    kernel: { residentMain: true },
    dsh: { provider: 'deepseek-official', model: 'deepseek-flash' },
  };
  const routes = createSubsystemRoutes({
    readBody: async (req) => JSON.stringify(req.body ?? {}),
    readCurrentCharacter: () => ({ id: character.id, name: character.name }),
    currentCharacterDir: () => character.dir,
    principalFor: (key, token) => principalForKey(key, token, { characterDir: character.dir }),
    getCfg: () => supCfg,
  });
  const prompts = [];
  const phone = [];
  const known = new Set();
  const blockState = { blocked: false };
  const ctx = {
    get(name) {
      if (name === 'workspaceController') {
        return { create: async () => ({ workspaceId: 'ws-in' }), rename: async () => ({}), archiveSession: async () => ({}) };
      }
      if (name === 'sessionController') {
        return {
          inspect: async (id) => { if (!known.has(id)) throw new Error('unknown'); return { ok: true }; },
          create: async ({ sessionId }) => { known.add(sessionId); return {}; },
          rename: async () => ({}),
          selectModel: async () => ({ ok: true, selected: { provider: 'p', model: 'm' } }),
          prompt: async (request) => { prompts.push(request); return { ok: true }; },
          cancel: async () => ({}),
        };
      }
      return null;
    },
  };
  const sup = createSubsystemSupervisor({
    ctx,
    dshHome: tmp,
    workRoot: tmp,
    readQqConfig: () => ({ config: supCfg }),
    readCurrentCharacter: () => character,
    characterPaths: () => ({ dir: character.dir }),
    pluginLog: () => {},
    bridgeStatus: async () => ({ running: true }),
    startBridge: null,
    getSchedulerStatus: () => ({ running: false }),
    tokenBudget: {
      snapshot: () => ({ usage: null, limits: null, peak: null }),
      block: async () => (blockState.blocked ? { blocked: true, message: '测试额度闸' } : { blocked: false }),
    },
    innerStateService: {
      snapshot: () => ({ state: { plans: { short: [], medium: [], long: [] }, thoughts: { pinned: [], stream: [] } } }),
      appendHandoffThought: () => ({ ok: true }),
    },
    notifyPhone: (record) => phone.push(record),
  });
  const responses = [];
  const sendJson = (body, status = 200) => responses.push({ body, status });
  const last = () => responses[responses.length - 1];
  const post = (token, body) => routes.subsystem({
    method: 'POST', headers: { 'x-agent-token': token }, body,
  }, {}, { searchParams: new URLSearchParams(body.key ? { key: body.key } : {}) }, sendJson);
  const promptText = (item) => {
    const content = item?.content;
    if (Array.isArray(content)) return String(content[0]?.text ?? '');
    return String(content ?? '');
  };
  const auditText = () => {
    try { return fs.readFileSync(path.join(character.dir, 'subsystems', 'audit.jsonl'), 'utf8'); } catch { return ''; }
  };
  const intentFile = () => {
    try { return JSON.parse(fs.readFileSync(store.intentPath(character.dir), 'utf8')); } catch { return null; }
  };

  try {
    await sup.reconcile();
    ok(Boolean(sup.status().main.sessionId), '假主循环已启动');
    await sup.deliverPendingWake({ force: true });
    for (let i = 0; i < 20 && prompts.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    prompts.length = 0;
    // 默认关：不读/不写/不投/不播。
    phone.length = 0;
    const offRun = await sup.maybeIntent();
    ok(offRun.skipped === 'disabled', '默认关 → maybeIntent 直接返回', JSON.stringify(offRun));
    eq(prompts.length, 0, '默认关不投 prompt');
    ok(!fs.existsSync(store.intentPath(character.dir)), '默认关不建 intent.json');
    const offAnnounce = await sup.maybeAnnounceIntent();
    ok(offAnnounce.skipped === 'disabled', '默认关不播报');
    eq(phone.length, 0, '默认关不推手机');
    eq(sup.status().main.intent?.enabled, false, 'status 默认 intent.enabled=false');

    // 打开：到点用 intent 理由唤醒，提示词带自主意图块，硬闸标记生效。
    supCfg.subsystems.main.intent = {
      enabled: true, triggerHour: 0, retryUntilHour: 23, maxPerDay: 1, textMaxChars: 80,
      minIdleMinutes: 30, retryCooldownMs: 30 * 60_000, maxAttempts: 2,
    };
    // 睡着 → 不叫醒（只记 skip，不投 prompt）。
patchSubsystemState(character.dir, character.id, (state) => {
state.mainEnergyMode = 'sleep';
state.mainEnergySince = Date.now();
return state;
});
// P74-R7：睡眠门控只看 life.json（旧 mainEnergyMode 不再作门控）。
fs.writeFileSync(path.join(character.dir, 'subsystems', 'life.json'), JSON.stringify({ version: 1, state: 'sleeping', since: Date.now(), sleepStartedAt: Date.now(), alarms: [] }));
prompts.length = 0;
    const sleepRun = await sup.maybeIntent();
    ok(sleepRun.skipped === 'sleep-defer', '睡着 → 意图唤醒 defer', JSON.stringify(sleepRun));
    eq(prompts.length, 0, '睡着不投 prompt');
patchSubsystemState(character.dir, character.id, (state) => {
state.mainEnergyMode = 'awake';
state.mainEnergySince = Date.now();
return state;
});
fs.writeFileSync(path.join(character.dir, 'subsystems', 'life.json'), JSON.stringify({ version: 1, state: 'awake', since: Date.now(), alarms: [] }));
    // 主人刚说过话（闲置 5 分钟 < 30 分钟）→ 先不打扰。
    sup.mainAlias().lastOwnerAt = Date.now() - 5 * 60_000;
    const soonRun = await sup.maybeIntent();
    ok(soonRun.skipped === 'too-soon', '主人刚说话 → 意图不打扰', JSON.stringify(soonRun));
    eq(prompts.length, 0, 'too-soon 不投 prompt');
    sup.mainAlias().lastOwnerAt = 0;
    // 额度闸 → 不叫醒。
    blockState.blocked = true;
    const gateRun = await sup.maybeIntent();
    ok(gateRun.skipped === 'budget-blocked', '额度闸 → 意图不唤醒', JSON.stringify(gateRun));
    blockState.blocked = false;
    eq(prompts.length, 0, '闸内不投 prompt');
    prompts.length = 0;
    const wakeRun = await sup.maybeIntent();
    ok(wakeRun.woke === true, '打开后到点 → 意图唤醒', JSON.stringify(wakeRun));
    eq(prompts.length, 1, '投了一条意图 prompt');
    const text = promptText(prompts[0]);
    ok(text.includes('【自主意图】') && text.includes('home_subsystem(action="intent"'), '提示词带自主意图块', JSON.stringify(text.slice(0, 260)));
    const sessionId = sup.status().main.sessionId;
    ok(activeGate.intentActiveFor(sessionId) === true, '意图回合标记已写（守卫生效）');
    ok(auditText().includes('"action":"intent-wake"'), '审计 intent-wake');
    // 已叫醒、回合还没结束：同一拍再调不重复叫。
    prompts.length = 0;
    const again = await sup.maybeIntent();
    ok(['turn-active', 'recently-woken', 'delivering'].includes(again.skipped), '同一回合不重复叫醒', JSON.stringify(again));
    eq(prompts.length, 0, '没有重复 prompt');

    // 回合里提一件（桥接 route 写文档），attempts 继续加。
    sup.observeSessionEvent({ id: sessionId }, { type: 'turn/start' });
    await post(mainToken, {
      key: 'subsystem:main', action: 'intent', intentAction: 'propose', text: '想给主人写一张便签',
    });
    ok(last().status === 200 && last().body.ok === true, 'intent propose 成功', JSON.stringify(last().body));
    eq(intentFile().status, 'proposed', '文档写入 proposed');
    eq(intentFile().text, '想给主人写一张便签', '文档写入正文');
    // 当天再提一件 → INTENT_ALREADY。
    await post(mainToken, { key: 'subsystem:main', action: 'intent', intentAction: 'propose', text: '再提一件' });
    ok(last().status === 409 && last().body.code === 'INTENT_ALREADY', '当天已提 → INTENT_ALREADY', JSON.stringify(last().body));
    // 超 80 字 → INTENT_TEXT_LONG。
    await post(mainToken, { key: 'subsystem:main', action: 'intent', intentAction: 'propose', text: '字'.repeat(81) });
    ok(last().status === 400 && last().body.code === 'INTENT_TEXT_LONG', '超 80 字 → INTENT_TEXT_LONG');

    // 提案后只播一次：控制台记录 + 手机；announcedAt 幂等。
    phone.length = 0;
    const announced = await sup.maybeAnnounceIntent();
    ok(announced.announced === true, '提案后播报一次', JSON.stringify(announced));
    eq(phone.length, 1, '手机只收到一条');
    ok(String(phone[0]?.text || '').includes('今天想做：想给主人写一张便签（等你点头）'), '手机正文是「今天想做：…（等你点头）」', String(phone[0]?.text));
    ok(Number(intentFile().announcedAt) > 0, 'announcedAt 已写（幂等）');
    ok(auditText().includes('"action":"intent-announce"'), '审计 intent-announce');
    const announced2 = await sup.maybeAnnounceIntent();
    ok(announced2.skipped === 'nothing', '第二次不重复播报', JSON.stringify(announced2));
    eq(phone.length, 1, '手机仍只有一条');

    // 回合正常收尾：清标记，提案保持 proposed。
    sup.observeSessionEvent({ id: sessionId }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
    eq(activeGate.intentActiveFor(sessionId), false, 'turn/end 清意图标记');
    eq(intentFile().status, 'proposed', '正常收尾不改提案状态');
    prompts.length = 0;
    const already = await sup.maybeIntent();
    ok(already.skipped === 'already', '当天已提 → 不再唤醒', JSON.stringify(already));
    eq(prompts.length, 0, '已提不重复叫醒');

    // 接受 → 做完。
    await post(mainToken, { key: 'subsystem:main', action: 'intent', intentAction: 'accept' });
    ok(last().status === 200 && last().body.intent?.status === 'accepted', 'accept 迁移', JSON.stringify(last().body));
    await post(mainToken, { key: 'subsystem:main', action: 'intent', intentAction: 'done' });
    ok(last().status === 200 && last().body.intent?.status === 'done', 'done 迁移', JSON.stringify(last().body));
    await post(mainToken, { key: 'subsystem:main', action: 'intent', intentAction: 'decline' });
    ok(last().status === 400 && last().body.code === 'INTENT_STATE', 'done 后 decline 非法迁移 → INTENT_STATE', JSON.stringify(last().body));
    await post(mainToken, { key: 'subsystem:main', action: 'intent', intentAction: 'today' });
    ok(last().body.intent?.status === 'done' && last().body.intent?.statusLabel === '做完了', 'today 只读摘要');
    // 关掉后 propose 被拒。
    supCfg.subsystems.main.intent = { ...supCfg.subsystems.main.intent, enabled: false };
    await post(mainToken, { key: 'subsystem:main', action: 'intent', intentAction: 'propose', text: '想试试' });
    ok(last().status === 403 && last().body.code === 'INTENT_DISABLED', '关了 propose → INTENT_DISABLED', JSON.stringify(last().body));

    // 常驻 wait 里到点：意图块写控制台收件箱 + poke（wakeMain 在 wait 只会 poke，不投提示词）。
    supCfg.subsystems.main.intent = { ...supCfg.subsystems.main.intent, enabled: true };
    store.patchIntent(character.dir, character.id, () => emptyIntentDoc(character.id));
    patchSubsystemState(character.dir, character.id, (state) => {
      state.mainWaitingSince = Date.now();
      state.mainWakeAt = 0;
      return state;
    });
    prompts.length = 0;
    const waitRun = await sup.maybeIntent();
    ok(waitRun.woke === true && waitRun.mode === 'wait-inbox', 'wait 中到点 → 收件箱投递', JSON.stringify(waitRun));
    eq(prompts.length, 0, 'wait 分支不投 prompt');
    ok(Number(readSubsystemState(character.dir, character.id).mainWakeAt) > 0, 'wait 分支 poke mainWakeAt');
    const inboxText = (() => {
      try { return fs.readFileSync(path.join(character.dir, 'subsystems', 'console-inbox.json'), 'utf8'); } catch { return ''; }
    })();
    ok(inboxText.includes('【自主意图】'), '收件箱里有自主意图块');
    // 回 wait = 意图小节结束，标记清掉。
    await post(mainToken, { key: 'subsystem:main', action: 'wait', timeoutMs: 5000 });
    ok(last().status === 200, 'wait 正常返回');
    eq(activeGate.intentActiveFor(sessionId), false, 'wait 后清意图标记');
    patchSubsystemState(character.dir, character.id, (state) => {
      state.mainWaitingSince = 0;
      return state;
    });

    // ── 9) 硬闸：intent 回合只放行 wait/intent/home_inner_state(read) ─────────
    const P2 = 'mcp__genzai__';
    const allow = (name, args) => {
      const d = toolScope.intentToolDecision({ name, args });
      return d && d.ok === true;
    };
    ok(allow(`${P2}home_subsystem`, { action: 'intent', intentAction: 'propose' }), '纯判断放行 propose');
    ok(allow(`${P2}home_subsystem`, { action: 'intent', intentAction: 'today' }), '纯判断放行 today');
    ok(allow(`${P2}home_subsystem`, { action: 'wait' }), '纯判断放行 wait');
    ok(allow(`${P2}home_inner_state`, { action: 'read' }), '纯判断放行 home_inner_state(read)');
    ok(allow(`${P2}home_inner_state`, {}), 'home_inner_state 不传 action 默认 read');
    const deny = (name, args) => {
      const d = toolScope.intentToolDecision({ name, args });
      return d && d.ok === false && d.code === 'INTENT_TURN_TOOL_DENIED' && typeof d.error === 'string';
    };
    ok(deny(`${P2}home_subsystem`, { action: 'start', target: 'paint' }), '拒 home_subsystem(start)');
    ok(deny(`${P2}home_subsystem`, { action: 'intent', intentAction: 'config' }), '拒 intentAction=config');
    // P63-R5-fix1：意图回合没有主人在场，模型不能自己接受/拒绝/完成（绕过「等主人点头」）。
    ok(deny(`${P2}home_subsystem`, { action: 'intent', intentAction: 'accept' }), '意图回合拒自行 accept');
    ok(deny(`${P2}home_subsystem`, { action: 'intent', intentAction: 'decline' }), '意图回合拒自行 decline');
    ok(deny(`${P2}home_subsystem`, { action: 'intent', intentAction: 'done' }), '意图回合拒自行 done');
    ok(deny(`${P2}home_inner_state`, { action: 'update' }), '拒改内心');
    ok(deny(`${P2}home_command`, { action: 'create', command: { target: 'paint' } }), '拒画画命令');
    ok(deny(`${P2}home_mobile_send`), '拒发手机');
    ok(deny(`${P2}qq_send_message`), '拒 QQ');
    ok(deny(`${P2}bili_cli`), '拒 B站');
    ok(deny('office_open'), '拒 Office');
    ok(deny('write'), '拒写文件');
    ok(deny('pwsh'), '拒命令');
    // 宿主 guard：标记命中时用 intent 口径；标记会话之外仍走 profile 口径。
    if (process.env.GENZAI_TOOL_SURFACE) delete process.env.GENZAI_TOOL_SURFACE;
    const makeCtx = () => {
      const deniedNames = new Set();
      const gctx = {
        tools: {
          restrict({ deny: names = [] } = {}) { for (const name of names) deniedNames.add(name); },
          view() { return { restrictableNames: new Set([...deniedNames, 'office_open', `${P2}home_subsystem`]) }; },
          guard(fn) { gctx._guard = fn; },
        },
        on() { return () => {}; },
      };
      return gctx;
    };
    const guardCtx = makeCtx();
    const silence = (fn) => { const original = console.error; console.error = () => {}; try { return fn(); } finally { console.error = original; } };
    silence(() => applyGuard(guardCtx, { profile: 'main' }));
    activeGate.markIntentActive({ sessionId: 'sess-intent', characterId: character.id, now: Date.now() });
    const guardIntent = (name, args) => guardCtx._guard({ name, arguments: args, agent: { session: { id: 'sess-intent' } } });
    ok(String(guardIntent(`${P2}home_mobile_send`) || '').includes('INTENT_TURN_TOOL_DENIED'), '宿主 guard 拒 home_mobile_send');
    ok(String(guardIntent('office_open') || '').includes('INTENT_TURN_TOOL_DENIED'), '宿主 guard 拒 office_open');
    ok(String(guardIntent(`${P2}home_command`, { action: 'create', command: { target: 'paint' } }) || '').includes('INTENT_TURN_TOOL_DENIED'), '宿主 guard 拒画画命令');
    eq(guardIntent(`${P2}home_subsystem`, { action: 'intent', intentAction: 'propose' }), undefined, '宿主 guard 放行 intent propose');
    eq(guardIntent(`${P2}home_subsystem`, { action: 'intent', intentAction: 'today' }), undefined, '宿主 guard 放行 intent today');
    ok(String(guardIntent(`${P2}home_subsystem`, { action: 'intent', intentAction: 'accept' }) || '').includes('INTENT_TURN_TOOL_DENIED'),
      '宿主 guard 拒意图回合自行 accept');
    ok(String(guardIntent(`${P2}home_subsystem`, { action: 'intent', intentAction: 'decline' }) || '').includes('INTENT_TURN_TOOL_DENIED'),
      '宿主 guard 拒意图回合自行 decline');
    ok(String(guardIntent(`${P2}home_subsystem`, { action: 'intent', intentAction: 'done' }) || '').includes('INTENT_TURN_TOOL_DENIED'),
      '宿主 guard 拒意图回合自行 done');
    eq(guardIntent(`${P2}home_subsystem`, { action: 'wait' }), undefined, '宿主 guard 放行 wait');
    eq(guardIntent(`${P2}home_inner_state`, { action: 'read' }), undefined, '宿主 guard 放行 home_inner_state(read)');
    // 别的会话不受影响（标记会话之外走 profile 口径）。
    const otherDeny = guardCtx._guard({ name: 'office_open', agent: { session: { id: 'sess-other' } } });
    ok(typeof otherDeny === 'string' && !String(otherDeny).includes('INTENT_TURN_TOOL_DENIED'), '别的会话不吃意图白名单');
    // 清理标记后恢复 profile 口径；正常回合（无标记）仍可记录主人点头后的 accept。
    activeGate.clearIntentActive({ sessionId: 'sess-intent' });
    eq(guardCtx._guard({
      name: `${P2}home_subsystem`, arguments: { action: 'intent', intentAction: 'accept' },
      agent: { session: { id: 'sess-intent' } },
    }), undefined, '普通回合（无标记）仍放行 accept');
    activeGate.markIntentActive({ sessionId: 'sess-expired', now: Date.now() - 11 * 60_000 });
    eq(activeGate.intentActiveFor('sess-expired'), false, 'TTL 10 分钟到期即失效（不锁死主循环）');
    activeGate.clearIntentActive({ sessionId: 'sess-expired' });
    ok(!String(guardCtx._guard({ name: 'office_open', agent: { session: { id: 'sess-intent' } } }) || '').includes('INTENT_TURN_TOOL_DENIED'), '标记清掉后恢复普通 profile');

    // ── 10) 非常驻 tick 提示词也带意图块（旁路追加，不新增 registry 段）──
    const tickPrompt = buildMainTickPrompt({
      reason: 'intent', intentBlock: '【自主意图】测试块', characterDir: '', config: {}, maxChars: 2000,
    });
    ok(tickPrompt.includes('【自主意图】测试块'), 'buildMainTickPrompt 带 intentBlock');
  } finally {
    try { activeGate.clearIntentActive({}); } catch {}
  }
} finally {
  try {
    if (tmp.startsWith(os.tmpdir()) && path.basename(tmp).startsWith('genzai-intent-')) {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  } catch {}
}

console.log(`\n${checks} 项断言通过`);
