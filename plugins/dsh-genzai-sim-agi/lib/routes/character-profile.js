/**
 * @file lib/routes/character-profile.js
 * @role P59-R3：「对外资料」HTTP 路由
 *       GET/POST `/api/character-profile`（save / remove-avatar）
 *       POST     `/api/character-avatar`（原始字节上传，content-type 定 MIME）
 *       GET      `/api/character-avatar?id=`（字节流 + ETag + 304）
 * @exports createCharacterProfileHandlers
 * @depends ../character-profile-store.js（磁盘仓，由 index 装配并共用给手机网关）
 * @note 头像上传是**原始字节**，同源/回环/DSH connection 鉴权仍由 routes/register.js 统一把关；
 *       这里只做 MIME / 魔数 / ≤2MB / 固定文件名，绝不接受路径。
 *       响应只回文件基名、MIME、字节数、sha256 与同源地址，不回绝对路径。
 * @ai 改这里前：① 上传体必须自己限流限长（http-guard.readBody 超限会 destroy 连接，不能直接用）；
 *     ② 失败一律 `{ok:false, code, error, hint}`；③ 304 不能带 body；
 *     ④ 头像 GET 的 `Cache-Control: private, max-age=300` 与手机网关保持一致。
 */
import fs from 'node:fs';

import {
  AVATAR_MIMES,
  PROFILE_AVATAR_NOT_FOUND,
  PROFILE_AVATAR_TYPE,
  PROFILE_AVATAR_TOO_LARGE,
  PROFILE_INVALID,
  PROFILE_LIMITS,
} from '../../../../src/character-profile.js';

const AVATAR_CACHE_CONTROL = 'private, max-age=300';
const MAX_JSON_BYTES = 64 * 1024;

/** 把 store/handler 的错误统一成 JSON 里的字段（不带路径）。 */
function failBody(result) {
  return {
    ok: false,
    code: String(result?.code || 'PROFILE_INTERNAL'),
    error: String(result?.error || '资料没读出来'),
    hint: String(result?.hint || '刷新页面后重试'),
    ...(result?.owner ? { owner: result.owner } : {}),
  };
}

function statusOf(result, fallback = 500) {
  const status = Number(result?.status);
  return Number.isInteger(status) && status >= 200 && status < 600 ? status : fallback;
}

/**
 * 读原始请求体（带上限）。超限不 destroy 连接：先 drain 再回结构化错误。
 * @returns {Promise<Buffer>}
 */
function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const limit = Number(maxBytes) || PROFILE_LIMITS.avatarBytes;
    const declared = Number(req.headers?.['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      try { req.resume(); } catch {}
      reject({ code: PROFILE_AVATAR_TOO_LARGE, status: 413, error: `头像最多 ${Math.round(limit / 1024 / 1024)} MB`, hint: '把图片压小一点再上传' });
      return;
    }
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      fn(value);
    };
    const onData = (chunk) => {
      size += chunk.length;
      if (size > limit) {
        finish(reject, { code: PROFILE_AVATAR_TOO_LARGE, status: 413, error: `头像最多 ${Math.round(limit / 1024 / 1024)} MB`, hint: '把图片压小一点再上传' });
        try { req.resume(); } catch {}
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => finish(resolve, Buffer.concat(chunks));
    const onError = () => finish(reject, { code: PROFILE_INVALID, status: 400, error: '读取上传内容失败', hint: '重试一次' });
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

/**
 * @param {{store:object, json:Function, readBody:Function, pluginLog?:Function}} deps
 */
export function createCharacterProfileHandlers({ store, json, readBody, pluginLog = () => {} } = {}) {
  if (!store || typeof store.read !== 'function' || typeof store.save !== 'function') {
    throw new Error('createCharacterProfileHandlers: 缺少资料仓（store）');
  }
  if (typeof json !== 'function') throw new Error('createCharacterProfileHandlers: 缺少 json');

  /** GET 资料 / POST save|remove-avatar。 */
  async function profile(req, res, url) {
    const id = String(url?.searchParams?.get('id') ?? '').trim();
    if (req.method === 'GET') {
      try {
        // `?all=1`：名册里每个角色的头像/昵称摘要（桌面切换器与角色列表缩略图一次拿全）。
        if (url?.searchParams?.get('all')) {
          json(res, 200, { ok: true, characters: typeof store.list === 'function' ? store.list() : [] });
          return;
        }
        const result = store.read(id);
        if (result?.ok !== true) { json(res, statusOf(result, 404), failBody(result)); return; }
        json(res, 200, {
          ok: true,
          id: result.id,
          name: result.name,
          profile: result.profile,
          hasAvatar: result.hasAvatar === true,
          avatarUrl: result.avatarUrl || '',
          avatarVersion: result.avatarVersion || '',
          ...(result.corrupt ? { corrupt: true } : {}),
        });
      } catch (error) {
        pluginLog(`[profile] 读取失败：${String(error?.message ?? error).slice(0, 160)}`);
        json(res, 500, { ok: false, code: 'PROFILE_READ', error: '资料没读出来', hint: '刷新页面后重试' });
      }
      return;
    }
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'PROFILE_METHOD', error: '只支持 GET / POST', hint: 'GET 读；POST 传 action: save / remove-avatar' });
      return;
    }
    let body = {};
    try {
      const raw = await readBody(req, MAX_JSON_BYTES);
      body = JSON.parse(String(raw || '{}'));
    } catch {
      json(res, 400, { ok: false, code: PROFILE_INVALID, error: '请求体不是合法 JSON', hint: '刷新页面后重试' });
      return;
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      json(res, 400, { ok: false, code: PROFILE_INVALID, error: '请求体格式不对', hint: '刷新页面后重试' });
      return;
    }
    const action = String(body.action ?? '').trim();
    const targetId = String(body.id ?? id).trim();
    if (!targetId) {
      json(res, 400, { ok: false, code: PROFILE_INVALID, error: '缺少角色 id', hint: '刷新角色列表后再试' });
      return;
    }
    try {
      let result;
      if (action === 'save') {
        const patch = body.patch ?? body.profile ?? {};
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
          json(res, 400, { ok: false, code: PROFILE_INVALID, error: '要保存的内容为空', hint: '改一处再点保存' });
          return;
        }
        result = store.save(targetId, patch, { takeover: body.takeover === true });
      } else if (action === 'remove-avatar') {
        result = store.removeAvatar(targetId);
      } else {
        json(res, 400, { ok: false, code: 'PROFILE_ACTION', error: `未知 action：${action || '空'}`, hint: '支持 save / remove-avatar' });
        return;
      }
      if (result?.ok !== true) { json(res, statusOf(result, 400), failBody(result)); return; }
      json(res, 200, {
        ok: true,
        id: result.id,
        name: result.name,
        profile: result.profile,
        hasAvatar: result.hasAvatar === true,
        avatarUrl: result.avatarUrl || '',
        avatarVersion: result.avatarVersion || '',
        ...(result.avatar ? { avatar: result.avatar } : {}),
      });
    } catch (error) {
      pluginLog(`[profile] 写失败：${String(error?.message ?? error).slice(0, 160)}`);
      json(res, 500, { ok: false, code: 'PROFILE_WRITE', error: '资料没保存下来', hint: '检查角色目录是否可写、磁盘空间是否足够' });
    }
  }

  /** POST 上传头像（原始字节）/ GET 取头像（ETag + 304）。 */
  async function avatar(req, res, url) {
    const id = String(url?.searchParams?.get('id') ?? '').trim();
    if (req.method === 'GET' || req.method === 'HEAD') {
      try {
        const found = store.readAvatar(id);
        if (found?.ok !== true) {
          // 对客户端来说「没有这个角色」和「这个角色没头像」是同一件事：都回 404 头像码，页面回退首字。
          json(res, 404, {
            ok: false, code: PROFILE_AVATAR_NOT_FOUND,
            error: '这个角色还没有头像',
            hint: '在电脑端「角色卡 → 对外资料」上传一张',
          });
          return;
        }
        const etag = `"${String(found.sha256)}"`;
        const headers = {
          ETag: etag,
          'Cache-Control': AVATAR_CACHE_CONTROL,
          'X-Content-Type-Options': 'nosniff',
        };
        const inm = String(req.headers?.['if-none-match'] ?? '').replace(/^W\//, '').trim();
        if (inm && (inm === etag || inm.split(',').map((item) => item.trim()).includes(etag))) {
          try { res.writeHead(304, headers); res.end(); } catch {}
          return;
        }
        res.writeHead(200, {
          ...headers,
          'Content-Type': found.mime,
          'Content-Length': String(found.size),
        });
        if (req.method === 'HEAD') { try { res.end(); } catch {} return; }
        const stream = fs.createReadStream(found.file);
        stream.on('error', () => { try { res.destroy(); } catch {} });
        stream.pipe(res);
      } catch (error) {
        pluginLog(`[profile] 头像读取失败：${String(error?.message ?? error).slice(0, 160)}`);
        json(res, 500, { ok: false, code: 'PROFILE_AVATAR_READ', error: '头像没读出来', hint: '重新上传一张' });
      }
      return;
    }
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'PROFILE_METHOD', error: '头像只支持 GET / HEAD / POST', hint: '上传用 POST，取图用 GET' });
      return;
    }
    const type = String(req.headers?.['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (!AVATAR_MIMES.includes(type)) {
      json(res, 415, {
        ok: false, code: PROFILE_AVATAR_TYPE,
        error: '头像只收 PNG / JPEG / WebP',
        hint: '选一张这三种格式的图片；不接受 SVG / GIF / 改了扩展名的文件',
      });
      return;
    }
    let bytes;
    try {
      bytes = await readRawBody(req, PROFILE_LIMITS.avatarBytes);
    } catch (error) {
      json(res, statusOf(error, 413), failBody(error));
      return;
    }
    try {
      const result = store.writeAvatar(id, { bytes, mime: type });
      if (result?.ok !== true) { json(res, statusOf(result, 400), failBody(result)); return; }
      json(res, 200, {
        ok: true,
        id: result.id,
        name: result.name,
        avatar: result.avatar,
        avatarUrl: result.avatarUrl,
        avatarVersion: result.avatarVersion,
      });
    } catch (error) {
      pluginLog(`[profile] 头像写失败：${String(error?.message ?? error).slice(0, 160)}`);
      json(res, 500, { ok: false, code: 'PROFILE_WRITE', error: '头像没存下来', hint: '检查角色目录是否可写、磁盘空间是否足够' });
    }
  }

  return { profile, avatar };
}
