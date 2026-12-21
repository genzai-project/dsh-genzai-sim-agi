/**
 * @file lib/routes/pet.js
 * @role 桌宠页 API：状态/启停/设置/Electron/位置（走现有回环 + 会话鉴权）
 * @exports createPetHandlers
 * @depends pet-runtime.js, electron-runtime.js, plugin-utils.js
 * @note P66-R1：从 routes/voice-pet.js 拆出的桌宠控制面；第三方安装器端点已退役。
 * @ai 新端点先写 service 再写 route；失败一律 {ok:false,code,error,hint}。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonObject } from '../plugin-utils.js';
import { detectElectronPath, installElectronRuntime, electronDownloadUrl, ELECTRON_VERSION } from '../electron-runtime.js';
import {
  ICONS, MOUSE_PERMISSION, HOTKEY, ARC, WORKBENCH_SECTIONS,
  workbenchSnapshot, saveWorkbenchDoc, importPackManifest, exportPackManifest,
} from '../pet-menu.js';
import { DEFAULT_PET_LINES } from '../pet-lines.js';
import { normalizeSkinManifest, PET_SKIN_BACKENDS } from '../pet-config.js';

/** 只接受 POST 的端点（GET 打上来回 405，未知路径回 404）。 */
const POST_ONLY = new Set([
  '/start', '/stop', '/restart', '/settings', '/reset-position', '/focus', '/electron-detect',
  '/electron-install', '/chat-test', '/debug-state',
  // P66-S4：眼睛调试端点（页面按钮触发；真机图标菜单 S5 再做）。
  '/debug-shot', '/debug-vision', '/debug-foreground',
  // P66-S5：轻工作台保存 / 桌宠包导入。
  '/workbench/motions', '/workbench/lines', '/pack/import',
  // P67-S5：皮肤后端切换（auto/frame/live2d）。
  '/skin',
  // P66-S6：台词保存/恢复、主循环推一句、偷看测试、桌面新文件观察开关。
  '/lines', '/lines/reset', '/push-test', '/debug-peek', '/file-watch',
  // P72-S2：统一动作图（姿势/路线请求、自动活动开关、打断/续播；查状态走 GET /motion）。
  '/motion',
]);

/** P72-S9：旧内置 whale-maid 已归档；页面静态预览/状态展示使用占位小鱼（真实形象由当前皮肤 genzai-v4/flash-next 运行期提供）。 */
const PET_MODEL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'pet-app', 'assets', 'models', 'placeholder');

function readBuiltinModel() {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(PET_MODEL_DIR, 'manifest.json'), 'utf8'));
    const art = manifest.art && typeof manifest.art === 'object' ? manifest.art : {};
    const canvas = art.canvas && typeof art.canvas === 'object' ? art.canvas : {};
    const size = Array.isArray(art.size) ? art.size : [];
    const grid = manifest.model && manifest.model.grid ? manifest.model.grid : {};
    return {
      id: String(manifest.id || 'placeholder'),
      name: String(manifest.name || '占位小鱼'),
      backend: String(manifest.backend || 'placeholder'),
      width: Math.round(Number(canvas.w) || Number(size[0]) || 256),
      height: Math.round(Number(canvas.h) || Number(size[1]) || 256),
      cols: Math.round(Number(grid.cols) || 24),
      rows: Math.round(Number(grid.rows) || 44),
      license: String(manifest.license?.name || ''),
      preview: String(manifest.preview || art.preview || 'fish.png'),
    };
  } catch {
    return { id: 'placeholder', name: '占位小鱼', backend: 'placeholder', width: 256, height: 256, cols: 24, rows: 44, license: '待确认（本项目自制占位图，D-06 确认前不随公开包）', preview: 'fish.png' };
  }
}

function serveFile(res, file, type) {
  try {
    const data = fs.readFileSync(file);
    res.writeHead(200, {
      'content-type': type,
      'content-length': data.length,
      'cache-control': 'no-store',
    });
    res.end(data);
  } catch {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: '预览图不存在' }));
  }
}

export function createPetHandlers(deps) {
  const {
    API_PREFIX, json, readBody, pluginLog = () => {},
    petRuntime, petChat = null, petApi = null, STATE_DIR = '',
  } = deps;
  // P66-S4：眼睛服务挂在 petApi 上（宿主只装配一次；页面/桌宠共用同一份状态）。
  const desktop = petApi?.desktop || null;
  const vision = petApi?.vision || null;
  // P66-S6：pet-brain 是延迟回填的，取的时候再拿，别在装配期缓存 null。
  const brainOf = () => (petApi?.getBrain ? petApi.getBrain() : petApi?.brain) || null;

  // Electron 下载是长任务：页面轮询 /pet/status 里的 electronJob 就够了，不另开任务系统。
  let electronJob = null;

  // ── P67-S5：皮肤包（schema 2，运行期 data/pet/skins/<id>/）─────────────────
  // 页面只读/切后端；素材与 skin.json 都不进 git。缺皮肤 = 正常状态（沿用内置形象）。
  const SKIN_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
  const petRootDir = path.join(String(STATE_DIR || ''), 'pet');
  function skinSettings() {
    const current = petRuntime?.settings ? petRuntime.settings() : {};
    const skin = current.skin && typeof current.skin === 'object' ? current.skin : {};
    return {
      id: SKIN_ID_RE.test(String(skin.id || '')) ? String(skin.id) : 'genzai-v4',
      backend: PET_SKIN_BACKENDS.includes(String(skin.backend)) ? String(skin.backend) : 'auto',
      transitionMs: Math.round(Number.isFinite(Number(skin.transitionMs))
        ? Math.min(800, Math.max(0, Number(skin.transitionMs)))
        : 200),
    };
  }
  function skinPaths(id) {
    const dir = path.join(petRootDir, 'skins', id);
    return {
      dir,
      file: path.join(dir, 'skin.json'),
      preview: path.join(dir, 'preview.png'),
      modelDir: path.join(petRootDir, 'models', id),
    };
  }
  /** 按文件实际存在性判断这个皮肤的两层（页面换皮肤/建议后端用；不读大文件）。 */
  function skinReadiness(id, skin) {
    const paths = skinPaths(id);
    const modelRel = skin ? skin.backends.live2d.model3 : '';
    const modelFile = modelRel ? path.resolve(paths.modelDir, modelRel) : '';
    const modelInside = Boolean(modelFile) && modelFile.startsWith(`${paths.modelDir}${path.sep}`);
    let live2dReady = false;
    try { live2dReady = Boolean(modelInside) && fs.statSync(modelFile).isFile(); } catch { live2dReady = false; }
    const packId = skin && skin.backends && skin.backends.frame ? String(skin.backends.frame.pack || '') : '';
    const manifestRel = skin && skin.backends && skin.backends.frame ? String(skin.backends.frame.manifest || '') : '';
    let manifestFile = '';
    if (SKIN_ID_RE.test(packId)) manifestFile = path.join(petRootDir, 'packs', packId, 'manifest.json');
    else if (manifestRel) {
      const resolved = path.resolve(paths.dir, manifestRel);
      if (resolved.startsWith(`${paths.dir}${path.sep}`)) manifestFile = resolved;
    }
    let frameReady = false;
    if (manifestFile) {
      try { frameReady = fs.statSync(manifestFile).isFile() && fs.statSync(manifestFile).size > 0; } catch { frameReady = false; }
    }
    return { frameReady, live2dReady, hybridReady: frameReady && live2dReady };
  }
  /** 已装皮肤列表（页面“换皮肤”只列能通过 schema 的；含建议后端，旧 P68 仍可单独选）。 */
  function installedSkinList() {
    let names = [];
    try { names = fs.readdirSync(path.join(petRootDir, 'skins'), { withFileTypes: true }).filter((item) => item.isDirectory()).map((item) => item.name); } catch { names = []; }
    const list = [];
    for (const id of names) {
      if (!SKIN_ID_RE.test(id)) continue;
      const paths = skinPaths(id);
      let raw = null;
      try { raw = JSON.parse(fs.readFileSync(paths.file, 'utf8')); } catch { raw = null; }
      if (!raw) continue;
      const checked = normalizeSkinManifest(raw);
      if (!checked.ok || !checked.skin) continue;
      const skin = checked.skin;
      const ready = skinReadiness(id, skin);
      let preview = false;
      try { preview = fs.statSync(paths.preview).isFile(); } catch { preview = false; }
      const suggestedBackend = ready.hybridReady ? 'hybrid' : (ready.frameReady ? 'frame' : (ready.live2dReady ? 'live2d' : 'auto'));
      list.push({
        id,
        name: skin.name,
        version: skin.version,
        backends: { frame: ready.frameReady, live2d: ready.live2dReady, hybrid: ready.hybridReady },
        suggestedBackend,
        preview,
      });
    }
    const priority = ['genzai-v4'];
    list.sort((a, b) => {
      const ai = priority.indexOf(a.id);
      const bi = priority.indexOf(b.id);
      if (ai !== bi) return (ai < 0 ? 999 : ai) - (bi < 0 ? 999 : bi);
      return a.id.localeCompare(b.id);
    });
    return list;
  }
  function skinSnapshot() {
    const settings = skinSettings();
    const paths = skinPaths(settings.id);
    const errors = [];
    let raw = null;
    try {
      raw = JSON.parse(fs.readFileSync(paths.file, 'utf8'));
    } catch (error) {
      errors.push(error && error.code === 'ENOENT' ? `还没装皮肤（缺 ${paths.file}）` : String(error?.message ?? error).slice(0, 160));
    }
    const checked = raw ? normalizeSkinManifest(raw) : { ok: false, errors: [], skin: null };
    const skin = checked.skin;
    for (const item of checked.errors) if (!errors.includes(item)) errors.push(item);
    const modelRel = skin ? skin.backends.live2d.model3 : '';
    const modelFile = modelRel ? path.resolve(paths.modelDir, modelRel) : '';
    const modelInside = Boolean(modelFile) && modelFile.startsWith(`${paths.modelDir}${path.sep}`);
    let modelReady = false;
    try { modelReady = modelInside && fs.statSync(modelFile).isFile(); } catch { modelReady = false; }
    let preview = false;
    try { preview = fs.statSync(paths.preview).isFile(); } catch { preview = false; }
    const report = petApi?.menuReport ? petApi.menuReport() : null;
    // P68-S7：帧包待机 5 方向（方向名 → 动作 id），页面/诊断能直接看到；缺包就是空。
    let variants = {};
    const frameReady = Boolean(skin && (skin.backends.frame.pack || skin.backends.frame.manifest));
    const packId = skin && skin.backends && skin.backends.frame ? String(skin.backends.frame.pack || '') : '';
    if (packId) {
      try {
        const manifest = JSON.parse(fs.readFileSync(path.join(petRootDir, 'packs', packId, 'manifest.json'), 'utf8'));
        const ids = new Set((Array.isArray(manifest.actions) ? manifest.actions : []).map((item) => String(item && item.id || '')));
        for (const dir of ['front', 'left', 'right', 'up', 'down']) {
          if (ids.has(`idle-${dir}`)) variants[dir] = `idle-${dir}`;
        }
      } catch { variants = {}; }
    }
    const installed = Boolean(skin && checked.ok);
    const running = {
      backend: String(report?.backend || ''),
      motion: String(report?.live2dMotion || report?.action || ''),
      expression: String(report?.live2dExpression || ''),
      feetOffset: Math.round(Number(report?.feetOffset) || 0),
      feetSource: String(report?.feetSource || ''),
      idleVariant: String(report?.frameIdleVariant || ''),
      variantLoads: Number(report?.frameVariantLoads) || 0,
      stale: report?.stale === true,
      // P70-S5/P70-S7：请求后端 vs 实际后端/前台层、帧包回退、运行中失败回退诊断（全部已脱敏）。
      requestedBackend: String(report?.skinBackend || ''),
      activeLayer: String(report?.hybridActiveLayer || report?.backend || ''),
      fallbackReason: String(report?.hybridFallbackReason || report?.runtime?.lastFallback?.reason || ''),
      packId: String(report?.packId || ''),
      packFallback: report?.packFallback === true,
      packFallbackReason: String(report?.packFallbackReason || ''),
      // P70-S5 phase 2：请求皮肤 vs 实际运行皮肤（回退不改写 settings；差异只从诊断读）。
      requestedSkinId: String(report?.requestedSkinId || settings.id || ''),
      activeSkinId: String(report?.activeSkinId || ''),
      activeSkinName: String(report?.activeSkinName || ''),
      skinFallback: report?.skinFallback === true,
      skinFallbackReason: String(report?.skinFallbackReason || ''),
      // P71-S5：形态/大小/窗口（pro/flash/whale；页面/主循环只读）。
      form: String(report?.form || ''),
      bodyForm: String(report?.bodyForm || ''),
      // P77-FIX2：主人选的形态（auto/pro/flash）与“想用 flash 但不可用”的原因（页面只读）。
      formMode: ['auto', 'pro', 'flash'].includes(String(report?.formMode)) ? String(report.formMode) : '',
      formModeFallbackReason: String(report?.formModeFallbackReason || ''),
      formFlashAvailable: report?.formFlashAvailable === true,
      formFlashReason: String(report?.formFlashReason || ''),
      formSizes: report?.formSizes && typeof report.formSizes === 'object' ? report.formSizes : null,
      formSize: Number(report?.formSize) || 0,
      windowWidth: Number(report?.windowWidth) || 0,
      windowHeight: Number(report?.windowHeight) || 0,
      runtime: report?.runtime && typeof report.runtime === 'object' ? report.runtime : null,
    };
    return {
      ok: installed,
      id: settings.id,
      installed,
      skin,
      settings,
      // P68-S7：后端/脚底/变体放进状态（页面与收口诊断共用一套字段）。
      backend: running.backend,
      feetOffset: running.feetOffset,
      feetSource: running.feetSource,
      variants,
      backends: {
        frame: { ready: frameReady, pack: skin ? skin.backends.frame.pack : '' },
        live2d: { ready: modelReady, model3: modelRel },
        // P70-S5：混合后端 = 帧包 + Live2D 两层都在；缺一层就由页面/POST 明确拒绝或回退。
        hybrid: {
          ready: Boolean(frameReady && modelReady && skin && skin.hybrid),
          directions: skin && skin.hybrid ? skin.hybrid.directions : '',
          expressions: skin && skin.hybrid ? skin.hybrid.expressions : '',
          mouth: skin && skin.hybrid ? skin.hybrid.mouth : '',
        },
      },
      // 桌宠每 15 秒上报诊断；backend 是它当前真正在用的渲染后端（含脚底量测）。
      running,
      // P70-S5 phase 2：页面“换皮肤”下拉（只读列表；写仍走 POST /skin）。
      installedSkins: installedSkinList(),
      preview,
      errors,
      hint: installed ? '' : '把 A8 Q 版模型与 skin.json 放到 data/pet/（运行期，不入库）；没有皮肤时仍用内置帧包/占位，不白屏。',
    };
  }

  async function handleStatus(res) {
    const base = petRuntime?.status ? petRuntime.status() : {};
    const chatStatus = petChat?.status ? petChat.status() : {};
    json(res, 200, {
      ok: true,
      ...base,
      installing: electronJob || null,
      electronVersion: ELECTRON_VERSION,
      electronDownloadUrl: electronDownloadUrl(),
      chat: chatStatus.chat,
      role: chatStatus.role,
      proactive: chatStatus.proactive,
      presence: chatStatus.presence,
      voice: chatStatus.voice,
      llm: chatStatus.llm,
      focus: chatStatus.focus,
      events: { ...(chatStatus.events || {}), hostFile: petApi?.hostFile || '' },
      lastError: base.lastError || chatStatus.lastError || '',
      modelInfo: readBuiltinModel(),
      // S3：页面「状态」卡显示当前 9 相位；S6 换成 supervisor 真状态。
      phase: petApi?.phase ? petApi.phase() : null,
      petState: petApi?.petState ? petApi.petState() : null,
      brain: brainOf()?.stateForPage ? brainOf().stateForPage() : null,
      // P67-S5：当前皮肤/后端（页面“形象与动作”卡；不含素材内容）。
      skin: skinSnapshot(),
      // P71-S8：电脑权限（只读；授权/续期/收回/先问确认走 /pet/computer）。
      computer: petApi?.computer?.status ? petApi.computer.status() : null,
      // P72-S2：统一动作图状态（姿势/循环/边/路线/图修订/自动/回退；白名单已归一）。
      motion: petApi?.motionStatus ? petApi.motionStatus() : null,
    });
  }

  async function pet(req, res, url) {
    const suffix = url.pathname.slice(`${API_PREFIX}/pet`.length) || '/status';
    const method = String(req.method || 'GET').toUpperCase();
    try {
      if (method === 'GET' && (suffix === '/status' || suffix === '/')) {
        await handleStatus(res);
        return;
      }
      if (method === 'GET' && suffix === '/preview') {
        const info = readBuiltinModel();
        serveFile(res, path.join(PET_MODEL_DIR, info.preview), 'image/png');
        return;
      }
      // P67-S5：皮肤状态 / 预览图 / 切后端（运行期；缺皮肤时如实报 code/hint）。
      if (method === 'GET' && suffix === '/skin') {
        json(res, 200, skinSnapshot());
        return;
      }
      if (method === 'GET' && suffix === '/skin/preview') {
        const snapshot = skinSnapshot();
        if (!snapshot.preview) {
          json(res, 404, {
            ok: false, code: 'PET_SKIN_NO_PREVIEW',
            error: '还没有皮肤预览图',
            hint: '跑一次桌宠皮肤截图，或把 preview.png 放进 data/pet/skins/<id>/',
          });
          return;
        }
        serveFile(res, skinPaths(snapshot.id).preview, 'image/png');
        return;
      }
      // P66-S4：眼睛卡（前台摘要/打码设置/最近一次试拍/最近一次看图）。
      if (method === 'GET' && suffix === '/desktop') {
        if (!desktop?.stateForPage) { json(res, 501, { ok: false, code: 'PET_EYES_NOT_READY', error: '眼睛服务未就绪', hint: '重启 DSH 后再试' }); return; }
        json(res, 200, desktop.stateForPage());
        return;
      }
      // P66-S5：功能键（8+1 图标、激活方式、鼠标权限只说明、当前模型）。
      if (method === 'GET' && suffix === '/menu') {
        const current = petRuntime?.settings ? petRuntime.settings() : {};
        const menu = current.menu && typeof current.menu === 'object' ? current.menu : {};
        json(res, 200, {
          ok: true,
          icons: ICONS,
          mousePermission: MOUSE_PERMISSION,
          activation: menu.activation || 'double',
          hotkey: menu.hotkey || HOTKEY,
          tooltips: menu.tooltips !== false,
          arc: ARC,
          model: readBuiltinModel(),
          diagnostics: petApi?.menuReport ? petApi.menuReport() : null,
          computer: petApi?.computer?.status ? petApi.computer.status() : null,
          hint: '右键连点两下开菜单（电脑权限授权期间=立即收回并中止任务）；Ctrl+单击或 Ctrl+Alt+M 直接开。',
        });
        return;
      }
      // P71-S8：电脑权限（页面 技能→桌宠 的电脑权限卡；读租约/倒计时/待确认步骤）。
      if (method === 'GET' && suffix === '/computer') {
        if (!petApi?.computer?.status) { json(res, 501, { ok: false, code: 'PET_COMPUTER_NOT_READY', error: '电脑权限服务未就绪', hint: '重启 DSH 后再试' }); return; }
        json(res, 200, petApi.computer.status());
        return;
      }
      // P66-S5：轻工作台架子（形象/动作映射/台词/眼睛/诊断/桌宠包）。只读；保存走 POST。
      if (method === 'GET' && suffix === '/workbench') {
        json(res, 200, workbenchSnapshot({
          stateDir: STATE_DIR,
          modelInfo: readBuiltinModel(),
          diagnostics: petApi?.menuReport ? petApi.menuReport() : null,
        }));
        return;
      }
      if (method === 'GET' && suffix === '/pack/export') {
        json(res, 200, exportPackManifest(STATE_DIR, url.searchParams.get('id') || 'genzai-v4'));
        return;
      }
      // 只服务**打码后**的 PNG；图只在内存（keepShots 才有落盘副本）。没有图就 404。
      if (method === 'GET' && suffix === '/shot/preview') {
        const current = desktop?.shotPng ? desktop.shotPng() : null;
        if (!current || !Buffer.isBuffer(current.png) || !current.png.length) {
          json(res, 404, { ok: false, code: 'PET_SHOT_EMPTY', error: '还没有试拍预览', hint: '先点「试拍」' });
          return;
        }
        try {
          res.writeHead(200, {
            'Content-Type': 'image/png',
            'Content-Length': String(current.png.length),
            'Cache-Control': 'no-store',
            'X-Pet-Shot': String(current.id || '').slice(0, 64),
          });
          res.end(current.png);
        } catch {}
        return;
      }
      if (method === 'GET' && suffix === '/settings') {
        json(res, 200, { ok: true, settings: petRuntime?.settings ? petRuntime.settings() : {} });
        return;
      }
      // P66-S6：当前聚合状态（相位/心情/安静/允许/最近事件；不含正文/文件名）。
      if (method === 'GET' && suffix === '/state') {
        const brain = brainOf();
        if (!brain?.stateForPage) { json(res, 501, { ok: false, code: 'PET_BRAIN_NOT_READY', error: '桌宠大脑未就绪', hint: '重启 DSH 后再试' }); return; }
        json(res, 200, brain.stateForPage());
        return;
      }
      // P66-S6：台词（只读内置/已存；保存/恢复默认走 POST）。
      if (method === 'GET' && suffix === '/lines') {
        const brain = brainOf();
        if (!brain?.getLinesDoc) { json(res, 501, { ok: false, code: 'PET_BRAIN_NOT_READY' }); return; }
        json(res, 200, { ok: true, lines: brain.getLinesDoc(), defaults: DEFAULT_PET_LINES, limits: brain.LINE_LIMITS });
        return;
      }
      // P72-S2：统一动作图只读状态（与 /pet/status.motion、/pet-api/motion 同源）。
      if (method === 'GET' && suffix === '/motion') {
        if (!petApi?.motionStatus) { json(res, 501, { ok: false, code: 'PET_MOTION_NOT_READY', error: '动作图状态未就绪', hint: '等桌宠启动后重试' }); return; }
        json(res, 200, petApi.motionStatus());
        return;
      }
      if (method !== 'POST') {
        if (method === 'GET' && !POST_ONLY.has(suffix)) { json(res, 404, { ok: false, error: `未知桌宠接口：${suffix}` }); return; }
        json(res, 405, { ok: false, error: '只支持 GET/POST' });
        return;
      }
      const body = await readJsonObject(readBody, req);

      // P72-S2：统一动作图（页面动作链卡用）：高层意图请求走 brain.homePet（同安静/冷却/闸门）；
      // 运行时控制（auto / 打断 / 续播 / 暂停计时 / context）走 brain.requestMotion → 桌宠 directive kind='motion'。
      // 失败一律带 code/error/hint；不假装播了（真正是否播成看 /pet/motion 状态回执）。
      if (suffix === '/motion') {
        const op = String(body?.op || '').trim().toLowerCase();
        const source = String(body?.source || 'page').slice(0, 24);
        const brain = brainOf();
        const motionHint = 'GET 查状态；POST op=pose/route/motion/auto/auto-follow/interrupt/resume/pause/resume-pause/context/status';
        if (op === 'status') { json(res, 200, petApi?.motionStatus ? petApi.motionStatus() : { ok: true, reported: false }); return; }
        if (op === 'pose' || op === 'route' || op === 'motion') {
          if (!brain?.homePet) { json(res, 501, { ok: false, code: 'PET_BRAIN_NOT_READY', error: '桌宠大脑未就绪', hint: '重启 DSH 后再试' }); return; }
          let motionText = op === 'motion' ? String(body?.motion || '').trim().toLowerCase() : '';
          if (!motionText) {
            const id = String(body?.id || '').trim().toLowerCase();
            if (!/^[a-z][a-z0-9-]{0,31}$/.test(id)) { json(res, 400, { ok: false, code: 'PET_MOTION_BAD_ID', error: '姿势/路线 id 不合法', hint: '形如 [a-z][a-z0-9-]' }); return; }
            motionText = `${op}:${id}`;
          }
          if (!/^(?:pose|route|chain):[a-z][a-z0-9-]{0,31}$/.test(motionText)) {
            json(res, 400, { ok: false, code: 'PET_MOTION_BAD_MOTION', error: 'motion 写法不合法', hint: 'pose:<id> / route:<id> / chain:<旧链id>' });
            return;
          }
          const result = brain.homePet({ action: 'pose', motion: motionText, seconds: body?.seconds, source });
          const { directive: _directive, ...pub } = result || {};
          json(res, pub.ok === true ? 200 : 409, { ...pub, action: 'pose', motion: motionText });
          return;
        }
        if (['auto', 'auto-follow', 'interrupt', 'resume', 'pause', 'resume-pause', 'context'].includes(op)) {
          if (!brain?.requestMotion) { json(res, 501, { ok: false, code: 'PET_BRAIN_NOT_READY', error: '桌宠大脑未就绪', hint: '重启 DSH 后再试' }); return; }
          const result = brain.requestMotion(op, { value: body?.value, reason: body?.reason, tags: body?.tags, source });
          const { directive: _directive, ...pub } = result || {};
          json(res, pub.ok === true ? 200 : 409, pub);
          return;
        }
        json(res, 400, { ok: false, code: 'PET_MOTION_BAD_OP', error: `未知动作图操作：${op || '（空）'}`, hint: motionHint });
        return;
      }

      if (suffix === '/start') {
        json(res, 200, await petRuntime.start());
        return;
      }
      if (suffix === '/stop') {
        // P71-S8：停止桌宠 = 收回电脑权限（授权只在她运行时有效）。
        try { petApi?.computer?.revoke?.({ reason: 'pet_stop', source: 'page' }); } catch {}
        json(res, 200, await petRuntime.stop());
        return;
      }
      if (suffix === '/restart') {
        try { petApi?.computer?.revoke?.({ reason: 'pet_restart', source: 'page' }); } catch {}
        json(res, 200, await petRuntime.restart());
        return;
      }
      if (suffix === '/settings') {
        const patch = body && typeof body === 'object' ? body.settings || body : {};
        const next = petRuntime.configure(patch);
        json(res, 200, { ok: true, settings: next });
        return;
      }
      // P71-S8：页面电脑权限操作：授权/续期/立即收回/先问确认（允许这一步 / 拒绝）。
      if (suffix === '/computer') {
        const computer = petApi?.computer;
        if (!computer) { json(res, 501, { ok: false, code: 'PET_COMPUTER_NOT_READY', error: '电脑权限服务未就绪', hint: '重启 DSH 后再试' }); return; }
        const action = String(body?.action || '');
        const source = String(body?.source || 'page').slice(0, 24);
        let result;
        if (action === 'grant') result = computer.grant({ source });
        else if (action === 'renew') result = computer.renew({ source });
        else if (action === 'revoke') result = computer.revoke({ reason: String(body?.reason || 'page'), source });
        else if (action === 'approve' || action === 'deny') result = computer.decideApproval(action === 'approve' ? 'allow' : 'deny');
        // P71-S9：主人暂停/继续/取消电脑任务（取消=中止 + 收回授权，与右键急停同一安全语义）。
        else if (action === 'pause') result = computer.pauseTask ? computer.pauseTask({ source }) : null;
        else if (action === 'resume') result = computer.resumeTask ? await computer.resumeTask({ source }) : null;
        else if (action === 'cancel') result = computer.cancelTask ? computer.cancelTask({ source }) : null;
        else {
          json(res, 400, { ok: false, code: 'PET_COMPUTER_BAD_ACTION', error: '电脑权限动作只能是 grant / renew / revoke / approve / deny / pause / resume / cancel', hint: '' });
          return;
        }
        json(res, result?.ok === false ? 409 : 200, { ...result, action });
        return;
      }
      // P67-S5：切皮肤后端（auto/frame/live2d；P70-S5 加 hybrid）。只写设置；桌宠 5 秒内热应用，不重启。
      if (suffix === '/skin') {
        const snapshot = skinSnapshot();
        const requested = body?.backend ?? body?.skin?.backend;
        if (requested !== undefined && !PET_SKIN_BACKENDS.includes(String(requested))) {
          json(res, 400, {
            ok: false, code: 'PET_SKIN_BAD_BACKEND',
            error: `后端只能是 ${PET_SKIN_BACKENDS.join(' / ')}`,
            hint: 'auto = 帧包优先；live2d = Q 版 Live2D 模型；frame = 只逐帧；hybrid = Live2D 实时层 + 帧包动作层',
          });
          return;
        }
        const requestedText = String(requested);
        const wantsLive2d = requestedText === 'live2d' || requestedText === 'hybrid';
        // P70-S5 phase 2：页面可同时切皮肤（skinId）。未传 skinId 时保持旧语义（只切当前皮肤后端）。
        const skinIdRaw = body?.skinId ?? body?.skin?.id ?? body?.id;
        let targetId = snapshot.settings.id;
        let targetSkin = snapshot.skin;
        let targetReady = {
          live2d: snapshot.backends.live2d.ready === true,
          frame: snapshot.backends.frame.ready === true,
        };
        if (skinIdRaw !== undefined) {
          const wantedId = String(skinIdRaw || '').trim();
          if (!SKIN_ID_RE.test(wantedId)) {
            json(res, 400, {
              ok: false, code: 'PET_SKIN_BAD_ID',
              error: '皮肤标识不合法',
              hint: '只允许小写字母、数字和短横线（最多 32 位）',
            });
            return;
          }
          targetId = wantedId;
          if (wantedId !== snapshot.settings.id) {
            const paths = skinPaths(wantedId);
            let raw = null;
            try { raw = JSON.parse(fs.readFileSync(paths.file, 'utf8')); } catch { raw = null; }
            if (!raw) {
              json(res, 409, {
                ok: false, code: 'PET_SKIN_NOT_FOUND',
                error: '没找到这套皮肤',
                hint: '先安装皮肤文件；缺皮肤时桌宠会继续用可用形象，不会白屏',
              });
              return;
            }
            const checkedTarget = normalizeSkinManifest(raw);
            if (!checkedTarget.ok || !checkedTarget.skin) {
              json(res, 409, {
                ok: false, code: 'PET_SKIN_BAD_SKIN',
                error: '这套皮肤文件不完整',
                hint: 'skin.json 需要 schema 2、id 与目录一致、至少一个可用后端（帧包或 Live2D）',
              });
              return;
            }
            targetSkin = checkedTarget.skin;
            const ready = skinReadiness(wantedId, targetSkin);
            targetReady = { live2d: ready.live2dReady, frame: ready.frameReady };
          }
        }
        if (wantsLive2d && !targetSkin) {
          json(res, 409, {
            ok: false, code: 'PET_SKIN_NOT_INSTALLED',
            error: '还没装皮肤',
            hint: 'skin.json 放 data/pet/skins/<id>/，模型放 data/pet/models/<id>/（运行期，不入库）',
          });
          return;
        }
        if (wantsLive2d && !targetReady.live2d) {
          json(res, 409, {
            ok: false, code: 'PET_SKIN_NO_MODEL',
            error: '皮肤缺 Live2D 模型',
            hint: '把 model3.json 与 moc3/贴图/动作/表情放进 data/pet/models/<id>/（运行期，不入库）',
          });
          return;
        }
        if (requestedText === 'hybrid' && !targetReady.frame) {
          json(res, 409, {
            ok: false, code: 'PET_SKIN_NO_FRAME',
            error: '混合后端缺帧包',
            hint: 'skin.json 的 backends.frame 要指向一个帧包；混合 = Live2D 实时层 + 帧包动作层',
          });
          return;
        }
        if (!petRuntime?.configure) {
          json(res, 501, { ok: false, code: 'PET_RUNTIME_NOT_READY', error: '桌宠运行时未就绪', hint: '重启 DSH 后再试' });
          return;
        }
        const nextSkin = {
          ...snapshot.settings,
          ...(skinIdRaw !== undefined ? { id: targetId } : {}),
          ...(requested !== undefined ? { backend: String(requested) } : {}),
        };
        petRuntime.configure({ skin: nextSkin });
        json(res, 200, {
          ok: true,
          skin: targetSkin,
          settings: skinSettings(),
          installedSkins: installedSkinList(),
          hot: true,
          hint: '桌宠每 5 秒拉一次设置，切皮肤/后端会热应用（200ms 过渡）；切到 Live2D/hybrid 首次会加载 pixi/Core（运行期 data/pet/core/）',
        });
        return;
      }
      if (suffix === '/reset-position') {
        json(res, 200, { ok: true, ...petRuntime.resetPosition() });
        return;
      }
      if (suffix === '/focus') {
        if (!petChat?.setFocus) { json(res, 501, { ok: false, error: '对话服务未就绪' }); return; }
        const state = petChat.setFocus(body.enabled === true, body.source || 'settings');
        json(res, 200, { ok: true, focus: state });
        return;
      }
      if (suffix === '/electron-detect') {
        const detected = detectElectronPath({ stateDir: STATE_DIR });
        if (detected) { try { petRuntime.configure({ electronPath: detected }); } catch {} }
        json(res, 200, {
          ok: Boolean(detected), electronPath: detected,
          error: detected ? '' : '本机没找到 Electron，可点「下载 Electron」自动装',
        });
        return;
      }
      if (suffix === '/electron-install') {
        electronJob = { phase: '准备下载 Electron', progress: 0, error: null };
        const onProgress = (pct, phase) => {
          if (!electronJob) return;
          electronJob = { ...electronJob, progress: pct, phase: phase || electronJob.phase, updatedAt: Date.now() };
        };
        const source = ['github', 'mirror'].includes(String(body.source ?? '')) ? String(body.source) : 'auto';
        try {
          const result = await installElectronRuntime({ stateDir: STATE_DIR, log: (m) => pluginLog(m), source, onProgress });
          electronJob = { ...electronJob, phase: '完成', progress: 100 };
          if (result.electronPath) { try { petRuntime.configure({ electronPath: result.electronPath }); } catch {} }
          json(res, 200, result);
        } catch (error) {
          electronJob = { ...electronJob, phase: '失败', error: String(error?.message ?? error) };
          throw error;
        } finally {
          setTimeout(() => { electronJob = null; }, 60_000).unref?.();
        }
        return;
      }
      if (suffix === '/chat-test') {
        if (!petChat?.chat) { json(res, 501, { ok: false, error: '对话服务未就绪' }); return; }
        // 页面「发一条测试消息」：不占主动搭话额度，只验证人设/模型/语音链路。
        const result = await petChat.chat({ text: body.text || '在吗', modality: body.modality === 'voice' ? 'voice' : 'text' });
        if (result.ok && result.reply) {
          petChat.emit({
            type: 'reply',
            text: result.reply.text,
            modality: result.reply.modality,
            audioKey: result.reply.audio?.key || '',
            messageId: result.reply.id,
          });
        }
        json(res, result.ok ? 200 : 400, result);
        return;
      }
      // P66-S3：页面调试 9 相位（只写内存相位；桌宠 1.5s 内轮询 /pet-api/state 跟上）。
      if (suffix === '/debug-state') {
        if (!petApi?.setPhase) { json(res, 501, { ok: false, error: '桌宠状态服务未就绪' }); return; }
        const phase = body && body.phase !== undefined ? body.phase : body;
        const written = petApi.setPhase(phase, 'page');
        json(res, written.ok ? 200 : 400, written);
        return;
      }
      // P66-S4：眼睛调试端点（S4 用页面按钮；S5 再做相机图标）。
      if (suffix === '/debug-foreground') {
        if (!desktop?.requestForeground) { json(res, 501, { ok: false, code: 'PET_EYES_NOT_READY', error: '眼睛服务未就绪', hint: '重启 DSH 后再试' }); return; }
        json(res, 200, desktop.requestForeground());
        return;
      }
      if (suffix === '/debug-shot') {
        if (!desktop?.requestShot) { json(res, 501, { ok: false, code: 'PET_EYES_NOT_READY', error: '眼睛服务未就绪', hint: '重启 DSH 后再试' }); return; }
        const action = String(body?.action || 'capture');
        if (action === 'clear') {
          json(res, 200, { ok: true, ...desktop.clearShots() });
          return;
        }
        if (action === 'cancel') {
          json(res, 200, { ok: true, cancelled: true });
          return;
        }
        const requested = desktop.requestShot();
        if (!requested.ok) { json(res, 409, requested); return; }
        const waited = await desktop.waitShot(requested.request.id, 15000);
        if (!waited.ok) {
          json(res, waited.code === 'PET_SHOT_TIMEOUT' ? 504 : 400, waited);
          return;
        }
        json(res, 200, { ok: true, shot: waited.shot });
        return;
      }
      if (suffix === '/debug-vision') {
        if (!vision?.run) { json(res, 501, { ok: false, code: 'PET_VISION_NOT_READY', error: '看图服务未就绪', hint: '重启 DSH 后再试' }); return; }
        const result = await vision.run({ source: 'page' });
        json(res, result.ok ? 200 : (result.status || 400), result);
        return;
      }
      // P66-S6：台词保存/恢复默认。只收归一后的文档（≤60 字/句、最多 5 句/组）。
      if (suffix === '/lines' || suffix === '/lines/reset') {
        const brain = brainOf();
        if (!brain?.saveLines) { json(res, 501, { ok: false, code: 'PET_BRAIN_NOT_READY' }); return; }
        if (suffix === '/lines/reset') { json(res, 200, brain.resetLines()); return; }
        const doc = body?.lines && typeof body.lines === 'object' ? body.lines : body;
        const saved = brain.saveLines(doc);
        json(res, saved.ok ? 200 : 400, saved);
        return;
      }
      // P66-S6：页面“主循环推一句”测试——走同一条 home_pet 限额/安静/全屏闸门。
      if (suffix === '/push-test') {
        const brain = brainOf();
        if (!brain?.say) { json(res, 501, { ok: false, code: 'PET_BRAIN_NOT_READY' }); return; }
        const result = brain.say({ text: String(body?.text || '在呢。').slice(0, 120), source: 'page' });
        json(res, result.ok ? 200 : (result.code === 'PET_RATE_LIMIT' ? 429 : 409), result);
        return;
      }
      // P66-S6：页面“偷看她一眼”测试（不动真实桌面）。
      if (suffix === '/debug-peek') {
        const brain = brainOf();
        if (!brain?.triggerPeek) { json(res, 501, { ok: false, code: 'PET_BRAIN_NOT_READY' }); return; }
        json(res, 200, { ok: true, ...brain.triggerPeek('page') });
        return;
      }
      // P66-S6：桌面新文件观察开关（默认关；只读一级目录名字/大小/时间）。
      if (suffix === '/file-watch') {
        const brain = brainOf();
        if (!brain?.stateForPage) { json(res, 501, { ok: false, code: 'PET_BRAIN_NOT_READY' }); return; }
        const current = petRuntime?.settings ? petRuntime.settings() : {};
        const desktopFile = current.desktopFile && typeof current.desktopFile === 'object' ? current.desktopFile : {};
        const enabled = body?.enabled === true;
        const next = petRuntime?.configure
          ? petRuntime.configure({ desktopFile: { ...desktopFile, enabled } })
          : current;
        json(res, 200, { ok: true, desktopFile: next.desktopFile, fileWatch: brain.stateForPage().fileWatch });
        return;
      }
      // P66-S5：轻工作台保存（motions/lines 只收 JSON 对象，≤256KB，原子写）。
      if (suffix === '/workbench/motions' || suffix === '/workbench/lines') {
        const kind = suffix.endsWith('/motions') ? 'motions' : 'lines';
        const doc = body && Object.prototype.hasOwnProperty.call(body, 'doc') ? body.doc : body;
        const saved = saveWorkbenchDoc(STATE_DIR, kind, doc);
        json(res, saved.ok ? 200 : (saved.code === 'PET_WORKBENCH_TOO_BIG' ? 413 : 400), saved);
        return;
      }
      // P66-S5：桌宠包 manifest 导入（装到 data/pet/models/<id>/；不删素材、不覆盖用户文件）。
      if (suffix === '/pack/import') {
        const manifest = body?.manifest && typeof body.manifest === 'object' ? body.manifest : body;
        const imported = importPackManifest(STATE_DIR, manifest, { overwrite: body?.overwrite === true });
        json(res, imported.ok ? 200 : (imported.status || 400), imported);
        return;
      }
      json(res, 404, { ok: false, error: `未知桌宠接口：${suffix}` });
    } catch (error) {
      json(res, 400, { ok: false, error: String(error?.message ?? error) });
    }
  }

  return { pet };
}
