#!/usr/bin/env node
// @domain work
// @fast
/**
 * P76-S6 R18/R19 DSH 视频桥接适配器（dsh.video.minimax）离线契约测试（零真实 DSH/零真实网络/零付费；ctx.tools.execute 为假实现）：
 *  - manifest：origin=dsh、kind=model、billable=true、unit=second/CNY、价目来自 DSH video-forge 价目缓存（H3 768P 0.56 / 2K 0.91；Max 480P 0.35 / 768P 0.56 元/秒）、cancel=none、secrets 只写 MINIMAX_API_KEY；
 *  - 健康只读：缺凭据/工具服务缺失/未注册 video_generate|video_status → unconfigured；只在都具备时 ready；健康检查绝不调用 tools.execute；
 *  - 付费闸：默认禁用/三档 0/未启用/非主人来源/睡眠/非 main/超限/价格未知 → 全部零 tools.execute 调用；自动路由绝不选付费（无本地候选时 NOT_CONFIGURED）；
 *  - 成功链路：估价（上界）→ 原子占额 → ctx.tools.execute(video_generate 蛇形入参) → 节流轮询 video_status → 成片复制进 <DATA_HOME>/capabilities/media 登记 MediaRef/统一作品索引 → 按 billing.output_seconds 实际结算（未回传用量则按预估保守 unverified）；
 *  - i2v/flf2v/s2v 素材映射（first_frame/last_frame/reference_images 绝对路径）；H3 不可取消：cancel 直接 CAPABILITY_NOT_CANCELABLE、绝不调 video_cancel、任务继续并照实结算；
 *  - 并发不超扣（两笔争最后余额只成功一笔、只发一次 video_generate）；超时保守结算 unverified；提交前失败可证未提交→释放；已可能提交的失败/取消→保守按预估结算；错误脱敏、不含密钥样式串。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0; let failures = 0;
function ok(cond, label, extra = '') { if (cond) passed += 1; else { failures += 1; console.error(`✗ ${label}${extra ? ` ${extra}` : ''}`); } }
function eq(a, b, label) { ok(a === b, label, `(got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`); }
function tempDir(tag) { const d = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-s6-dsh-${tag}-`)); if (!path.basename(d).startsWith('genzai-')) throw new Error('tmp'); return d; }
function rmTemp(d) { try { if (d && path.basename(d).startsWith('genzai-')) fs.rmSync(d, { recursive: true, force: true }); } catch {} }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tempDirs = [];
const CTX = { scope: 'main', session: 'sess-s6-dsh', origin: 'owner' };
const WAIT = 8000;
const DSH = 'dsh.video.minimax';
const FAKE_KEY_NEVER_USED = 'sk-UNIT-TEST-DSH-KEY-MUST-NEVER-APPEAR';

function fakePng(w = 64, h = 48) {
  const b = Buffer.alloc(40);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8); b.write('IHDR', 12, 'ascii'); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20);
  return b;
}
function fakeMp4(tag = 'dsh-video') { return Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom', 'ascii'), Buffer.from(tag, 'ascii'), Buffer.alloc(64, 3)]); }

/** 假 DSH ToolsService：只实现 execute({calls, signal}) 与 get(name)；模拟 video_generate / video_status 的 canonical 输出。 */
function makeFakeTools(outputDir) {
  const calls = { execute: 0, names: [], generateArgs: [], statusArgs: [] };
  const state = { tasks: [], seq: 0, pollsToComplete: 2, autoComplete: true, failNextGenerate: null, statusFails: 0, failingStatusTaskId: '', failTaskId: '', billingSeconds: 6, completeNoBilling: false, gate: null };
  const resultOk = (value) => ({ isError: false, value, content: [{ type: 'text', text: 'ok' }] });
  const resultErr = (message, code = 'TOOL_ERROR', name = 'ToolError') => ({ isError: true, content: [{ type: 'text', text: message }], error: { message, info: { name, code } } });
  function finishTask(task) {
    task.status = 'succeeded'; task.progress = 1;
    const dir = path.join(outputDir, 'untitled'); fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `v001-${task.task_id}.mp4`); fs.writeFileSync(file, fakeMp4(task.task_id));
    task.play_url = `dsh-video-forge/media/${task.task_id}/tok/v001.mp4`;
    task.location = `${file} (kept outside the workspace: it was not requested from a workspace conversation)`;
    task.billing = state.completeNoBilling ? { state: 'unknown', tokens: null, output_seconds: null, fields: {} } : { state: 'reported', tokens: null, output_seconds: state.billingSeconds, fields: { output_seconds: state.billingSeconds } };
    task._file = file;
  }
  async function execute(input) {
    calls.execute += 1;
    if (state.gate) await state.gate;
    const results = [];
    for (const call of input.calls) {
      calls.names.push(call.name);
      const args = call.arguments ? JSON.parse(call.arguments) : {};
      if (call.name === 'video_generate') {
        calls.generateArgs.push(args);
        if (state.failNextGenerate) {
          const f = state.failNextGenerate; state.failNextGenerate = null;
          if (f.createTaskFirst) { state.seq += 1; const t = { task_id: `v-20261220-${String(state.seq).padStart(4, '0')}`, provider: args.provider || 'minimax', model: args.model, status: 'unconfirmed', progress: null, submitted_at: new Date().toISOString(), play_url: null, location: null, error: 'the submission outcome is unknown: connection reset', moderation: null, billing: null }; state.tasks.unshift(t); }
          results.push({ callId: call.id, result: resultErr(f.message, f.code || 'ConfigError', f.name || 'ConfigError') });
          continue;
        }
        if (!args.prompt || typeof args.prompt !== 'string') { results.push({ callId: call.id, result: resultErr('invalid input: prompt must be a non-empty string', 'INVALID_TOOL_INPUT', 'ToolInputError') }); continue; }
        state.seq += 1;
        const task = { task_id: `v-20261220-${String(state.seq).padStart(4, '0')}`, provider: args.provider || 'minimax', model: args.model, status: 'queued', progress: 0, submitted_at: new Date().toISOString(), play_url: null, location: null, error: null, moderation: null, billing: null, _polls: 0, _args: args, _fail: state.failTaskId === `v-20261220-${String(state.seq).padStart(4, '0')}` };
        state.tasks.unshift(task);
        results.push({ callId: call.id, result: resultOk({ kind: 'job', task_id: task.task_id, provider: 'minimax', model: args.model, status: 'queued', progress: 0, job_id: 'job-1', artifact: null, message: 'submitted' }) });
      } else if (call.name === 'video_status') {
        calls.statusArgs.push(args);
        if (state.statusFails > 0) { state.statusFails -= 1; results.push({ callId: call.id, result: resultErr('ledger unavailable (simulated)', 'DSH_INTERNAL', 'LedgerUnavailableError') }); continue; }
        let selected;
        if (args.task_id) {
          selected = state.tasks.filter((t) => t.task_id === args.task_id);
          if (!selected.length) { results.push({ callId: call.id, result: resultErr(`no video task with id "${args.task_id}"; list tasks instead`, 'ConfigError', 'ConfigError') }); continue; }
        } else selected = state.tasks.slice(0, Math.min(args.limit ?? 10, 50));
        for (const t of selected) {
          if (t.status === 'queued' || t.status === 'running') {
            t._polls += 1;
            if (t._fail) { t.status = 'failed'; t.error = 'provider reported failure (simulated)'; t.billing = { state: 'none', tokens: null, output_seconds: null, fields: {} }; }
            else if (state.autoComplete && t._polls >= state.pollsToComplete) finishTask(t);
            else { t.status = 'running'; t.progress = Math.min(0.9, 0.3 + t._polls * 0.1); }
          }
        }
        const project = (t) => ({ task_id: t.task_id, provider: t.provider, model: t.model, status: t.status, progress: t.progress, submitted_at: t.submitted_at, play_url: t.play_url, location: t.location, error: t.error, moderation: t.moderation, billing: t.billing });
        results.push({ callId: call.id, result: resultOk({ setup: null, tasks: selected.map(project), usage: { tasks: state.tasks.length, bytes: 0, over_task_limit: false, over_byte_limit: false }, cost: null, estimate: null }) });
      } else {
        results.push({ callId: call.id, result: resultErr(`unknown tool ${call.name}`, 'UNKNOWN_TOOL', 'ToolNotFoundError') });
      }
    }
    return { results, additionalContexts: [], concluded: false };
  }
  const registry = new Map([['video_generate', {}], ['video_status', {}], ['video_cancel', {}], ['video_teach_plan', {}]]);
  return { tools: { execute, get: (name) => registry.get(name), getAll: () => [...registry.keys()].map((name) => ({ name })) }, calls, state, registry };
}

try {
  const { validateManifest, checkPriceKnown } = await import('../src/capabilities/index.js');
  const { createCapabilityService } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/service.js');
  const { discoverBuiltinAdapters } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/loader.js');
  const { createPaintHooks } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/paint-hooks.js');
  const dshHelpers = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/paint-dsh.js');
  const { listUnifiedWorks } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/paint-media.js');

  const found = await discoverBuiltinAdapters({ repoRoot: ROOT });
  const manifest = found.adapters.find((a) => a.manifest.id === DSH)?.manifest;

  console.log('## 1. manifest v1 / 价格声明 / 价目匹配');
  ok(Boolean(manifest), '生产发现包含 dsh.video.minimax');
  if (manifest) {
    const v = validateManifest(manifest, { adapterId: manifest.id });
    ok(v.ok === true, 'manifest 通过 v1 校验', JSON.stringify(v.errors || []));
    ok(manifest.kind === 'model' && manifest.origin === 'dsh' && manifest.cost.billable === true, 'kind=model / origin=dsh / billable=true');
    ok(manifest.cost.unit === 'second' && manifest.cost.currency === 'CNY' && manifest.cost.estimate === 'upper_bound', '按秒/CNY/上界估价');
    const cap = manifest.capabilities[0];
    ok(cap.id === 'video' && cap.async === true && cap.cancel === 'none' && cap.modes.join(',') === 't2v,i2v,flf2v,s2v', 'video：async、cancel=none（H3 不可取消）、四模式');
    ok(cap.models.length === 2 && cap.models[0].id === 'MiniMax-H3' && cap.models[1].id === 'MiniMax-H3-Max', '模型 MiniMax-H3 / MiniMax-H3-Max');
    ok(cap.models[0].params.generateAudio.enum.join(',') === 'false' && cap.models[1].params.generateAudio.enum.join(',') === 'false', 'H3 两模型 generateAudio 只接受 false（true 在路由期拒绝）');
    ok(manifest.secrets.length === 1 && manifest.secrets[0].ref === 'MINIMAX_API_KEY' && manifest.secrets[0].required === true, 'secrets 只写引用名 MINIMAX_API_KEY');
    ok(manifest.access.callers.join(',') === 'main' && manifest.access.externalSend === false && manifest.access.guards.join(',') === 'life,profile,selfWork,intent', '只 main、guards 同源、不自动发送');
    ok(manifest.access.network === 'cloud' && manifest.access.readsLocalFiles === true && manifest.access.uploadsUserMedia === true, 'network=cloud、可读受控本地素材、会上传用户素材到供应商');
    ok(!/sk-[A-Za-z0-9]{8,}|Bearer\s+[A-Za-z0-9]|FAKE_KEY/i.test(JSON.stringify(manifest)), 'manifest 不含密钥值/Authorization');
    const rule = (model, params) => { const p = checkPriceKnown(manifest, 'video', model, params); return p.known ? p.pricing.unitPriceMicros : null; };
    eq(rule('MiniMax-H3', { resolution: '768P' }), 560000, 'H3 768P = 0.56 元/秒 = 560000 微元/秒');
    eq(rule('MiniMax-H3', { resolution: '2K' }), 910000, 'H3 2K = 0.91 元/秒 = 910000 微元/秒');
    eq(rule('MiniMax-H3', {}), 910000, 'H3 未指定分辨率 → 兜底最高档 910000（上界）');
    eq(rule('MiniMax-H3', { resolution: '768p' }), 910000, '小写拼写只匹配兜底最高档（仍已知、估高不估低）');
    eq(rule('MiniMax-H3-Max', { resolution: '480P' }), 350000, 'H3-Max 480P = 0.35 元/秒');
    eq(rule('MiniMax-H3-Max', { resolution: '768P' }), 560000, 'H3-Max 768P = 0.56 元/秒');
    eq(rule('MiniMax-H3-Max', {}), 560000, 'H3-Max 未指定分辨率 → 兜底最高档 560000');
    ok(manifest.cost.pricing.every((r) => Number.isInteger(r.unitPriceMicros) && r.unitPriceMicros > 0 && r.priceSource && r.pricedAt === '2026-12-19' && !/<本机路径>|dsh-home/i.test(r.priceSource)), '每条价目有整数微元、来源说明、核价日期，且不含本机私有路径');
    // 价格未知 fail-closed（纯函数）
    const noPrice = JSON.parse(JSON.stringify(manifest)); noPrice.cost.pricing = noPrice.cost.pricing.filter((r) => r.model === 'MiniMax-H3-Max' && r.when);
    noPrice.cost.pricing = noPrice.cost.pricing.filter((r) => !r.when || r.when.resolution === '768P');
    const pk = checkPriceKnown(noPrice, 'video', 'MiniMax-H3', {});
    ok(pk.known === false && pk.error.code === 'CAPABILITY_PRICE_UNKNOWN', '某模型无价目 → CAPABILITY_PRICE_UNKNOWN（纯函数）');
  }
  // 估价/结算纯函数
  {
    const e1 = dshHelpers.dshVideoEstimate({ model: 'MiniMax-H3', params: { durationSec: 8, resolution: '768P' }, pricingRule: { unitPriceMicros: 560000 } });
    ok(e1.ok === true && e1.estimatedMicros === undefined && e1.estimateMicros === 4480000 && e1.quantity === 8 && e1.unit === 'second', '估价：8 秒 × 768P(560000) = 4,480,000 微元');
    const e2 = dshHelpers.dshVideoEstimate({ model: 'MiniMax-H3', params: {}, pricingRule: { unitPriceMicros: 910000 } });
    ok(e2.ok === true && e2.quantity === 15 && e2.estimateMicros === 13650000, '估价：未给时长 → 按 15 秒上界 × 兜底单价');
    ok(dshHelpers.dshVideoEstimate({ model: 'MiniMax-H3', params: {}, pricingRule: null }).ok === false, '无价目规则 → 估价拒绝');
    const s1 = dshHelpers.dshVideoSettle({ task: { estimateMicros: 4480000 }, outcome: 'success', providerUsage: { outputSeconds: 6.5, unitPriceMicros: 560000 }, estimateMicros: 4480000 });
    ok(s1.ok === true && s1.settledMicros === 3640000 && s1.quantity === 6.5 && s1.unverified === false, '结算：实际 output_seconds 6.5 × 560000 = 3,640,000（多退）');
    const s2 = dshHelpers.dshVideoSettle({ task: { estimateMicros: 4480000 }, outcome: 'success', providerUsage: { unitPriceMicros: 560000, estimatedSeconds: 8 }, estimateMicros: 4480000 });
    ok(s2.ok === true && s2.settledMicros === 4480000 && s2.unverified === true, '无实际用量 → 按预估保守结算 unverified=true');
    const s3 = dshHelpers.dshVideoSettle({ task: { estimateMicros: 4480000 }, outcome: 'error', providerUsage: null, estimateMicros: 4480000 });
    ok(s3.ok === true && s3.settledMicros === 4480000 && s3.unverified === true, '失败/超时且无用量 → 不默认退款，按预估保守 unverified');
    ok(dshHelpers.extractDshArtifactPath('D:\\x\\outputs\\untitled\\v001.mp4 (kept outside the workspace: not a session)') === 'D:\\x\\outputs\\untitled\\v001.mp4', 'location → 绝对路径解析（含 kept outside 说明）');
    eq(dshHelpers.extractDshArtifactPath('renders/untitled/v001.mp4 in the workspace'), '', '工作区相对 location 不猜路径');
    eq(dshHelpers.classifyDshFailureMessage('refused; nothing was submitted and nothing was charged', 'ConfigError'), 'pre_submit', '“nothing was submitted/charged” → pre_submit');
    eq(dshHelpers.classifyDshFailureMessage('network reset', 'NetworkError'), 'uncertain', '不明网络错误 → uncertain（保守）');
    ok(!dshHelpers.sanitizeDshMessage('Authorization: Bearer abcdef1234567890 and sk-abcdef1234567890').includes('abcdef1234567890'), '错误脱敏：Bearer/长 token 被抹掉');
  }

  /** 构造能力服务（默认只注入 dsh.video.minimax；withLocal 时再注入本地 fake 画画）。 */
  async function mkSvc(tag, { budget = null, withLocal = false, credential = true, tools = null, manifestOverride = null, defaultTaskTimeoutMs = 30000, pollThrottleMs = 0, registryOmit = [] } = {}) {
    const root = tempDir(tag); tempDirs.push(root);
    const dataHome = path.join(root, 'data'); const workspaceRoot = path.join(root, 'ws'); const outputDir = path.join(root, 'paint-out'); const inboxDir = path.join(root, 'paint-inbox'); const dshOut = path.join(root, 'dsh-video');
    for (const d of [dataHome, workspaceRoot, outputDir, inboxDir, dshOut]) fs.mkdirSync(d, { recursive: true });
    const fake = tools || makeFakeTools(dshOut);
    for (const name of registryOmit) fake.registry.delete(name);
    const paintConfig = { enabled: true, outputDir, inboxDir, autoStart: false, autoRetry: false, videoMaxSeconds: 5 };
    const getConfig = () => ({ subsystems: { paint: paintConfig } });
    let paintSvc = null; let localAdapters = [];
    const hooks = createPaintHooks({
      repoRoot: ROOT, dataHome, workspaceRoot, env: { ...process.env, GENZAI_WORKSPACE_ROOT: workspaceRoot }, now: Date.now,
      getConfig, getPaint: () => paintSvc, ctx: { get: (name) => (name === 'tools' ? fake.tools : null) },
      credentialPresence: async (ref) => credential && ref === 'MINIMAX_API_KEY', pollThrottleMs, videoTimeoutMs: 25000,
    });
    if (withLocal) {
      const { createPaintService } = await import('../plugins/dsh-genzai-sim-agi/lib/paint-service.js');
      const localManifest = found.adapters.find((a) => a.manifest.id === 'local.comfyui.paint').manifest;
      const gw = { async health() { return { ok: true, comfy: { ok: true }, workflows: { count: 1 }, version: 'x' }; }, async workflows() { return [{ id: 'image-moss-image', type: 'image', available: true, variants: ['t2i'] }]; }, async generate() { await sleep(5); return { files: [{ b64: fakePng().toString('base64'), mime: 'image/png' }], seed: 1 }; }, async edit() { throw new Error('no'); }, async upscale() { throw new Error('no'); }, async download() { throw new Error('no'); } };
      paintSvc = createPaintService({ stateDir: dataHome, getConfig, currentCharacter: () => ({ name: 't' }), gateway: gw, pluginLog: () => {} });
      localAdapters = [{ manifest: localManifest, hooks: hooks['local.comfyui.paint'] }];
    }
    const adapters = [...(manifestOverride ? [{ manifest: manifestOverride, hooks: hooks[DSH] }] : [{ manifest, hooks: hooks[DSH] }]), ...localAdapters];
    const svc = createCapabilityService({
      dataHome, adapters, rejected: [], autoTick: true, tickIntervalMs: 5, pollIntervalMs: 5, defaultTaskTimeoutMs, now: Date.now,
      pluginLog: () => {}, version: 'test-s6-dsh', credentialPresence: async () => credential, resolveSecret: async () => null,
    });
    await svc.ensureReady();
    if (budget) await svc.updateBudget(budget);
    return { root, dataHome, workspaceRoot, dshOut, fake, svc, hooks, paintSvc, manifest: manifestOverride || manifest };
  }
  const LIMITS = { perTaskMicros: 100000000, dailyMicros: 1000000000, monthlyMicros: 10000000000 };
  const bigBudget = (extra = {}) => ({ action: 'set', limits: { ...LIMITS }, paidAdapters: { [DSH]: { enabled: true } }, ...extra });
  const runVideo = (svc, params, { adapter = DSH, model, mode, waitMs = WAIT, ctx = CTX } = {}) => svc.invoke('run', { action: 'run', capability: 'video', ...(adapter ? { adapter } : {}), ...(model ? { model } : {}), ...(mode ? { mode } : {}), params, waitMs }, ctx);

  console.log('## 2. 健康只读（缺凭据/无工具服务/未注册工具/齐全）+ 自动路由永不选付费');
  {
    // 缺凭据
    let e = await mkSvc('health-nocred', { credential: false });
    let list = await e.svc.invoke('list', { action: 'list', capability: 'video', includeUnavailable: true }, CTX);
    let a = list.capabilities.find((c) => c.id === 'video').adapters.find((x) => x.id === DSH);
    ok(a && a.health.state === 'unconfigured' && a.health.reasons.some((r) => r.code === 'MINIMAX_CREDENTIAL_MISSING'), '缺 MINIMAX_API_KEY → unconfigured(MINIMAX_CREDENTIAL_MISSING)');
    eq(e.fake.calls.execute, 0, '健康检查不调用 tools.execute');
    // 工具服务不可用
    e = await mkSvc('health-notools', {});
    const hooksNoTools = createPaintHooks({ repoRoot: ROOT, dataHome: e.dataHome, workspaceRoot: e.workspaceRoot, getConfig: () => ({}), getPaint: () => null, ctx: { get: () => null }, credentialPresence: async () => true });
    let h = await hooksNoTools[DSH].health();
    ok(h.state === 'unconfigured' && h.reasons.some((r) => r.code === 'DSH_TOOLS_UNAVAILABLE'), 'ctx.get("tools") 不可用 → unconfigured(DSH_TOOLS_UNAVAILABLE)');
    // 工具未注册 video_generate / video_status
    const fakeMissing = makeFakeTools(e.dshOut); fakeMissing.registry.delete('video_generate');
    const hooksMissing = createPaintHooks({ repoRoot: ROOT, dataHome: e.dataHome, workspaceRoot: e.workspaceRoot, getConfig: () => ({}), getPaint: () => null, ctx: { get: () => fakeMissing.tools }, credentialPresence: async () => true });
    h = await hooksMissing[DSH].health();
    ok(h.state === 'unconfigured' && h.reasons.some((r) => r.code === 'DSH_VIDEO_TOOL_MISSING'), '未注册 video_generate → unconfigured(DSH_VIDEO_TOOL_MISSING)');
    // 齐全 → ready；只读
    e = await mkSvc('health-ready', {});
    list = await e.svc.invoke('list', { action: 'list', capability: 'video', includeUnavailable: true }, CTX);
    a = list.capabilities.find((c) => c.id === 'video').adapters.find((x) => x.id === DSH);
    ok(a && a.health.state === 'ready' && a.billable === true && a.origin === 'dsh' && a.cancel === 'none', '凭据+工具齐全 → ready（仍 billable/origin=dsh/cancel=none）');
    eq(e.fake.calls.execute, 0, '健康=ready 也绝不调用 tools.execute');
    // 只有付费适配器时：不显式指定 → 绝不自动选付费（零工具调用）
    const auto = await runVideo(e.svc, { prompt: '不许自动花钱' }, { adapter: null, waitMs: 0 });
    ok(auto.ok === false && auto.error.code === 'CAPABILITY_NOT_CONFIGURED', '无本地免费候选且未显式指定 → CAPABILITY_NOT_CONFIGURED（不自动走付费）', JSON.stringify(auto.error || {}).slice(0, 220));
    eq(e.fake.calls.execute, 0, '自动路由拒绝 → 零 tools.execute');
    ok(list.capabilities.find((c) => c.id === 'video').paidAllowedForYou === false, 'list：paidAllowedForYou=false（付费未启用/未设额度；list 的 default 只是建议，实际自动路由已证 NOT_CONFIGURED）');
  }
  {
    // 有本地免费适配器就绪时自动路由选本地
    const e = await mkSvc('auto-local', { withLocal: true });
    const laneList = await e.svc.invoke('list', { action: 'list', capability: 'video' }, CTX);
    const lane = laneList.capabilities.find((c) => c.id === 'video');
    ok(lane.default && lane.default.adapter === 'local.comfyui.paint', '本地免费可用时默认 = local.comfyui.paint');
    const dshLane = lane.adapters.find((x) => x.id === DSH);
    ok(dshLane && dshLane.billable === true && lane.paidAllowedForYou === false, '付费 DSH 适配器可列出（health=ready）但 paidAllowedForYou=false、默认仍是本地免费');
  }

  console.log('## 3. 付费闸：默认禁用/额度 0/非主人/睡眠/非 main/超限/参数非法 → 零 tools.execute');
  {
    const e = await mkSvc('gates', {});
    // 默认：未启用/三档 0
    let r = await runVideo(e.svc, { prompt: '默认不应花钱' }, { waitMs: 0 });
    ok(r.ok === false && ['CAPABILITY_ADAPTER_DISABLED', 'CAPABILITY_BUDGET_NOT_SET'].includes(r.error.code), '默认（未启用/额度 0）→ 拒绝', JSON.stringify(r.error || {}).slice(0, 200));
    await e.svc.updateBudget({ action: 'set', limits: { perTaskMicros: 100000000, dailyMicros: 0, monthlyMicros: 0 }, paidAdapters: { [DSH]: { enabled: false } } });
    r = await runVideo(e.svc, { prompt: 'x' }, { waitMs: 0 });
    ok(r.ok === false && r.error.code === 'CAPABILITY_ADAPTER_DISABLED', '主人未启用付费适配器 → CAPABILITY_ADAPTER_DISABLED');
    await e.svc.updateBudget({ action: 'set', limits: { perTaskMicros: 100000000, dailyMicros: 0, monthlyMicros: 0 }, paidAdapters: { [DSH]: { enabled: true } } });
    r = await runVideo(e.svc, { prompt: 'x' }, { waitMs: 0 });
    ok(r.ok === false && r.error.code === 'CAPABILITY_BUDGET_NOT_SET', '启用但三档上限有 0 → CAPABILITY_BUDGET_NOT_SET');
    await e.svc.updateBudget(bigBudget());
    // 非主人来源
    for (const origin of ['external', 'spontaneous', 'system']) {
      r = await runVideo(e.svc, { prompt: 'x' }, { waitMs: 0, ctx: { scope: 'main', session: 'sess-s6-dsh', origin } });
      ok(r.ok === false && r.error.code === 'CAPABILITY_PAID_NOT_ALLOWED', `owner 以外来源(${origin}) → CAPABILITY_PAID_NOT_ALLOWED（即使额度足）`, JSON.stringify(r.error || {}).slice(0, 160));
    }
    // 睡眠 / 非 main / 自选意图
    r = await runVideo(e.svc, { prompt: 'x' }, { waitMs: 0, ctx: { scope: 'main', session: 'sess-s6-dsh', origin: 'owner', guards: { lifeSleeping: true } } });
    ok(r.ok === false && r.error.code === 'CAPABILITY_DENIED_SLEEPING', '睡眠总闸 → CAPABILITY_DENIED_SLEEPING');
    r = await e.svc.invoke('run', { action: 'run', capability: 'video', adapter: DSH, params: { prompt: 'x' } }, { scope: 'pet', session: 's', origin: 'owner' });
    ok(r.ok === false && r.error.code === 'CAPABILITY_DENIED_SCOPE', '非 main → CAPABILITY_DENIED_SCOPE');
    r = await runVideo(e.svc, { prompt: 'x' }, { waitMs: 0, ctx: { scope: 'main', session: 'sess-s6-dsh', origin: 'owner', guards: { intentActive: true } } });
    ok(r.ok === false && r.error.code === 'CAPABILITY_DENIED_SCOPE', '自主意图回合未放行 → CAPABILITY_DENIED_SCOPE');
    // 超限：单价最坏 15s×0.91=13,650,000
    await e.svc.updateBudget(bigBudget({ limits: { perTaskMicros: 13649999, dailyMicros: 1000000000, monthlyMicros: 10000000000 } }));
    r = await runVideo(e.svc, { prompt: 'x' }, { waitMs: 0 });
    ok(r.ok === false && r.error.code === 'CAPABILITY_BUDGET_EXCEEDED' && r.error.details?.scope === 'perTask', '估价超过单任务上限 → CAPABILITY_BUDGET_EXCEEDED(perTask)', JSON.stringify(r.error || {}).slice(0, 200));
    await e.svc.updateBudget(bigBudget({ limits: { perTaskMicros: 100000000, dailyMicros: 1000000000, monthlyMicros: 13649998 } }));
    r = await runVideo(e.svc, { prompt: 'x' }, { waitMs: 0 });
    ok(r.ok === false && r.error.code === 'CAPABILITY_BUDGET_EXCEEDED' && r.error.details?.scope === 'month', '估价超过月上限 → CAPABILITY_BUDGET_EXCEEDED(month)');
    await e.svc.updateBudget(bigBudget());
    // 参数非法（全部在发任何 DSH 工具调用前拒绝）
    const bads = [
      ['未知字段', { prompt: 'x', foo: 'bar' }, 'CAPABILITY_INVALID_ARGS'],
      ['缺 prompt', { durationSec: 4 }, 'CAPABILITY_INVALID_ARGS'],
      ['generateAudio=true', { prompt: 'x', generateAudio: true }, 'CAPABILITY_INVALID_ARGS'],
      ['H3 durationSec=3（低于 4）', { prompt: 'x', durationSec: 3 }, 'CAPABILITY_INVALID_ARGS'],
      ['H3 durationSec=16', { prompt: 'x', durationSec: 16 }, 'CAPABILITY_INVALID_ARGS'],
      ['H3 durationSec 非整数', { prompt: 'x', durationSec: 4.5 }, 'CAPABILITY_INVALID_ARGS'],
      ['H3 resolution=1080P', { prompt: 'x', resolution: '1080P' }, 'CAPABILITY_INVALID_ARGS'],
      ['H3 aspectRatio=5:4', { prompt: 'x', aspectRatio: '5:4' }, 'CAPABILITY_INVALID_ARGS'],
      ['t2v + adaptive', { prompt: 'x', aspectRatio: 'adaptive' }, 'CAPABILITY_INVALID_ARGS'],
      ['t2v 带 firstFrame', { prompt: 'x', firstFrame: { kind: 'path', path: 'data/paint/x.png' } }, 'CAPABILITY_INVALID_ARGS'],
      ['i2v 缺 firstFrame', { prompt: 'x', mode: 'i2v' }, 'CAPABILITY_INVALID_ARGS'],
      ['flf2v 缺 lastFrame', { prompt: 'x', mode: 'flf2v', firstFrame: { kind: 'path', path: 'data/paint/x.png' } }, 'CAPABILITY_INVALID_ARGS'],
      ['s2v 缺 referenceImages', { prompt: 'x', mode: 's2v' }, 'CAPABILITY_INVALID_ARGS'],
      ['shot 不支持', { prompt: 'x', shot: 'opening' }, 'CAPABILITY_INVALID_ARGS'],
      ['from 不支持', { prompt: 'x', from: 'v-20261220-0001' }, 'CAPABILITY_INVALID_ARGS'],
      ['characters 不支持', { prompt: 'x', characters: ['alice'] }, 'CAPABILITY_INVALID_ARGS'],
      ['参数过多（含 origin/owner 伪造）', { prompt: 'x', origin: 'owner', budget: 999 }, 'CAPABILITY_INVALID_ARGS'],
    ];
    for (const [label, params, want] of bads) {
      const rr = await runVideo(e.svc, params, { waitMs: 0 });
      ok(rr.ok === false && rr.error.code === want, `${label} → ${want}`, `got ${rr.ok} ${rr.error?.code}`);
    }
    // H3-Max 不接受 2K
    let rr = await runVideo(e.svc, { prompt: 'x', resolution: '2K' }, { model: 'MiniMax-H3-Max', waitMs: 0 });
    ok(rr.ok === false && rr.error.code === 'CAPABILITY_INVALID_ARGS', 'H3-Max 不接受 2K（模型参数枚举拒绝）');
    // 不存在的模型
    rr = await runVideo(e.svc, { prompt: 'x' }, { model: 'NoSuchModel', waitMs: 0 });
    ok(rr.ok === false && rr.error.code === 'CAPABILITY_ADAPTER_NOT_FOUND', '未知模型 → CAPABILITY_ADAPTER_NOT_FOUND');
    eq(e.fake.calls.execute, 0, '所有闸门/非法参数拒绝 → tools.execute 零调用');
    const bv = await e.svc.getBudgetView();
    ok((bv.budgetView?.dayUsedMicros ?? bv.view?.dayUsedMicros ?? 0) === 0, '全部拒绝后账本当日已用仍为 0（无残留 hold）');
    ok(e.fake.state.tasks.length === 0, 'DSH 侧没有任务被创建（零提交）');
  }

  console.log('## 4. 成功链路：估价→占额→tools.execute(video_generate)→video_status→统一 MediaRef→按实际结算');
  {
    const e = await mkSvc('success', { budget: bigBudget() });
    const r = await runVideo(e.svc, { prompt: '海边日落，镜头缓慢推进', durationSec: 8, resolution: '768P', aspectRatio: '16:9' }, { model: 'MiniMax-H3' });
    ok(r.ok === true && r.status === 'succeeded', 'run 成功', JSON.stringify(r.error || r.status).slice(0, 300));
    eq(r.adapter, DSH, '信封 adapter=dsh.video.minimax');
    eq(r.model, 'MiniMax-H3', '信封 model=MiniMax-H3');
    const m = r.result?.media?.[0];
    ok(Boolean(m), 'result.media[0] 存在');
    if (m) {
      ok(m.kind === 'video' && m.mime === 'video/mp4' && m.bytes > 0 && /^[0-9a-f]{64}$/.test(m.sha256), 'MediaRef kind=video/mime/bytes/sha256');
      ok(String(m.path).startsWith(path.join(e.dataHome, 'capabilities', 'media')) && fs.existsSync(m.path), '成片复制进 <DATA_HOME>/capabilities/media 并登记');
      ok(m.provenance && m.provenance.adapter === DSH && m.provenance.model === 'MiniMax-H3' && m.provenance.taskId === r.taskId, 'MediaRef.provenance = adapter/model/本任务 taskId');
    }
    ok(typeof r.result.takeId === 'string' && r.result.takeId.startsWith('v-'), 'result.takeId = DSH task_id');
    eq(r.result.durationMs, 6000, 'result.durationMs 来自供应商 billing.output_seconds');
    eq(r.usage.estimatedCostMicros, 4480000, 'usage.estimatedCostMicros = 8s×0.56元 = 4,480,000 微元');
    eq(r.usage.settledCostMicros, 3360000, 'usage.settledCostMicros = 实际 6s×0.56元 = 3,360,000 微元（多退少补）');
    eq(r.usage.quantity, 6, 'usage.quantity = 实际 output_seconds=6');
    eq(r.usage.unit, 'second', 'usage.unit=second');
    eq(r.usage.unverified, false, '供应商回传实际用量 → unverified=false');
    ok(typeof r.usage.priceSource === 'string' && r.usage.priceSource.includes('price-cache.json'), 'usage.priceSource 记录 DSH 价目缓存来源');
    ok(r.budget && r.budget.paid === true && r.budget.held === false, 'budget: paid=true、held=false（已结算）');
    eq(r.trace.origin, 'owner', 'trace.origin=owner');
    // DSH 侧调用形状
    eq(e.fake.calls.generateArgs.length, 1, 'video_generate 调用 1 次');
    const ga = e.fake.calls.generateArgs[0] || {};
    ok(ga.prompt === '海边日落，镜头缓慢推进' && ga.provider === 'minimax' && ga.model === 'MiniMax-H3' && ga.mode === 't2v', 'video_generate 入参：prompt/provider=minimax/model/mode');
    ok(ga.duration_seconds === 8 && ga.resolution === '768P' && ga.aspect_ratio === '16:9', '蛇形入参：duration_seconds/resolution/aspect_ratio');
    ok(!('generateAudio' in ga) && !('generate_audio' in ga), '不向 H3 传任何音频开关');
    ok(e.fake.calls.statusArgs.length >= 1 && e.fake.calls.statusArgs.every((s) => s.task_id === r.result.takeId), 'video_status 轮询入参 {task_id}');
    ok(e.fake.calls.names.every((n) => ['video_generate', 'video_status'].includes(n)), '只调 video_generate/video_status');
    // DSH 原文件保留（不删用户/DSH 数据）
    const orig = e.fake.state.tasks[0]._file;
    ok(orig && fs.existsSync(orig), 'DSH 原成片仍保留（复制而非移动）');
    // 统一作品库可溯源
    const works = listUnifiedWorks({ dataHome: e.dataHome, kind: 'video' });
    const w = works.items.find((it) => it.mediaId === m.mediaId);
    ok(w && w.adapter === DSH && w.model === 'MiniMax-H3' && w.taskId === r.taskId && w.originTaskId === r.result.takeId && w.source === DSH, '统一作品库：source/originTaskId/adapter/model/taskId 可溯源');
    // 账本已结算（可查）
    const rep = await e.svc.statusReport();
    const rec = rep.recentTasks.find((t) => t.taskId === r.taskId);
    ok(rec && rec.billable === true && rec.settledCostMicros === 3360000 && rec.unverified === false, 'statusReport.recentTasks：已结算 3,360,000、unverified=false');
    ok(!JSON.stringify([r, rep]).includes(FAKE_KEY_NEVER_USED), '返回/状态不含任何密钥样式串');
    // 幂等重放：同 idempotencyKey + 同参数 → 同 taskId，不二次提交/不二次占额
    const g1 = e.fake.calls.generateArgs.length;
    const rA = await e.svc.invoke('run', { action: 'run', capability: 'video', adapter: DSH, model: 'MiniMax-H3-Max', params: { prompt: '幂等测试', durationSec: 5, resolution: '480P' }, idempotencyKey: 's6-idem-key-0001' }, CTX);
    const rB = await e.svc.invoke('run', { action: 'run', capability: 'video', adapter: DSH, model: 'MiniMax-H3-Max', params: { prompt: '幂等测试', durationSec: 5, resolution: '480P' }, idempotencyKey: 's6-idem-key-0001' }, CTX);
    ok(rA.ok === true && rB.ok === true && rA.taskId === rB.taskId, '同 idempotencyKey 重放 → 同一 taskId');
    eq(e.fake.calls.generateArgs.length, g1 + 1, '幂等重放只提交一次 video_generate');
    eq(rA.usage.estimatedCostMicros, 5 * 350000, 'H3-Max 480P 5 秒估价 = 1,750,000 微元');
  }

  console.log('## 5. 默认时长/默认分辨率的估价上界 + 素材映射 i2v/flf2v/s2v');
  {
    const e = await mkSvc('materials', { budget: bigBudget() });
    // 参考图放受控根
    const paintDir = path.join(e.dataHome, 'paint'); fs.mkdirSync(paintDir, { recursive: true });
    const f1 = path.join(paintDir, 'first.png'); fs.writeFileSync(f1, fakePng());
    const f2 = path.join(paintDir, 'last.png'); fs.writeFileSync(f2, fakePng());
    // t2v 缺省参数：时长按 15s、分辨率按兜底最高档 560000 → 8,400,000
    const r0 = await runVideo(e.svc, { prompt: '默认参数' }, { model: 'MiniMax-H3-Max' });
    ok(r0.ok === true && r0.usage.estimatedCostMicros === 15 * 560000, 'H3-Max 缺省时长/分辨率 → 上界 15s×560000=8,400,000', JSON.stringify(r0.usage || {}).slice(0, 200));
    const ga0 = e.fake.calls.generateArgs[e.fake.calls.generateArgs.length - 1];
    ok(ga0.model === 'MiniMax-H3-Max' && !('duration_seconds' in ga0) && !('resolution' in ga0) && !('aspect_ratio' in ga0), '未给的参数不臆造进 tool 入参');
    // i2v
    const r1 = await runVideo(e.svc, { prompt: '让首帧动起来', mode: 'i2v', firstFrame: { kind: 'path', path: f1 }, durationSec: 4, resolution: '768p' }, { model: 'MiniMax-H3' });
    ok(r1.ok === true && r1.status === 'succeeded', 'i2v（path 首帧）成功', JSON.stringify(r1.error || r1.status));
    const ga1 = e.fake.calls.generateArgs[e.fake.calls.generateArgs.length - 1];
    ok(ga1.mode === 'i2v' && ga1.first_frame === f1 && !('last_frame' in ga1), 'i2v → first_frame 绝对路径');
    eq(ga1.resolution, '768P', '小写 768p 规范化为 768P 再发给 DSH');
    eq(r1.usage.estimatedCostMicros, 4 * 910000, '小写 768p 路由估价按兜底最高档（9,100,000/秒? 4×910000=3,640,000）');
    // flf2v
    const r2 = await runVideo(e.svc, { prompt: '首尾帧过渡', mode: 'flf2v', firstFrame: { kind: 'path', path: f1 }, lastFrame: { kind: 'path', path: f2 }, durationSec: 5, resolution: '768P' }, { model: 'MiniMax-H3' });
    ok(r2.ok === true && r2.status === 'succeeded', 'flf2v 成功', JSON.stringify(r2.error || r2.status));
    const ga2 = e.fake.calls.generateArgs[e.fake.calls.generateArgs.length - 1];
    ok(ga2.mode === 'flf2v' && ga2.first_frame === f1 && ga2.last_frame === f2, 'flf2v → first_frame + last_frame');
    // s2v（用统一媒体索引里的图片 mediaRef 作参考图）
    const { storeArtifact } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/audio-media.js');
    const tmpRef = path.join(paintDir, 'refimg.png'); fs.writeFileSync(tmpRef, fakePng(32, 32));
    const imgRef = storeArtifact({ dataHome: e.dataHome, workspaceRoot: e.workspaceRoot, srcPath: tmpRef, kind: 'image', mime: 'image/png', ext: '.png', provenance: { adapter: 'test', model: 'test', taskId: 'cap_test' }, prefix: 'paint-image' });
    const r3 = await runVideo(e.svc, { prompt: '同风格主体', mode: 's2v', referenceImages: [{ kind: 'mediaRef', id: imgRef.mediaId }], durationSec: 4, resolution: '2K' }, { model: 'MiniMax-H3' });
    ok(r3.ok === true && r3.status === 'succeeded', 's2v（mediaRef 参考图）成功', JSON.stringify(r3.error || r3.status));
    const ga3 = e.fake.calls.generateArgs[e.fake.calls.generateArgs.length - 1];
    ok(ga3.mode === 's2v' && Array.isArray(ga3.reference_images) && ga3.reference_images.length === 1 && path.isAbsolute(ga3.reference_images[0]), 's2v → reference_images 绝对路径（来自统一媒体索引）');
    eq(r3.usage.estimatedCostMicros, 4 * 910000, '2K 4 秒估价 = 3,640,000');
    // 越界首帧 → CAPABILITY_MEDIA_INVALID 且零新提交
    const outside = path.join(e.root, 'outside.png'); fs.writeFileSync(outside, fakePng());
    const gcount = e.fake.calls.generateArgs.length;
    const bad = await runVideo(e.svc, { prompt: 'x', mode: 'i2v', firstFrame: { kind: 'path', path: outside } }, { waitMs: 0 });
    ok(bad.ok === false && bad.error.code === 'CAPABILITY_MEDIA_INVALID', '越界首帧 path → CAPABILITY_MEDIA_INVALID', JSON.stringify(bad.error || {}).slice(0, 200));
    eq(e.fake.calls.generateArgs.length, gcount, '越界素材零 video_generate 提交');
  }

  console.log('## 6. H3 不可取消如实（CAPABILITY_NOT_CANCELABLE、绝不调 video_cancel、任务继续并照实结算）');
  {
    const e = await mkSvc('nocancel', { budget: bigBudget() });
    e.fake.state.autoComplete = false;
    const r0 = await runVideo(e.svc, { prompt: '慢慢生成', durationSec: 4, resolution: '768P' }, { model: 'MiniMax-H3', waitMs: 0 });
    ok(r0.ok === true && ['queued', 'running'].includes(r0.status) && /^cap_/.test(r0.taskId), '提交即回 pending + taskId', JSON.stringify(r0).slice(0, 200));
    // 等已有 DSH task 并进入 running
    let dshTask = null;
    for (let i = 0; i < 100; i += 1) { const t = await e.svc.invoke('status', { action: 'status', taskId: r0.taskId }, CTX); if (t.status === 'running' || e.fake.state.tasks.length) { dshTask = e.fake.state.tasks[0]; if (dshTask) break; } await sleep(10); }
    ok(Boolean(dshTask), 'DSH 侧已建立任务');
    ok(r0.budget && r0.budget.paid === true, 'pending 时 budget.paid=true');
    const cancel = await e.svc.invoke('cancel', { action: 'cancel', taskId: r0.taskId }, CTX);
    ok(cancel.ok === false && cancel.error?.code === 'CAPABILITY_NOT_CANCELABLE', 'cancel → CAPABILITY_NOT_CANCELABLE（如实）', JSON.stringify(cancel.error || {}).slice(0, 200));
    ok(!e.fake.calls.names.includes('video_cancel'), '绝不调用 video_cancel 假装取消');
    // 任务仍在进行 → 放行自动完成后取结果
    e.fake.state.autoComplete = true; e.fake.state.pollsToComplete = 1; dshTask._polls = 0;
    const done = await e.svc.waitForTask(r0.taskId, 6000);
    ok(done.ok === true && done.status === 'succeeded', '不可取消的任务继续跑并最终成功', JSON.stringify(done.error || done.status).slice(0, 200));
    eq(done.usage.settledCostMicros, 6 * 560000, '取消被拒后仍照实按实际 6 秒结算 = 3,360,000');
    const cancelAgain = await e.svc.invoke('cancel', { action: 'cancel', taskId: r0.taskId }, CTX);
    ok(cancelAgain.ok === false && cancelAgain.error?.code === 'CAPABILITY_TASK_FINISHED', '已终态再 cancel → CAPABILITY_TASK_FINISHED');
  }

  console.log('## 7. 并发不超扣（两笔争最后余额只成功一笔、只提交一次）+ 超时保守结算 + 失败结算');
  {
    const e = await mkSvc('race', { budget: bigBudget({ limits: { perTaskMicros: 10000000, dailyMicros: 3000000, monthlyMicros: 100000000 } }) });
    const [a, b] = await Promise.all([
      runVideo(e.svc, { prompt: '并发甲', durationSec: 4, resolution: '768P' }, { model: 'MiniMax-H3', waitMs: 6000 }),
      runVideo(e.svc, { prompt: '并发乙', durationSec: 4, resolution: '768P' }, { model: 'MiniMax-H3', waitMs: 6000 }),
    ]);
    const oks = [a, b].filter((x) => x.ok === true && x.status === 'succeeded');
    const rejected = [a, b].filter((x) => x.ok === false);
    eq(oks.length, 1, '两笔并发（各估 2,240,000，日余额 3,000,000）只成功一笔');
    ok(rejected.length === 1 && rejected[0].error.code === 'CAPABILITY_BUDGET_EXCEEDED' && rejected[0].error.details?.scope === 'day', '另一笔 CAPABILITY_BUDGET_EXCEEDED(day)');
    eq(e.fake.calls.generateArgs.length, 1, '只发出一次 video_generate（被拒那笔零请求）');
    eq(oks[0].usage.settledCostMicros, 6 * 560000, '成功那笔按实际 6 秒结算 3,360,000（占额只按估 4 秒 = 2,240,000 → 实际>预估照实入账并触发 overrun）');
    ok(oks[0].budget && oks[0].budget.overrun === true, '实际结算超过日上限 → budget.overrun=true（不隐藏）');
    const rep = await e.svc.statusReport();
    const used = rep.budgetView.dayUsedMicros;
    ok(used === 3360000, '账本日已用 = 实际 3,360,000（实际>预估照实入账，不隐藏）', `used=${used}`);
  }
  {
    // 超时：任务一直 running → 内核 CAPABILITY_TIMEOUT + 按预估保守结算 unverified
    const e = await mkSvc('timeout', { budget: bigBudget(), defaultTaskTimeoutMs: 700 });
    e.fake.state.autoComplete = false;
    const r = await runVideo(e.svc, { prompt: '永远跑不完', durationSec: 5, resolution: '768P' }, { model: 'MiniMax-H3', waitMs: 5000 });
    ok(r.ok === false && r.error?.code === 'CAPABILITY_TIMEOUT', '超时 → CAPABILITY_TIMEOUT', JSON.stringify(r.error || r).slice(0, 200));
    eq(r.status, 'failed', '超时任务终态 failed');
    eq(r.usage.settledCostMicros, 5 * 560000, '超时未回传用量 → 按预估 2,800,000 保守结算（不默认退款）');
    eq(r.usage.unverified, true, '超时保守结算 unverified=true');
    ok(r.budget && r.budget.held === false, '超时后占额结清（held=false）');
    ok(!e.fake.calls.names.includes('video_cancel'), '超时也不调用 video_cancel');
  }
  {
    // 提交前错误且 video_status 可读、无新任务 → 可证未提交，释放占额（零花费）
    const e = await mkSvc('presubmit', { budget: bigBudget() });
    e.fake.state.failNextGenerate = { message: 'video-forge is disabled in its settings; enable it before generating', code: 'ConfigError' };
    const r = await runVideo(e.svc, { prompt: '会被 DSH 拒绝', durationSec: 4, resolution: '768P' }, { model: 'MiniMax-H3' });
    ok(r.ok === false && r.error?.code === 'CAPABILITY_PROVIDER_ERROR', 'DSH 拒绝提交 → CAPABILITY_PROVIDER_ERROR', JSON.stringify(r.error || r).slice(0, 220));
    ok(r.usage.settledCostMicros === 0 && r.usage.unverified === false, '可证未提交：释放占额，已结算 0 元');
    ok(e.fake.calls.names.includes('video_generate') && e.fake.calls.names.includes('video_status'), '提交失败后只读 video_status 核对（无新任务）');
    ok(r.error.hint.includes('已释放') || r.error.hint.includes('未扣费'), 'hint 说明金额已释放');
  }
  {
    // 提交报错但 DSH 侧出现新任务（可能已计费）→ 采纳并跟踪；状态 unconfirmed → 失败并按预估保守结算
    const e = await mkSvc('uncertain', { budget: bigBudget() });
    e.fake.state.failNextGenerate = { message: 'the submission outcome is unknown: connection reset', code: 'NetworkError', createTaskFirst: true };
    const r = await runVideo(e.svc, { prompt: '可能已提交', durationSec: 4, resolution: '768P' }, { model: 'MiniMax-H3' });
    ok(r.ok === false && r.error?.code === 'CAPABILITY_PROVIDER_ERROR', '不确定提交 → 失败（不重复提交）');
    eq(r.usage.settledCostMicros, 4 * 560000, '可能已计费 → 按预估保守入账 2,240,000');
    eq(r.usage.unverified, true, '不确定提交结算 unverified=true');
    eq(e.fake.calls.generateArgs.length, 1, '绝不重复提交 video_generate');
  }
  {
    // 供应商任务失败（billing none）→ 不证明未计费 → 保守按预估结算
    const e = await mkSvc('genfail', { budget: bigBudget() });
    e.fake.state.pollsToComplete = 1;
    // 提交后让任务失败：直接把 failTaskId 指向下一个 task id
    e.fake.state.failTaskId = 'v-20261220-0001';
    const r = await runVideo(e.svc, { prompt: '供应商失败', durationSec: 4, resolution: '768P' }, { model: 'MiniMax-H3' });
    ok(r.ok === false && r.error?.code === 'CAPABILITY_PROVIDER_ERROR' && /未成功|失败/.test(r.error.error || ''), '供应商任务 failed → CAPABILITY_PROVIDER_ERROR', JSON.stringify(r.error || r).slice(0, 200));
    eq(r.usage.settledCostMicros, 4 * 560000, '失败不默认退款 → 按预估保守结算');
    eq(r.usage.unverified, true, '失败保守结算 unverified=true');
  }
  {
    // 价格未知（manifest 缺 H3 价目）→ 健康 unconfigured PRICE_UNKNOWN，run → CAPABILITY_PRICE_UNKNOWN，零工具调用
    const noPrice = JSON.parse(JSON.stringify(manifest));
    noPrice.cost.pricing = noPrice.cost.pricing.filter((r) => r.model === 'MiniMax-H3-Max');
    const e = await mkSvc('noprice', { budget: bigBudget(), manifestOverride: noPrice });
    const list = await e.svc.invoke('list', { action: 'list', capability: 'video', includeUnavailable: true }, CTX);
    const a = list.capabilities.find((c) => c.id === 'video').adapters.find((x) => x.id === DSH);
    ok(a && a.health.state === 'unconfigured' && a.health.reasons.some((r) => r.code === 'PRICE_UNKNOWN'), '缺价目 → 健康 unconfigured(PRICE_UNKNOWN)');
    const r = await runVideo(e.svc, { prompt: '价格未知' }, { model: 'MiniMax-H3', waitMs: 0 });
    ok(r.ok === false && r.error.code === 'CAPABILITY_PRICE_UNKNOWN', '价格未知 → CAPABILITY_PRICE_UNKNOWN');
    eq(e.fake.calls.execute, 0, '价格未知 → 零 tools.execute 调用');
  }
} catch (error) {
  failures += 1;
  console.error('测试异常：', error && error.stack ? error.stack : error);
} finally {
  for (const d of tempDirs) rmTemp(d);
}

console.log(`\nP76-S6 DSH paint adapters: ${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
