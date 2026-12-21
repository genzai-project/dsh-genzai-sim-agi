/**
 * @file lib/routes/video.js
 * @role P53-R5「视频」页 HTTP 路由：GET 状态 / POST 设置、测试、边车启停、体检、租约释放；
 *       P54-R4 问答、P54-R5 片库、P54-R7 最近问答/高光片段。
 * @exports createVideoHandler
 * @note 错误契约与 local-text 一致：`{ok:false, code, error, hint}`；
 *       参数非法 400、配置冲突 409、方法不对 405；服务内部失败回 200 + ok:false（页面 toast 用）。
 *       响应里永远没有 token/key：状态由 video-service 脱敏，本路由只做透传。
 */
function readBodyJson(body) {
  if (body && typeof body === 'object') return body;
  try { return JSON.parse(String(body || '{}')); } catch { return null; }
}

const ACTIONS = new Set([
  'settings', 'test-asr', 'test-music', 'test-clap', 'test-identify', 'acoustid-key',
  'understand', 'ask', 'start-sidecar', 'stop-sidecar', 'lease-release', 'check-env',
  'library-scan', 'library-add-watch', 'library-tag', 'library-collect',
  'library-collection', 'library-remove',
  'qa-recent', 'clips', 'clips-list', 'clips-remove',
]);

function readQuery(url) {
  const get = (name) => String(url?.searchParams?.get(name) ?? '').trim();
  return { q: get('q'), tag: get('tag'), collection: get('collection'), kind: get('kind') };
}

function sendJsonResult(json, res, result, fallbackStatus = 200) {
  const status = Number(result?.status) || fallbackStatus;
  const body = { ...result };
  delete body.status;
  json(res, status, body);
}

/**
 * @param {object} deps
 * @param {Function} deps.json
 * @param {Function} deps.readBody
 * @param {object} deps.video createVideoService() 的返回
 * @param {Function} [deps.pluginLog]
 */
export function createVideoHandler(deps) {
  const { json, readBody, video, pluginLog = () => {} } = deps;
  if (typeof json !== 'function') throw new Error('createVideoHandler: 缺少 json');
  if (typeof readBody !== 'function') throw new Error('createVideoHandler: 缺少 readBody');
  if (!video || typeof video.status !== 'function') throw new Error('createVideoHandler: 缺少 video 服务');

  function sendResult(res, result, fallbackStatus = 200) {
    const status = Number(result?.status) || fallbackStatus;
    const body = { ...result };
    delete body.status;
    json(res, status, body);
  }

  async function get(req, res, url) {
    const force = String(url?.searchParams?.get('refresh') ?? '') === '1';
    const status = await video.status({ force });
    json(res, 200, status);
  }

  async function post(req, res) {
    let raw;
    try {
      raw = await readBody(req);
    } catch {
      json(res, 400, { ok: false, code: 'VIDEO_BODY', error: '请求体过大或读取失败' });
      return;
    }
    const body = readBodyJson(raw);
    if (!body || typeof body !== 'object') {
      json(res, 400, { ok: false, code: 'VIDEO_BODY', error: '请求体不是合法 JSON' });
      return;
    }
    const action = String(body?.action ?? '').trim();
    if (!action) {
      json(res, 400, { ok: false, code: 'VIDEO_ACTION', error: '缺少 action', hint: `支持 ${[...ACTIONS].join(' / ')}` });
      return;
    }
    if (!ACTIONS.has(action)) {
      json(res, 400, { ok: false, code: 'VIDEO_ACTION', error: `未知操作：${action}`, hint: `支持 ${[...ACTIONS].join(' / ')}` });
      return;
    }
    try {
      if (action === 'settings') {
        sendResult(res, video.saveSettings(body?.settings, body?.baseStamp ?? null), 200);
        return;
      }
      if (action === 'test-asr') { sendResult(res, await video.testAsr()); return; }
      if (action === 'test-music') { sendResult(res, await video.testMusic()); return; }
      if (action === 'test-clap') { sendResult(res, await video.testClap()); return; }
      if (action === 'test-identify') { sendResult(res, await video.testIdentify()); return; }
      if (action === 'acoustid-key') {
        // key 只在请求体里进保存函数；响应只回 ok/configured/hint，不回显值、不写日志。
        sendResult(res, video.saveAcoustidKey(body?.key));
        return;
      }
      if (action === 'understand') {
        // 材料只在请求体里进模型；响应只回笔记/字数/耗时，不回材料全文。
        sendResult(res, await video.understand({
          materials: body?.materials,
          sourceId: body?.sourceId,
          title: body?.title,
        }));
        return;
      }
      if (action === 'ask') {
        // P54-R4：页面「试问」。只回答案/时间码/模型/耗时；无材料/预算/模型不可用都给 code+hint。
        const source = String(body?.source ?? '').trim();
        const question = String(body?.question ?? '').trim();
        if (!source) {
          json(res, 400, { ok: false, code: 'VIDEO_QA_SOURCE', error: '缺少 source', hint: '给 BV 号，或本地文件名（kind=local）' });
          return;
        }
        if (source.length > 200) {
          json(res, 400, { ok: false, code: 'VIDEO_QA_SOURCE', error: `source ${source.length} 字，超过 200`, hint: '只给 BV 号或一个本地文件名' });
          return;
        }
        if (!question) {
          json(res, 400, { ok: false, code: 'VIDEO_QA_QUESTION', error: '缺少 question', hint: '写成「第3分钟为什么好笑」这种具体问题' });
          return;
        }
        if (question.length > 500) {
          json(res, 400, { ok: false, code: 'VIDEO_QA_QUESTION', error: `question ${question.length} 字，超过 500`, hint: '缩到 500 字以内再问' });
          return;
        }
        sendResult(res, await video.ask({
          source,
          question,
          from: body?.from ?? '',
          to: body?.to ?? '',
          frames: body?.frames,
          kind: body?.kind,
          noCache: body?.noCache === true,
        }));
        return;
      }
      if (action === 'qa-recent') {
        // P54-R7：最近 5 条问答摘要（页面问答页签）。只回问题/答案前 200 字，不回全文。
        const limit = body?.limit == null || body?.limit === '' ? 5 : Number(body.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
          json(res, 400, { ok: false, code: 'VIDEO_QA_LIMIT', error: 'limit 要是 1–20 的整数', hint: '不传默认 5' });
          return;
        }
        sendResult(res, await video.qaRecent({ limit }));
        return;
      }
      if (action === 'clips') {
        // P54-R7：生成高光。只剪本地片；B站 源由服务返回 CLIPS_SOURCE_LOCAL_ONLY。
        const source = String(body?.source ?? body?.file ?? '').trim();
        if (!source) {
          json(res, 400, { ok: false, code: 'CLIPS_SOURCE', error: '缺少 source', hint: '选一部本地片，或给 BV 号（B站 会提示先下载）' });
          return;
        }
        if (source.length > 200) {
          json(res, 400, { ok: false, code: 'CLIPS_SOURCE', error: `source ${source.length} 字，超过 200`, hint: '只给本地文件名或 BV 号' });
          return;
        }
        const readInt = (value, fallback) => {
          if (value == null || value === '') return fallback;
          const num = Number(value);
          return Number.isInteger(num) ? num : null;
        };
        const count = readInt(body?.count, null);
        const minSec = readInt(body?.minSec ?? body?.min, null);
        const maxSec = readInt(body?.maxSec ?? body?.max, null);
        if ((body?.count != null && body?.count !== '' && (count == null || count < 1 || count > 10))
          || (minSec != null && (minSec < 6 || minSec > 60))
          || (maxSec != null && (maxSec < 6 || maxSec > 120))
          || (minSec != null && maxSec != null && maxSec < minSec)
          || (body?.from != null && String(body.from).length > 20)
          || (body?.to != null && String(body.to).length > 20)) {
          json(res, 400, { ok: false, code: 'CLIPS_OPTIONS', error: '段数/时长不合法', hint: '段数 1–10，最短 6–60s，最长 6–120s，最长 ≥ 最短' });
          return;
        }
        sendResult(res, await video.clips({
          source,
          count,
          minSec,
          maxSec,
          from: body?.from ?? '',
          to: body?.to ?? '',
          noCover: body?.noCover === true,
        }));
        return;
      }
      if (action === 'clips-list') {
        sendResult(res, await video.listClips());
        return;
      }
      if (action === 'clips-remove') {
        const id = String(body?.id ?? '').trim();
        if (!/^clip-[0-9a-f]{10}$/.test(id)) {
          json(res, 400, { ok: false, code: 'CLIPS_NOT_FOUND', error: '缺少/非法片段 id', hint: '刷新高光列表后重试；删除只进回收站' });
          return;
        }
        sendResult(res, await video.removeClip(id));
        return;
      }
      if (action === 'library-scan') {
        sendResult(res, await video.libraryScan());
        return;
      }
      if (action === 'library-add-watch') {
        const bvid = String(body?.bvid ?? body?.id ?? '').trim();
        if (!/^BV[0-9A-Za-z]{10}$/.test(bvid)) {
          json(res, 400, { ok: false, code: 'LIBRARY_ID', error: '缺少/非法 BV 号', hint: '示例 BV1YheXzrEAw' });
          return;
        }
        sendResult(res, await video.libraryAddWatch(bvid));
        return;
      }
      if (action === 'library-tag') {
        const id = String(body?.id ?? '').trim();
        const rawTags = Array.isArray(body?.tags) ? body.tags : String(body?.tags ?? '').split(/[,，]/);
        const tags = rawTags.map((tag) => String(tag ?? '').trim()).filter(Boolean);
        const mode = String(body?.mode ?? 'add').trim();
        if (!id || id.length > 80) {
          json(res, 400, { ok: false, code: 'LIBRARY_ID', error: '缺少/非法 id', hint: '先 GET /video/library 找 id' });
          return;
        }
        if (!tags.length || tags.length > 20 || tags.some((tag) => tag.length > 40)) {
          json(res, 400, { ok: false, code: 'LIBRARY_ID', error: '标签要 1–20 个、每个 ≤40 字', hint: '示例 {id, tags:["AI歌"]}' });
          return;
        }
        if (!['add', 'set', 'remove'].includes(mode)) {
          json(res, 400, { ok: false, code: 'LIBRARY_ID', error: `mode 只能是 add/set/remove（收到 ${mode}）`, hint: '默认 add' });
          return;
        }
        sendResult(res, await video.libraryTag({ id, tags, mode }));
        return;
      }
      if (action === 'library-collect') {
        const id = String(body?.id ?? '').trim();
        const collection = String(body?.collection ?? body?.collectionId ?? body?.name ?? '').trim();
        if (!id || id.length > 80 || !collection || collection.length > 80) {
          json(res, 400, { ok: false, code: 'LIBRARY_ID', error: '缺少/非法 id 或合集', hint: '先 library collection 建合集，再 collect' });
          return;
        }
        sendResult(res, await video.libraryCollect({ id, collection }));
        return;
      }
      if (action === 'library-collection') {
        const name = String(body?.name ?? '').trim();
        if (!name || name.length > 40) {
          json(res, 400, { ok: false, code: 'LIBRARY_COLLECTION', error: '合集名要 1–40 字', hint: '示例 "周末看"' });
          return;
        }
        sendResult(res, await video.libraryCollection(name));
        return;
      }
      if (action === 'library-remove') {
        const id = String(body?.id ?? '').trim();
        if (!id || id.length > 80) {
          json(res, 400, { ok: false, code: 'LIBRARY_ID', error: '缺少/非法 id', hint: '删除只移到回收站，不硬删' });
          return;
        }
        sendResult(res, await video.libraryRemove(id));
        return;
      }
      if (action === 'start-sidecar') { sendResult(res, await video.startSidecar()); return; }
      if (action === 'stop-sidecar') { sendResult(res, await video.stopSidecar()); return; }
      if (action === 'lease-release') { sendResult(res, await video.leaseRelease()); return; }
      if (action === 'check-env') { sendResult(res, await video.checkEnv()); return; }
      // ACTIONS 已过滤，走到这里说明服务返回了空结果。
      json(res, 200, { ok: false, code: 'VIDEO_NO_RESULT', error: '操作没有返回结果' });
    } catch (error) {
      pluginLog(`[video] ${action} 失败：${String(error?.message ?? error).slice(0, 160)}`);
      json(res, 200, {
        ok: false,
        code: String(error?.code || 'VIDEO_FAILED'),
        error: String(error?.message ?? error).slice(0, 400),
        hint: String(error?.hint || '').slice(0, 400),
      });
    }
  }

  return async function videoHandler(req, res, url) {
    if (req.method === 'GET') {
      try {
        await get(req, res, url);
      } catch (error) {
        json(res, 500, {
          ok: false,
          code: String(error?.code || 'VIDEO_STATUS'),
          error: String(error?.message ?? error).slice(0, 400),
          hint: '看宿主日志；视频页只读状态，失败不会改任何文件',
        });
      }
      return;
    }
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'VIDEO_METHOD', error: '只支持 GET/POST' });
      return;
    }
    await post(req, res);
  };
}

/**
 * `GET /video/library?q=&tag=&collection=&kind=`：片库只读列表，单独路由，不塞进 `/video` status。
 * @param {{json:Function, video:object}} deps
 */
export function createVideoLibraryHandler(deps) {
  const { json, video } = deps;
  if (typeof json !== 'function') throw new Error('createVideoLibraryHandler: 缺少 json');
  if (!video || typeof video.libraryList !== 'function') throw new Error('createVideoLibraryHandler: 缺少 video.libraryList');
  return async function videoLibraryHandler(req, res, url) {
    if (req.method !== 'GET') {
      json(res, 405, { ok: false, code: 'VIDEO_METHOD', error: '只支持 GET' });
      return;
    }
    const query = readQuery(url);
    if (query.q.length > 200 || query.tag.length > 40 || query.collection.length > 80) {
      json(res, 400, { ok: false, code: 'LIBRARY_ID', error: 'q/tag/collection 太长', hint: 'q ≤200、tag ≤40、collection ≤80' });
      return;
    }
    if (query.kind && query.kind !== 'local' && query.kind !== 'bili') {
      json(res, 400, { ok: false, code: 'LIBRARY_ID', error: 'kind 只能是 local / bili', hint: '不传 = 全部' });
      return;
    }
    try {
      sendJsonResult(json, res, await video.libraryList(query));
    } catch (error) {
      json(res, 500, {
        ok: false,
        code: String(error?.code || 'LIBRARY_READ'),
        error: String(error?.message ?? error).slice(0, 400),
        hint: '检查 data/video/library.json；失败不会改任何文件',
      });
    }
  };
}
