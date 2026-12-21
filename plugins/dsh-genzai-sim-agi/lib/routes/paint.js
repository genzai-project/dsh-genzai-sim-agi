/**
 * @file lib/routes/paint.js
 * @role P43 画画页 API：状态/工作流/作品库/参考图/回收站/收藏/设置/启动服务/上传/队列取消
 * @exports createPaintHandler
 * @note 只写 config.json 的 subsystems.paint；运行态（索引/收藏/回收站/缩略图）写 <数据根>/paint/。
 *       参考图上传只接受 PNG/JPEG/WebP，8MB 内；删除只移入回收站，可恢复。
 */
import { normalizePaintConfig, isLoopbackPaintUrl } from '../paint.js';
import { savePaintReference, listPaintReferences } from '../../../../src/paint-inbox.js';
import { PAINT_STYLES } from '../../../../src/paint-styles.js';

const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const DEFAULT_PAGE_SIZE = 40;

function paintBlock(config) {
  return config?.subsystems?.paint && typeof config.subsystems.paint === 'object' ? config.subsystems.paint : {};
}

function readBodyJson(body) {
  if (body && typeof body === 'object') return body;
  try { return JSON.parse(String(body || '{}')); } catch { return null; }
}

function pickParams(body = {}) {
  const keys = [
    'page', 'pageSize', 'mediaType', 'kind', 'model', 'character', 'characterId', 'unassigned', 'search',
    'favoriteOnly', 'dateFrom', 'dateTo', 'sort',
  ];
  const out = {};
  for (const key of keys) if (body[key] !== undefined) out[key] = body[key];
  return out;
}

export function createPaintHandler(deps) {
  const {
    json, readBody, paint, readQqConfig, saveQqConfig, fileStamp, isStale, QQ_CONFIG,
    readCurrentCharacter = () => null, pluginLog = () => {},
    library = null, apiPrefix = '/dsh-genzai-sim-agi/api',
    // P76-S6 R20：能力层只读状态（本地/DSH/已声明未注册云端来源的就绪、价格单位、额度与今日用量、统一作品库最近成品）。
    paintCenter = null,
  } = deps;
  for (const [name, value] of Object.entries({ json, readBody, paint, readQqConfig, saveQqConfig })) {
    if (!value) throw new Error(`createPaintHandler: 缺少依赖 ${name}`);
  }
  const mediaPath = `${String(apiPrefix || '').replace(/\/+$/, '')}/paint/media`;

  function stamps() {
    return { qq: typeof fileStamp === 'function' && QQ_CONFIG ? fileStamp(QQ_CONFIG) : null };
  }

  function mediaUrl(id, variant = 'full') {
    return `${mediaPath}?id=${encodeURIComponent(String(id || ''))}&variant=${variant}`;
  }

  function decorateItem(item) {
    if (!item || !item.id) return item;
    return { ...item, mediaUrl: mediaUrl(item.id, 'full'), thumbUrl: mediaUrl(item.id, 'thumb') };
  }

  function decoratePage(page) {
    if (!page || !Array.isArray(page.items)) return page;
    return { ...page, items: page.items.map(decorateItem) };
  }

  function urlParams(url) {
    const out = {};
    try {
      for (const key of ['page', 'pageSize', 'mediaType', 'kind', 'model', 'character', 'characterId', 'unassigned', 'search', 'favoriteOnly', 'dateFrom', 'dateTo', 'sort']) {
        const value = url?.searchParams?.get(key);
        if (value !== null && value !== undefined && value !== '') out[key] = value;
      }
      if (out.favoriteOnly !== undefined) out.favoriteOnly = out.favoriteOnly === '1' || out.favoriteOnly === 'true';
    } catch {}
    return out;
  }

  function libraryView(params = {}) {
    if (!library) return null;
    // P59-R14：「看谁的作品」——默认自己（当前角色）；`unassigned` 只看未归属；
    // `characterId='*'` 看全部；老的按角色名 `character` 仍兼容。
    const next = { ...(params || {}) };
    const rawUnassigned = next.unassigned;
    const unassigned = rawUnassigned === true || rawUnassigned === '1' || rawUnassigned === 'true';
    const rawScope = String(next.characterId ?? '').trim();
    delete next.unassigned;
    if (unassigned) {
      next.unassigned = true;
      delete next.characterId;
    } else if (rawScope === '*' || rawScope === 'all') {
      delete next.characterId;
    } else if (rawScope) {
      next.characterId = rawScope;
    } else if (!String(next.character ?? '').trim()) {
      const currentId = String(readCurrentCharacter?.()?.id ?? '').trim();
      if (currentId) next.characterId = currentId;
    }
    return decoratePage(library.query(next));
  }

  function referenceView(params = {}) {
    if (!library) return null;
    return decoratePage(library.references(params));
  }

  async function get(req, res, url) {
    try {
      const force = String(url?.searchParams?.get('force') ?? '') === '1';
      const status = await paint.status({ force });
      const qq = readQqConfig?.().config ?? {};
      const config = normalizePaintConfig(paintBlock(qq));
      const libPage = libraryView({ ...urlParams(url), pageSize: urlParams(url).pageSize || config.libraryPageSize || DEFAULT_PAGE_SIZE });
      const refPage = referenceView({
        page: url?.searchParams?.get('refPage') || 1,
        pageSize: url?.searchParams?.get('refPageSize') || 24,
        source: url?.searchParams?.get('refSource') || '',
        character: url?.searchParams?.get('refCharacter') || '',
        search: url?.searchParams?.get('refSearch') || '',
      });
      const storage = library ? library.storage() : null;
      const trash = library ? library.listTrash() : [];
      // P76-S6 R20：只读聚合；缺服务/出错不影响旧画画页字段（capabilities 为 null 时页面不渲染新卡片）。
      let capabilities = null;
      if (paintCenter && typeof paintCenter.status === 'function') {
        try { capabilities = await paintCenter.status(); } catch { capabilities = null; }
      }
      json(res, 200, {
        ok: true,
        ...status,
        config,
        ...(capabilities ? { capabilities } : {}),
        // P59-R14：画画页「看谁的作品」默认自己；这里把当前角色给页面显示选项名。
        currentCharacter: (() => {
          try {
            const cur = readCurrentCharacter?.();
            return cur ? { id: String(cur.id ?? ''), name: String(cur.name ?? '') } : null;
          } catch { return null; }
        })(),
        // 旧页面字段保留；P43 新页面读 library / referencesPage / storage / trash。
        references: refPage?.items ?? status.references ?? listPaintReferences({ config, limit: 5 }),
        outputs: status.outputs ?? paint.listOutputs(5),
        referencesPage: refPage,
        library: libPage,
        storage,
        trash,
        styles: PAINT_STYLES,
        stamps: stamps(),
      });
    } catch (error) {
      json(res, 500, { ok: false, code: error?.code || 'PAINT_STATUS', error: String(error?.message ?? error).slice(0, 400) });
    }
  }

  async function saveSettings(body, res) {
    const incoming = body?.settings && typeof body.settings === 'object' ? body.settings : {};
    if (incoming.gatewayUrl !== undefined && !isLoopbackPaintUrl(incoming.gatewayUrl)) {
      json(res, 400, {
        ok: false, code: 'PAINT_URL', error: '网关地址必须是本机回环（127.0.0.1 / localhost）',
        hint: '无界工作台只给本机用；不要填外网或局域网地址',
      });
      return;
    }
    if (incoming.comfyUrl !== undefined && !isLoopbackPaintUrl(incoming.comfyUrl)) {
      json(res, 400, {
        ok: false, code: 'PAINT_URL', error: 'ComfyUI 地址必须是本机回环（127.0.0.1 / localhost）',
        hint: 'ComfyUI 只给本机用；不要填外网或局域网地址',
      });
      return;
    }
    const qq = readQqConfig?.().config ?? {};
    const current = normalizePaintConfig(paintBlock(qq));
    const next = normalizePaintConfig({ ...current, ...incoming });
    const baseStamp = body?.baseStamp && typeof body.baseStamp === 'object' ? body.baseStamp : null;
    const currentStamps = stamps();
    if (baseStamp && typeof isStale === 'function') {
      const stale = ['qq'].filter((key) => isStale(baseStamp[key], currentStamps[key]));
      if (stale.length) {
        json(res, 409, {
          ok: false, code: 'CONFIG_STALE', error: `配置已被别处修改（${stale.join(' / ')}）`,
          hint: '点「重新读取」拿到最新配置后再改', stamps: currentStamps,
        });
        return;
      }
    }
    const saved = saveQqConfig({ subsystems: { paint: next } }, { baseStamp: baseStamp?.qq });
    if (saved?.conflict) {
      json(res, 409, { ok: false, code: 'CONFIG_STALE', error: '配置已被别处修改', hint: '点「重新读取」后再改' });
      return;
    }
    json(res, 200, { ok: true, config: next, stamps: stamps() });
  }

  async function upload(body, res) {
    const filename = String(body?.filename ?? '').trim();
    const data = String(body?.data ?? '').trim();
    if (!data) {
      json(res, 400, { ok: false, code: 'PAINT_UPLOAD', error: '缺少图片数据' });
      return;
    }
    const base64 = data.startsWith('data:') ? data.slice(data.indexOf(',') + 1) : data;
    let buffer;
    try { buffer = Buffer.from(base64.replace(/\s/g, ''), 'base64'); } catch { buffer = null; }
    if (!buffer || !buffer.length) {
      json(res, 400, { ok: false, code: 'PAINT_UPLOAD', error: '图片数据不是合法 base64' });
      return;
    }
    if (buffer.length > MAX_UPLOAD_BYTES) {
      json(res, 400, { ok: false, code: 'PAINT_TOO_LARGE', error: '图片太大（上限 8MB）', hint: '压到 8MB 以内再传' });
      return;
    }
    const qq = readQqConfig?.().config ?? {};
    const config = normalizePaintConfig(paintBlock(qq));
    const character = String(readCurrentCharacter?.()?.name ?? '').trim();
    const saved = savePaintReference({
      buffer, filename: filename || 'upload.png', source: '页面',
      character, caption: String(body?.caption ?? '').slice(0, 300), config,
    });
    if (!saved.ok) {
      json(res, 400, saved);
      return;
    }
    json(res, 200, {
      ok: true, ...saved,
      references: listPaintReferences({ config, limit: 5 }),
    });
  }

  function needLibrary(res) {
    if (library) return true;
    json(res, 503, {
      ok: false, code: 'PAINT_LIBRARY_OFF',
      error: '作品库服务没接好', hint: '重启 DSH 后再试；成片/参考图文件本身没动',
    });
    return false;
  }

  async function cancelQueue(body, res) {
    if (typeof paint.cancel !== 'function') {
      json(res, 503, { ok: false, code: 'PAINT_QUEUE_OFF', error: '队列服务没接好' });
      return;
    }
    const id = String(body?.id ?? '').trim();
    if (!id) {
      json(res, 200, { ok: true, queue: typeof paint.queue === 'function' ? paint.queue() : null });
      return;
    }
    try {
      const result = paint.cancel(id);
      json(res, 200, { ok: true, mode: 'cancel', ...result });
    } catch (error) {
      if (error?.code === 'PAINT_JOB_RUNNING' && typeof paint.abandon === 'function') {
        const result = paint.abandon(id);
        json(res, 200, { ok: true, mode: 'abandon', ...result });
        return;
      }
      throw error;
    }
  }

  function reply(res, result, okStatus = 200, errorStatus = 400) {
    const ok = result?.ok === true;
    json(res, ok ? okStatus : errorStatus, result || { ok: false, code: 'PAINT_LIBRARY_FAILED', error: '作品库操作没返回结果' });
  }

  return async function paintHandler(req, res, url) {
    if (req.method === 'GET') { await get(req, res, url); return; }
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'PAINT_METHOD', error: '只支持 GET/POST' });
      return;
    }
    let raw;
    try { raw = await readBody(req, 12 * 1024 * 1024); } catch {
      json(res, 400, { ok: false, code: 'PAINT_BODY', error: '请求体过大或读取失败' });
      return;
    }
    const body = readBodyJson(raw);
    if (!body) { json(res, 400, { ok: false, code: 'PAINT_BODY', error: '请求体不是合法 JSON' }); return; }
    const action = String(body.action ?? '').trim();
    try {
      if (action === 'settings') { await saveSettings(body, res); return; }
      if (action === 'refresh') { await get(req, res, new URL('http://127.0.0.1/?force=1')); return; }
      if (action === 'start-service') {
        await paint.startService();
        const status = await paint.status({ force: true });
        json(res, 200, { ok: true, service: status.service, queue: status.queue, config: status.config, stamps: stamps() });
        return;
      }
      if (action === 'upload') { await upload(body, res); return; }
      if (action === 'library') {
        if (!needLibrary(res)) return;
        json(res, 200, { ok: true, library: libraryView(pickParams(body)), storage: library.storage() });
        return;
      }
      if (action === 'favorite') {
        if (!needLibrary(res)) return;
        reply(res, library.favorite(body?.id, body?.favorite !== false));
        return;
      }
      if (action === 'trash') {
        if (!needLibrary(res)) return;
        reply(res, library.trashOutput(body?.id));
        return;
      }
      if (action === 'restore' || action === 'reference-restore') {
        if (!needLibrary(res)) return;
        reply(res, library.restoreTrash(body?.trashId ?? body?.id));
        return;
      }
      if (action === 'reference-trash') {
        if (!needLibrary(res)) return;
        reply(res, library.trashReference(body?.id));
        return;
      }
      if (action === 'rebuild-index') {
        if (!needLibrary(res)) return;
        const rebuilt = library.rebuild();
        json(res, 200, { ...rebuilt, storage: library.storage(), library: libraryView({ page: 1 }) });
        return;
      }
      if (action === 'cancel-queue') { await cancelQueue(body, res); return; }
      json(res, 400, { ok: false, code: 'PAINT_ACTION', error: `未知操作：${action || '(空)'}`, hint: '支持 settings / refresh / start-service / upload / library / favorite / trash / restore / reference-trash / reference-restore / rebuild-index / cancel-queue' });
    } catch (error) {
      pluginLog(`[paint] 页面操作失败：${String(error?.code || '')} ${String(error?.message ?? error).slice(0, 160)}`);
      json(res, 200, {
        ok: false, code: error?.code || 'PAINT_FAILED',
        error: String(error?.message ?? error).slice(0, 400), hint: String(error?.hint ?? '').slice(0, 400),
      });
    }
  };
}
