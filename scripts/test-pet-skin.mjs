#!/usr/bin/env node
// @domain voice-pet
// @fast
/**
 * P67-S5：桌宠皮肤包（`skin.json` schema 2）纯逻辑 + 页面路由回归。
 *
 * 覆盖：
 *  - `normalizeSkinManifest()`：schema/id/license/backends/actions/expressions/ground/hit/transition/fallback；
 *    非法路径（`..`/绝对/非 .model3.json）拒绝；未知字段忽略不报错；数值夹紧。
 *  - `normalizePetSettings().skin`：默认 auto/ds-whale-girl/200ms、枚举白名单、越界夹紧。
 *  - `pickSkinBackend()`：auto=帧包优先（默认站姿/脚底 312 不被 A8 桌前构图抢走）、
 *    frame/live2d 指定后缺依赖的逐级回退，永不返回空（不白屏）；P70-S5 加 hybrid（两层都在才混合）。
 *  - `/pet/skin` + `/pet/skin/preview`：状态/预览/切后端/失败带 code+hint；脚底量测透传；
 *    hybrid 就绪/缺模型/缺皮肤/缺帧包的明确回执。
 *  - 脚底切换（`ground.resolveFeetOffset`）：aboutme manifest 312 ↔ A8 alpha 掩膜 251，按后端各用各的。
 *  - 本机运行期素材（有才验）：skin.json 合法；frame 动作都能在 aboutme manifest 找到；
 *    live2d 动作/表情都能在 A8 model3 找到；模型/Core/许可文件在位。素材不进 git。
 *
 * 运行：node scripts/test-pet-skin.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  normalizeSkinManifest, normalizePetSettings, pickSkinBackend,
  DEFAULT_PET_SETTINGS, PET_SKIN_BACKENDS,
} from '../plugins/dsh-genzai-sim-agi/lib/pet-config.js';
import { createPetHandlers } from '../plugins/dsh-genzai-sim-agi/lib/routes/pet.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const require = createRequire(import.meta.url);
const ground = require(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'pet-app', 'src', 'ground.js'));

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
};

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-pet-skin-'));
const STATE_DIR = path.join(tmpDir, 'data');
const SKIN_DIR = path.join(STATE_DIR, 'pet', 'skins', 'ds-whale-girl');
const MODEL_DIR = path.join(STATE_DIR, 'pet', 'models', 'ds-whale-girl');
fs.mkdirSync(path.join(MODEL_DIR, 'model'), { recursive: true });
fs.mkdirSync(path.join(MODEL_DIR, 'textures'), { recursive: true });
fs.mkdirSync(SKIN_DIR, { recursive: true });

// 1×1 透明 PNG（预览端点只校验 content-type/字节，不渲染）。
const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

function validSkin(extra = {}) {
  return {
    schema: 2,
    id: 'ds-whale-girl',
    name: 'Q版 DS鲸鱼娘',
    version: '1.0.0',
    license: {
      name: 'CC BY-NC-SA 4.0',
      commercialUse: false,
      attribution: '上善无形 / ZipZipPipe / 氵六青；A8Chann 打包',
      sources: ['https://github.com/A8Chann/dsh-pet-live2d', 'not-a-url'],
    },
    backends: {
      frame: { pack: 'aboutme' },
      live2d: { model3: 'c_0120.model3.json', scale: 1 },
    },
    ground: { feetOffset: null, modelHeight: 340 },
    hit: { maskSize: 256, parts: ['head', 'face', 'body', 'tail', 'feet'] },
    actions: {
      idle: { frame: 'idle', live2d: 'Idle' },
      walk: { frame: 'idle', live2d: 'Idle' },
      click: { frame: 'click', live2d: 'Hammer' },
    },
    expressions: { happy: '开心兴奋', shy: '脸红' },
    transition: { ms: 200, style: 'fade' },
    fallback: 'frame',
    ...extra,
  };
}
function writeSkin(doc) {
  fs.writeFileSync(path.join(SKIN_DIR, 'skin.json'), `${JSON.stringify(doc, null, 2)}\n`);
}
function writeModelFiles() {
  fs.writeFileSync(path.join(MODEL_DIR, 'c_0120.model3.json'), `${JSON.stringify({ Version: 3, FileReferences: { Moc: 'model/c_0120.moc3', Textures: ['textures/texture_00.png'] } })}\n`);
  fs.writeFileSync(path.join(MODEL_DIR, 'model', 'c_0120.moc3'), Buffer.alloc(64, 1));
  fs.writeFileSync(path.join(MODEL_DIR, 'textures', 'texture_00.png'), PNG_1PX);
}
writeSkin(validSkin());
writeModelFiles();
fs.writeFileSync(path.join(SKIN_DIR, 'preview.png'), PNG_1PX);
// P70-S5 phase 2：第二套仅帧包皮肤（旧 P68 形状）用于页面换皮肤/安装列表测试。
const OLD_SKIN_ID = 'genzai-whale';
const OLD_SKIN_DIR = path.join(STATE_DIR, 'pet', 'skins', OLD_SKIN_ID);
fs.mkdirSync(OLD_SKIN_DIR, { recursive: true });
fs.writeFileSync(path.join(OLD_SKIN_DIR, 'skin.json'), `${JSON.stringify({
  schema: 2,
  id: OLD_SKIN_ID,
  name: 'GENZAI · 小鲸鱼',
  version: '1.0.0',
  license: { name: '项目自有', commercialUse: true, attribution: '测试素材' },
  backends: { frame: { pack: OLD_SKIN_ID }, live2d: {} },
  ground: { feetOffset: 330, modelHeight: 320 },
  hit: { maskSize: 256, parts: ['head', 'body', 'feet'] },
  actions: { idle: { frame: 'idle', live2d: '' } },
  expressions: {},
  transition: { ms: 120, style: 'fade' },
  fallback: 'frame',
}, null, 2)}\n`);
fs.mkdirSync(path.join(STATE_DIR, 'pet', 'packs', OLD_SKIN_ID), { recursive: true });
fs.writeFileSync(path.join(STATE_DIR, 'pet', 'packs', OLD_SKIN_ID, 'manifest.json'),
  `${JSON.stringify({ id: OLD_SKIN_ID, schema: 1, actions: [] }, null, 2)}\n`);

// ── 1. skin.json 校验 ────────────────────────────────────────────────────
{
  const doc = validSkin();
  const result = normalizeSkinManifest(doc);
  ok(result.ok === true, '合法 skin.json 通过校验', result.errors.join('|'));
  ok(result.skin.id === 'ds-whale-girl' && result.skin.name === 'Q版 DS鲸鱼娘', '保留 id/name');
  ok(result.skin.license.commercialUse === false && result.skin.license.attribution.length > 10, '许可保留非商用 + 署名');
  ok(result.skin.license.sources.length === 1 && /^https:/.test(result.skin.license.sources[0]), 'sources 只留 http(s) URL');
  ok(result.skin.backends.frame.pack === 'aboutme' && result.skin.backends.live2d.model3 === 'c_0120.model3.json', 'frame pack / live2d model3 解析');
  ok(result.skin.backends.live2d.scale === 1, 'live2d scale 归一');
  ok(result.skin.actions.idle.frame === 'idle' && result.skin.actions.click.live2d === 'Hammer', '语义动作映射保留');
  ok(result.skin.expressions.shy === '脸红', '表情映射保留');
  ok(result.skin.transition.ms === 200 && result.skin.transition.style === 'fade', '过渡默认 200ms fade');
  ok(result.skin.fallback === 'frame', 'fallback 默认 frame');

  const unknown = normalizeSkinManifest(validSkin({
    unknownField: { a: 1 },
    actions: { idle: { frame: 'idle', live2d: 'Idle' }, nope: { frame: 'x' } },
  }));
  ok(unknown.ok === true && !Object.prototype.hasOwnProperty.call(unknown.skin.actions, 'nope'), '未知动作语义忽略、不报错');

  const clamped = normalizeSkinManifest(validSkin({
    transition: { ms: 99999, style: 'weird' },
    hit: { maskSize: 9999, parts: ['head', 'nope', 'head', 'feet'] },
    ground: { feetOffset: 5000, modelHeight: 1 },
    backends: { frame: { pack: 'aboutme' }, live2d: { model3: 'c_0120.model3.json', scale: 99 } },
  }));
  ok(clamped.skin.transition.ms === 1000 && clamped.skin.transition.style === 'fade', '过渡毫秒夹到 1000、style 白名单');
  ok(clamped.skin.hit.maskSize === 512 && clamped.skin.hit.parts.join(',') === 'head,feet', 'maskSize 夹紧、parts 去重过滤');
  ok(clamped.skin.ground.feetOffset === 4000 && clamped.skin.ground.modelHeight === 40, 'ground 数值夹紧');
  ok(clamped.skin.backends.live2d.scale === 2, 'live2d scale 夹到 2');

  const badSchema = normalizeSkinManifest(validSkin({ schema: 1 }));
  ok(badSchema.ok === false && badSchema.errors.some((item) => /schema/.test(item)), 'schema=1 → 拒绝');
  const badId = normalizeSkinManifest(validSkin({ id: 'Bad Id' }));
  ok(badId.ok === false && badId.errors.some((item) => /id/.test(item)), '非法 id → 拒绝');
  const noLicense = normalizeSkinManifest(validSkin({ license: {} }));
  ok(noLicense.ok === false && noLicense.errors.some((item) => /license/.test(item)), '缺许可/署名 → 拒绝');
  const traversal = normalizeSkinManifest(validSkin({ backends: { frame: { pack: 'aboutme' }, live2d: { model3: '../../secret.model3.json' } } }));
  ok(traversal.ok === false && traversal.errors.some((item) => /model3/.test(item)), 'model3 目录穿越 → 拒绝');
  const absPath = normalizeSkinManifest(validSkin({ backends: { frame: { manifest: 'D:/x/manifest.json' }, live2d: { model3: 'c_0120.model3.json' } } }));
  ok(absPath.ok === false && absPath.errors.some((item) => /manifest/.test(item)), 'frame manifest 绝对路径 → 拒绝');
  const notModel3 = normalizeSkinManifest(validSkin({ backends: { frame: { pack: 'aboutme' }, live2d: { model3: 'c_0120.json' } } }));
  ok(notModel3.ok === false && notModel3.errors.some((item) => /model3/.test(item)), 'model3 后缀不对 → 拒绝');
  // P68-S7：纯逐帧原创皮肤可以没有 Live2D 段（frame 在就合法）；两个后端都空才拒绝。
  const noFrame = normalizeSkinManifest(validSkin({ backends: { frame: {}, live2d: { model3: 'c_0120.model3.json' } } }));
  ok(noFrame.ok === true && !noFrame.errors.some((item) => /frame/.test(item)), '只有 live2d、没有 frame → 合法（帧包可缺省）');
  const frameOnly = normalizeSkinManifest(validSkin({ backends: { frame: { pack: 'genzai-whale' }, live2d: {} } }));
  ok(frameOnly.ok === true && frameOnly.skin.backends.live2d.model3 === '', '只有 frame、live2d 留空 → 合法（原创逐帧皮肤）');
  const noBackend = normalizeSkinManifest(validSkin({ backends: {} }));
  ok(noBackend.ok === false && noBackend.errors.some((item) => /backends\.frame 或 backends\.live2d/.test(item)),
    '两个后端都空 → 拒绝');
  const noIdle = normalizeSkinManifest(validSkin({ actions: { click: { frame: 'click' } } }));
  ok(noIdle.ok === false && noIdle.errors.some((item) => /idle/.test(item)), '缺 actions.idle → 拒绝');
}

// ── 2. 设置里的 skin 段 ──────────────────────────────────────────────────
{
  const defaults = normalizePetSettings({});
  ok(defaults.skin.id === 'genzai-v4' && defaults.skin.backend === 'auto' && defaults.skin.transitionMs === 200,
    'P72-S9：设置默认 skin = 当前 pro genzai-v4/auto/200ms（旧 ds-whale-girl 已归档）');
  const live2d = normalizePetSettings({ skin: { id: 'ds-whale-girl', backend: 'live2d', transitionMs: 150 } });
  ok(live2d.skin.backend === 'live2d' && live2d.skin.transitionMs === 150, '可切 live2d，过渡保留');
  const hybrid = normalizePetSettings({ skin: { id: 'ds-whale-girl', backend: 'hybrid', transitionMs: 150 } });
  ok(hybrid.skin.backend === 'hybrid' && hybrid.skin.transitionMs === 150, '可切 hybrid（P70-S5），过渡保留');
  const fallback = normalizePetSettings({ skin: { backend: 'evil', transitionMs: 99999 } });
  ok(fallback.skin.backend === 'auto' && fallback.skin.transitionMs === 800, '非法 backend → auto，过渡夹到 800');
  const badId = normalizePetSettings({ skin: { id: 'Bad Id' } });
  ok(badId.skin.id === DEFAULT_PET_SETTINGS.skin.id, '非法 skin id → 默认 ds-whale-girl');
  ok(PET_SKIN_BACKENDS.join(',') === 'auto,frame,live2d,hybrid', '后端白名单固定 auto/frame/live2d/hybrid');
}

// ── 3. 后端决策（auto 帧包优先，不白屏）────────────────────────────────
{
  ok(pickSkinBackend({ pref: 'auto', frameReady: true, live2dReady: true }) === 'frame',
    'auto：帧包可用时选帧包（默认站姿/脚底 312，不被 A8 抢）');
  ok(pickSkinBackend({ pref: 'auto', frameReady: true, live2dReady: false }) === 'frame', 'auto：只有帧包');
  ok(pickSkinBackend({ pref: 'auto', frameReady: false, live2dReady: true }) === 'live2d', 'auto：没帧包才用 Live2D');
  ok(pickSkinBackend({ pref: 'frame', frameReady: false, live2dReady: true }) === 'live2d', 'frame：缺帧包 → Live2D');
  ok(pickSkinBackend({ pref: 'live2d', live2dReady: false, frameReady: true }) === 'frame', 'live2d：缺模型/Core → 帧包');
  ok(pickSkinBackend({ pref: 'live2d', live2dReady: false, frameReady: false }) === 'mesh', 'live2d：都没有 → mesh');
  ok(pickSkinBackend({ pref: 'frame', frameReady: false, live2dReady: false }) === 'mesh', 'frame：都没有 → mesh');
  ok(pickSkinBackend({ pref: 'evil', frameReady: false, live2dReady: false }) === 'mesh', '非法 pref 按 auto 处理');
  // P70-S5：hybrid 两层都在才混合；缺一层退能用的那层，再 mesh。
  ok(pickSkinBackend({ pref: 'hybrid', frameReady: true, live2dReady: true }) === 'hybrid', 'hybrid：两层都在 → hybrid');
  ok(pickSkinBackend({ pref: 'hybrid', frameReady: true, live2dReady: false }) === 'frame', 'hybrid：缺模型 → 帧包');
  ok(pickSkinBackend({ pref: 'hybrid', frameReady: false, live2dReady: true }) === 'live2d', 'hybrid：缺帧包 → Live2D');
  ok(pickSkinBackend({ pref: 'hybrid', frameReady: false, live2dReady: false }) === 'mesh', 'hybrid：两层都没有 → mesh');
  ok(pickSkinBackend({ pref: 'auto', frameReady: true, live2dReady: true }) === 'frame', 'auto 仍帧包优先（hybrid 不抢默认）');
  let empties = 0;
  for (const pref of ['auto', 'frame', 'live2d', 'hybrid', '', 'evil']) {
    for (const frameReady of [true, false]) {
      for (const live2dReady of [true, false]) {
        if (!pickSkinBackend({ pref, frameReady, live2dReady })) empties += 1;
      }
    }
  }
  ok(empties === 0, '任何组合都有可用后端（不白屏）');
}

// ── 4. /pet/skin 路由（假 runtime/state，不碰真实数据）──────────────────
const calls = [];
let runtimeSettings = { autoStart: true, enabled: true, scale: 0.9, skin: { id: 'ds-whale-girl', backend: 'auto', transitionMs: 200 } };
const runtime = {
  status: () => ({
    installed: true, running: true, pid: 4321, electronOk: true, appDir: 'D:/fake/pet-app',
    model: { id: 'aboutme' }, position: { x: 1, y: 2 }, lastError: '',
  }),
  settings: () => ({ ...runtimeSettings, skin: { ...runtimeSettings.skin } }),
  configure: (patch = {}) => {
    runtimeSettings = { ...runtimeSettings, ...patch, skin: { ...runtimeSettings.skin, ...(patch.skin || {}) } };
    return runtimeSettings;
  },
  start: async () => ({ ok: true, running: true }),
  stop: async () => ({ ok: true, running: false }),
  restart: async () => ({ ok: true, running: true }),
  resetPosition: () => ({ ok: true }),
};
const chat = { status: () => ({ chat: {}, role: {}, focus: { enabled: false } }), setFocus: () => ({ enabled: false }) };
const report = { backend: 'frame', live2dMotion: '', live2dExpression: '', feetOffset: 312, feetSource: 'mask', stale: false, at: 1700000000000 };
const petApi = { menuReport: () => report };
const handlers = createPetHandlers({
  API_PREFIX: '/api',
  json: (res, status, data) => { res.writeHead(status); res.end(JSON.stringify(data)); },
  readBody: async (req) => req.body || '{}',
  pluginLog() {},
  petRuntime: runtime, petChat: chat, petApi,
  STATE_DIR,
});
function makeReq(method = 'GET', body = null) {
  return { method, headers: { host: '127.0.0.1' }, body };
}
function makeRes() {
  return {
    status: 0,
    data: null,
    headers: {},
    writeHead(code, headers) { this.status = code; if (headers) this.headers = headers; },
    end(chunk) { try { this.data = JSON.parse(chunk); } catch { this.data = chunk; } },
  };
}
async function call(method, pathname, body = null) {
  const res = makeRes();
  await handlers.pet(makeReq(method, body), res, new URL(`http://127.0.0.1/api/pet${pathname}`));
  calls.push({ method, pathname, status: res.status, data: res.data });
  return res;
}

try {
  const status = await call('GET', '/status');
  ok(status.status === 200 && status.data?.skin?.id === 'ds-whale-girl', 'GET /status 带当前皮肤');
  ok(status.data?.skin?.installed === true && status.data?.skin?.backends?.live2d?.ready === true, '/status 皮肤已装 + 模型在位');
  ok(status.data?.skin?.settings?.backend === 'auto', '/status 皮肤后端默认 auto');
  ok(status.data?.skin?.running?.backend === 'frame' && status.data?.skin?.running?.feetOffset === 312,
    '/status 透传运行后端与脚底 312（默认站姿）');

  const skinGet = await call('GET', '/skin');
  ok(skinGet.status === 200 && skinGet.data?.ok === true && skinGet.data?.skin?.license?.commercialUse === false,
    'GET /skin 返回已装皮肤 + 非商用许可');
  ok(skinGet.data?.backends?.frame?.ready === true && skinGet.data?.backends?.frame?.pack === 'aboutme', 'GET /skin frame 后端就绪（aboutme）');
  ok(skinGet.data?.backends?.live2d?.ready === true && skinGet.data?.backends?.live2d?.model3 === 'c_0120.model3.json',
    'GET /skin live2d 后端就绪（模型在位）');
  ok(skinGet.data?.backends?.hybrid?.ready === true && skinGet.data?.backends?.hybrid?.directions === 'live2d',
    'GET /skin hybrid 后端就绪（帧包+模型）并带方向/表情/口型策略');
  ok(skinGet.data?.preview === true, 'GET /skin 报预览图存在');
  // P70-S5 phase 2：已装皮肤列表 + 页面换皮肤（只写 settings.skin.id/backend，不重启）。
  ok(Array.isArray(skinGet.data?.installedSkins) && skinGet.data.installedSkins.length === 2
    && skinGet.data.installedSkins.some((item) => item.id === 'ds-whale-girl')
    && skinGet.data.installedSkins.some((item) => item.id === 'genzai-whale'),
    'GET /skin 列出已装皮肤（ds-whale-girl / genzai-whale）');
  const oldEntry = (skinGet.data?.installedSkins || []).find((item) => item.id === 'genzai-whale');
  ok(oldEntry && oldEntry.suggestedBackend === 'frame' && oldEntry.backends?.live2d === false,
    '已装列表给出建议后端（纯帧包皮肤 → frame）');
  const switchOld = await call('POST', '/skin', JSON.stringify({ skinId: 'genzai-whale', backend: 'frame' }));
  ok(switchOld.status === 200 && runtimeSettings.skin.id === 'genzai-whale'
    && runtimeSettings.skin.backend === 'frame', 'POST /skin 换皮肤到 genzai-whale（写 id+backend）');
  const oldGet = await call('GET', '/skin');
  ok(oldGet.data?.id === 'genzai-whale' && oldGet.data?.installedSkins?.length === 2,
    'GET /skin 读回旧皮肤并保留已装列表');
  const switchOldNoModel = await call('POST', '/skin', JSON.stringify({ skinId: 'genzai-whale', backend: 'hybrid' }));
  ok(switchOldNoModel.status === 409 && switchOldNoModel.data?.code === 'PET_SKIN_NO_MODEL',
    '目标皮肤缺模型 → 409 PET_SKIN_NO_MODEL（不会写坏设置）');
  ok(runtimeSettings.skin.id === 'genzai-whale' && runtimeSettings.skin.backend === 'frame',
    '被拒绝的换皮肤不改设置');
  const backToGirl = await call('POST', '/skin', JSON.stringify({ skinId: 'ds-whale-girl', backend: 'auto' }));
  ok(backToGirl.status === 200 && runtimeSettings.skin.id === 'ds-whale-girl'
    && runtimeSettings.skin.backend === 'auto', 'POST /skin 换回 ds-whale-girl');
  const missingTarget = await call('POST', '/skin', JSON.stringify({ skinId: 'no-such-skin' }));
  ok(missingTarget.status === 409 && missingTarget.data?.code === 'PET_SKIN_NOT_FOUND' && missingTarget.data?.hint,
    '换不存在的皮肤 → 409 PET_SKIN_NOT_FOUND + hint');
  const badTargetId = await call('POST', '/skin', JSON.stringify({ skinId: 'Bad Id' }));
  ok(badTargetId.status === 400 && badTargetId.data?.code === 'PET_SKIN_BAD_ID',
    '非法皮肤 id → 400 PET_SKIN_BAD_ID');

  const preview = await call('GET', '/skin/preview');
  ok(preview.status === 200 && Buffer.isBuffer(preview.data) && preview.data.length > 10, 'GET /skin/preview 返回 PNG 字节');
  const previewHeaders = preview.headers || {};
  ok(String(previewHeaders['content-type'] || '').includes('image/png'), '/skin/preview 是 image/png');

  const switchLive2d = await call('POST', '/skin', JSON.stringify({ backend: 'live2d' }));
  ok(switchLive2d.status === 200 && switchLive2d.data?.ok === true && runtimeSettings.skin.backend === 'live2d',
    'POST /skin live2d：写入设置（热应用，不重启）');
  ok(switchLive2d.data?.settings?.backend === 'live2d' && switchLive2d.data?.hot === true, '返回归一后的 skin + hot 标记');
  const statusLive2d = await call('GET', '/skin');
  ok(statusLive2d.data?.settings?.backend === 'live2d', 'GET /skin 读回 live2d');

  const switchHybrid = await call('POST', '/skin', JSON.stringify({ backend: 'hybrid' }));
  ok(switchHybrid.status === 200 && runtimeSettings.skin.backend === 'hybrid' && switchHybrid.data?.settings?.backend === 'hybrid',
    'POST /skin hybrid：两层就绪时写入设置（热应用，不重启）');
  const switchBack = await call('POST', '/skin', JSON.stringify({ backend: 'auto' }));
  ok(switchBack.status === 200 && runtimeSettings.skin.backend === 'auto', 'POST /skin auto：回退到默认帧包优先');
  const switchFrame = await call('POST', '/skin', JSON.stringify({ backend: 'frame' }));
  ok(switchFrame.status === 200 && runtimeSettings.skin.backend === 'frame', 'POST /skin frame：只逐帧');

  const badBackend = await call('POST', '/skin', JSON.stringify({ backend: 'evil' }));
  ok(badBackend.status === 400 && badBackend.data?.code === 'PET_SKIN_BAD_BACKEND' && badBackend.data?.hint,
    '非法后端 → 400 PET_SKIN_BAD_BACKEND + hint');

  // 缺模型：live2d 不可切，但 auto/frame 仍可回退（不白屏）。
  fs.renameSync(path.join(MODEL_DIR, 'c_0120.model3.json'), path.join(MODEL_DIR, 'c_0120.model3.json.bak'));
  const noModelStatus = await call('GET', '/skin');
  ok(noModelStatus.data?.backends?.live2d?.ready === false && noModelStatus.data?.installed === true, '缺模型：skin 仍装，live2d.ready=false');
  const noModelSwitch = await call('POST', '/skin', JSON.stringify({ backend: 'live2d' }));
  ok(noModelSwitch.status === 409 && noModelSwitch.data?.code === 'PET_SKIN_NO_MODEL' && noModelSwitch.data?.hint,
    '缺模型切 live2d → 409 PET_SKIN_NO_MODEL + hint');
  const noModelHybrid = await call('POST', '/skin', JSON.stringify({ backend: 'hybrid' }));
  ok(noModelHybrid.status === 409 && noModelHybrid.data?.code === 'PET_SKIN_NO_MODEL' && noModelHybrid.data?.hint,
    '缺模型切 hybrid → 409 PET_SKIN_NO_MODEL + hint');
  const frameStillOk = await call('POST', '/skin', JSON.stringify({ backend: 'auto' }));
  ok(frameStillOk.status === 200 && runtimeSettings.skin.backend === 'auto', '缺模型仍能回退 auto（帧包）');
  fs.renameSync(path.join(MODEL_DIR, 'c_0120.model3.json.bak'), path.join(MODEL_DIR, 'c_0120.model3.json'));

  // 缺皮肤：installed=false，切 live2d 明确拒绝；frame/auto 仍可用。
  fs.renameSync(path.join(SKIN_DIR, 'skin.json'), path.join(SKIN_DIR, 'skin.json.bak'));
  const missing = await call('GET', '/skin');
  ok(missing.status === 200 && missing.data?.ok === false && missing.data?.installed === false, '缺 skin.json：installed=false（不报错、不白屏）');
  ok(Array.isArray(missing.data?.errors) && missing.data.errors.some((item) => /还没装皮肤/.test(item)), '缺皮肤 errors 带可读原因');
  const missingSwitch = await call('POST', '/skin', JSON.stringify({ backend: 'live2d' }));
  ok(missingSwitch.status === 409 && missingSwitch.data?.code === 'PET_SKIN_NOT_INSTALLED' && missingSwitch.data?.hint,
    '缺皮肤切 live2d → 409 PET_SKIN_NOT_INSTALLED + hint');
  const missingHybrid = await call('POST', '/skin', JSON.stringify({ backend: 'hybrid' }));
  ok(missingHybrid.status === 409 && missingHybrid.data?.code === 'PET_SKIN_NOT_INSTALLED' && missingHybrid.data?.hint,
    '缺皮肤切 hybrid → 409 PET_SKIN_NOT_INSTALLED + hint');
  fs.renameSync(path.join(SKIN_DIR, 'skin.json.bak'), path.join(SKIN_DIR, 'skin.json'));

  // 缺预览图 → 404 + code。
  fs.renameSync(path.join(SKIN_DIR, 'preview.png'), path.join(SKIN_DIR, 'preview.png.bak'));
  const noPreview = await call('GET', '/skin/preview');
  ok(noPreview.status === 404 && noPreview.data?.code === 'PET_SKIN_NO_PREVIEW', '缺预览图 → 404 PET_SKIN_NO_PREVIEW');
  fs.renameSync(path.join(SKIN_DIR, 'preview.png.bak'), path.join(SKIN_DIR, 'preview.png'));

  // 脚底量测透传：切到 live2d 后主进程报 251，页面/接口能看到。
  report.backend = 'live2d';
  report.live2dMotion = 'Idle';
  report.live2dExpression = '脸红';
  report.feetOffset = 251;
  report.feetSource = 'mask';
  const live2dReport = await call('GET', '/skin');
  ok(live2dReport.data?.running?.backend === 'live2d' && live2dReport.data?.running?.feetOffset === 251,
    'live2d 运行时报脚底 251（A8 桌前构图按掩膜贴地）');
  ok(live2dReport.data?.running?.motion === 'Idle' && live2dReport.data?.running?.expression === '脸红',
    '运行信息带 Live2D 动作/表情（只名字）');
  report.backend = 'frame';
  report.feetOffset = 312;
  report.live2dMotion = '';
  report.live2dExpression = '';
  const frameReport = await call('GET', '/skin');
  ok(frameReport.data?.running?.feetOffset === 312, '切回 frame 运行时报脚底 312（aboutme 站姿）');

  // P70-S7：页面诊断要能看出“请求后端 vs 实际后端/前台层/回退原因/哪层哪个动作失败/退到哪”。
  report.skinBackend = 'hybrid';
  report.hybridActiveLayer = 'live2d';
  report.hybridFallbackReason = 'frame-action-failed';
  report.packId = 'genzai-whale';
  report.packFallback = true;
  report.packFallbackReason = 'missing-file';
  report.runtime = {
    failureCount: 2, fallbackCount: 1, duplicates: 0, throttled: 0, trimmed: 0,
    lastFailure: { code: 'frame-video-error', layer: 'frame', action: 'walk', reason: 'decode', at: 1700000000000 },
    lastFallback: { from: 'frame', to: 'live2d', reason: 'frame-action-failed', action: 'walk', code: '', at: 1700000000001 },
    recent: [{ code: 'frame-video-error', layer: 'frame', action: 'walk', reason: 'decode', at: 1700000000000 }],
  };
  const diag = await call('GET', '/skin');
  ok(diag.data?.running?.requestedBackend === 'hybrid' && diag.data?.running?.backend === 'frame',
    'GET /skin 同时给请求后端（hybrid）与实际运行后端（frame）');
  ok(diag.data?.running?.activeLayer === 'live2d' && diag.data?.running?.fallbackReason === 'frame-action-failed',
    'GET /skin 给实际前台层与回退原因');
  ok(diag.data?.running?.packId === 'genzai-whale' && diag.data?.running?.packFallback === true
    && diag.data?.running?.packFallbackReason === 'missing-file', 'GET /skin 给帧包 id/启动回退原因');
  ok(diag.data?.running?.runtime?.lastFailure?.code === 'frame-video-error'
    && diag.data?.running?.runtime?.lastFailure?.action === 'walk'
    && diag.data?.running?.runtime?.lastFallback?.to === 'live2d',
  'GET /skin 透传运行诊断：哪层/哪个动作失败、退到哪');
  const statusDiag = await call('GET', '/status');
  ok(statusDiag.data?.skin?.running?.runtime?.lastFailure?.layer === 'frame', 'GET /status 的 skin.running 也带运行诊断');
  report.skinBackend = 'auto';
  report.hybridActiveLayer = '';
  report.hybridFallbackReason = '';
  report.packId = '';
  report.packFallback = false;
  report.packFallbackReason = '';
  report.runtime = null;

  const unknownSkinPath = await call('GET', '/skin/nope');
  ok(unknownSkinPath.status === 404, '未知 /skin/* 路径 → 404');
} catch (error) {
  failures += 1;
  console.error(`❌ 路由用例异常：${String(error?.stack || error)}`);
}

// ── 5. 脚底切换纯逻辑：manifest 312 ↔ A8 掩膜 251 ────────────────────────
{
  const aboutmeManifest = {
    schema: 1,
    ground: { feetOffset: 312, modelHeight: 340 },
    hit: { maskSize: 256 },
  };
  const manifestOnly = ground.resolveFeetOffset({ manifest: aboutmeManifest, mask: null, maskSize: 256, contentHeight: 340 });
  ok(manifestOnly.source === 'manifest' && manifestOnly.feetOffset === 312, '默认帧包脚底 = manifest 312');

  const mask = new Uint8Array(256 * 256);
  const maskRow = 188; // (188+1)/256*340 ≈ 251
  for (let x = 0; x < 256; x += 1) mask[maskRow * 256 + x] = 1;
  const live2dMask = ground.resolveFeetOffset({ manifest: aboutmeManifest, mask, maskSize: 256, contentHeight: 340 });
  ok(live2dMask.source === 'mask' && Math.abs(live2dMask.feetOffset - 251) <= 1,
    `live2d 掩膜优先量到 ≈251（实际 ${live2dMask.feetOffset}）`);

  const frameMask = new Uint8Array(256 * 256);
  const frameRow = 234; // (234+1)/256*340 ≈ 312
  for (let x = 0; x < 256; x += 1) frameMask[frameRow * 256 + x] = 1;
  const backToFrame = ground.resolveFeetOffset({ manifest: aboutmeManifest, mask: frameMask, maskSize: 256, contentHeight: 340 });
  ok(backToFrame.source === 'mask' && Math.abs(backToFrame.feetOffset - 312) <= 1,
    `切回帧包掩膜量到 ≈312（实际 ${backToFrame.feetOffset}）`);
  ok(Math.abs(live2dMask.feetOffset - backToFrame.feetOffset) >= 40, '两种形态脚底差 ≥40px（切后端要重新贴地，不是同一构图）');
}

// ── 6. 本机运行期素材（有才验；不进 git）─────────────────────────────────
{
  const realSkinFile = path.join(ROOT, 'data', 'pet', 'skins', 'ds-whale-girl', 'skin.json');
  const realModelDir = path.join(ROOT, 'data', 'pet', 'models', 'ds-whale-girl');
  const realCore = path.join(ROOT, 'data', 'pet', 'core', 'live2dcubismcore.min.js');
  const realPack = path.join(ROOT, 'data', 'pet', 'packs', 'aboutme', 'manifest.json');
  if (fs.existsSync(realSkinFile) && fs.existsSync(path.join(realModelDir, 'c_0120.model3.json'))) {
    const raw = JSON.parse(fs.readFileSync(realSkinFile, 'utf8'));
    const checked = normalizeSkinManifest(raw);
    ok(checked.ok === true, '运行期 ds-whale-girl/skin.json 通过 schema 2 校验', checked.errors.join('|'));
    ok(checked.skin.license.commercialUse === false && checked.skin.license.attribution.length > 10
      && checked.skin.license.sources.some((item) => /A8Chann/i.test(item)), '运行期许可：非商用 + 署名 + A8 来源');
    ok(fs.existsSync(path.join(realModelDir, 'LICENSE')) && fs.existsSync(path.join(realModelDir, 'NOTICE.md')),
      'A8 模型保留 LICENSE 与本项目 NOTICE（运行期）');
    ok(fs.existsSync(realCore) && fs.statSync(realCore).size >= 150000, 'Cubism Core 在 data/pet/core（≥150KB，不进 git）');

    const model3 = JSON.parse(fs.readFileSync(path.join(realModelDir, 'c_0120.model3.json'), 'utf8'));
    const motionGroups = new Set(Object.keys(model3.FileReferences?.Motions || {}));
    const expressionNames = new Set((model3.FileReferences?.Expressions || []).map((item) => String(item.Name || '')));
    ok(motionGroups.has('Idle') && motionGroups.size >= 8, `A8 模型 ${motionGroups.size} 组动作（含 Idle）`);
    ok(expressionNames.size >= 40, `A8 模型 ${expressionNames.size} 个表情`);
    const frameActions = fs.existsSync(realPack)
      ? new Set((JSON.parse(fs.readFileSync(realPack, 'utf8')).actions || []).map((item) => String(item.id)))
      : null;
    let badFrame = 0;
    let badLive2d = 0;
    let badExpression = 0;
    for (const [semantic, mapping] of Object.entries(checked.skin.actions)) {
      if (mapping.frame && frameActions && !frameActions.has(mapping.frame)) { badFrame += 1; console.error(`  frame 缺动作：${semantic}→${mapping.frame}`); }
      if (mapping.live2d && !motionGroups.has(mapping.live2d)) { badLive2d += 1; console.error(`  live2d 缺动作：${semantic}→${mapping.live2d}`); }
    }
    for (const [semantic, name] of Object.entries(checked.skin.expressions)) {
      if (!expressionNames.has(name)) { badExpression += 1; console.error(`  live2d 缺表情：${semantic}→${name}`); }
    }
    if (frameActions) ok(badFrame === 0, '皮肤 frame 动作全部能在 aboutme manifest 找到（无死映射）');
    ok(badLive2d === 0, '皮肤 live2d 动作全部能在 A8 model3 找到（无死映射）');
    ok(badExpression === 0, '皮肤表情全部能在 A8 model3 找到（无死映射）');
    ok(checked.skin.actions.idle && checked.skin.actions.idle.frame && checked.skin.actions.idle.live2d, 'idle 两边都有映射');
  } else {
    ok(true, '未装运行期皮肤素材 → 跳过本机素材交叉校验（校验器/路由/回退已覆盖）');
  }
}

// ── P69：Live2D 后端 reduced-motion 真正生效（dt=0 停帧，与 frame/mesh 同口径）──
{
  const source = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'pet-app',
    'src', 'renderer', 'engine', 'live2d-engine.js'), 'utf8');
  ok(/model\.update\(reducedMotion \? 0 : dt\)/.test(source),
    'reduced-motion 时 model.update(0)：idle motion/physics 不再推进');
  ok(/setReducedMotion\(next\)\s*\{\s*reducedMotion = next === true;/.test(source),
    '运行中 setReducedMotion 能切换（matchMedia change 会调它）');
}

try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
if (failures > 0) {
  console.error(`\n❌ test-pet-skin 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-pet-skin 通过');
