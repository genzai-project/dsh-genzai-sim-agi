#!/usr/bin/env node
// @domain work
// @fast
/**
 * P76-S9 R27：能力卡生成器 + 主循环提示注入 + 静态场景路由指引（全离线，临时数据根/假适配器，零真实调用）。
 * 覆盖：
 *  - formatCapabilityCards 纯函数：8 能力齐全、何时用、可用/未配置/付费未启用/付费未生效/付费已启用单位、未注册声明来源、
 *    只来自真实状态（不写死可用）、不泄漏 reasons/hint/budgetHint/适配器 id/密钥引用/路径/价格数字、长度上限与顺序稳定；
 *  - 能力服务 list 返回同源同文本 card / declared / enabled / unit / paidReady；capabilityCard() 与 list.card 相同；
 *  - 主循环提示词：每日首次完整手册 / 同日再启动精简开场 / 换日首次 / 恢复，带动态能力卡；普通 tick/resume 不常驻能力卡；
 *    长度预算（现有无卡首轮 ≤3600 保持，带卡首轮 ≤ 3600+1200）。
 *  - 静态引导：main-tools/main-checklist/persona 源+patch/MCP 工具描述包含场景路由、技巧先查再读按需保存、不写死供应商/模型/价格。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0; let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) passed += 1;
  else { failures += 1; console.error(`✗ ${label}${extra ? ` ${String(extra).slice(0, 200)}` : ''}`); }
}
function rmTemp(dir) { try { if (dir && path.basename(dir).startsWith('genzai-')) fs.rmSync(dir, { recursive: true, force: true }); } catch {} }

const { formatCapabilityCards, CAPABILITY_CARD_WHEN, CAPABILITY_CARD_DEFAULT_MAX_CHARS, CAPABILITY_CARD_HARD_MAX_CHARS } = await import('../src/capabilities/cards.js');
const { MODEL_CAPABILITIES, CAPABILITY_LABELS } = await import('../src/capabilities/constants.js');
const { buildMainBootstrapPrompt, buildMainTickPrompt, buildMainResumePrompt } = await import('../plugins/dsh-genzai-sim-agi/lib/subsystems/main-runtime.js');
const { findSegmentDef } = await import('../src/prompt-modules.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-s9-cards-'));
try {
  console.log('## 1. 纯函数：真实状态 → 能力卡');
  ok(MODEL_CAPABILITIES.length === 8 && Object.keys(CAPABILITY_CARD_WHEN).length === 8, '8 个能力都有“何时用”');
  ok(CAPABILITY_CARD_DEFAULT_MAX_CHARS === 1200 && CAPABILITY_CARD_HARD_MAX_CHARS === 1600, '默认上限 1200 / 硬上限 1600');

  const empty = formatCapabilityCards({ capabilities: [], paid: { capsSet: false }, declared: [] });
  ok(empty.length <= CAPABILITY_CARD_DEFAULT_MAX_CHARS, `空快照能力卡 ≤1200（实际 ${empty.length}）`);
  ok(empty.startsWith('【能力概况】') && empty.includes('home_capability(action="run"'), '有标题与统一调用方式');
  for (const id of MODEL_CAPABILITIES) ok(empty.includes(` ${id}：未配置`), `空快照里 ${id} 如实“未配置”`);
  ok(!/- .*：可用/.test(empty), '空快照没有任何能力被写成可用');

  const mkAdapter = (o = {}) => ({
    id: o.id || 'local.fake.adapter', displayName: o.displayName || '假适配器', origin: o.origin || 'local', billable: o.billable === true,
    enabled: o.enabled !== false, unit: o.unit || 'request', cancel: o.cancel || 'local',
    health: { state: o.state || 'ready', reasons: o.reasons || [] }, models: ['fake-model'],
  });
  const snapshot = {
    capabilities: [
      // 故意乱序：生成器必须按固定 8 能力顺序输出
      { id: 'video', label: CAPABILITY_LABELS.video, adapters: [
        mkAdapter({ id: 'local.fake.paint', displayName: '本地画板（fixture）' }),
        mkAdapter({ id: 'dsh.fake.video', displayName: 'DSH 视频（fixture）', origin: 'dsh', billable: true, enabled: false, unit: 'second', cancel: 'none', health: { state: 'ready', reasons: [{ code: 'SECRET_REASON', hint: 'HINT_MUST_NOT_LEAK /home/secret/token' }] } }),
      ] },
      { id: 'speak', label: CAPABILITY_LABELS.speak, adapters: [
        mkAdapter({ id: 'local.fake.speak', displayName: '假本地说话' }),
        mkAdapter({ id: 'cloud.fake.tts', displayName: '假云端说话', origin: 'cloud', billable: true, enabled: true, unit: 'char' }),
      ] },
      { id: 'text', label: CAPABILITY_LABELS.text, adapters: [
        mkAdapter({ id: 'local.fake.text', displayName: '假本地文字', health: { state: 'ready', reasons: [{ code: 'X', hint: 'HINT_SHOULD_NOT_LEAK' }] } }),
      ] },
      { id: 'understand_video', label: CAPABILITY_LABELS.understand_video, adapters: [
        mkAdapter({ id: 'local.video.pipeline', displayName: '本地观影（fixture）' }),
      ] },
      { id: 'understand_audio', label: CAPABILITY_LABELS.understand_audio, adapters: [
        mkAdapter({ id: 'local.audiocpp.asr', displayName: '本地听写（fixture）' }),
      ] },
      { id: 'image', label: CAPABILITY_LABELS.image, adapters: [
        mkAdapter({ id: 'cloud.fake.image', displayName: '假云端生图', origin: 'cloud', billable: true, enabled: true, unit: 'image' }),
      ] },
      { id: 'sing', label: CAPABILITY_LABELS.sing, adapters: [] },
      { id: 'song', label: CAPABILITY_LABELS.song, adapters: [] },
    ],
    paid: { capsSet: false, enabledCount: 2, budgetHint: 'BUDGET_HINT_SHOULD_NOT_LEAK' },
    declared: [
      { id: 'dsh.imagegen.muzeai', capability: 'image', displayName: 'DSH 生图 · MuzeAI 中转（图像生成）', state: 'unconfigured', code: 'PRICE_UNKNOWN', billable: true, unit: 'image', origin: 'dsh', hint: 'HINT_DECLARED_MUST_NOT_LEAK', secrets: ['MUZEAI_SECRET_REF'] },
      { id: 'cloud.volcengine.seedance', capability: 'video', displayName: '火山方舟 · Seedance（云端备选）', state: 'unconfigured', code: 'NOT_CONFIGURED', billable: true, unit: 'second', origin: 'cloud', hint: 'HINT_DECLARED_MUST_NOT_LEAK' },
      { id: 'cloud.aliyun.dashscope', capability: 'understand_audio', displayName: '阿里云百炼 DashScope 语音转写（云·主）', state: 'unconfigured', code: 'PRICE_UNKNOWN', billable: true, unit: 'second', origin: 'cloud' },
      { id: 'dsh.fake.image', capability: 'image', displayName: '已注册来源不应重复列入', state: 'ready', code: '' },
    ],
  };
  const card = formatCapabilityCards(snapshot);
  ok(card.length <= CAPABILITY_CARD_DEFAULT_MAX_CHARS, `混合快照能力卡 ≤1200（实际 ${card.length}）`);
  const order = MODEL_CAPABILITIES.map((id) => card.indexOf(` ${id}：`));
  ok(order.every((pos) => pos > 0) && order.every((pos, i) => i === 0 || pos > order[i - 1]), '8 能力按固定顺序各出现一行');
  ok(card.includes('假本地文字') && card.includes('可用·本地免费') && card.includes('写字/总结/整理/起标题'), '文字：已注册且就绪的本地免费项 + 何时用');
  ok(/可用·本地免费：本地观影（fixture）；看懂已有视频的要点\/问答\/转写\/关键帧（不生成）/.test(card), '看懂视频：本地免费 + 只看懂不生成');
  ok(/听懂声音 understand_audio：[^\n]*本地听写（fixture）[^\n]*未注册来源：阿里云百炼[^\n]*价格未核实，不调用/.test(card), '听音：本地可用 + 未注册云听音来源如实标未核价不调用');
  ok(/说话\/配音 speak：[^\n]*付费未生效（已启用但三档额度未设：假云端说话）/.test(card), '说话：付费启用但三档额度未设 → 未生效（不写可用）');
  ok(/唱歌 sing：未配置（待主人设置\/批准）/.test(card) && /歌曲\/纯音乐 song：未配置（待主人设置\/批准）/.test(card), 'sing/song 无适配器 → 未配置，不冒充（不被 speak 替代）');
  ok(/生成\/编辑图片 image：[^\n]*付费未生效[^\n]*未注册来源：DSH 生图 · MuzeAI[^\n]*价格未核实，不调用/.test(card), '图片：付费未生效 + 未注册的 MuzeAI 生图如实标价格未核实、不调用');
  ok(/生成视频 video：[^\n]*可用·本地免费：本地画板（fixture）[^\n]*付费未启用（需主人设额度并启用：DSH 视频（fixture））[^\n]*未注册来源：火山方舟[^\n]*未配置，不调用/.test(card), '视频：本地免费 + 付费未启用（需主人设额度并启用）+ 未注册云备选未配置');
  ok(card.includes('本地优先') && card.includes('云端/付费只在主人明确派发且受三档额度时可用'), '页脚写明本地优先/云端需主人明确且受额度');
  const leakTokens = ['HINT_MUST_NOT_LEAK', 'HINT_SHOULD_NOT_LEAK', 'HINT_DECLARED_MUST_NOT_LEAK', 'BUDGET_HINT_SHOULD_NOT_LEAK', 'SECRET_REASON', '/home/secret', 'MUZEAI_SECRET_REF', 'cloud.fake.image', 'local.fake.text', 'fake-model', '200000', '0.2元', 'fixture://'];
  for (const token of leakTokens) ok(!card.includes(token), `能力卡不泄漏内部字段/来源：${token}`);
  ok(!card.includes('已注册来源不应重复列入'), 'declared 里 state=ready 的条目不写入未注册来源');
  ok(formatCapabilityCards({ ...snapshot, capabilities: [...snapshot.capabilities].reverse() }) === card, '输入顺序变化不影响输出（确定性）');

  const withCaps = formatCapabilityCards({ ...snapshot, paid: { capsSet: true, enabledCount: 2 } });
  ok(/说话\/配音 speak：[^\n]*付费已启用：假云端说话（按字符，仅主人派发且受三档额度）/.test(withCaps), '三档额度已设 + 已启用 → 付费已启用（只给单位，不给价格数字）');
  ok(/生成\/编辑图片 image：[^\n]*付费已启用：假云端生图（按张，仅主人派发且受三档额度）/.test(withCaps), '已启用的图片付费项显示按张 + 仅主人派发/受额度');
  ok(!/\d+(\.\d+)?\s*(元|微元|元\/|CNY)/.test(withCaps) && !/¥|￥/.test(withCaps), '能力卡不含具体价格/货币金额');
  ok(withCaps.length <= CAPABILITY_CARD_DEFAULT_MAX_CHARS, `全启用快照仍 ≤1200（实际 ${withCaps.length}）`);

  const unavailable = formatCapabilityCards({
    capabilities: [{ id: 'image', label: '图片', adapters: [mkAdapter({ displayName: '本地画板', billable: false, state: 'unavailable' }), mkAdapter({ displayName: '付费图', billable: true, enabled: false, state: 'unconfigured' })] }],
    paid: { capsSet: false }, declared: [],
  });
  ok(/图片 image：[^\n]*本地项暂不可用[^\n]*付费项未配置/.test(unavailable), '不可用/未配置状态如实（不把健康失败写成可用）');

  // 极端快照：长显示名 / 多适配器 / 多未注册来源 → 长度仍受控，且 8 能力行都还在
  const many = (n, prefix) => Array.from({ length: n }, (_, i) => mkAdapter({ id: `local.fake.${i}`, displayName: `${prefix}${'超长显示名'.repeat(20)}${i}`, billable: i % 2 === 0, enabled: i % 4 === 0, state: 'ready', unit: ['second', 'char', 'image', 'token'][i % 4], origin: i % 2 === 0 ? 'cloud' : 'local' }));
  const huge = formatCapabilityCards({
    capabilities: MODEL_CAPABILITIES.map((id) => ({ id, label: CAPABILITY_LABELS[id], adapters: [...many(6, '适配器'), ...many(4, '不可用').map((a) => ({ ...a, health: { state: 'unconfigured' } }))] })),
    paid: { capsSet: true, enabledCount: 10 },
    declared: MODEL_CAPABILITIES.flatMap((capability) => Array.from({ length: 6 }, (_, i) => ({ id: `x.${i}`, capability, displayName: `未注册来源${'很长的名字'.repeat(15)}${i}`, state: 'unconfigured', code: 'PRICE_UNKNOWN', billable: true }))),
  });
  ok(huge.length <= CAPABILITY_CARD_DEFAULT_MAX_CHARS, `极端快照仍 ≤1200（实际 ${huge.length}）`);
  ok(MODEL_CAPABILITIES.every((id) => huge.includes(` ${id}：`)), '极端快照截断后 8 个能力行仍在');
  ok(huge.split('\n').filter((line) => line.startsWith('- ')).length === 8, '极端快照仍是 8 个能力行');
  const custom = formatCapabilityCards(snapshot, { maxChars: 600 });
  ok(custom.length <= 600 && custom.includes('【能力概况】') && custom.includes('sing：'), `maxChars=600 生效（实际 ${custom.length}）`);
  ok(formatCapabilityCards(huge, { maxChars: 600 }).includes('…'), '预算很紧时按行截断并保留省略号');
  const clamped = formatCapabilityCards(huge, { maxChars: 99999 });
  ok(clamped.length <= CAPABILITY_CARD_HARD_MAX_CHARS, `maxChars 超硬上限被夹到 1600（实际 ${clamped.length}）`);
  ok(formatCapabilityCards(null).length <= CAPABILITY_CARD_DEFAULT_MAX_CHARS, 'null 快照不抛错（如实未配置）');

  console.log('## 2. 能力服务 list：同源 card / declared / enabled / unit / paidReady');
  const { createCapabilityService } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/service.js');
  const fx = await import('./fixtures/capabilities/fake-adapters.mjs');
  const dataHome = path.join(tmp, 'data');
  const declaredSources = () => [
    { id: 'dsh.imagegen.muzeai', capability: 'image', displayName: 'DSH 生图 · MuzeAI 中转（图像生成）', state: 'unconfigured', code: 'PRICE_UNKNOWN', billable: true, unit: 'image', origin: 'dsh', hint: 'HINT_DECLARED_MUST_NOT_LEAK' },
    { id: 'cloud.aliyun.dashscope', capability: 'understand_audio', displayName: '阿里云百炼 DashScope 语音转写（云·主）', state: 'unconfigured', code: 'PRICE_UNKNOWN', billable: true, unit: 'second', origin: 'cloud' },
    { id: 'not.a.model.capability', capability: 'software.foo', displayName: '应被过滤', state: 'unconfigured', code: '', billable: false },
  ];
  const adapters = [
    { manifest: fx.freeTextManifest(), hooks: fx.makeSpyHooks().hooks },
    { manifest: fx.freeSpeakManifest(), hooks: fx.makeSpyHooks().hooks },
    { manifest: fx.paidImageManifest(), hooks: fx.makeSpyHooks().hooks },
    { manifest: fx.paidVideoManifest(), hooks: fx.makeSpyHooks().hooks },
  ];
  const svc = createCapabilityService({
    dataHome, adapters, rejected: [], autoTick: false, pluginLog: () => {}, version: 'test-s9',
    credentialPresence: async () => true, resolveSecret: async () => 'fixture-placeholder',
    resolveOrigin: () => 'owner', guardContext: () => ({ profile: 'main' }), declaredSources,
  });
  await svc.ensureReady();
  const ctx = { scope: 'main', session: 's9-cards' };
  const list = await svc.invoke('list', { action: 'list', includeUnavailable: true }, ctx);
  ok(list.ok === true && typeof list.card === 'string' && list.card.startsWith('【能力概况】'), 'list 返回生成的能力卡 card');
  ok(list.card === await svc.capabilityCard(), 'service.capabilityCard() 与 list.card 同源同文本');
  ok(Array.isArray(list.declared) && list.declared.length === 2 && list.declared.every((d) => d.id && d.capability && d.displayName && d.state && d.code), 'list 返回脱敏 declared（只 2 条合法模型能力；过滤非法 capability）');
  ok(!JSON.stringify(list.declared).includes('HINT_DECLARED_MUST_NOT_LEAK') && !JSON.stringify(list.declared).includes('应被过滤'), 'declared 不带 hint、不含非法项');
  const lanes = Object.fromEntries(list.capabilities.map((c) => [c.id, c]));
  ok(lanes.text.adapters[0].enabled === true && lanes.text.adapters[0].unit === 'request' && lanes.text.paidReady === false, '免费适配器 enabled=true/unit=request/paidReady=false');
  const imgAd = lanes.image.adapters.find((a) => a.id === 'cloud.fake.image');
  ok(imgAd && imgAd.billable === true && imgAd.enabled === false && imgAd.unit === 'image' && lanes.image.paidReady === false, '付费未启用：enabled=false/unit=image/paidReady=false');
  ok(list.paid.capsSet === false && list.card.includes('付费未启用（需主人设额度并启用：假云端生图（fixture））'), '三档 0/未启用：能力卡写付费未启用（需主人设额度并启用）');
  ok(list.card.includes('sing：未配置') && list.card.includes('song：未配置'), '生产能力服务里 sing/song 无适配器 → 未配置');
  ok(list.card.includes('未注册来源：DSH 生图 · MuzeAI') && list.card.includes('价格未核实，不调用') && list.card.includes('阿里云百炼 DashScope'), '声明来源（MuzeAI/云听音）由真实 declared 生成，未核价不调用');
  ok(!list.card.includes('200000') && !list.card.includes('fixture://fake') && !list.card.includes(dataHome) && !list.card.includes('FAKE_IMAGE_API_KEY') && !list.card.includes('FAKE_VIDEO_API_KEY'), '能力卡不含价格数字/临时数据根/凭据引用');
  const filtered = await svc.invoke('list', { action: 'list', capability: 'text', includeUnavailable: true }, ctx);
  ok(filtered.capabilities.length === 1 && filtered.capabilities[0].id === 'text' && filtered.card === list.card, '按 capability 过滤 list 时 card 仍是完整 8 项同文本');

  // 主人设额度并启用 → 付费状态变化实时反映在能力卡
  const upd = await svc.updateBudget({ action: 'set', limits: { perTaskMicros: 1_000_000, dailyMicros: 5_000_000, monthlyMicros: 20_000_000 }, paidAdapters: { 'cloud.fake.image': { enabled: true }, 'dsh.fake.video': { enabled: true } } });
  ok(upd.ok === true, '测试夹具：主人开启三档额度并启用两个付费适配器', JSON.stringify(upd));
  const list2 = await svc.invoke('list', { action: 'list', includeUnavailable: true }, ctx);
  ok(list2.paid.capsSet === true && list2.capabilities.find((c) => c.id === 'image').paidReady === true && list2.capabilities.find((c) => c.id === 'video').paidReady === true, '启用+额度后 paidReady=true');
  ok(list2.card.includes('付费已启用：假云端生图（fixture）（按张，仅主人派发且受三档额度）') && list2.card.includes('付费已启用：假视频（fixture）（按秒，仅主人派发且受三档额度）'), '卡片实时写付费已启用 + 单位 + 仅主人派发/受额度');
  ok(list2.card !== list.card && list2.card.includes('已启用'), '状态变化后能力卡文本随注册表/额度状态变化');
  // 对外/非主人来源的 list：paidAllowedForYou=false，但卡片仍描述客观启用状态（是否可用由守卫/来源决定）
  const extSvc = createCapabilityService({
    dataHome: path.join(tmp, 'data-ext'), adapters, rejected: [], autoTick: false, pluginLog: () => {}, version: 'test-s9',
    credentialPresence: async () => true, resolveSecret: async () => 'fixture-placeholder',
    resolveOrigin: () => 'external', guardContext: () => ({ profile: 'main' }), declaredSources,
  });
  await extSvc.ensureReady();
  const extList = await extSvc.invoke('list', { action: 'list', includeUnavailable: true }, ctx);
  ok(extList.capabilities.find((c) => c.id === 'image').paidAllowedForYou === false && extList.capabilities.find((c) => c.id === 'image').paidReady === false, 'external 来源：paidAllowedForYou=false、未配置额度时 paidReady=false');
  extSvc.close(); svc.close();

  console.log('## 3. 主循环提示词：动态能力卡只在启动/换日手册出现，不常驻每次醒来');
  const charDir = path.join(tmp, 'char-main');
  fs.mkdirSync(path.join(charDir, 'subsystems'), { recursive: true });
  const cfg = { promptDaily: { enabled: true }, timezone: 'Asia/Shanghai' };
  const t0 = Date.parse('2026-12-20T01:00:00+08:00');
  const t2 = Date.parse('2026-12-20T02:00:00+08:00');
  const nextDay = Date.parse('2026-12-21T00:05:00+08:00');
  const base = { characterName: '甲', owner: '主人', characterId: 'char-main', characterDir: charDir, token: 'TOKEN_X', config: cfg, sessionId: 's-1' };
  const cardText = withCaps + '\n【能力概况】SENTINEL_CARD_TAIL';
  const full1 = buildMainBootstrapPrompt({ ...base, now: t0, daily: true, capabilityCard: cardText });
  ok(full1.includes('【能力概况】') && full1.includes('SENTINEL_CARD_TAIL') && full1.includes(CAPABILITY_CARD_WHEN.text), '首次完整手册带动态能力卡（含何时用）');
  ok(full1.includes('【必读清单】') && full1.includes('【主循环边界】') && full1.includes('【主循环】'), '完整手册原有结构仍在');
  ok(full1.length <= 3600 + CAPABILITY_CARD_DEFAULT_MAX_CHARS, `带卡首次完整手册 ≤3600+1200（实际 ${full1.length}）`);
  const concise1 = buildMainBootstrapPrompt({ ...base, now: t2, daily: true, capabilityCard: cardText });
  ok(concise1.includes('【能力概况】') && concise1.includes('SENTINEL_CARD_TAIL') && concise1.includes('【精简开场】'), '同日再启动的精简开场仍带当前能力概况');
  ok(!concise1.includes('【必读清单】') && concise1.length < full1.length - 300, `精简开场仍短于完整手册 300+（${concise1.length} < ${full1.length}）`);
  const tickSameDay = buildMainTickPrompt({ ...base, now: t2 + 60_000, reason: 'tick', detail: '定时', daily: true, capabilityCard: cardText });
  ok(!tickSameDay.includes('【能力概况】') && !tickSameDay.includes('SENTINEL_CARD_TAIL'), '同日普通 tick 不常驻能力卡（避免每次醒来塞全量）');
  const tickNextDay = buildMainTickPrompt({ ...base, now: nextDay, reason: 'tick', detail: '次日首次', daily: true, capabilityCard: cardText });
  ok(tickNextDay.includes('【能力概况】') && tickNextDay.includes('SENTINEL_CARD_TAIL') && tickNextDay.includes('【必读清单】'), '换日首次 tick 走完整手册时带能力卡');
  ok(tickNextDay.length <= 3700 + CAPABILITY_CARD_DEFAULT_MAX_CHARS + 700, `换日完整手册长度受控（实际 ${tickNextDay.length}）`);
  const resumeSameDay = buildMainResumePrompt({ ...base, now: nextDay + 3600_000, reason: 'resume', detail: '恢复', daily: true, capabilityCard: cardText });
  ok(!resumeSameDay.includes('【能力概况】') && resumeSameDay.includes('【主循环边界】'), '同日普通 resume 不常驻能力卡，硬边界仍在');
  const charDir2 = path.join(tmp, 'char-resume');
  fs.mkdirSync(path.join(charDir2, 'subsystems'), { recursive: true });
  const resumeNextDay = buildMainResumePrompt({ ...base, characterDir: charDir2, sessionId: 's-2', now: nextDay, reason: 'resume', detail: '次日恢复', daily: true, capabilityCard: cardText });
  ok(resumeNextDay.includes('【能力概况】') && resumeNextDay.includes('SENTINEL_CARD_TAIL'), '换日首次 resume 走完整手册时带能力卡');
  const noCard = buildMainBootstrapPrompt({ ...base, characterDir: path.join(tmp, 'none'), now: t0, daily: false });
  ok(!noCard.includes('【能力概况】') && noCard.includes('【必读清单】'), '不传 capabilityCard 时不注入（旧调用/旧测试兼容）');
  const legacyBudget = buildMainBootstrapPrompt({ characterName: '小鲸鱼', owner: '主人', token: 'T', config: { kernel: { spinePrompt: false } } });
  ok(legacyBudget.length <= 3600, `现有无卡首轮预算门禁保持 ≤3600（实际 ${legacyBudget.length}）`);
  const tinted = buildMainBootstrapPrompt({ ...base, characterDir: path.join(tmp, 'none2'), now: t0, daily: false, capabilityCard: 'x'.repeat(5000) });
  ok(tinted.includes('x'.repeat(1600)) && !tinted.includes('x'.repeat(1601)), '能力卡超长时按硬上限 1600 截断');

  console.log('## 4. 静态引导：场景路由 / 技巧先查再读 / 不写死供应商与价格');
  const toolsBody = String(findSegmentDef('main-tools')?.factoryBody ?? '');
  const checklistBody = String(findSegmentDef('main-checklist')?.factoryBody ?? '');
  for (const token of ['home_capability', 'text', 'understand_video', 'understand_audio', 'speak', 'sing', 'song', 'image', 'video', 'home_skill', 'video_cli', 'home_music', 'paint_music', 'home_local_text']) ok(toolsBody.includes(token), `main-tools 含 ${token}`);
  for (const phrase of ['只看懂不生成', '说话配音', '唱歌', '歌曲/纯音乐', '未配置就如实说', '不用 speak 冒充', '先认任务再选能力', '按 status 查', '先 home_skill(list/search) 查已有', '成功后按需 write', '不替代桌宠租约']) ok(toolsBody.includes(phrase), `main-tools 含路由/技巧指引：${phrase}`);
  ok(checklistBody.includes('按场景选能力') && checklistBody.includes('home_capability') && checklistBody.includes('先 list 看能力卡') && checklistBody.includes('不偷偷上云'), 'main-checklist 含场景选能力与不偷偷上云');
  const staticText = [toolsBody, checklistBody].join('\n');
  for (const vendor of ['MiniMax', 'MuzeAI', 'Qwen', 'VoxCPM', 'ComfyUI', 'H3', 'DeepSeek', 'ACE-Step', '火山', '阿里云', '元/秒', '元/张', '微元']) ok(!staticText.includes(vendor), `静态路由指引不写死供应商/模型/价格：${vendor}`);
  ok(!/\d+\s*(元|微元)/.test(staticText), '静态路由指引不写具体金额');

  const persona = fs.readFileSync(path.join(ROOT, 'dsh', 'agent-presets', 'genzai-main', 'agent.cordis.yml'), 'utf8');
  const patch = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'presets', 'genzai-main.patch.yml'), 'utf8');
  for (const [label, text] of [['persona 源', persona], ['生成 patch', patch]]) {
    for (const phrase of ['能力路由', 'home_capability（先 list 看当前能力概况）', 'understand_video（只看懂不生成）', 'sing、歌曲/纯音乐→song', '未配置/未启用/价格未知绝不调用', '不用别的能力冒充', '先 home_skill 查已有']) ok(text.includes(phrase), `${label} 含能力路由/不冒充/技巧：${phrase}`);
    for (const vendor of ['Qwen', 'VoxCPM', 'ComfyUI', 'ACE-Step']) ok(!text.includes(vendor), `${label} 能力路由句不写死供应商：${vendor}`);
  }
  const mcpSrc = fs.readFileSync(path.join(ROOT, 'src', 'mcp-snowluma-safe.js'), 'utf8');
  const descMatch = /registerTool\('home_capability',\s*\{\s*description:\s*'([^']+)'/.exec(mcpSrc);
  const desc = descMatch?.[1] ?? '';
  ok(desc.length >= 6 && desc.length <= 180, `home_capability 描述 ${desc.length} 字（6–180）`);
  for (const phrase of ['先 list 看能力卡', '文字 text', '看懂视频 understand_video', '听音 understand_audio', '说话 speak', '唱歌 sing', '歌曲 song', '出图 image', '出片 video', '本地优先', '付费不会自动发生']) ok(desc.includes(phrase), `home_capability 描述含场景：${phrase}`);
  for (const vendor of ['MiniMax', 'MuzeAI', 'Qwen', 'VoxCPM', 'ComfyUI', 'H3']) ok(!desc.includes(vendor), `工具描述不写死供应商：${vendor}`);

  const svcSrc = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'capabilities', 'service.js'), 'utf8');
  const indexSrc = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'index.js'), 'utf8');
  const ctxSrc = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'subsystems', 'supervisor', 'ctx.js'), 'utf8');
  const ctrlSrc = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'subsystems', 'supervisor', 'main-control.js'), 'utf8');
  ok(svcSrc.includes('capabilityCard,') && svcSrc.includes('declaredSources = null') && svcSrc.includes('formatCapabilityCards'), 'service：能力卡/声明来源接线存在');
  ok(indexSrc.includes('capabilityService,') && /createSubsystemSupervisor\(\{[\s\S]*?capabilityService,/.test(indexSrc) && indexSrc.includes('declaredSources: () =>'), 'index：能力服务传入 supervisor + declaredSources 来自真实声明');
  ok(ctxSrc.includes('capabilityService = null') && ctxSrc.includes('async function capabilityCardFor') && ctxSrc.includes('capabilityCardFor,'), 'ctx：capabilityCardFor 注入点存在');
  const loopSrc = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'subsystems', 'supervisor', 'main-loop.js'), 'utf8');
  ok(ctrlSrc.includes("await ctx.capabilityCardFor?.({ fresh: true })") && (ctrlSrc.match(/capabilityCard: await ctx\.capabilityCardFor\?\.\(\)/g) || []).length >= 3 && loopSrc.includes('capabilityCard: await ctx.capabilityCardFor?.()'), 'main-control/main-loop：启动/恢复/每日首次路径传能力卡');
} finally {
  rmTemp(tmp);
}

if (failures) {
  console.error(`\n❌ test-capability-cards 失败 ${failures} 项（通过 ${passed} 项）`);
  process.exit(1);
}
console.log(`\n✅ test-capability-cards 通过：${passed} 项断言`);
