#!/usr/bin/env node
// @domain voice-pet
/**
 * P66-R2：桌宠页路由（lib/routes/pet.js）回归 —— 假 runtime/chat，不碰真实数据。
 *
 * 钉住页面会调的那几条：status / settings / start / stop / restart / reset-position /
 * electron-detect / focus / chat-test，以及 405/404/501 的失败关闭。
 *
 * 运行：node scripts/test-route-pet.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPetHandlers } from '../plugins/dsh-genzai-sim-agi/lib/routes/pet.js';

let failures = 0;
const ok = (cond, label) => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}`); }
};

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-pet-route-'));
// electron-detect 会看本机常见路径：临时指到空目录，保证结论只取决于 fixture。
const savedLocalAppData = process.env.LOCALAPPDATA;
const savedProgramFiles = process.env.PROGRAMFILES;
process.env.LOCALAPPDATA = path.join(tmpDir, 'localappdata');
process.env.PROGRAMFILES = path.join(tmpDir, 'programfiles');
const calls = [];
const state = { running: false, started: 0, stopped: 0, focus: false, emitted: [] };
const settings = { autoStart: true, enabled: true, scale: 0.9 };

const runtime = {
  status: () => ({
    installed: true, running: state.running, pid: state.running ? 4321 : null,
    electronOk: true, appDir: 'D:/fake/pet-app', model: { id: 'placeholder' },
    position: { x: 1, y: 2 }, lastError: '',
  }),
  settings: () => ({ ...settings }),
  configure: (patch) => { Object.assign(settings, patch); return { ...settings }; },
  start: async () => { state.started += 1; state.running = true; return { ok: true, running: true, pid: 4321 }; },
  stop: async () => { state.stopped += 1; state.running = false; return { ok: true, running: false }; },
  restart: async () => { state.stopped += 1; state.started += 1; state.running = true; return { ok: true, running: true, pid: 4322 }; },
  resetPosition: () => ({ ok: true, position: null }),
};
const chat = {
  status: () => ({ chat: { enabled: true }, role: { name: '小鲸鱼' }, focus: { enabled: state.focus } }),
  setFocus: (enabled) => { state.focus = enabled; return { enabled }; },
  chat: async ({ text, modality }) => ({ ok: true, reply: { id: 'm1', text: `reply:${text}`, modality } }),
  emit: (event) => { state.emitted.push(event); },
};
// P66-S3：页面调试相位走 petApi 的内存相位（S6 换 supervisor）。
let debugPhase = { phase: 'idle', source: 'boot', revision: 0, updatedAt: 0 };
const petApi = {
  hostFile: 'D:/fake/pet/host.json',
  phase: () => ({ ...debugPhase, mood: debugPhase.phase }),
  setPhase: (phase, source) => {
    if (!['thinking', 'tool', 'waiting', 'asking', 'helper', 'queued', 'done', 'failed', 'idle', 'caught', 'peek'].includes(String(phase))) {
      return { ok: false, code: 'PET_PHASE_UNKNOWN', error: `未知相位：${phase}` };
    }
    debugPhase = { phase: String(phase), source: String(source || 'debug'), revision: debugPhase.revision + 1, updatedAt: Date.now() };
    return { ok: true, ...debugPhase };
  },
  // P66-S4：眼睛服务（假实现只钉路由/失败关闭，不抓屏）。
  desktop: {
    stateForPage: () => ({
      ok: true,
      settings: { intervalMs: 300000, summaryIntervalMs: 900000, fullscreen: 'hide', showTitle: false, keepShots: false, mask: { phone: true } },
      last: { at: new Date(1234567890).toISOString(), app: 'code.exe', pid: 9, fullscreen: false },
      desktopBrief: { ok: true, app: 'code.exe', atText: '12:00', title: '', titleAvailable: true, fullscreen: false, focus: false, locked: false, lines: ['桌面：code.exe · 12:00'] },
      summaryIntervalMs: 900000,
      eye: {
        summary: { used: 1, perHour: 30, remaining: 29 },
        shot: { used: 0, perHour: 6, remaining: 6 },
        vision: { cooldownMs: 30000, canAt: 0 },
      },
      shot: { id: 'shot-1', maskedCount: 1, categories: { phone: 1 }, width: 800, height: 600 },
      vision: null,
      lastCheckedAt: 1234567890,
    }),
    requestForeground: () => ({ ok: true, forceForeground: 1 }),
    requestShot: () => ({ ok: true, request: { id: 's-1', kind: 'shot', at: Date.now() } }),
    waitShot: async () => ({ ok: true, shot: { id: 'shot-1', maskedCount: 1, categories: { phone: 1 }, width: 800, height: 600 } }),
    clearShots: () => ({ ok: true, removed: 0 }),
    shotPng: () => ({ id: 'shot-1', png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]) }),
  },
  vision: {
    run: async () => ({ ok: true, text: '看到代码窗口', mode: 'image', degraded: false, sent: true }),
  },
  // P66-S5：桌宠诊断（只数值）。
  menuReport: () => ({ at: 1234567890, backend: 'frame', fps: 30, memMB: 70, phase: 'idle', action: 'idle' }),
};
// P66-S6：页面状态/台词/主循环推一句的 brain 假实现（不读桌面、不调模型）。
const brainCalls = { saved: 0, reset: 0, peek: 0, disabledAt: 0 };
const fakeBrain = {
  getLinesDoc: () => ({ phases: { idle: ['……'] }, events: {}, chatFallback: ['我在'], quiet: ['…'] }),
  stateForPage: () => ({
    ok: true,
    state: { phase: 'idle', mood: 'calm', quiet: false, allowed: true, hints: [], character: { id: 'c1', name: '小鲸鱼' } },
    remaining: 5,
    desktopBrief: { ok: true, app: 'code.exe', atText: '12:00', title: '', titleAvailable: true, fullscreen: false, focus: false, locked: false, lines: ['桌面：code.exe · 12:00'], sampledAt: 1234567890 },
    desktopBriefNextAt: 1234567890 + 900000,
    desktopBriefIntervalMs: 900000,
    // P67-S4：主循环与自主（动作/冷却/状态气泡/时间感/回执）。
    actions: ['say', 'act', 'quiet', 'look', 'come', 'back', 'stand', 'hide', 'show', 'follow', 'pose', 'expression', 'selfie', 'status'],
    autonomy: { enabled: true, dayPart: 'morning', late: false, activeMinutes: 12, desktopCategory: 'game', lastReason: 'morning', nextProactiveAt: 1234567890 },
    statusBubble: { enabled: true, phase: 'thinking', text: '想一下…', revision: 2, ttlMs: 6000 },
    cooldowns: { come: { until: 0, remainingMs: 0 }, selfie: { until: 0, remainingMs: 0 } },
    lastAck: { kind: 'move', ok: true, code: '', reason: '', at: 1234567890 },
    fileWatch: { enabled: false, watching: false, dirSet: false, pending: 0, emitted: 0, lastEventAt: 0, lastScanAt: 0 },
    peekLine: '',
    lines: { keys: ['idle'], stats: { picks: 0, repeats: 0 } },
  }),
  saveLines: (doc) => { brainCalls.saved += 1; return { ok: true, lines: doc || {} }; },
  resetLines: () => { brainCalls.reset += 1; return { ok: true, lines: { phases: { idle: ['……'] } } }; },
  say: ({ text }) => (String(text) === 'quiet'
    ? { ok: false, action: 'say', remaining: 5, code: 'PET_QUIET', error: '现在不适合', hint: '安静时段' }
    : { ok: true, action: 'say', remaining: 5 }),
  triggerPeek: () => { brainCalls.peek += 1; return { ok: true, at: 1700000000000 }; },
  LINE_LIMITS: { maxLineChars: 60, maxLinesPerKey: 5, repeatMs: 30000 },
};
petApi.getBrain = () => fakeBrain;
petApi.petState = () => ({ phase: 'idle', mood: 'calm', quiet: false, allowed: true, hints: [] });
petApi.setPetState = () => ({ phase: 'idle' });

const handlers = createPetHandlers({
  API_PREFIX: '/api',
  json: (res, status, data) => { res.writeHead(status); res.end(JSON.stringify(data)); },
  readBody: async (req) => req.body || '{}', pluginLog() {},
  petRuntime: runtime, petChat: chat, petApi,
  STATE_DIR: path.join(tmpDir, 'data'),
});

function makeReq(method = 'GET', body = null) {
  return { method, headers: { host: '127.0.0.1' }, body };
}
function makeRes() {
  return { status: 0, data: null, writeHead(code) { this.status = code; }, end(chunk) { try { this.data = JSON.parse(chunk); } catch { this.data = chunk; } } };
}
async function call(method, pathname, body = null) {
  const res = makeRes();
  await handlers.pet(makeReq(method, body), res, new URL(`http://127.0.0.1/api/pet${pathname}`));
  calls.push({ method, pathname, status: res.status, data: res.data });
  return res;
}

try {
  const status = await call('GET', '/status');
  ok(status.status === 200 && status.data?.installed === true && status.data?.role?.name === '小鲸鱼', 'GET /status 合并运行时与对话状态');
  ok(status.data?.modelInfo?.id === 'placeholder' && status.data?.modelInfo?.backend === 'placeholder', 'P72-S9：GET /status 内置预览改为 placeholder 占位（旧 whale-maid 已归档）');
  ok(status.data?.phase?.phase === 'idle', 'GET /status 带当前 9 相位（默认 idle）');
  ok(status.data?.brain?.desktopBrief?.ok === true && status.data?.brain?.desktopBriefIntervalMs === 900000, 'GET /status 带 brain 的 15 分钟桌面摘要');

  // S3：页面调试端点只写内存相位；未知相位失败关闭。
  const debug = await call('POST', '/debug-state', JSON.stringify({ phase: 'thinking' }));
  ok(debug.status === 200 && debug.data?.ok === true && debugPhase.phase === 'thinking', 'POST /debug-state 切到 thinking');
  const statusAfter = await call('GET', '/status');
  ok(statusAfter.data?.phase?.phase === 'thinking' && statusAfter.data?.phase?.source === 'page', 'GET /status 反映调试相位（source=page）');
  const debugBad = await call('POST', '/debug-state', JSON.stringify({ phase: 'nope' }));
  ok(debugBad.status === 400 && debugBad.data?.code === 'PET_PHASE_UNKNOWN', 'POST /debug-state 未知相位 → 400');
  const debugGet = await call('GET', '/debug-state');
  ok(debugGet.status === 405, 'GET /debug-state → 405');
  const debugCaught = await call('POST', '/debug-state', JSON.stringify({ phase: 'caught' }));
  ok(debugCaught.status === 200 && debugPhase.phase === 'caught', 'POST /debug-state 允许 caught 事件（非相位）');
  const debugPeekPhase = await call('POST', '/debug-state', JSON.stringify({ phase: 'peek' }));
  ok(debugPeekPhase.status === 200 && debugPhase.phase === 'peek', 'POST /debug-state 允许 peek 事件（新文件偷看）');

  // P66-S6：状态卡 / 台词 / 主循环推一句 / 偷看 / 新文件观察开关。
  const stateCard = await call('GET', '/state');
  ok(stateCard.status === 200 && stateCard.data?.state?.phase === 'idle' && stateCard.data?.remaining === 5, 'GET /state 返回聚合状态与剩余额度');
  ok(stateCard.data?.fileWatch && stateCard.data.fileWatch.enabled === false, 'GET /state 带新文件观察状态（默认关）');
  ok(stateCard.data?.actions?.includes('selfie') && stateCard.data?.actions?.includes('status'), 'GET /state 带 14 个 home_pet 动作');
  ok(stateCard.data?.autonomy?.dayPart === 'morning' && stateCard.data?.autonomy?.activeMinutes === 12, 'GET /state 带自主时间感/桌面感');
  ok(stateCard.data?.statusBubble?.phase === 'thinking' && stateCard.data?.statusBubble?.text === '想一下…', 'GET /state 带状态气泡（只文字/相位）');
  ok(stateCard.data?.lastAck?.kind === 'move' && stateCard.data?.cooldowns?.come, 'GET /state 带最近回执/冷却');
  const linesGet = await call('GET', '/lines');
  ok(linesGet.status === 200 && linesGet.data?.lines?.phases?.idle?.length === 1 && linesGet.data?.defaults?.phases?.thinking, 'GET /lines 返回当前台词 + 内置默认');
  ok(Array.isArray(linesGet.data?.defaults?.phases?.idle) && linesGet.data?.limits?.maxLineChars === 60, 'GET /lines 带默认台词与 60 字上限');
  const linesSaved = await call('POST', '/lines', JSON.stringify({ phases: { idle: ['自定义'] } }));
  ok(linesSaved.status === 200 && brainCalls.saved === 1, 'POST /lines 保存台词');
  const linesReset = await call('POST', '/lines/reset');
  ok(linesReset.status === 200 && brainCalls.reset === 1, 'POST /lines/reset 恢复默认');
  const push = await call('POST', '/push-test', JSON.stringify({ text: '主循环推一句' }));
  ok(push.status === 200 && push.data?.ok === true && push.data?.remaining === 5, 'POST /push-test 走 home_pet 闸门');
  const pushQuiet = await call('POST', '/push-test', JSON.stringify({ text: 'quiet' }));
  ok(pushQuiet.status === 409 && pushQuiet.data?.code === 'PET_QUIET', 'POST /push-test 被安静拒绝 → 409');
  const peek = await call('POST', '/debug-peek');
  ok(peek.status === 200 && brainCalls.peek === 1, 'POST /debug-peek 触发一次偷看');
  settings.desktopFile = { enabled: false };
  const fileWatch = await call('POST', '/file-watch', JSON.stringify({ enabled: true }));
  ok(fileWatch.status === 200 && settings.desktopFile?.enabled === true, 'POST /file-watch 打开新文件观察（走原子设置）');

  const preview = await call('GET', '/preview');
  ok(preview.status === 200 && preview.data && (preview.data.length > 1000 || preview.data?.ok === false), 'GET /preview 返回预览图');

  const settingsGet = await call('GET', '/settings');
  ok(settingsGet.status === 200 && settingsGet.data?.settings?.autoStart === true, 'GET /settings 返回设置');

  const start = await call('POST', '/start');
  ok(start.status === 200 && start.data?.running === true && state.started === 1, 'POST /start 启动');

  const stop = await call('POST', '/stop');
  ok(stop.status === 200 && stop.data?.running === false && state.stopped === 1, 'POST /stop 停止');

  const restart = await call('POST', '/restart');
  ok(restart.status === 200 && state.started === 2 && state.stopped === 2, 'POST /restart 先停再启');

  const saved = await call('POST', '/settings');
  ok(saved.status === 200 && saved.data?.settings, 'POST /settings 保存设置');

  const reset = await call('POST', '/reset-position');
  ok(reset.status === 200 && reset.data?.ok === true, 'POST /reset-position 重置位置');

  const detect = await call('POST', '/electron-detect');
  ok(detect.status === 200 && detect.data?.ok === false && /Electron/.test(String(detect.data?.error)), 'electron-detect：临时目录没有 Electron → 可读提示');

  const focus = await call('POST', '/focus', JSON.stringify({ enabled: true }));
  ok(focus.status === 200 && state.focus === true, 'POST /focus 专注模式');

  const chatTest = await call('POST', '/chat-test');
  ok(chatTest.status === 200 && state.emitted.length === 1, 'POST /chat-test 推一条气泡事件');

  // P66-S4：眼睛卡 + 调试端点（页面按钮；S5 再做图标）。
  const desk = await call('GET', '/desktop');
  ok(desk.status === 200 && desk.data?.last?.app === 'code.exe' && !('title' in (desk.data?.last || {})), 'GET /desktop 返回 app 名，默认不带标题');
  ok(desk.data?.desktopBrief?.ok === true && desk.data?.desktopBrief?.title === '' && desk.data?.desktopBrief?.titleAvailable === true, 'GET /desktop 带 15 分钟摘要（标题默认脱敏）');
  ok(desk.data?.summaryIntervalMs === 900000 && desk.data?.settings?.intervalMs === 300000, 'GET /desktop 区分摘要 15 分钟与前台轮询 5 分钟');
  ok(desk.data?.eye?.summary?.perHour === 30 && desk.data?.eye?.shot?.perHour === 6 && desk.data?.eye?.vision?.cooldownMs === 30000, 'GET /desktop 带 home_eye 限额（30/6/30s）');
  const debugForeground = await call('POST', '/debug-foreground');
  ok(debugForeground.status === 200 && debugForeground.data?.forceForeground === 1, 'POST /debug-foreground 排一次前台读取');
  const shot = await call('POST', '/debug-shot');
  ok(shot.status === 200 && shot.data?.shot?.id === 'shot-1', 'POST /debug-shot 返回打码预览元数据');
  const shotPreview = await call('GET', '/shot/preview');
  ok(shotPreview.status === 200 && Buffer.isBuffer(shotPreview.data) && shotPreview.data[0] === 0x89, 'GET /shot/preview 返回 PNG 字节');
  const vision = await call('POST', '/debug-vision');
  ok(vision.status === 200 && vision.data?.text === '看到代码窗口', 'POST /debug-vision 走看图服务');
  const clearShots = await call('POST', '/debug-shot', JSON.stringify({ action: 'clear' }));
  ok(clearShots.status === 200 && clearShots.data?.removed === 0, 'POST /debug-shot {action:clear} 清理保留截图');

  // P66-S5：功能键 / 轻工作台 / 桌宠包。
  const menu = await call('GET', '/menu');
  ok(menu.status === 200 && menu.data?.icons?.length === 8, 'GET /menu 返回 8 个图标');
  ok(menu.data?.icons?.map((item) => item.id).join(',') === 'settings,camera,screen,talk,outfit,focus,hide,quit', 'GET /menu 图标顺序固定');
 ok(menu.data?.mousePermission?.enabled === true && menu.data?.mousePermission?.action === 'permission', 'GET /menu 第 9 个「电脑权限」已启用（P71-S8）');
  ok(menu.data?.hotkey === 'Control+Alt+M', 'GET /menu 带 Ctrl+Alt+M');
  ok(menu.data?.diagnostics?.fps === 30, 'GET /menu 带桌宠诊断数值');
  const wb = await call('GET', '/workbench');
  ok(wb.status === 200 && wb.data?.ok === true && wb.data?.sections?.length === 6, 'GET /workbench 返回 6 个架子区块');
  ok(Array.isArray(wb.data?.packs), 'GET /workbench 列出桌宠包');
  const saveMotions = await call('POST', '/workbench/motions', JSON.stringify({ click: 'click' }));
  ok(saveMotions.status === 200 && saveMotions.data?.ok === true, 'POST /workbench/motions 保存动作映射');
  const saveLines = await call('POST', '/workbench/lines', JSON.stringify({ idle: ['在呢'] }));
  ok(saveLines.status === 200 && saveLines.data?.ok === true, 'POST /workbench/lines 保存台词');
  const wbAfter = await call('GET', '/workbench');
  ok(wbAfter.data?.motions?.click === 'click' && wbAfter.data?.lines?.idle?.[0] === '在呢', 'GET /workbench 读回保存内容');
  const badDoc = await call('POST', '/workbench/motions', JSON.stringify([1, 2, 3]));
  ok(badDoc.status === 400 && badDoc.data?.ok === false, 'POST /workbench/motions 非对象 → 400');
  const imported = await call('POST', '/pack/import', JSON.stringify({ schema: 1, id: 'route_fish', name: '路由小鱼', backend: 'sprite' }));
  ok(imported.status === 200 && imported.data?.ok === true && fs.existsSync(path.join(tmpDir, 'data', 'pet', 'models', 'route_fish', 'manifest.json')), 'POST /pack/import 装到 data/pet/models/<id>/');
  const again = await call('POST', '/pack/import', JSON.stringify({ schema: 1, id: 'route_fish', name: '路由小鱼', backend: 'sprite' }));
  ok(again.status === 409 && again.data?.code === 'PET_PACK_EXISTS', '重复导入默认 409（不覆盖）');
  const exported = await call('GET', '/pack/export?id=route_fish');
  ok(exported.status === 200 && exported.data?.manifest?.name === '路由小鱼', 'GET /pack/export 导出 manifest');
  const badPack = await call('POST', '/pack/import', JSON.stringify({ schema: 1, id: '../evil', name: 'x' }));
  ok(badPack.status === 400 && badPack.data?.code === 'PET_PACK_BAD_ID', 'POST /pack/import 目录穿越 id → 400');

  const unknown = await call('GET', '/nope');
  ok(unknown.status === 404, '未知路径 → 404');

  const getStart = await call('GET', '/start');
  ok(getStart.status === 405, 'GET 写接口 → 405');

  console.log(failures === 0 ? '\n✅ route-pet 通过' : `\n❌ ${failures} 项失败`);
} finally {
  if (savedLocalAppData === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = savedLocalAppData;
  if (savedProgramFiles === undefined) delete process.env.PROGRAMFILES; else process.env.PROGRAMFILES = savedProgramFiles;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}
process.exit(failures === 0 ? 0 : 1);
