/**
 * @file lib/music-api.js
 * @role 音乐能力 → 角色工具 `home_music` 的宿主侧独立回环接口（P54-R14）。
 * @exports createMusicApiService
 * @note MCP 子进程没有 DSH 会话 Cookie，不能走设置页 API；这里仿 local-text-api / paint-api：
 *       独立前缀 + 只回环 + x-music-token；令牌写 <数据根>/music/host.json（0600）。
 *       只做「状态 / 深度听 / 念笔记 / 释放 Qwen」四件事；source 解析与抽 wav 全在宿主做，
 *       角色不猜 wav 路径、不传大文件。响应只回摘要，不含 token/路径明文。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { isLoopbackReq, json, readBody, sameOrigin, safeEqual } from './http-guard.js';

const API_PREFIX = '/dsh-genzai-sim-agi/music-api';
const HOST_FILE_VERSION = 1;
const BODY_LIMIT = 64 * 1024;
const MAX_SOURCE = 300;
const MAX_QUESTION = 500;

function asInt(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

export function createMusicApiService({
  service, stateDir, currentDshUrl, pluginLog = () => {}, version = '', randomBytesImpl = randomBytes,
} = {}) {
  if (!service || typeof service.status !== 'function' || !stateDir || typeof currentDshUrl !== 'function') {
    throw new Error('createMusicApiService: 缺少 service/stateDir/currentDshUrl');
  }
  const root = path.join(stateDir, 'music');
  const hostFile = path.join(root, 'host.json');
  const tokenValue = randomBytesImpl(24).toString('hex');
  let lastHostWrite = 0;

  function token() {
    return tokenValue;
  }

  function hostPayload() {
    return {
      version: HOST_FILE_VERSION,
      baseUrl: String(currentDshUrl() || '').replace(/\/+$/, ''),
      token: tokenValue,
      api: API_PREFIX,
      pluginVersion: String(version || ''),
      updatedAt: new Date().toISOString(),
    };
  }

  function writeHostFile(force = false) {
    const at = Date.now();
    if (!force && at - lastHostWrite < 5000) return;
    lastHostWrite = at;
    try {
      fs.mkdirSync(root, { recursive: true });
      const tmp = `${hostFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(hostPayload(), null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, hostFile);
      try { fs.chmodSync(hostFile, 0o600); } catch {}
    } catch (error) {
      pluginLog('[music-api] 写 host.json 失败：', String(error?.message ?? error));
    }
  }

  function authOk(req) {
    const header = String(req.headers?.['x-music-token'] ?? '');
    return Boolean(header) && safeEqual(header, tokenValue);
  }

  /** 只回角色需要的摘要：不返回 full note 正文、不返回 token。 */
  function statusSummary(st) {
    const deep = st?.deepListen ?? {};
    const clap = st?.tags?.clap ?? {};
    const tts = st?.tts ?? {};
    const lib = st?.library ?? {};
    const latest = Array.isArray(lib.recent) ? lib.recent[0] : null;
    return {
      ok: true,
      deepListen: {
        enabled: deep.enabled === true,
        installed: deep.installed === true,
        running: deep.running === true,
        loaded: deep.loaded === true,
        status: String(deep.status || ''),
        port: asInt(deep.port, 8767),
        quant: String(deep.quant || ''),
        model: String(deep.model || ''),
        vramMiB: asInt(deep.vramMiB, 0),
        coolingMs: asInt(deep.coolingMs, 0),
        last: deep.last || null,
      },
      clap: {
        enabled: clap.enabled === true,
        ready: clap.ready === true,
        kind: String(clap.kind || ''),
        sizeLabel: String(clap.sizeLabel || ''),
      },
      tts: {
        enabled: tts.enabled === true,
        configured: tts.configured === true,
        ready: tts.ready === true,
      },
      library: {
        songs: asInt(lib.songs, 0),
        notes: asInt(lib.notes, 0),
        tagged: asInt(lib.tagged, 0),
        recent: asInt(lib.recentTagged, 0),
      },
      latestNote: latest
        ? { sourceId: String(latest.sourceId || ''), title: String(latest.title || ''), at: String(latest.at || '') }
        : null,
      // P76-S4：听音新栈状态摘要（不含路径/密钥；只给角色/工具足够判断本地是否可用、云端为何不可用）。
      hear: st?.hear ? {
        local: {
          defaultModel: st.hear.local?.defaultModel || null,
          summary: st.hear.local?.summary || {},
          depsReady: st.hear.local?.deps?.ready === true,
        },
        cloud: (st.hear.cloud?.providers || []).map((p) => ({ id: p.id, role: p.role, state: p.state, pricingKnown: p.pricingKnown === true, reasons: (p.reasons || []).map((r) => r.code) })),
        routing: { fallback: st.hear.routing?.fallback || null },
        notes: st.hear.local?.notes || [],
      } : null,
    };
  }

  async function handle(req, res, url) {
    if (!isLoopbackReq(req)) { json(res, 403, { ok: false, error: '只接受本机回环访问' }); return; }
    if (req.method !== 'GET' && !sameOrigin(req)) { json(res, 403, { ok: false, error: '跨站请求被拒绝' }); return; }
    if (req.method !== 'GET' && !String(req.headers?.['content-type'] ?? '').toLowerCase().includes('application/json')) {
      json(res, 415, { ok: false, error: '写操作必须是 application/json' });
      return;
    }
    if (!authOk(req)) {
      json(res, 401, { ok: false, error: '音乐工具令牌无效或还没生成（重启 DSH 后会自动重写 host.json）' });
      return;
    }
    const suffix = String(url?.pathname ?? '').slice(API_PREFIX.length) || '/';
    if (req.method === 'GET' && suffix === '/health') {
      json(res, 200, { ok: true, name: 'genzai-music', version: String(version || ''), serverTime: Date.now() });
      return;
    }
    if (req.method === 'GET' && suffix === '/status') {
      try {
        json(res, 200, statusSummary(await service.status({ force: false })));
      } catch (error) {
        json(res, 200, { ok: false, code: error?.code || 'MUSIC_STATUS', error: String(error?.message ?? error).slice(0, 300) });
      }
      return;
    }
    if (req.method !== 'POST') { json(res, 405, { ok: false, error: '只支持 GET/POST' }); return; }
    let body = null;
    try { body = JSON.parse((await readBody(req, BODY_LIMIT)) || '{}'); }
    catch { json(res, 400, { ok: false, code: 'MUSIC_TOOL_BODY', error: '请求体不是合法 JSON' }); return; }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      json(res, 400, { ok: false, code: 'MUSIC_TOOL_BODY', error: '请求体必须是对象' });
      return;
    }
    try {
      if (suffix === '/deep') {
        if (typeof service.deepFromSource !== 'function') {
          json(res, 200, { ok: false, code: 'MUSIC_DEEP_UNAVAILABLE', error: '宿主没接入 deepFromSource', hint: '重启 DSH 让插件加载' });
          return;
        }
        const source = typeof body.source === 'string' ? body.source.trim() : '';
        if (!source) { json(res, 200, { ok: false, code: 'MUSIC_DEEP_SOURCE', error: '缺少 source', hint: '给 BV 号或本地文件名' }); return; }
        if (source.length > MAX_SOURCE) { json(res, 200, { ok: false, code: 'MUSIC_DEEP_SOURCE', error: 'source 太长' }); return; }
        const result = await service.deepFromSource({
          source,
          kind: String(body.kind || 'bili').slice(0, 16),
          from: asInt(body.from, 0),
          to: asInt(body.to, 30),
          question: String(body.question || '').slice(0, MAX_QUESTION),
        });
        json(res, 200, result);
        return;
      }
      if (suffix === '/speak') {
        if (typeof service.speak !== 'function') {
          json(res, 200, { ok: false, code: 'MUSIC_TTS_UNAVAILABLE', error: '宿主没接入 speak', hint: '重启 DSH 让插件加载' });
          return;
        }
        const result = await service.speak({
          text: typeof body.text === 'string' ? body.text.slice(0, 2000) : '',
          sourceId: typeof body.sourceId === 'string' ? body.sourceId.slice(0, 200) : '',
        });
        json(res, 200, result);
        return;
      }
      if (suffix === '/stop') {
        if (typeof service.deepStop !== 'function') {
          json(res, 200, { ok: false, code: 'MUSIC_DEEP_UNAVAILABLE', error: '宿主没接入 deepStop' });
          return;
        }
        json(res, 200, await service.deepStop());
        return;
      }
      json(res, 404, { ok: false, error: `未知音乐工具接口：${suffix}` });
    } catch (error) {
      json(res, 200, {
        ok: false,
        code: String(error?.code || 'MUSIC_TOOL_FAILED'),
        error: String(error?.message ?? error).slice(0, 400),
        hint: String(error?.hint || '').slice(0, 400),
      });
    }
  }

  return { prefix: API_PREFIX, handle, writeHostFile, hostFile, token };
}
