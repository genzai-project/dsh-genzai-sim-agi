// 桌宠本地接口（lib/pet-api.js）的**行为**回归：不发网络、不碰 ~/.dsh。
//
// 为什么必须有一条真行为测试：`test-client-contract.mjs` 只做字符串包含检查
// （"index.js 里有 createPetApiService"），它能证明"路由注册了"，证明不了
// "没令牌真的会被拒 / 令牌对了真的能通"。而 2026-10-26 的重构把
// 回环/同源/令牌判据抽到了 lib/http-guard.js —— 这类改动一旦出错，
// 现象是「桌宠连不上」或「谁都能连」，两种都不会自己报错。
//
// 这里用假 chat 服务 + 假 req/res，把每一条分支都钉住。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPetApiService } from '../lib/pet-api.js';
import { createPetBrainService, PET_RATE } from '../lib/pet-brain.js';
import { writePetSettings } from '../lib/pet-config.js';

let failures = 0;
const ok = (cond, label) => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}`); }
};

const TOKEN = 'a'.repeat(48);
const BASE = 'http://127.0.0.1:57981';
const PREFIX = '/dsh-genzai-sim-agi/pet-api';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-api-test-'));
let emitted = [];
let focusState = { enabled: false, updatedAt: '', source: '' };

const chat = {
  token: () => TOKEN,
  publicConfig: () => ({ ok: true, chat: { enabled: true, modality: 'text' } }),
  history: (limit) => ({ ok: true, limit, messages: [] }),
  poll: async ({ since, waitMs, clientId }) => ({ ok: true, since, waitMs, clientId, events: [], nextSince: 7 }),
  chat: async ({ text, modality }) => ({ ok: true, reply: { id: 'm1', text: `reply:${text}`, modality, audio: { key: 'deadbeef' } } }),
  setFocus: (enabled, source) => { focusState = { enabled, source, updatedAt: 'now' }; return focusState; },
  readAudio: (key) => (key === 'deadbeef' ? { bytes: Buffer.from('RIFFxxxxWAVE') } : null),
  emit: (event) => { emitted.push(event); },
  status: () => ({
    chat: { enabled: true }, role: { id: 'default' }, proactive: {}, presence: {},
    voice: { route: 'cloud' }, llm: {}, focus: focusState, events: {}, lastError: '',
  }),
};

const petService = {
  status: () => ({ installed: true, running: true, dir: 'D:/fake/pet', appDir: 'D:/fake/pet-app', model: { id: 'placeholder' }, position: null }),
  settings: () => ({ autoStart: true, enabled: true }),
  configure: (patch = {}) => ({ autoStart: true, enabled: true, ...patch }),
};
// P66-S4：眼睛服务用假实现，钉住 /desktop|/shot|/vision 的契约。
let fakeShot = null;
let fakeVision = null;
let fakeEyeGate = { ok: true };
let fakeVisionOk = true;
let fakeVisionMode = 'image';
const desktop = {
  stateForPet: () => ({ ok: true, intervalMs: 300000, summaryIntervalMs: 900000, request: null, forceForeground: 0, mask: {} }),
  ingestForeground: (body) => ({ ok: true, changed: body.changed !== false }),
  stateForPage: () => ({ ok: true, shot: fakeShot, vision: fakeVision, last: null }),
  ingestShot: (body) => {
    if (body.masked !== true) return { ok: false, code: 'PET_SHOT_UNMASKED', error: '收到未打码的截图，已拒绝' };
    fakeShot = { id: 'shot-1', maskedCount: 1 };
    return { ok: true, shot: fakeShot };
  },
  shotMeta: () => fakeShot,
  shotPng: () => null,
  // P67-S3：home_eye 的闸/额度/摘要/打码图。
  eyeSummary: () => ({ ok: true, action: 'summary', text: '桌面：code.exe · 12:00', lines: ['桌面：code.exe · 12:00'], remaining: 29 }),
  eyeGate: () => fakeEyeGate,
  noteEyeAction: () => {},
  eyeLimits: () => ({
    summary: { used: 1, perHour: 30, remaining: 29 },
    shot: { used: 1, perHour: 6, remaining: 5 },
    vision: { cooldownMs: 30000, canAt: 0 },
  }),
  eyeShotImage: () => ({ mimeType: 'image/png', data: 'iVBORw0KGgo=', bytes: 8 }),
  requestShot: () => ({ ok: true, request: { id: 's-eye-1', kind: 'shot', at: Date.now() } }),
  waitShot: async () => ({ ok: true, shot: { id: 'shot-1', maskedCount: 2, categories: { phone: 2 }, width: 800, height: 600 } }),
};
const vision = {
  run: async () => {
    if (!fakeVisionOk) {
      fakeVision = { ok: false, code: 'PET_VISION_NO_TEXT', error: '本机没认出可用的文字' };
      return { ...fakeVision, status: 503, hint: '换一张屏幕再试' };
    }
    fakeVision = {
      ok: true, text: fakeVisionMode === 'ocr-text' ? '只看到文字' : '看到屏幕',
      mode: fakeVisionMode, degraded: fakeVisionMode === 'ocr-text',
      sent: fakeVisionMode === 'image', maskedCount: 2,
    };
    return fakeVision;
  },
};
// P66-S6：真 brain（依赖全假但纯逻辑真跑），钉住 home_pet 限额/安静/指令回执。
let fakeSupervisor = { ok: true, ready: true, character: { id: 'default', name: '小鲸鱼' }, main: { running: true }, work: {}, paint: {} };
const brain = createPetBrainService({
  stateDir,
  petRuntime: petService,
  petChat: chat,
  petDesktop: desktop,
  gateEvents: { snapshot: () => ({ events: [] }) },
  getSupervisor: () => ({ status: () => fakeSupervisor, mainStatus: () => fakeSupervisor.main }),
  getPetApi: () => api,
  pluginLog: () => {},
  desktopDir: '',
});
const api = createPetApiService({
  chat, petService, stateDir,
  currentDshUrl: () => BASE,
  pluginLog: () => {},
  version: '0.1.0-test',
  desktop, vision,
});
api.setBrain(brain);

function makeReq({ method = 'GET', headers = {}, body = null } = {}) {
  const handlers = {};
  const req = {
    method,
    headers,
    on(evt, fn) { handlers[evt] = fn; return req; },
    destroy() {},
    flush() {
      if (body !== null) handlers.data?.(Buffer.from(body));
      handlers.end?.();
    },
  };
  return req;
}

function makeRes() {
  return {
    statusCode: 0,
    headers: {},
    raw: null,
    body: '',
    writeHead(code, headers) { this.statusCode = code; this.headers = headers || {}; },
    end(chunk) {
      if (chunk === undefined || chunk === null) { this.body = ''; return; }
      if (Buffer.isBuffer(chunk)) { this.raw = chunk; this.body = chunk.toString('utf8'); return; }
      this.body = String(chunk);
    },
  };
}

async function call({ method = 'GET', pathname = '/health', headers = {}, body = null, query = '' } = {}) {
  const req = makeReq({ method, headers, body });
  const res = makeRes();
  const url = new URL(`${BASE}${PREFIX}${pathname}${query}`);
  const pending = api.handle(req, res, url);
  req.flush();
  await pending;
  let data = null;
  try { data = JSON.parse(res.body); } catch {}
  return { res, data };
}

const loopback = { host: '127.0.0.1:57981', 'x-pet-token': TOKEN };
const jsonPost = (extra = {}) => ({ ...loopback, 'content-type': 'application/json', ...extra });

console.log('## 1. 令牌：没有 / 不对 / 空，一律 401（失败关闭）');
{
  const noToken = await call({ headers: { host: '127.0.0.1:57981' } });
  ok(noToken.res.statusCode === 401, '不带令牌 → 401');
  const wrong = await call({ headers: { host: '127.0.0.1:57981', 'x-pet-token': 'b'.repeat(48) } });
  ok(wrong.res.statusCode === 401, '令牌错误 → 401');
  const okHeader = await call({ headers: loopback });
  ok(okHeader.res.statusCode === 200 && okHeader.data?.ok === true, '令牌正确（header）→ 200');
  // S4：query token 只留给 /audio/*；其它端点必须用 header。
  const queryRejected = await call({ headers: { host: '127.0.0.1:57981' }, query: `?token=${TOKEN}` });
  ok(queryRejected.res.statusCode === 401, '非音频端点带 ?token= → 401（只认 x-pet-token）');
  const leak = JSON.stringify(wrong.data ?? {});
  ok(!leak.includes(TOKEN) && !leak.includes('57981'), '401 响应不回显令牌、不泄露主机配置');
}

console.log('## 2. 令牌还没生成时：空令牌不得通过');
{
  const emptyTokenApi = createPetApiService({
    chat: { ...chat, token: () => '' },
    petService, stateDir, currentDshUrl: () => BASE, pluginLog: () => {}, version: 't',
  });
  const req = makeReq({ headers: { host: '127.0.0.1:57981' }, });
  const res = makeRes();
  const pending = emptyTokenApi.handle(req, res, new URL(`${BASE}${PREFIX}/health`));
  req.flush();
  await pending;
  ok(res.statusCode === 401, 'chat.token() 为空时 → 401（不会把"空=空"当通过）');
}

console.log('## 3. 回环与同源');
{
  const remote = await call({ headers: { host: '192.168.1.5:57981', 'x-pet-token': TOKEN } });
  ok(remote.res.statusCode === 403, '非回环 Host → 403');
  const crossSite = await call({ method: 'POST', pathname: '/focus', headers: { ...jsonPost(), origin: 'http://evil.com' }, body: '{}' });
  ok(crossSite.res.statusCode === 403, '写操作跨站 Origin → 403');
  const noOrigin = await call({ method: 'POST', pathname: '/focus', headers: jsonPost(), body: '{"enabled":true}' });
  ok(noOrigin.res.statusCode === 200, '没带 Origin（桌宠主进程）→ 放行');
  const formType = await call({ method: 'POST', pathname: '/focus', headers: { ...loopback, 'content-type': 'application/x-www-form-urlencoded' }, body: 'enabled=1' });
  ok(formType.res.statusCode === 415, '写操作非 JSON content-type → 415');
}

console.log('## 4. 只读接口');
{
  const health = await call({ headers: loopback });
  ok(health.data?.name === 'surfcore-pet' && health.data?.version === '0.1.0-test', '/health 返回名字与版本');
  const status = await call({ pathname: '/status', headers: loopback });
  ok(status.data?.pet?.installed === true, '/status 带桌宠状态');
  ok(status.data?.settings?.autoStart === true, '/status 带归一后的设置（桌宠热应用用）');
  const config = await call({ pathname: '/config', headers: loopback });
  ok(config.data?.chat?.modality === 'text', '/config 返回对话参数');
  const history = await call({ pathname: '/history', headers: loopback, query: '?limit=5' });
  ok(history.data?.limit === 5, '/history 透传 limit');
  const events = await call({ pathname: '/events', headers: loopback, query: '?since=6&wait=100&client=pet' });
  ok(events.data?.since === 6 && events.data?.clientId === 'pet', '/events 透传 since/wait/client');
  const unknown = await call({ pathname: '/nope', headers: loopback });
  ok(unknown.res.statusCode === 404, '未知路径 → 404');
}

console.log('## 5. 写接口（对话 / 专注 / 测试气泡）');
{
  const chatRes = await call({ method: 'POST', pathname: '/chat', headers: jsonPost(), body: '{"text":"在吗","modality":"voice"}' });
  ok(chatRes.data?.reply?.text === 'reply:在吗', '/chat 把文本交给对话服务');
  ok(chatRes.data?.reply?.modality === 'voice', '/chat 透传 modality（语音对话）');

  const focusOn = await call({ method: 'POST', pathname: '/focus', headers: jsonPost(), body: '{"enabled":true,"source":"pet"}' });
  ok(focusOn.data?.focus?.enabled === true, '/focus 打开专注模式');
  const focusOff = await call({ method: 'POST', pathname: '/focus', headers: jsonPost(), body: '{"enabled":false}' });
  ok(focusOff.data?.focus?.enabled === false, '/focus 关闭专注模式');

  emitted = [];
  const testBubble = await call({ method: 'POST', pathname: '/chat/test', headers: jsonPost(), body: '{"text":"嗨"}' });
  ok(testBubble.res.statusCode === 200, '/chat/test → 200');
  ok(emitted.length === 1 && emitted[0].type === 'reply' && emitted[0].text === 'reply:嗨', '/chat/test 会推一条 reply 事件给气泡');
}

console.log('## 6. 音频与发现文件');
{
  const audio = await call({ pathname: '/audio/deadbeef.wav', headers: { host: '127.0.0.1:57981' }, query: `?token=${TOKEN}` });
  ok(audio.res.statusCode === 200 && audio.res.headers['Content-Type'] === 'audio/wav', '/audio/<key>.wav 返回 wav');
  ok(Buffer.isBuffer(audio.res.raw) && audio.res.raw.toString('utf8').startsWith('RIFF'), '音频字节原样返回');
  const missing = await call({ pathname: '/audio/nosuch.wav', headers: loopback });
  ok(missing.res.statusCode === 404, '不存在的音频 → 404');

  const url = api.audioUrlFor('deadbeef');
  ok(url.includes(`?token=${TOKEN}`) && url.startsWith(`${PREFIX}/audio/`), 'audioUrlFor 带令牌');
  const dirty = api.audioUrlFor('../../etc/passwd');
  const dirtyName = dirty.slice(dirty.lastIndexOf('/audio/') + 7, dirty.indexOf('.wav'));
  ok(/^[a-f0-9]+$/i.test(dirtyName), `audioUrlFor 只保留 hex key（${JSON.stringify(dirtyName)}），不拼进路径穿越字符`);

  api.writeHostFile(true);
  const hostFile = path.join(stateDir, 'pet', 'host.json');
  const host = JSON.parse(fs.readFileSync(hostFile, 'utf8'));
  ok(host.baseUrl === BASE && host.token === TOKEN && host.api === PREFIX, 'host.json 含 baseUrl / token / api');
  ok(host.version === 1, 'host.json 带协议版本号（桌宠据此判断兼容）');
}

console.log('## 7. P66 新端点（state / settings / action / say）');
{
  const state = await call({ pathname: '/state', headers: loopback });
  ok(state.data?.phase === 'idle' && state.data?.running === true, '/state 返回最小相位与运行态');
  ok(state.data?.character === 'default', '/state 带当前角色');
  // S3：相位可写（页内调试/测试用）；revision 必须递增，未知相位失败关闭。
  const thinking = await call({ pathname: '/state', headers: loopback, query: '?phase=thinking' });
  ok(thinking.data?.phase === 'thinking' && thinking.data?.source === 'query', 'GET /state?phase=thinking 写入调试相位');
  ok(Number(thinking.data?.revision) === 1, '/state 相位 revision 从 0 递增');
  const caught = await call({ pathname: '/state', headers: loopback, query: '?phase=caught' });
  ok(caught.data?.phase === 'caught' && Number(caught.data?.revision) === 2, '/state 允许 caught 事件');
  const bad = await call({ pathname: '/state', headers: loopback, query: '?phase=nope' });
  ok(bad.res.statusCode === 400 && bad.data?.code === 'PET_PHASE_UNKNOWN', '未知相位 → 400（失败关闭）');
  const write = api.setPhase('failed', 'test');
  ok(write.ok === true && write.phase === 'failed' && write.revision === 3, 'setPhase 服务方法可被 routes/S6 调用');
  ok(api.setPhase('not-a-phase').ok === false, 'setPhase 拒绝未知相位');
  const settings = await call({ pathname: '/settings', headers: loopback });
  ok(settings.data?.settings?.autoStart === true, '/settings 返回运行时设置');
  const saved = await call({ method: 'POST', pathname: '/settings', headers: jsonPost(), body: '{"autoStart":false}' });
  ok(saved.data?.settings?.autoStart === false, 'POST /settings 保存设置');
  const action = await call({ method: 'POST', pathname: '/action', headers: jsonPost(), body: '{"action":"pat"}' });
  ok(action.res.statusCode === 200 && action.data?.ok === true && action.data?.interaction === true, '/action 收点击/摸头并短时 asking');
  // P71-S6/R24：互动同时作为最小事件入批（稍后进主循环收件箱；不直写内心）。
  ok(action.data?.queued === true && brain.stateForPage().interactions?.pendingCount === 1,
    '/action 把互动记为事件（queued，pendingCount=1）');
  const unknownMotion = await call({ method: 'POST', pathname: '/act', headers: jsonPost(), body: '{"motion":"no-such-motion"}' });
  ok(unknownMotion.res.statusCode === 409 && unknownMotion.data?.code === 'PET_MOTION', '/act 未知动作 → 409（失败关闭）');
  const emptySay = await call({ method: 'POST', pathname: '/say', headers: jsonPost(), body: '{"text":"  "}' });
  ok(emptySay.res.statusCode === 409 && emptySay.data?.code === 'PET_TEXT_EMPTY', '/say 空文本 → 409');

  // 安静时段：默认 23:00–08:00 不一定覆盖当前测试时间，显式设成全天。
  writePetSettings(stateDir, { quiet: { enabled: true, from: '00:00', to: '23:59' } });
  const quietSay = await call({ method: 'POST', pathname: '/say', headers: jsonPost(), body: '{"text":"在吗"}' });
  ok(quietSay.res.statusCode === 409 && quietSay.data?.code === 'PET_QUIET', '/say 安静时段 → 409 PET_QUIET');

  // 关掉安静 → 成功；每小时限额，第 perHour+1 次 429（P71 验收后 6→12）。
  writePetSettings(stateDir, { quiet: { enabled: false, from: '23:00', to: '08:00' } });
  brain.tick();
  const say1 = await call({ method: 'POST', pathname: '/say', headers: jsonPost(), body: '{"text":"第一句"}' });
  ok(say1.res.statusCode === 200 && say1.data?.remaining === PET_RATE.perHour - 1, `/say 成功并回 remaining=${PET_RATE.perHour - 1}`);
  for (let i = 0; i < PET_RATE.perHour - 1; i += 1) await call({ method: 'POST', pathname: '/say', headers: jsonPost(), body: JSON.stringify({ text: `第 ${i + 2} 句` }) });
  const overflow = await call({ method: 'POST', pathname: '/say', headers: jsonPost(), body: '{"text":"太多了"}' });
  ok(overflow.res.statusCode === 429 && overflow.data?.code === 'PET_RATE_LIMIT', `第 ${PET_RATE.perHour + 1} 次 → 429 PET_RATE_LIMIT`);
  const stateWithDirective = await call({ pathname: '/state', headers: loopback });
  ok(stateWithDirective.data?.petState?.phase === 'asking' && stateWithDirective.data?.directive?.kind === 'say', '/state 带聚合状态（刚摸过 → asking）+ 待执行说话指令');
  const acked = await call({ method: 'POST', pathname: '/directive/ack', headers: jsonPost(), body: JSON.stringify({ id: stateWithDirective.data.directive.id }) });
  ok(acked.data?.ok === true, '/directive/ack 回执');
  const ackedAgain = await call({ method: 'POST', pathname: '/directive/ack', headers: jsonPost(), body: JSON.stringify({ id: 999999 }) });
  ok(ackedAgain.data?.ok === false, '未知指令回执 → ok:false');
  const quietAct = await call({ method: 'POST', pathname: '/quiet', headers: jsonPost(), body: '{}' });
  ok(quietAct.res.statusCode === 200 && quietAct.data?.action === 'quiet', 'quiet 是安全动作：安静/专注/工作时也收');
  // 审计只 {at,action,result}，不含正文。
  const auditFile = path.join(stateDir, 'pet', 'audit.jsonl');
  const auditRows = fs.readFileSync(auditFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  ok(auditRows.length >= 6, `home_pet 审计有记录（${auditRows.length}）`);
  ok(auditRows.every((row) => Object.keys(row).sort().join(',') === 'action,at,result'), '审计字段固定 {at,action,result}');
  ok(!fs.readFileSync(auditFile, 'utf8').includes('第一句'), '审计不含台词正文');
  ok(api.petState()?.phase === 'asking' && api.getBrain() === brain, 'pet-api 暴露聚合状态与 brain');
}

console.log('## 8. P66-S5 诊断上报（menu/report）');
{
  const post = await call({
    method: 'POST', pathname: '/menu/report', headers: jsonPost(),
    body: JSON.stringify({ backend: 'frame', fps: 29.6, frames: 600, memMB: 70.2, phase: 'idle', action: 'idle', menuOpen: true }),
  });
  ok(post.res.statusCode === 200 && post.data?.report?.fps === 29.6, 'POST /menu/report 接收数值');
  const get = await call({ pathname: '/menu/report', headers: loopback });
  ok(get.data?.report?.backend === 'frame' && get.data?.report?.menuOpen === true, 'GET /menu/report 读回最近一次');
  const dirty = await call({
    method: 'POST', pathname: '/menu/report', headers: jsonPost(),
    body: JSON.stringify({ fps: 9999, backend: 'x'.repeat(80), evil: { token: 'nope' } }),
  });
  ok(dirty.data?.report?.fps === 240 && dirty.data?.report?.backend.length === 12, '诊断上报钳制长度/范围');
  ok(!JSON.stringify(dirty.data).includes('token'), '诊断上报不落任意字段（token 不进来）');
}

console.log('## 9. P66-S4 眼睛端点（desktop / shot / vision）');
{
  const state = await call({ pathname: '/state', headers: loopback });
  ok(state.data?.desktop?.intervalMs === 300000, '/state 带 eyes 设置（不含标题/图片）');
  const fg = await call({ method: 'POST', pathname: '/desktop', headers: jsonPost(), body: JSON.stringify({ ok: true, changed: true, process: 'code.exe', pid: 1, title: 't' }) });
  ok(fg.res.statusCode === 200 && fg.data?.ok === true, 'POST /desktop 接收前台摘要');
  const fgGet = await call({ pathname: '/desktop', headers: loopback });
  ok(fgGet.res.statusCode === 200 && fgGet.data?.ok === true, 'GET /desktop 返回眼睛命令');
  const unmasked = await call({ method: 'POST', pathname: '/shot', headers: jsonPost(), body: JSON.stringify({ masked: false, png: 'AAAA' }) });
  ok(unmasked.res.statusCode === 400 && unmasked.data?.code === 'PET_SHOT_UNMASKED', '未打码截图 → 400 拒绝');
  const shot = await call({ method: 'POST', pathname: '/shot', headers: jsonPost(), body: JSON.stringify({ masked: true, png: 'AAAA', width: 10, height: 10 }) });
  ok(shot.res.statusCode === 200 && shot.data?.shot?.id === 'shot-1', '打码截图 → 200 接收');
  const shotGet = await call({ pathname: '/shot', headers: loopback });
  ok(shotGet.data?.shot?.id === 'shot-1', 'GET /shot 返回元数据（无图）');
  // BE-45：超限按 Content-Length/结构化错误码分流，不靠中文文案（这里 body 很小，只有长度头超限）。
  const tooLargeShot = await call({
    method: 'POST', pathname: '/shot',
    headers: jsonPost({ 'content-length': String(9 * 1024 * 1024 + 1) }),
    body: '{}',
  });
  ok(tooLargeShot.res.statusCode === 400 && /截图超过 6MB/.test(tooLargeShot.data?.error || ''),
    'Content-Length 超限 → 判成超大体（不是坏 JSON）');
  const tooLargeSelfie = await call({
    method: 'POST', pathname: '/selfie/shot',
    headers: jsonPost({ 'content-length': String(4 * 1024 * 1024 + 1) }),
    body: '{}',
  });
  ok(tooLargeSelfie.res.statusCode === 400 && /自拍图超过 2MB/.test(tooLargeSelfie.data?.error || ''),
    '自拍端点同样按长度判超限');
  // P75-R7 / D4-R05：不带 Content-Length 的分块超限也靠结构化错误码判成超大体（不再看中文文案）。
  const chunkedOver = await call({
    method: 'POST', pathname: '/selfie/shot', headers: jsonPost(),
    body: 'x'.repeat(4 * 1024 * 1024 + 1),
  });
  ok(chunkedOver.res.statusCode === 400 && chunkedOver.data?.code === 'PET_SELFIE_BAD_BODY' && /自拍图超过 2MB/.test(chunkedOver.data?.error || ''),
    '分块超限（无 Content-Length）按 413/PAYLOAD_TOO_LARGE 结构化判成超大体');
  const petApiSource = fs.readFileSync(new URL('../lib/pet-api.js', import.meta.url), 'utf8');
  ok(!petApiSource.includes('/过大/') && petApiSource.includes('PAYLOAD_TOO_LARGE'), 'pet-api 超限分类已去掉中文正则兜底');
  const visionRun = await call({ method: 'POST', pathname: '/vision', headers: jsonPost(), body: '{}' });
  ok(visionRun.res.statusCode === 200 && visionRun.data?.text === '看到屏幕', 'POST /vision 走看图服务');
  const visionGet = await call({ pathname: '/vision', headers: loopback });
  ok(visionGet.data?.vision?.mode === 'image', 'GET /vision 返回最近结果');
}

console.log('## 10. P67-S3 home_eye 端点（summary / shot / 降级 / 限流）');
{
  const summary = await call({ method: 'POST', pathname: '/eye/summary', headers: jsonPost(), body: '{}' });
  ok(summary.res.statusCode === 200 && summary.data?.action === 'summary' && /code\.exe/.test(summary.data?.text || ''), '/eye/summary 回 1–3 行摘要');
  ok(summary.data?.remaining === 29, '/eye/summary 带剩余额度');

  const shot = await call({ method: 'POST', pathname: '/eye/shot', headers: jsonPost(), body: '{}' });
  ok(shot.res.statusCode === 200 && shot.data?.mode === 'image' && shot.data?.text === '看到屏幕', '/eye/shot 走打码截图 + 看图');
  ok(shot.data?.image?.mimeType === 'image/png' && shot.data?.image?.data === 'iVBORw0KGgo=', '图片模式回打码 PNG（不是原图）');
  ok(shot.data?.maskedCount === 2 && shot.data?.remaining === 5, '/eye/shot 带打码计数与剩余额度');

  fakeVisionMode = 'ocr-text';
  const ocr = await call({ method: 'POST', pathname: '/eye/shot', headers: jsonPost(), body: '{}' });
  ok(ocr.res.statusCode === 200 && ocr.data?.degraded === true && ocr.data?.image === null, '模型不支持图片 → 只回 OCR 文字');

  fakeVisionOk = false;
  const noVision = await call({ method: 'POST', pathname: '/eye/shot', headers: jsonPost(), body: '{}' });
  ok(noVision.res.statusCode === 503 && noVision.data?.code === 'PET_EYE_NO_VISION' && Boolean(noVision.data?.hint), '都不行 → 503 PET_EYE_NO_VISION + hint');
  ok(!JSON.stringify(noVision.data).includes('iVBORw0KGgo='), '失败响应不带图');

  fakeEyeGate = { ok: false, code: 'PET_EYE_RATE_LIMIT', error: '截图一小时最多 6 次，已经用完了', hint: '等一会儿', remaining: 0 };
  const limited = await call({ method: 'POST', pathname: '/eye/shot', headers: jsonPost(), body: '{}' });
  ok(limited.res.statusCode === 429 && limited.data?.code === 'PET_EYE_RATE_LIMIT', '限额到 → 429 PET_EYE_RATE_LIMIT');
  fakeEyeGate = { ok: true };
  fakeVisionOk = true;
  fakeVisionMode = 'image';
}

console.log('## 11. P67-S4 home_pet 新动作（move/pose/expression/status/selfie）');
{
  // 前面的 say 限额/quiet 已影响旧 brain；新动作单独一个 brain，钉住路由与回执。
  const brain2 = createPetBrainService({
    stateDir,
    petRuntime: petService,
    petChat: chat,
    petDesktop: desktop,
    gateEvents: { snapshot: () => ({ events: [] }) },
    getSupervisor: () => ({ status: () => fakeSupervisor, mainStatus: () => fakeSupervisor.main }),
    getPetApi: () => api,
    pluginLog: () => {},
    desktopDir: '',
  });
  api.setBrain(brain2);
  // 明确当前后端为默认逐帧包（section 8 的脏上报把 backend 改成了占位串）。
  await call({ method: 'POST', pathname: '/menu/report', headers: jsonPost(), body: JSON.stringify({ backend: 'frame', fps: 30 }) });

  const move = await call({ method: 'POST', pathname: '/move', headers: jsonPost(), body: '{"to":"come"}' });
  ok(move.res.statusCode === 200 && move.data?.action === 'come', '/move come → 200');
  const stateMove = await call({ pathname: '/state', headers: loopback });
  ok(stateMove.data?.directive?.kind === 'move' && stateMove.data?.directive?.to === 'come', '/state 下发 move/come 指令');
  ok(stateMove.data?.statusBubble && typeof stateMove.data.statusBubble === 'object', '/state 带状态气泡字段');
  const ack = await call({ method: 'POST', pathname: '/directive/ack', headers: jsonPost(), body: JSON.stringify({ id: stateMove.data.directive.id, ok: true }) });
  ok(ack.data?.ok === true, '/directive/ack 接受执行结果');
  const ackFail = await call({ method: 'POST', pathname: '/directive/ack', headers: jsonPost(), body: JSON.stringify({ id: 999999, ok: false, code: 'PET_MOVE_BLOCKED' }) });
  ok(ackFail.data?.ok === false, '未知指令回执仍失败关闭');

  const moveAgain = await call({ method: 'POST', pathname: '/move', headers: jsonPost(), body: '{"to":"come"}' });
  ok(moveAgain.res.statusCode === 429 && moveAgain.data?.code === 'PET_ACTION_COOLDOWN', '同一移动 30 秒冷却 → 429');
  const badMove = await call({ method: 'POST', pathname: '/move', headers: jsonPost(), body: '{"to":"wat"}' });
  ok(badMove.res.statusCode === 400 && badMove.data?.code === 'PET_MOVE_ACTION', '未知移动 → 400 PET_MOVE_ACTION');
  const pose = await call({ method: 'POST', pathname: '/pose', headers: jsonPost(), body: '{"motion":"wave","seconds":5}' });
  ok(pose.res.statusCode === 200 && pose.data?.action === 'pose', '/pose → 200');
  ok(pose.data?.backend === 'frame' && pose.data?.mode === 'frame' && pose.data?.degraded === false, '/pose 回 backend/mode/degraded');
  const badPose = await call({ method: 'POST', pathname: '/pose', headers: jsonPost(), body: '{"motion":"no-such-motion"}' });
  ok(badPose.res.statusCode === 409 && badPose.data?.code === 'PET_MOTION', '/pose 未知动作 → 409');
  const exprUnsupported = await call({ method: 'POST', pathname: '/expression', headers: jsonPost(), body: '{"expression":"star"}' });
  ok(exprUnsupported.res.statusCode === 409 && exprUnsupported.data?.code === 'PET_EXPRESSION_UNSUPPORTED'
    && /Live2D/.test(String(exprUnsupported.data?.hint || '')), '帧包 star → 409 PET_EXPRESSION_UNSUPPORTED + hint');
  const expr = await call({ method: 'POST', pathname: '/expression', headers: jsonPost(), body: '{"expression":"question"}' });
  ok(expr.res.statusCode === 200 && expr.data?.action === 'expression', '/expression question → 200');
  ok(expr.data?.backend === 'frame' && expr.data?.mode === 'frame-approx' && expr.data?.degraded === true, '帧包表情回 frame-approx/degraded');
  const badExpr = await call({ method: 'POST', pathname: '/expression', headers: jsonPost(), body: '{"expression":"wat"}' });
  ok(badExpr.res.statusCode === 409 && badExpr.data?.code === 'PET_EXPRESSION', '/expression 未知表情 → 409');
  const status = await call({ method: 'POST', pathname: '/status', headers: jsonPost(), body: '{}' });
  ok(status.res.statusCode === 200 && /状态：/.test(status.data?.text || ''), '/status 回文字状态');

  // 自拍：先起请求，再让“桌宠”回传她自己的 PNG（不落盘）。
  const selfiePromise = call({ method: 'POST', pathname: '/selfie', headers: jsonPost(), body: '{}' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const pendingSelfie = brain2.pendingDirective();
  ok(pendingSelfie?.kind === 'selfie', '自拍请求下发 selfie 指令');
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16, 1)]);
  const upload = await call({
    method: 'POST', pathname: '/selfie/shot', headers: jsonPost(),
    body: JSON.stringify({ id: pendingSelfie?.id, ok: true, png: png.toString('base64'), width: 300, height: 340 }),
  });
  ok(upload.res.statusCode === 200 && upload.data?.resolved === true, '/selfie/shot 接收她自己的 PNG');
  const selfie = await selfiePromise;
  ok(selfie.res.statusCode === 200 && selfie.data?.image?.mimeType === 'image/png' && selfie.data?.image?.data === png.toString('base64'), '/selfie 回图片块（只她自己的窗）');
  ok(selfie.data?.width === 300 && selfie.data?.height === 340, '/selfie 带尺寸');
  ok(selfie.data?.backend === 'frame' && selfie.data?.mode === 'frame' && selfie.data?.degraded === false, '/selfie 带 backend/mode/degraded');
  ok(!fs.existsSync(path.join(stateDir, 'pet', 'shots')), '自拍不写 shots / 不落盘');
  const badUpload = await call({
    method: 'POST', pathname: '/selfie/shot', headers: jsonPost(),
    body: JSON.stringify({ id: pendingSelfie?.id, ok: true, png: Buffer.from('not-png').toString('base64'), width: 10, height: 10 }),
  });
  ok(badUpload.res.statusCode === 400 && badUpload.data?.code === 'PET_SELFIE_BAD_IMAGE', '非 PNG 自拍 → 400');
}

console.log('## 12. P67-S4 诊断上报带 idleMs（久坐/离开判断）');
{
  const post = await call({
    method: 'POST', pathname: '/menu/report', headers: jsonPost(),
    body: JSON.stringify({ backend: 'frame', fps: 29.6, idleMs: 12345 }),
  });
  ok(post.data?.report?.idleMs === 12345, 'POST /menu/report 接收 idleMs');
  const clamp = await call({
    method: 'POST', pathname: '/menu/report', headers: jsonPost(),
    body: JSON.stringify({ idleMs: 99 * 60 * 60 * 1000 }),
  });
  ok(clamp.data?.report?.idleMs === 24 * 60 * 60 * 1000, 'idleMs 夹到 24 小时');
  const get = await call({ pathname: '/menu/report', headers: loopback });
  ok(get.data?.report?.idleMs === 24 * 60 * 60 * 1000, 'GET /menu/report 读回 idleMs');
}

fs.rmSync(stateDir, { recursive: true, force: true });
console.log(failures === 0 ? '\n✅ pet-api 行为回归通过' : `\n❌ ${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
