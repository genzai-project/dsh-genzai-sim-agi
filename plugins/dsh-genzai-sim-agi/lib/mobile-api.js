/**
 * @file lib/mobile-api.js
 * @role P56-R6b 她→手机：MCP `home_mobile_send` 的独立回环接口（list/send/recent/status）
 * @exports createMobileApiService, MOBILE_API_PREFIX
 * @deps ../../../src/owner-delivery-store.js（listPending/resolvePendingItem/recentRecords/recordDelivery）,
 *       ./http-guard.js
 * @note 仿 local-text-api / paint-api：独立前缀 + 只回环 + x-mobile-token；令牌写
 *       `<state>/mobile-api/host.json`（0600，启动 + 每 2 分钟刷新）。
 *       **不接收路径参数**：待发清单来自命令表投影（owner-delivery-store），只能发命令产物；
 *       真正把文件复制进 outbox 并写记录的是注入的 `deliver`（lib/index.js）。
 *       响应只带 `{id,kind,size,label}`，不含路径/正文/令牌。
 * @ai 改这里前：① 不要加“传路径发送”的参数；② 不要把 path/命令 payload 回给手机端或模型；
 *     ③ 失败一律 code/error/hint；④ 令牌只进 host.json 与请求头。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { isLoopbackReq, json, readBody, sameOrigin, safeEqual } from './http-guard.js';
import {
  listPending, recentRecords, recordDelivery, resolvePendingItem,
} from '../../../src/owner-delivery-store.js';

export const MOBILE_API_PREFIX = '/dsh-genzai-sim-agi/mobile-api';

const HOST_FILE_VERSION = 1;
const BODY_LIMIT = 64 * 1024;
const NOTE_MAX_CHARS = 200;
// P57-R12：她→手机图片上限，默认跟 mobile.imageMaxBytes 的 20MB 对齐（硬顶 24MB）。
const MOBILE_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
const MOBILE_IMAGE_HARD_BYTES = 24 * 1024 * 1024;
const MIME_BY_EXT = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
});

function fail(code, error, hint = '') {
  return { ok: false, code: String(code || 'MOBILE_INTERNAL'), error: String(error || '没做成'), hint: String(hint || '') };
}

function nowOf(now) {
  const value = Number(typeof now === 'function' ? now() : now);
  return Number.isFinite(value) && value > 0 ? value : Date.now();
}

export function createMobileApiService({
  deliver,
  stateDir,
  currentDshUrl,
  readCurrentCharacter,
  characterPaths,
  readQqConfig,
  gatewayStatus = () => ({}),
  workspaceRoot = process.cwd(),
  pluginLog = () => {},
  version = '',
  randomBytesImpl = randomBytes,
  now = Date.now,
  mobileImageMaxBytes = MOBILE_IMAGE_MAX_BYTES,
} = {}) {
  if (typeof deliver !== 'function' || !stateDir || typeof currentDshUrl !== 'function') {
    throw new Error('createMobileApiService: 缺少 deliver/stateDir/currentDshUrl');
  }
  const root = path.join(stateDir, 'mobile-api');
  const hostFile = path.join(root, 'host.json');
  const tokenValue = randomBytesImpl(24).toString('hex');
  let lastHostWrite = 0;

  function token() { return tokenValue; }

  function hostPayload() {
    return {
      version: HOST_FILE_VERSION,
      baseUrl: String(currentDshUrl() || '').replace(/\/+$/, ''),
      token: tokenValue,
      api: MOBILE_API_PREFIX,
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
      pluginLog('[mobile-api] 写 host.json 失败：', String(error?.message ?? error));
    }
  }

  function authOk(req) {
    const header = String(req.headers?.['x-mobile-token'] ?? '');
    return Boolean(header) && safeEqual(header, tokenValue);
  }

  /** 当前角色（含真实目录；目录只在本层用于读命令表，绝不出现在响应里）。 */
  function character() {
    try {
      const ch = typeof readCurrentCharacter === 'function' ? readCurrentCharacter() : null;
      if (!ch?.id) return null;
      let dir = String(ch.dir ?? '').trim();
      if (!dir) {
        try { dir = String(characterPaths?.(ch.id)?.dir ?? '').trim(); } catch { dir = ''; }
      }
      if (!dir) return null;
      return { id: String(ch.id), name: String(ch.name ?? ''), dir };
    } catch {
      return null;
    }
  }

  function deliveryConfig() {
    let base = {};
    try { base = readQqConfig?.()?.config ?? {}; } catch { base = {}; }
    if (!base || typeof base !== 'object') base = {};
    // P57-R12：手机端把图片交付上限放到 mobile.imageMaxBytes（默认 20MB）；
    // QQ 交付仍按自己的 socialV2.delivery 配置（只在手机 API 的配置文件副本里覆盖）。
    const raw = typeof mobileImageMaxBytes === 'function' ? mobileImageMaxBytes() : mobileImageMaxBytes;
    const n = Number(raw);
    const imageMaxBytes = Number.isFinite(n) && n > 0
      ? Math.min(MOBILE_IMAGE_HARD_BYTES, Math.max(64 * 1024, Math.round(n)))
      : MOBILE_IMAGE_MAX_BYTES;
    const socialV2 = base.socialV2 && typeof base.socialV2 === 'object' ? base.socialV2 : {};
    const delivery = socialV2.delivery && typeof socialV2.delivery === 'object' ? socialV2.delivery : {};
    return {
      ...base,
      socialV2: { ...socialV2, delivery: { ...delivery, maxImageBytes: imageMaxBytes } },
    };
  }

  function gateway() {
    try { return gatewayStatus?.() ?? {}; } catch { return {}; }
  }

  function status() {
    const ch = character();
    const gw = gateway();
    return {
      ok: true,
      enabled: gw.enabled === true,
      running: gw.running === true,
      character: ch ? { id: ch.id, name: ch.name } : null,
      actions: ['list', 'send', 'recent', 'status'],
    };
  }

  /** 待发清单：只回 `{id,kind,size,label}`（无路径）。 */
  function listItems() {
    const ch = character();
    if (!ch) return fail('MOBILE_NO_CHARACTER', '还没有当前角色', '先在电脑端选一个角色');
    const pending = listPending({
      characterDir: ch.dir, cfg: deliveryConfig(), now: nowOf(now), workspaceRoot,
    });
    const items = (Array.isArray(pending?.items) ? pending.items : []).map((item) => ({
      id: String(item.itemId ?? ''),
      kind: String(item.kind ?? ''),
      size: Math.max(0, Number(item.bytes) || 0),
      label: String(item.name ?? '').slice(0, 120),
    }));
    return {
      ok: true,
      items,
      total: items.length,
      skipped: {
        invalid: Math.max(0, Number(pending?.skipped?.invalid) || 0),
        sent: Math.max(0, Number(pending?.skipped?.sent) || 0),
        expired: Math.max(0, Number(pending?.skipped?.expired) || 0),
      },
      hint: items.length
        ? '用 action="send", item="1" 发第 1 件（或 item 传条目 id）'
        : '现在没有可发的成品：画画/工作做完并把文件写进 result.artifacts 后会自动出现',
    };
  }

  async function sendItem(body = {}) {
    const ch = character();
    if (!ch) return fail('MOBILE_NO_CHARACTER', '还没有当前角色', '先在电脑端选一个角色');
    const ref = String(body?.item ?? '').trim();
    if (!ref) return fail('MOBILE_DELIVERY_ITEM', '要发第几件？', '先 action="list" 看编号，再传 item="1" 或条目 id');
    const resolved = resolvePendingItem({
      characterDir: ch.dir, cfg: deliveryConfig(), ref, now: nowOf(now), workspaceRoot,
    });
    if (!resolved?.ok) {
      return fail(resolved?.code || 'MOBILE_DELIVERY_ITEM', resolved?.error || '这一件不在了', resolved?.hint || '重新 action="list" 看最新编号');
    }
    const item = resolved.item;
    if (String(item.kind) !== 'image') {
      return fail('MOBILE_UPLOAD_TYPE', '手机端只发图片', '先选一件图片成品（音频/视频/文档这一代不发到手机）');
    }
    const ext = path.extname(String(item.name ?? '')).toLowerCase();
    const mime = MIME_BY_EXT[ext] || '';
    if (!mime) return fail('MOBILE_UPLOAD_TYPE', '图片类型不支持', '只支持 jpg/png/webp/gif');
    const caption = Array.from(String(body?.note ?? '').trim()).slice(0, NOTE_MAX_CHARS).join('');
    let delivered;
    try {
      delivered = await deliver({
        file: item.path, mime, bytes: item.bytes, caption, itemId: item.itemId,
      });
    } catch (error) {
      pluginLog('[mobile-api] 发送失败：', String(error?.message ?? error).slice(0, 160));
      return fail('MOBILE_INTERNAL', '发送失败', '稍后重试');
    }
    if (!delivered || delivered.ok !== true) {
      return fail(delivered?.code || 'MOBILE_INTERNAL', delivered?.error || '没发出去', delivered?.hint || '稍后重试');
    }
    // 记入交付历史：同一条不再出现在待发清单（与 QQ 交付共用 itemId 去重）。
    try {
      recordDelivery(ch.dir, {
        itemId: item.itemId,
        path: item.path,
        name: item.name,
        kind: item.kind,
        bytes: item.bytes,
        source: item.source,
        commandId: item.commandId,
        messageId: String(delivered.record?.id ?? ''),
        via: 'mobile',
        by: 'mobile',
      });
    } catch (error) {
      pluginLog('[mobile-api] 写交付历史失败：', String(error?.message ?? error).slice(0, 160));
    }
    return {
      ok: true,
      receipt: {
        id: String(item.itemId ?? ''),
        image: delivered.image ?? null,
        record: delivered.record ?? null,
        delivered: Math.max(0, Number(delivered.delivered) || 0),
      },
      hint: '已发到主人的手机（在线设备会立刻收到，离线的下次打开会同步）',
    };
  }

  function recent() {
    const ch = character();
    if (!ch) return fail('MOBILE_NO_CHARACTER', '还没有当前角色', '先在电脑端选一个角色');
    const records = recentRecords(ch.dir, deliveryConfig());
    return {
      ok: true,
      items: (Array.isArray(records) ? records : []).slice(0, 20).map((record) => ({
        id: String(record.itemId ?? ''),
        kind: String(record.kind ?? ''),
        size: Math.max(0, Number(record.bytes) || 0),
        at: Number(record.sentAt) || 0,
        by: String(record.by ?? '').slice(0, 20),
      })),
    };
  }

  async function readJsonBody(req) {
    let body = null;
    try { body = JSON.parse((await readBody(req, BODY_LIMIT)) || '{}'); }
    catch { return { ok: false, error: fail('MOBILE_API_BODY', '请求体不是合法 JSON', '重试一次') }; }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return { ok: false, error: fail('MOBILE_API_BODY', '请求体格式不对', '重试一次') };
    }
    return { ok: true, body };
  }

  async function handle(req, res, url) {
    if (!isLoopbackReq(req)) { json(res, 403, { ok: false, error: '只接受本机回环访问' }); return; }
    if (req.method !== 'GET' && !sameOrigin(req)) { json(res, 403, { ok: false, error: '跨站请求被拒绝' }); return; }
    if (req.method !== 'GET' && !String(req.headers?.['content-type'] ?? '').toLowerCase().includes('application/json')) {
      json(res, 415, { ok: false, error: '写操作必须是 application/json' });
      return;
    }
    if (!authOk(req)) {
      json(res, 401, { ok: false, error: '手机交付令牌无效或还没生成（重启 DSH 后会自动重写 host.json）' });
      return;
    }
    const suffix = String(url?.pathname ?? '').slice(MOBILE_API_PREFIX.length) || '/';
    if (req.method === 'GET' && suffix === '/health') {
      json(res, 200, { ok: true, name: 'genzai-mobile-api', version: String(version || ''), serverTime: Date.now() });
      return;
    }
    if (req.method === 'GET' && suffix === '/status') {
      json(res, 200, status());
      return;
    }
    if (req.method === 'POST' && suffix === '/list') {
      const parsed = await readJsonBody(req);
      if (!parsed.ok) { json(res, 400, parsed.error); return; }
      json(res, 200, listItems());
      return;
    }
    if (req.method === 'POST' && suffix === '/send') {
      const parsed = await readJsonBody(req);
      if (!parsed.ok) { json(res, 400, parsed.error); return; }
      json(res, 200, await sendItem(parsed.body));
      return;
    }
    if (req.method === 'POST' && suffix === '/recent') {
      const parsed = await readJsonBody(req);
      if (!parsed.ok) { json(res, 400, parsed.error); return; }
      json(res, 200, recent());
      return;
    }
    json(res, 404, { ok: false, code: 'MOBILE_API_UNKNOWN', error: `未知手机交付接口：${suffix}` });
  }

  return { prefix: MOBILE_API_PREFIX, handle, writeHostFile, hostFile, token, status, listItems };
}
