/**
 * @file lib/routes/music.js
 * @role P54-R8「音乐」页 HTTP 路由：GET 状态 / POST 设置、测标签、测 CLAP、测识曲。
 * @exports createMusicHandler
 * @note 错误契约同 video：`{ok:false, code, error, hint}`；参数非法 400、配置冲突 409、
 *       方法不对 405；服务内部失败回 200 + ok:false（页面 toast 用）。
 *       响应里永远没有 token/key：状态由 music-service 脱敏，本路由只做透传。
 *       旧 `/video` 的 music 动作保留兼容（页面不再用），本路由不依赖它们。
 */
function readBodyJson(body) {
  if (body && typeof body === 'object') return body;
  try { return JSON.parse(String(body || '{}')); } catch { return null; }
}

const ACTIONS = new Set([
  'settings', 'test-tags', 'test-identify', 'test-clap',
  'deep-start', 'deep-stop', 'deep-understand', 'speak',
]);

/**
 * @param {object} deps
 * @param {Function} deps.json
 * @param {Function} deps.readBody
 * @param {object} deps.music createMusicService() 的返回
 * @param {Function} [deps.pluginLog]
 */
export function createMusicHandler(deps) {
  const { json, readBody, music, pluginLog = () => {} } = deps;
  if (typeof json !== 'function') throw new Error('createMusicHandler: 缺少 json');
  if (typeof readBody !== 'function') throw new Error('createMusicHandler: 缺少 readBody');
  if (!music || typeof music.status !== 'function') throw new Error('createMusicHandler: 缺少 music 服务');

  function sendResult(res, result, fallbackStatus = 200) {
    const status = Number(result?.status) || fallbackStatus;
    const body = { ...result };
    delete body.status;
    json(res, status, body);
  }

  async function get(req, res, url) {
    const force = String(url?.searchParams?.get('refresh') ?? '') === '1';
    const status = await music.status({ force });
    json(res, 200, status);
  }

  async function post(req, res) {
    let raw;
    try {
      raw = await readBody(req);
    } catch {
      json(res, 400, { ok: false, code: 'MUSIC_BODY', error: '请求体过大或读取失败' });
      return;
    }
    const body = readBodyJson(raw);
    if (!body || typeof body !== 'object') {
      json(res, 400, { ok: false, code: 'MUSIC_BODY', error: '请求体不是合法 JSON' });
      return;
    }
    const action = String(body?.action ?? '').trim();
    if (!action) {
      json(res, 400, { ok: false, code: 'MUSIC_ACTION', error: '缺少 action', hint: `支持 ${[...ACTIONS].join(' / ')}` });
      return;
    }
    if (!ACTIONS.has(action)) {
      json(res, 400, { ok: false, code: 'MUSIC_ACTION', error: `未知操作：${action}`, hint: `支持 ${[...ACTIONS].join(' / ')}` });
      return;
    }
    try {
      if (action === 'settings') {
        if (!body?.settings || typeof body.settings !== 'object' || Array.isArray(body.settings)) {
          json(res, 400, { ok: false, code: 'MUSIC_SETTINGS', error: '缺少 settings（对象）', hint: '页面把整份音乐配置回传即可；保存只写 music.*' });
          return;
        }
        const baseStamp = body?.baseStamp && typeof body.baseStamp === 'object' && !Array.isArray(body.baseStamp)
          ? body.baseStamp
          : null;
        sendResult(res, music.saveSettings(body.settings, baseStamp), 200);
        return;
      }
      if (action === 'test-tags') { sendResult(res, await music.testTags()); return; }
      if (action === 'test-identify') { sendResult(res, await music.testIdentify()); return; }
      if (action === 'test-clap') { sendResult(res, await music.testClap()); return; }
      if (action === 'deep-start') {
        if (typeof music.deepStart !== 'function') {
          json(res, 200, { ok: false, code: 'MUSIC_DEEP_UNAVAILABLE', error: '深度听懂没接入宿主', hint: '重启 DSH 让插件加载' });
          return;
        }
        sendResult(res, await music.deepStart());
        return;
      }
      if (action === 'deep-stop') {
        if (typeof music.deepStop !== 'function') {
          json(res, 200, { ok: false, code: 'MUSIC_DEEP_UNAVAILABLE', error: '深度听懂没接入宿主', hint: '重启 DSH 让插件加载' });
          return;
        }
        sendResult(res, await music.deepStop());
        return;
      }
      if (action === 'deep-understand') {
        if (typeof music.deepUnderstand !== 'function') {
          json(res, 200, { ok: false, code: 'MUSIC_DEEP_UNAVAILABLE', error: '深度听懂没接入宿主', hint: '重启 DSH 让插件加载' });
          return;
        }
        const path = typeof body.path === 'string' ? body.path.trim() : '';
        const question = typeof body.question === 'string' ? body.question.slice(0, 500) : '';
        const fromSec = Number(body.fromSec) || 0;
        const toSec = Number(body.toSec) || 0;
        const maxNewTokens = Number(body.maxNewTokens) || 256;
        sendResult(res, await music.deepUnderstand({ path, question, fromSec, toSec, maxNewTokens }));
        return;
      }
      if (action === 'speak') {
        if (typeof music.speak !== 'function') {
          json(res, 200, { ok: false, code: 'MUSIC_TTS_UNAVAILABLE', error: '念笔记没接入宿主', hint: '重启 DSH 让插件加载' });
          return;
        }
        const text = typeof body.text === 'string' ? body.text.slice(0, 2000) : '';
        const sourceId = typeof body.sourceId === 'string' ? body.sourceId.slice(0, 200) : '';
        sendResult(res, await music.speak({ text, sourceId }));
        return;
      }
      json(res, 200, { ok: false, code: 'MUSIC_NO_RESULT', error: '操作没有返回结果' });
    } catch (error) {
      pluginLog(`[music] ${action} 失败：${String(error?.message ?? error).slice(0, 160)}`);
      json(res, 200, {
        ok: false,
        code: String(error?.code || 'MUSIC_FAILED'),
        error: String(error?.message ?? error).slice(0, 400),
        hint: String(error?.hint || '').slice(0, 400),
      });
    }
  }

  return async function musicHandler(req, res, url) {
    if (req.method === 'GET') {
      try {
        await get(req, res, url);
      } catch (error) {
        json(res, 500, {
          ok: false,
          code: String(error?.code || 'MUSIC_STATUS'),
          error: String(error?.message ?? error).slice(0, 400),
          hint: '看宿主日志；音乐页只读状态，失败不会改任何文件',
        });
      }
      return;
    }
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'MUSIC_METHOD', error: '只支持 GET/POST' });
      return;
    }
    await post(req, res);
  };
}
