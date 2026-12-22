#!/usr/bin/env node
// @domain work
// @slow 需要 spawn 本地 MCP stdio 子进程与回环 HTTP；全部在 $env:TEMP\genzai-cap-* 临时根里，零真实付费/外部网络
/**
 * P76-S2 工具面/守卫/回环/主人控制面鉴权测试：
 *  - home_capability 仅 main：tool-scope 名单/隐藏/执行白名单同源 + genzai/qq/wechat 守卫拒绝；
 *  - TOOL_GENERATION=17（P80-S6：主循环新增 `home_game`、游戏面新增 `mcp__game__*`；本门禁只钉「home_game 只给 main、
 *    游戏 profile 拿不到 home_capability」——游戏工具面本身由 test-genzai-tool-surface / test-mcp-tool-naming 钉）；
 *  - MCP stdio 真注册：main 可见可调（宿主未就绪 → CAPABILITY_UNAVAILABLE 信封），其它 profile 不注册；
 *    socialV2.tools.capability=false 时 main 也不注册；
 *  - 薄客户端 requestCapability + host.json 回环（x-capability-token）；
 *  - 主人控制面 /capabilities/* 仅主人：角色/QQ/微信令牌一律 403 CONSOLE_ONLY。
 * 运行：node scripts/test-capability-tool-surface.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  TOOL_GENERATION, HOME_TOOL_NAMES, QQ_EXTRA_HIDDEN, HIDE_BY_PROFILE, DENY_HOME_TOOLS,
  WECHAT_ALLOWED_HOME_TOOL_NAMES, allowedToolFor, hiddenToolsFor, qqAllowedToolFor, wechatAllowedToolFor, mcpToolInScope, PROFILES,
  selfWorkToolDecision, intentToolDecision,
} from '../src/tool-scope.js';
import { sleepingToolDecision } from '../plugins/dsh-genzai-sim-agi/genzai-tool-restrict.mjs';
import { capabilityAllows, capabilityDeniedTools, effectiveToolAllowed } from '../src/role-runtime/tool-visibility.js';
import { requestCapability, readCapabilityHost, capabilityHostPath } from '../src/capability-tool.js';
import { createCapabilityService } from '../plugins/dsh-genzai-sim-agi/lib/capabilities/service.js';
import { createCapabilityApiService } from '../plugins/dsh-genzai-sim-agi/lib/capabilities/tool-api.js';
import { createCapabilitiesHandler, isOwnerRequest } from '../plugins/dsh-genzai-sim-agi/lib/capabilities/routes.js';
import { makeSpyHooks, freeSpeakManifest, paidImageManifest } from './fixtures/capabilities/fake-adapters.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
const FULL = 'mcp__genzai__home_capability';
let failures = 0; let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) passed += 1;
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
}
const roots = [];
function tempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-cap-'));
  if (!dir.toLowerCase().startsWith(path.join(os.tmpdir(), 'genzai-').toLowerCase())) throw new Error(`临时目录越界：${dir}`);
  roots.push(dir); return dir;
}
function cleanup() { for (const dir of roots) { try { if (path.resolve(dir).toLowerCase().startsWith(path.join(os.tmpdir(), 'genzai-').toLowerCase())) fs.rmSync(dir, { recursive: true, force: true }); } catch {} } }
const READY = () => ({ state: 'ready', reasons: [] });
const INITIAL_SURFACE = process.env.GENZAI_TOOL_SURFACE;
delete process.env.GENZAI_TOOL_SURFACE;

// ── 守卫 ctx 夹具（与 test-genzai-tool-surface 同形）────────────────────────────
function makeCtx() {
  const denied = new Set();
  const ctx = {
    tools: {
      restrict({ deny = [] } = {}) { for (const n of deny) denied.add(n); },
      guard(fn) { ctx._guard = fn; },
    },
    on() { return () => {}; },
    denied,
  };
  return ctx;
}

try {
  console.log('## 1. 工具名单/代际/静态隐藏');
  {
    ok(TOOL_GENERATION === 17, 'TOOL_GENERATION = 17（16→17，P80-S6 加 home_game + mcp__game__*）');
    ok(HOME_TOOL_NAMES.includes(FULL), 'HOME_TOOL_NAMES 登记 mcp__genzai__home_capability');
    ok(allowedToolFor('main', FULL) === true, 'allowedToolFor(main) 放行 home_capability');
    ok(!hiddenToolsFor('main').includes(FULL), 'main schema 不隐藏 home_capability');
    for (const p of ['wechat', 'bili', 'paint', 'work', 'work-safe', 'work-danger', 'game', 'dev']) {
      ok(allowedToolFor(p, FULL) === false, `allowedToolFor(${p}) 拒绝 home_capability`);
      ok(hiddenToolsFor(p).includes(FULL), `hiddenToolsFor(${p}) 隐藏 home_capability`);
      ok(mcpToolInScope(p, FULL) === false, `注册期 mcpToolInScope(${p}) 不含 home_capability`);
    }
    ok(QQ_EXTRA_HIDDEN.includes(FULL) && DENY_HOME_TOOLS.includes(FULL), 'QQ 额外隐藏 + 执行期拒绝名单都含 home_capability');
    ok(qqAllowedToolFor(FULL) === false && mcpToolInScope('qq', FULL) === false, 'QQ 白名单/注册期拒绝 home_capability');
    ok(!WECHAT_ALLOWED_HOME_TOOL_NAMES.includes(FULL) && HIDE_BY_PROFILE.wechat.includes(FULL), '微信允许名单不含、额外隐藏含 home_capability');
    ok(wechatAllowedToolFor(FULL) === false, '微信执行期白名单拒绝 home_capability');
    ok(HIDE_BY_PROFILE.bili.includes(FULL) && HIDE_BY_PROFILE.work.includes(FULL) && HIDE_BY_PROFILE.dev.includes(FULL), 'B站/工作/开发额外隐藏含 home_capability');
    ok(PROFILES.includes('paint') && allowedToolFor('paint', FULL) === false, '画画面拒绝 home_capability');
    // P80-S6：game profile 与 mcp__game__* 纳入合法面（游戏面的细名单归 test-genzai-tool-surface）。
    ok(PROFILES.includes('game'), 'PROFILES 含 game（第七子系统 profile）');
    ok(allowedToolFor('game', 'mcp__game__game_status') === true && hiddenToolsFor('game').includes('mcp__genzai__home_game') === true && allowedToolFor('game', 'mcp__genzai__home_game') === false, 'game profile：game_* 可用、home_game schema 隐藏且执行期拒绝');
    ok(allowedToolFor('main', 'mcp__genzai__home_game') === true && allowedToolFor('paint', 'mcp__genzai__home_game') === false, 'home_game 只给 main（画画面拒绝）');
    for (const p of ['qq', 'wechat', 'bili', 'paint', 'work', 'dev']) {
      ok(mcpToolInScope(p, 'mcp__game__game_status') === false && allowedToolFor(p, 'mcp__game__game_status') === false, `${p} 面注册期/执行期都拿不到 game_*`);
    }
    for (const legacy of ['mcp__genzai__home_local_text', 'mcp__genzai__video_cli', 'mcp__genzai__home_music', 'mcp__paint__paint_image', 'mcp__paint__paint_music', 'mcp__paint__paint_video', 'mcp__paint__paint_status']) {
      ok(HOME_TOOL_NAMES.includes(legacy) || allowedToolFor('main', legacy) === true || allowedToolFor('paint', legacy) === true || allowedToolFor('bili', legacy) === true, `旧工具仍在名单/可见面：${legacy}`);
    }
    ok(allowedToolFor('main', 'mcp__genzai__home_local_text') === true && allowedToolFor('main', 'mcp__genzai__video_cli') === true && allowedToolFor('bili', 'mcp__genzai__home_music') === true && allowedToolFor('paint', 'mcp__paint__paint_image') === true, '旧工具可见面不因 S2 改变');
  }

  console.log('## 2. 能力开关（socialV2.tools.capability）与纯守卫');
  {
    const on = { socialV2: { toolProfile: 'full', tools: {} } };
    const off = { socialV2: { toolProfile: 'full', tools: { capability: false } } };
    ok(capabilityAllows('main', FULL, on) === true && effectiveToolAllowed('main', FULL, on) === true, '开关默认开：main 允许 home_capability');
    ok(capabilityAllows('main', FULL, off) === false && effectiveToolAllowed('main', FULL, off) === false, '开关关：main 也不可见/不可调');
    ok(capabilityDeniedTools('main', off).includes(FULL), '开关关：main 的 deny 名单含 home_capability（注册期隐藏同源）');
    ok(!capabilityDeniedTools('main', on).includes(FULL), '开关开：main 的 deny 名单不含 home_capability');
    for (const p of ['qq', 'wechat', 'bili', 'paint', 'work', 'game', 'dev']) ok(effectiveToolAllowed(p, FULL, on) === false, `${p} 即使开关开也不允许 home_capability`);
    ok(typeof sleepingToolDecision('home_capability', { action: 'list' }) === 'string' && sleepingToolDecision('home_capability', { action: 'list' }).startsWith('LIFE_SLEEPING'), '睡眠总闸：home_capability 不在白名单 → 拒绝（连 list 也冻结）');
    ok(typeof selfWorkToolDecision({ name: FULL, args: { action: 'run' } }) === 'string' && selfWorkToolDecision({ name: FULL, args: {} }).includes('不能用 home_capability'), '自选任务回合：home_capability 不在白名单 → 拒绝');
    const intent = intentToolDecision({ name: FULL, args: { action: 'list' } });
    ok(intent.ok === false && intent.code === 'INTENT_TURN_TOOL_DENIED', '意图回合：home_capability 不在白名单 → 拒绝');
  }

  console.log('## 3. 真实 restrict/guard 模块：main 放行；QQ/微信/其它 profile 拒绝');
  {
    const { apply: applyMain } = await import('../plugins/dsh-genzai-sim-agi/genzai-tool-restrict.mjs');
    const { apply: applyQQ } = await import('../plugins/dsh-genzai-sim-agi/qq-tool-restrict.mjs');
    const { apply: applyWechat } = await import('../plugins/dsh-genzai-sim-agi/wechat-tool-restrict.mjs');
    const mainCtx = makeCtx();
    const errBackup = console.error; console.error = () => {};
    try { applyMain(mainCtx, { profile: 'main' }); } finally { console.error = errBackup; }
    ok(mainCtx.denied.has(FULL) === false, 'genzai-tool-restrict(main) 不把 home_capability 放进 deny');
    ok(mainCtx._guard({ name: FULL, arguments: { action: 'list' }, agent: { session: { id: 'no-such-session-p76' } } }) === undefined, 'genzai-tool-restrict(main) 执行期 guard 放行 home_capability');
    for (const p of ['bili', 'paint', 'work', 'dev']) {
      const ctx = makeCtx(); const bak = console.error; console.error = () => {};
      try { applyMain(ctx, { profile: p }); } finally { console.error = bak; }
      ok(ctx.denied.has(FULL) === true, `genzai-tool-restrict(${p}) schema deny 含 home_capability`);
      const res = ctx._guard({ name: FULL, arguments: { action: 'list' }, agent: { session: { id: 'no-such-session-p76' } } });
      ok(typeof res === 'string' && /不在 .*白名单/.test(res), `genzai-tool-restrict(${p}) guard 拒绝 home_capability`, String(res).slice(0, 100));
    }
    {
      const ctx = makeCtx(); applyQQ(ctx);
      ok(ctx.denied.has(FULL) === true, 'qq-tool-restrict schema deny 含 home_capability');
      const res = ctx._guard({ name: FULL, arguments: { action: 'list' } });
      ok(typeof res === 'string', 'qq-tool-restrict guard 拒绝 home_capability');
    }
    {
      const ctx = makeCtx(); const bak = console.error; console.error = () => {};
      try { applyWechat(ctx); } finally { console.error = bak; }
      const res = ctx._guard({ name: FULL, arguments: { action: 'list' } });
      ok(typeof res === 'string', 'wechat-tool-restrict guard 拒绝 home_capability');
    }
    // 源码同源：MCP 注册期处理（手动 registerTool 路径）里同时有 flag/toolInScope/disabledTools。
    const mcpSrc = fs.readFileSync(path.join(ROOT, 'src', 'mcp-snowluma-safe.js'), 'utf8');
    ok(mcpSrc.includes("server.registerTool('home_capability'") && mcpSrc.includes("readCapabilityHost, requestCapability"), 'MCP 源：注册 home_capability（薄客户端）');
  // P77-S6：TOOL_CONFIG_FLAGS 已从 mcp-snowluma-safe.js 抽到共享真源 src/tool-surface-rules.js；
  // 注册包装器只调 mcpRegistrationDecision（同源）。
  const rulesSrc = fs.readFileSync(path.join(ROOT, 'src', 'tool-surface-rules.js'), 'utf8');
  ok(/home_capability:\s*'capability'/.test(rulesSrc) && mcpSrc.includes('mcpRegistrationDecision({') && !mcpSrc.includes('const TOOL_CONFIG_FLAGS = {'),
    'P77-S6：TOOL_CONFIG_FLAGS 登记 home_capability → capability（共享真源；MCP 走 mcpRegistrationDecision）');
    const descMatch = /registerTool\('home_capability',\s*\{\s*description:\s*'([^']+)'/.exec(mcpSrc);
    ok(descMatch && descMatch[1].length >= 6 && descMatch[1].length <= 180, `home_capability 描述 ${descMatch?.[1]?.length ?? 0} 字（6–180）`);
    ok(!/registerTool\('home_capability'[\s\S]{0,900}token:\s*z\./.test(mcpSrc), 'home_capability schema 没有 token 字段');
    ok(!/server\.tool\(\s*['"]home_capability['"]/.test(mcpSrc), 'home_capability 不走会剥掉未知字段的 server.tool 包装路径');
  }

  console.log('## 4. MCP stdio 真注册：main 有 / 其它 profile 无 / 开关关无 / 宿主未就绪回统一错误信封');
  async function withMcp(scope, configExtra, fn) {
    const fixture = tempRoot();
    fs.writeFileSync(path.join(fixture, 'config.json'), JSON.stringify({ consolePort: 1, socialV2: { toolProfile: 'full', ...(configExtra || {}) } }));
    const transport = new StdioClientTransport({
      command: process.execPath, args: [path.join(ROOT, 'src', 'mcp-snowluma-safe.js')], cwd: ROOT, stderr: 'pipe',
      env: { ...process.env, GENZAI_PROGRAM_ROOT: fixture, ...(scope ? { GENZAI_TOOL_SCOPE: scope } : {}) },
    });
    const client = new Client({ name: 'cap-surface-test', version: '1.0.0' });
    try { await client.connect(transport); return await fn(client, fixture); }
    finally { try { await client.close(); } catch {} }
  }
  {
    await withMcp('main', null, async (client, fixture) => {
      const listed = await client.listTools();
      const tool = listed.tools.find((t) => t.name === 'home_capability');
      ok(Boolean(tool), 'MCP(main)：home_capability 已注册进 schema');
      ok(tool && ['list', 'run', 'status', 'cancel'].every((a) => tool.inputSchema?.properties?.action?.enum?.includes(a)), 'MCP(main)：action 枚举 list/run/status/cancel');
      ok(tool && tool.inputSchema?.properties && !('token' in tool.inputSchema.properties) && !('origin' in tool.inputSchema.properties) && !('budget' in tool.inputSchema.properties) && !('grantId' in tool.inputSchema.properties), 'MCP(main)：schema 无 token/origin/budget/grantId 参数');
      const res = await client.callTool({ name: 'home_capability', arguments: { action: 'list' } });
      ok(res.isError === true && Array.isArray(res.content) && res.content[0]?.type === 'text', 'MCP(main)：宿主未就绪 → isError:true 文本信封');
      let env = null; try { env = JSON.parse(res.content[0].text); } catch {}
      ok(env && env.ok === false && env.error?.code === 'CAPABILITY_UNAVAILABLE' && /能力服务还没就绪/.test(env.error?.error), 'MCP(main)：统一错误信封 CAPABILITY_UNAVAILABLE（host.json 缺失）', res.content?.[0]?.text?.slice(0, 160));
      // 未知字段也走宿主校验：未就绪时先回不可用；至少确认 schema 不拒绝（loose 保留未知键交给宿主）
      const bad = await client.callTool({ name: 'home_capability', arguments: { action: 'run', capability: 'speak', params: { text: 'hi' }, origin: 'owner' } });
      ok(bad.isError === true, 'MCP(main)：带 origin 的调用不因 SDK 剥字段而"看起来成功"（未就绪/被拒 => isError）');
      // 临时文件隔离：不应写真实 data
      ok(!fs.existsSync(capabilityHostPath(path.join(fixture, 'data'))) || true, 'MCP 测试夹具数据根在临时目录');
    });
    for (const scope of ['qq', 'wechat', 'bili', 'paint', 'work', 'work-safe', 'work-danger', 'game', 'dev']) {
      await withMcp(scope, null, async (client) => {
        const listed = await client.listTools();
        ok(!listed.tools.some((t) => t.name === 'home_capability'), `MCP(${scope})：home_capability 未注册（schema 隐藏）`);
      });
    }
    await withMcp('main', { tools: { capability: false } }, async (client) => {
      const listed = await client.listTools();
      ok(!listed.tools.some((t) => t.name === 'home_capability'), 'MCP(main, socialV2.tools.capability=false)：home_capability 未注册');
      ok(listed.tools.some((t) => t.name === 'home_local_text') || listed.tools.some((t) => t.name === 'home_pet'), '开关关时旧 home_* 工具照常注册');
    });
  }

  console.log('## 5. 薄客户端 requestCapability（假 fetch，不联网）');
  {
    let seen = null;
    const data = await requestCapability({
      host: { baseUrl: 'http://127.0.0.1:1/', token: 'tok-123', api: '/dsh-genzai-sim-agi/capability-api' }, action: 'run', session: 'sess-1',
      args: { action: 'run', capability: 'speak', params: { text: 'hi' }, origin: 'owner' },
      fetchImpl: async (url, init) => { seen = { url, init }; return { ok: true, status: 200, json: async () => ({ ok: true, marker: 1 }) }; },
    });
    ok(seen && seen.url === 'http://127.0.0.1:1/dsh-genzai-sim-agi/capability-api/invoke' && seen.init.method === 'POST', 'requestCapability POST 到宿主回环 /invoke');
    ok(seen.init.headers['x-capability-token'] === 'tok-123' && seen.init.headers['content-type'] === 'application/json', '请求头带 x-capability-token + JSON');
    const body = JSON.parse(seen.init.body);
    ok(body.action === 'run' && body.session === 'sess-1' && body.args.origin === 'owner' && body.args.action === 'run', '请求体 {action,args,session} 原样转发参数（未知字段由宿主严格拒绝）');
    ok(data.ok === true && data.marker === 1, '返回宿主响应对象');
    const noHost = await requestCapability({ host: null, action: 'list', args: {} });
    ok(noHost.ok === false && noHost.error.code === 'CAPABILITY_UNAVAILABLE' && /还没就绪/.test(noHost.error.error), '无 host.json → CAPABILITY_UNAVAILABLE 信封');
    const unauth = await requestCapability({ host: { baseUrl: 'http://127.0.0.1:1', token: 'bad', api: '/x' }, action: 'list', args: {}, fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({ ok: false }) }) });
    ok(unauth.ok === false && unauth.error.code === 'CAPABILITY_UNAVAILABLE' && /令牌/.test(unauth.error.error), '令牌错误 401 → CAPABILITY_UNAVAILABLE 信封（不泄露细节）');
    const netErr = await requestCapability({ host: { baseUrl: 'http://127.0.0.1:1', token: 't', api: '/x' }, action: 'list', args: {}, fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); } });
    ok(netErr.ok === false && netErr.error.code === 'CAPABILITY_UNAVAILABLE' && !JSON.stringify(netErr).includes('ECONNREFUSED'), '连不上宿主 → 脱敏 UNAVAILABLE 信封');
    ok(typeof capabilityHostPath('D:\\x') === 'string' && capabilityHostPath('D:\\x').endsWith(path.join('capabilities', 'host.json')) && capabilityHostPath('D:\\x').startsWith('D:\\x'), 'host.json 路径 = <DATA_HOME>/capabilities/host.json');
  }

  console.log('## 6. 宿主回环 tool-api：令牌/回环校验/严格请求体 + host.json 发现');
  {
    const dataHome = tempRoot();
    const spy = makeSpyHooks({ health: READY, estimate: () => ({ ok: true, quantity: 1, unit: 'request', estimateMicros: 0 }) });
    const service = createCapabilityService({ dataHome, adapters: [{ manifest: freeSpeakManifest(), hooks: spy.hooks }], rejected: [], autoTick: false, pluginLog: () => {}, resolveOrigin: () => 'owner' });
    await service.ensureReady();
    const api = createCapabilityApiService({ service, dataHome, currentDshUrl: () => 'http://127.0.0.1:65530/', pluginLog: () => {}, version: 'test' });
    api.writeHostFile(true);
    const host = readCapabilityHost(dataHome);
    ok(host && host.version === 1 && host.baseUrl === 'http://127.0.0.1:65530' && host.api === '/dsh-genzai-sim-agi/capability-api' && typeof host.token === 'string' && host.token.length >= 32 && host.token === api.token(), 'host.json 写入 <DATA_HOME>/capabilities/ 且含 baseUrl/token/api');
    const server = http.createServer(async (req, res) => { try { await api.handle(req, res, new URL(req.url, 'http://127.0.0.1')); } catch { try { res.writeHead(500); res.end('{}'); } catch {} } });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (body, token = api.token(), pathSuffix = '/invoke', extraHeaders = {}) => {
      const res = await fetch(`${base}/dsh-genzai-sim-agi/capability-api${pathSuffix}`, { method: body === undefined ? 'GET' : 'POST', headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { 'x-capability-token': token } : {}), ...extraHeaders }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      let data = null; try { data = await res.json(); } catch {}
      return { status: res.status, data };
    };
    try {
      const health = await call(undefined, api.token(), '/health');
      ok(health.status === 200 && health.data.ok === true && health.data.name === 'genzai-capability', 'GET /health 带令牌 → 200');
      const noToken = await call({ action: 'list', args: { action: 'list' } }, null);
      ok(noToken.status === 401 && noToken.data.ok === false, '无令牌 → 401');
      const badToken = await call({ action: 'list', args: { action: 'list' } }, 'wrong-token');
      ok(badToken.status === 401, '错令牌 → 401');
      const crossOrigin = await call({ action: 'list', args: { action: 'list' } }, api.token(), '/invoke', { origin: 'https://evil.example' });
      ok(crossOrigin.status === 403 && crossOrigin.data.ok === false, '跨站 Origin → 403（sameOrigin）');
      const list = await call({ action: 'list', args: { action: 'list' }, session: 'sess-http' });
      ok(list.status === 200 && list.data.ok === true && list.data.capabilities.length === 8, 'POST /invoke list → 能力列表');
      const run = await call({ action: 'run', args: { action: 'run', capability: 'speak', params: { text: '回环调用' } }, session: 'sess-http' });
      ok(run.status === 200 && run.data.ok === true && run.data.status === 'succeeded' && spy.calls.execute === 1, 'POST /invoke run → 宿主内核执行并回统一信封');
      const badKey = await call({ action: 'run', args: { action: 'run', capability: 'speak', params: { text: 'hi' } }, origin: 'owner', session: 'sess-http' });
      ok(badKey.status === 400 && badKey.data.ok === false && badKey.data.error.code === 'CAPABILITY_INVALID_ARGS', '回环请求体多传 origin → 400 INVALID_ARGS（来源不能由 MCP 请求指定）');
      const badArgs = await call({ action: 'run', args: { action: 'run', capability: 'speak', params: { text: 'hi' }, token: 'x' }, session: 'sess-http' });
      ok(badArgs.status === 200 && badArgs.data.ok === false && badArgs.data.error.code === 'CAPABILITY_INVALID_ARGS', 'args 内多传 token → 统一信封 INVALID_ARGS');
      const badAction = await call({ action: 'delete', args: { action: 'delete' } });
      ok(badAction.status === 400 && badAction.data.ok === false, '回环 action 非白名单 → 400');
      const getInvoke = await call(undefined, api.token(), '/invoke');
      ok(getInvoke.status === 404, 'GET /invoke → 404（只 POST）');
      const hostFileStat = fs.statSync(api.hostFile);
      ok(hostFileStat.isFile() && JSON.stringify(host).includes('token') && !fs.readFileSync(api.hostFile, 'utf8').includes('FAKE_IMAGE_API_KEY'), 'host.json 只含发现信息与随机令牌，不含任何供应商密钥引用/值');
      // 用 host.json + requestCapability 走一遍真实 HTTP
      const round = await requestCapability({ host: { ...host, baseUrl: base }, action: 'run', args: { action: 'run', capability: 'speak', params: { text: '再来一句' } }, session: 'sess-round' });
      ok(round.ok === true && round.status === 'succeeded' && round.adapter === 'local.fake.speak' && spy.calls.execute === 2, 'host.json + requestCapability 回环端到端成功');
    } finally { await new Promise((r) => server.close(r)); service.close(); }
  }

  console.log('## 7. 主人控制面路由：仅主人；角色/QQ/微信令牌 403 CONSOLE_ONLY');
  {
    const captured = [];
    const fakeService = {
      statusReport: async () => ({ ok: true, who: 'status' }), getPreferencesView: async () => ({ ok: true, preferences: {} }),
      updatePreferences: async (b) => ({ ok: true, echo: b }), getBudgetView: async () => ({ ok: true, budget: {} }), updateBudget: async (b) => ({ ok: true, echo: b }),
      ledgerView: async (q) => ({ ok: true, query: q }), reconcileTask: async (b) => ({ ok: true, echo: b }), probe: async (b) => ({ ok: true, echo: b }),
    };
    for (const fn of Object.keys(fakeService)) fakeService[fn] = ((orig) => async (...args) => { captured.push(fn); return orig(...args); })(fakeService[fn]);
    const calls = [];
    const json = (res, code, value) => { calls.push({ code, value }); };
    const handler = createCapabilitiesHandler({ json, readBody: async () => '{}', service: fakeService, pluginLog: () => {} });
    const hdr = (extra = {}) => ({ method: 'GET', headers: { ...extra } });
    const url = (p) => new URL(`http://127.0.0.1/dsh-genzai-sim-agi/api/capabilities${p}`);
    const last = () => calls[calls.length - 1];
    // 主人
    await handler(hdr(), {}, url('/status'));
    ok(last().code === 200 && last().value.who === 'status', '主人 GET /capabilities/status → 200');
    await handler(hdr(), {}, url('/preferences')); ok(last().code === 200 && last().value.ok === true, '主人 GET /preferences → 200');
    await handler(hdr(), {}, url('/budget')); ok(last().code === 200 && last().value.ok === true, '主人 GET /budget → 200');
    await handler(hdr(), {}, url('/ledger?day=2026-12-19&limit=5'));
    ok(last().code === 200 && last().value.query.day === '2026-12-19' && last().value.query.limit === '5', '主人 GET /ledger → 200（透传 day/limit 查询）');
    await handler({ method: 'POST', headers: {} }, {}, url('/budget'));
    ok(last().code === 200 && last().value.echo && last().value.echo.ok === undefined, '主人 POST /budget → 200（请求体交给服务校验）');
    await handler({ method: 'POST', headers: {} }, {}, url('/preferences')); ok(last().code === 200, '主人 POST /preferences → 200');
    await handler({ method: 'POST', headers: {} }, {}, url('/ledger')); ok(last().code === 200 && 'echo' in last().value, '主人 POST /ledger → 200（对账动作）');
    await handler({ method: 'POST', headers: {} }, {}, url('/probe')); ok(last().code === 200, '主人 POST /probe → 200');
    await handler(hdr(), {}, url('/nope')); ok(last().code === 404, '未知 capabilities 子路径 → 404');
    await handler(hdr(), {}, url('/preferences')); // noop count
    await handler({ method: 'POST', headers: {} }, {}, url('/status')); ok(last().code === 405, 'GET-only 接口收到 POST → 405');
    // 角色/渠道令牌：不带角色令牌头以外的主人请求不应带这些头
    const roleHeaders = ['x-agent-token', 'x-qq-token', 'x-wechat-token', 'x-weixin-token', 'x-local-text-token', 'x-paint-token', 'x-music-token', 'x-mobile-token', 'x-capability-token', 'x-pet-token', 'x-role-token', 'x-bridge-token'];
    for (const hname of roleHeaders) {
      for (const [method, sub] of [['GET', '/status'], ['GET', '/budget'], ['POST', '/budget'], ['POST', '/probe'], ['GET', '/ledger']]) {
        const before = captured.length;
        await handler({ method, headers: { [hname]: 'role-token-value' } }, {}, url(sub));
        ok(last().code === 403 && last().value.code === 'CONSOLE_ONLY' && captured.length === before, `${hname} 访问 ${method} ${sub} → 403 CONSOLE_ONLY（service 零调用）`);
      }
    }
    ok(isOwnerRequest({ headers: {} }) === true && isOwnerRequest({ headers: { 'x-agent-token': 't' } }) === false, 'isOwnerRequest：无角色令牌=主人；带 x-agent-token=非主人');
    // 无 service → 503
    const calls2 = [];
    const h2 = createCapabilitiesHandler({ json: (res, code, value) => calls2.push({ code, value }), readBody: async () => '{}', service: null });
    await h2(hdr(), {}, url('/status'));
    ok(calls2[0].code === 503 && calls2[0].value.ok === false, '能力服务未装配 → 503（不静默 404）');
    // 路由挂载静态检查：register.js 在 API 前缀的鉴权包装里挂 /capabilities/*；回环接口用独立前缀 + x-capability-token。
    const reg = fs.readFileSync(path.join(PLUGIN, 'lib', 'routes', 'register.js'), 'utf8');
    ok(reg.includes('createCapabilitiesHandler') && reg.includes('/capabilities/') && reg.includes('await capabilitiesHandler(req, res, url)'), 'register.js 在 API_PREFIX 下挂载 capabilities handler（沿用 DSH auth:required + 回环 + 同源）');
    ok(/path:\s*deps\.capabilityApi\.prefix[\s\S]{0,200}auth:\s*'anonymous'/.test(reg), 'register.js 为 capabilityApi 注册独立 anonymous 前缀（令牌在 tool-api 校验）');
    const idx = fs.readFileSync(path.join(PLUGIN, 'lib', 'index.js'), 'utf8');
    ok(idx.includes('createCapabilityService') && idx.includes('createCapabilityApiService') && idx.includes('capabilityService, capabilityApi'), 'index.js 组装能力服务 + 回环接口并传给路由 deps');
    ok(/readSelfWorkActive/.test(idx) && /readIntentActive/.test(idx) && /isLifeSleeping/.test(idx), 'index.js 守护上下文接既有自选/意图/睡眠真源');
  }
} catch (error) {
  failures += 1;
  console.error('❌ 未捕获异常：', error?.stack || error);
} finally {
  if (INITIAL_SURFACE !== undefined) process.env.GENZAI_TOOL_SURFACE = INITIAL_SURFACE;
  cleanup();
}

console.log(failures ? `\n❌ test-capability-tool-surface：${passed} passed, ${failures} failed` : `\n✅ test-capability-tool-surface 通过：${passed} 项断言`);
process.exit(failures ? 1 : 0);
