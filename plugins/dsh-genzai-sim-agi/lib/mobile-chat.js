/**
 * @file lib/mobile-chat.js
 * @role P56-R5 手机聊天桥：手机动作 → 同一条主循环（console-log + 短时），她的话 → 在线设备扇出
 * @exports createMobileChatBridge, MOBILE_CLIENT_ID_RE, MOBILE_IMAGE_ID_RE, MOBILE_TEXT_MAX
 * @depends ../../../src/mobile/protocol.js（errorOf）, ../../../src/mobile/rooms.js（buildRoom/setCursor）,
 *          ./console-chat-store.js（readConsoleLog）
 * @note 手机和电脑控制台是**同一条主循环线程**：手机消息只调 `consoleChat.sendOwner`
 *       （source:'mobile'），不新建会话、不改排队规则；她回话仍走 home_console_say。
 *       消息底账是 `console-log.jsonl`（不新开聊天库）；在线=SSE，离线设备靠 `sync` 补。
 *       响应/记录只带白名单字段：不含路径、密钥、seed、token、UA、IP、callId、inboxId。
 *       P56-R6a：`send` 可带 `imageId`（16B base64url）——只从 `<数据根>/mobile/uploads`
 *      （store.findImage 已做 realpath 守门）取文件，路径只交给 sendOwner 投递，记录/响应只有元数据。
 * @ai 改这里前：① 不要绕开 sendOwner 直接写 console-log/收件箱；② 主循环关/启动中必须映射成
 *     MOBILE_MAIN_OFF/MOBILE_MAIN_STARTING（CONSOLE_* 是电脑控制台的码）；③ `ack` 只动内存游标，
 *     不写盘；④ 扇出失败不能影响 send 的回执；⑤ 新增记录字段先加到 publicRecord 白名单；
 *     ⑥ 图片路径/base64 不进记录、不进响应、不进日志。
 */
import { errorOf } from '../../../src/mobile/protocol.js';
// P74-S5 R16 补丁：手机角色回复（在线记录扇出）走统一发送节奏（假时钟可注入；只延迟记录广播，不改落盘/同步/未读/幂等）。
import { normalizePacingConfig, computeBubbleDelay } from '../../../src/pacing.js';
import { buildRoom, setCursor } from '../../../src/mobile/rooms.js';
// P65-R15：手机「连接方式」要看到电脑的 tailnet 地址；只认 Tailscale 地址段（公网地址不回）。
import { isTailnetPeer } from '../../../src/mobile/policy.js';
// P65-R13：角色页只读契约（六维/内心/技巧/三类记忆）纯整形，白名单与上限都在那个模块。
import { buildProfileDetail } from '../../../src/mobile/character-detail.js';
// P59-R16：群记录广播只走白名单 10 字段（与落盘同一份 messageShape）。
import { messageShape as groupMessageShape } from '../../../src/mobile/groups.js';
import {
  PACING_CONTINUE_HINT, PACING_DEFAULT_WINDOW_MS, createPacingBuffer,
} from '../../../src/mobile/pacing.js';
import {
  CONSOLE_FILE_MAX_BYTES, CONSOLE_IMAGE_MAX_BYTES, CONSOLE_IMAGE_MIMES,
  normalizeConsoleFile, normalizeConsoleFileName, normalizeConsoleImage,
} from '../../../src/console-chat.js';
import { readConsoleLog as readConsoleLogDefault } from './console-chat-store.js';

/** 手机 clientId = 16B base64url（22 字符）；这里放宽到 base64url 字母表 1–64。 */
export const MOBILE_CLIENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** 图片 id = 16B base64url（严格 22 字符，与 store.normalizeImageId 口径一致）。 */
export const MOBILE_IMAGE_ID_RE = /^[A-Za-z0-9_-]{22}$/;
/** 单条正文上限（码点），与 console-chat / protocol §8 一致。 */
export const MOBILE_TEXT_MAX = 4000;
/** `sync` 一次最多回最近 200 条（console-log 的页面上限也是 200）。 */
const SYNC_LIMIT = 200;
const MESSAGE_ID_MAX = 128;
const DEVICE_TOKEN_MAX = 64;
/** 电脑控制台的码 → 手机端的码（协议 §12 只认 MOBILE_*；其余 console 码原样透传）。 */
const CONSOLE_TO_MOBILE = Object.freeze({
  CONSOLE_MAIN_OFF: 'MOBILE_MAIN_OFF',
  CONSOLE_STARTING: 'MOBILE_MAIN_STARTING',
  CONSOLE_NO_CHARACTER: 'MOBILE_STATE_CONFLICT',
});

function safeToken(value, max) {
  const text = String(value ?? '').trim();
  if (!text || text.length > max) return '';
  if (/[\u0000-\u001f\u007f]/.test(text)) return '';
  return text;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * P65-R15：从网关状态里挑第一条 tailnet 地址（`http://100.x:3199/m/`）。
 * 只认 100.64.0.0/10 / fd7a:115c:a1e0::/48；公网地址/坏 URL 一律丢掉，回空串。
 */
function tailnetUrlOf(gateway) {
  const list = Array.isArray(gateway?.tailnetUrls) ? gateway.tailnetUrls : [];
  for (const raw of list) {
    const text = String(raw ?? '').trim();
    if (!text || text.length > 120 || !/^https?:\/\//i.test(text)) continue;
    try {
      const parsed = new URL(text);
      if (!isTailnetPeer(parsed.hostname)) continue;
      return text;
    } catch { /* 坏 URL 跳过 */ }
  }
  return '';
}

/**
 * console-log 记录 → 手机端记录（白名单字段）。
 * `source` 缺省（电脑控制台写的记录）按 'console'；设备的 deviceId/clientId 只在有值时带。
 * @param {object} record
 * @returns {object|null}
 */
function publicRecord(record, characterId = '') {
  const id = safeToken(record?.id, MESSAGE_ID_MAX);
  if (!id) return null;
  const role = record?.role === 'owner' ? 'owner' : 'assistant';
  const out = {
    v: 1,
    id,
    at: safeToken(record?.at, 40),
    role,
    text: String(record?.text ?? ''),
    source: record?.source === 'mobile' ? 'mobile' : 'console',
    thinking: String(record?.thinking ?? ''),
    thinkingMs: Math.max(0, Math.round(Number(record?.thinkingMs) || 0)),
    asThought: record?.asThought === true,
  };
  // P58-R13：房间/游标按角色隔离；记录带角色 id（只 id，不带目录/名字）。
  const chId = safeToken(record?.characterId ?? characterId, 80);
  if (chId) out.characterId = chId;
  const deviceId = safeToken(record?.deviceId, DEVICE_TOKEN_MAX);
  const clientId = safeToken(record?.clientId, DEVICE_TOKEN_MAX);
  if (deviceId) out.deviceId = deviceId;
  if (clientId) out.clientId = clientId;
  // P56-R6a：只带图片元数据（手机按 id 走 /m/api/download 取图）；路径/base64 不进来。
  const image = normalizeConsoleImage(record?.image);
  if (image) out.image = image;
  // P65-R8：文件也只带元数据 {id,mime,bytes,name}；宿主路径只在投递正文里。
  const file = normalizeConsoleFile(record?.file);
  if (file) out.file = file;
  return out;
}

/**
 * 手机聊天桥：网关 `onAction` 的聊天动作 + console-chat 的 `onRecord` 扇出。
 *
 * @param {{consoleChat:object, supervisor?:object, store?:object, service?:object,
 *   readCurrentCharacter?:Function, characterPaths?:Function, readConsoleLog?:Function,
 *   log?:Function, now?:Function}} options
 * @returns {{onAction:Function, onRecord:Function}}
 */
export function createMobileChatBridge(options = {}) {
  const consoleChat = options.consoleChat;
  if (!consoleChat || typeof consoleChat.sendOwner !== 'function') {
    throw new TypeError('createMobileChatBridge 需要 consoleChat.sendOwner');
  }
  const supervisor = options.supervisor ?? null;
  const store = options.store ?? null;
  const service = options.service ?? null;
  const readCurrentCharacter = typeof options.readCurrentCharacter === 'function'
    ? options.readCurrentCharacter : () => null;
  const characterPaths = typeof options.characterPaths === 'function'
    ? options.characterPaths : () => ({});
  // P58-R13：列全部角色；只有已启用主循环的能聊（没接名册时退化成“当前角色可聊”）。
  const listCharacters = typeof options.listCharacters === 'function'
    ? options.listCharacters : () => [];
  const fleetSnapshot = typeof options.fleetSnapshot === 'function'
    ? options.fleetSnapshot : null;
  const isMainEnabled = typeof options.isMainEnabled === 'function'
    ? options.isMainEnabled : null;
  const readConsoleLog = typeof options.readConsoleLog === 'function'
    ? options.readConsoleLog : readConsoleLogDefault;
  // P59-R5：对外资料摘要（手机只读昵称/签名/有没有头像）；作品读取器只读；记忆三个数走 inject-view。
  const profiles = options.profiles ?? null;
  const works = options.works ?? null;
  const memoryView = typeof options.memoryView === 'function' ? options.memoryView : null;
  // P65-R13：角色页四块（宿主已在 lib/index.js 创建；没注入就降级成空结构，不报错）。
  const characterCard = options.characterCard ?? null;
  const inner = options.inner ?? null;
  const skills = options.skills ?? null;
  const memoryV2 = options.memoryV2 ?? null;
  // P59-R11：多 QQ 通道运行态（宿主 qq-channels 服务；没有就不给手机端徽标）。
  const qqChannels = options.qqChannels ?? null;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const now = typeof options.now === 'function' ? options.now : Date.now;
  /** P57-R13：回话静默窗（配置 mobile.replyWindowMs；测试可传 0 = 立即发）。 */
  const replyWindowMs = options.replyWindowMs === undefined
    ? PACING_DEFAULT_WINDOW_MS
    : options.replyWindowMs;
  /** P57-R12：手机图片上限（配置 mobile.imageMaxBytes；不超过 console 硬顶 24MB）。 */
  const maxImageBytes = Math.min(
    CONSOLE_IMAGE_MAX_BYTES,
    Math.max(64 * 1024, Number(options.maxImageBytes) || CONSOLE_IMAGE_MAX_BYTES),
  );
  /** 内存游标：characterId → (deviceId → 最后一条已读记录 id)；`ack` 只改这里，不写盘。 */
  const cursors = Object.create(null);
  /** 最近一条记录 id（按角色；`status.lastMessageId` 用；懒读 console-log）。 */
  const lastRecordIds = Object.create(null);
  /** 兼容旧单角色字段（当前角色）。 */
  let lastRecordId = '';

  function cursorMapOf(characterId = '') {
    const key = String(characterId ?? '');
    if (!key) return Object.create(null);
    if (!cursors[key]) cursors[key] = Object.create(null);
    return cursors[key];
  }

  function lastIdOf(characterId = '') {
    const key = String(characterId ?? '');
    // P58-R13：有角色 id 就只看该角色的缓存，不能拿别的角色的 lastRecordId 兜底。
    if (key) return lastRecordIds[key] || '';
    return lastRecordId || '';
  }

  function rememberLastId(characterId = '', value = '') {
    const id = safeToken(value, MESSAGE_ID_MAX);
    if (!id) return;
    const key = String(characterId ?? '');
    if (key) lastRecordIds[key] = id;
    lastRecordId = id;
  }

  const at = () => {
    const value = Number(now());
    return Number.isFinite(value) && value > 0 ? value : Date.now();
  };

  function currentCharacter() {
    try {
      const ch = readCurrentCharacter();
      if (!ch?.id) return null;
      let dir = String(ch.dir ?? '').trim();
      if (!dir) {
        try { dir = String(characterPaths(ch.id)?.dir ?? '').trim(); } catch { dir = ''; }
      }
      if (!dir) return null;
      return { id: String(ch.id), name: String(ch.name ?? ''), dir };
    } catch {
      return null;
    }
  }

  /** P58-R13：全部角色（当前角色优先；目录按 id 解析，读不到目录的不列）。 */
  function characters() {
    const out = [];
    const push = (item) => {
      const id = String(item?.id ?? '').trim();
      if (!id || out.some((row) => row.id === id)) return;
      let dir = String(item?.dir ?? '').trim();
      if (!dir) {
        try { dir = String(characterPaths(id)?.dir ?? '').trim(); } catch { dir = ''; }
      }
      if (!dir) return;
      out.push({ id, name: String(item?.name ?? id), dir });
    };
    push(currentCharacter());
    try {
      for (const item of listCharacters()) push(item);
    } catch {}
    return out;
  }

  function characterById(id = '') {
    const wanted = String(id ?? '').trim();
    if (!wanted) return currentCharacter();
    return characters().find((item) => item.id === wanted) || null;
  }

  /**
   * P59-R5：角色对外资料摘要（手机只读）。取不到就给「昵称=角色名、无头像」，
   * 页面据此回退首字色块；状态里绝不带 QQ/B站/目录。
   */
  function profileSummaryOf(item) {
    const fallback = {
      displayName: String(item?.name || ''), signature: '', hasAvatar: false, avatarVersion: '',
    };
    if (!profiles || typeof profiles.summary !== 'function') return fallback;
    try {
      const summary = profiles.summary(item.id, item.name);
      if (!summary || summary.ok === false) return fallback;
      return {
        displayName: String(summary.displayName || item.name || ''),
        signature: String(summary.signature || ''),
        hasAvatar: summary.hasAvatar === true,
        avatarVersion: String(summary.avatarVersion || ''),
      };
    } catch {
      return fallback;
    }
  }

  /**
   * P59-R11：这个角色的 QQ 通道状态（手机只读：连没连上 + 打码号）。
   * 没有通道（角色卡没填 QQ 号 / 没映射）→ null，页面据此不显示徽标。
   */
  function qqChannelOf(characterId) {
    const id = String(characterId ?? '').trim();
    if (!id || !qqChannels || typeof qqChannels.snapshot !== 'function') return null;
    try {
      const snap = qqChannels.snapshot();
      const row = (Array.isArray(snap?.channels) ? snap.channels : [])
        .find((item) => String(item?.characterId ?? '') === id);
      if (!row) return null;
      return { connected: row.online === true, uinMasked: String(row.uinMasked || '') };
    } catch {
      return null;
    }
  }

  /**
   * P59-R5：资料页一次拿全（资料 / 记忆三个数 / 最近 3 件作品 / 上次说话时间）。
   * 作品按角色名唯一匹配（库只有名字串，见 src/mobile/works.js 注释），匹配不到就不显示。
   */
  function handleProfile(payload) {
    const ch = characterForMobile(payload?.characterId);
    if (!ch) return errorOf('MOBILE_STATE_CONFLICT', { error: '这个角色不在了', hint: '刷新角色列表再试' });
    const summary = profileSummaryOf(ch);
    let memory = null;
    if (memoryView) {
      try {
        const view = memoryView(ch.id);
        if (view && view.ok === true && view.total && typeof view.total === 'object') {
          memory = {
            bytes: Math.max(0, Number(view.total.bytes) || 0),
            bodyTokens: Math.max(0, Number(view.total.bodyTokens) || 0),
            injectedTokens: Math.max(0, Number(view.total.injectedTokens) || 0),
          };
        }
      } catch { memory = null; }
    }
    let items = [];
    if (works && typeof works.list === 'function') {
      try {
        const listed = works.list();
        const all = Array.isArray(listed?.items) ? listed.items : [];
        // 名字必须唯一对应一个角色；重名/旧作品没有 character 就宁可不显示，不硬塞给别人。
        const sameName = characters().filter((row) => String(row.name || '') === String(ch.name || '')).length;
        if (sameName === 1) {
          items = all
            .filter((item) => String(item?.character || '') === String(ch.name || ''))
            .slice(0, 3)
            .map((item) => ({
              id: String(item.id || ''),
              type: ['image', 'video', 'music'].includes(item.type) ? item.type : 'image',
              title: String(item.title || '').slice(0, 80),
              at: String(item.at || '').slice(0, 40),
              ...(Number(item.durationMs) > 0 ? { durationMs: Math.round(Number(item.durationMs)) } : {}),
            }));
        }
      } catch { items = []; }
    }
    let lastMessageAt = '';
    try {
      const records = readMessages(ch);
      if (records.length) lastMessageAt = String(records[records.length - 1].at || '');
    } catch { lastMessageAt = ''; }
    const enabled = mainEnabledOf(ch.id);
    return {
      ok: true,
      payload: {
        action: 'profile',
        character: {
          id: ch.id,
          name: ch.name,
          enabled,
          isForeground: ch.id === foregroundOf(),
        },
        profile: {
          ...summary,
          avatarUrl: summary.hasAvatar ? `/m/avatar/${encodeURIComponent(ch.id)}${summary.avatarVersion ? `?v=${summary.avatarVersion}` : ''}` : '',
        },
        memory,
        works: items,
        lastMessageAt,
      },
    };
  }

  /**
   * P65-R13：角色页只读契约（`profile.detail`）。四块快照只在这里读一次，整形交给
   * `src/mobile/character-detail.js`（白名单/上限/降级都在那边，本函数只负责取数）。
   * 未知角色 id 给 MOBILE_STATE_CONFLICT（不做「回退当前角色」——那会让主人看不到自己点的是谁）；
   * 缺服务/坏数据 → 对应块空结构，整体仍 ok:true，不把异常原文带出去。
   */
  function snapshotOf(service, method, ...args) {
    try {
      if (!service || typeof service[method] !== 'function') return null;
      const result = service[method](...args);
      return isPlainObject(result) ? result : null;
    } catch {
      return null;
    }
  }

  async function memorySnapshotOf(id, query) {
    try {
      if (!memoryV2 || typeof memoryV2.snapshot !== 'function') return null;
      const result = await memoryV2.snapshot(id, query);
      return isPlainObject(result) ? result : null;
    } catch {
      return null;
    }
  }

  async function handleProfileDetail(payload) {
    const wanted = String(payload?.characterId ?? '').trim();
    const ch = wanted ? characterById(wanted) : currentCharacter();
    if (!ch) return errorOf('MOBILE_STATE_CONFLICT', { error: '这个角色不在了', hint: '刷新角色列表再试' });
    const [short, long, critical] = await Promise.all([
      memorySnapshotOf(ch.id, { layer: 'short', limit: 40 }),
      memorySnapshotOf(ch.id, { layer: 'long', limit: 10 }),
      memorySnapshotOf(ch.id, { layer: 'critical', limit: 10 }),
    ]);
    const detail = buildProfileDetail({
      character: { id: ch.id, name: ch.name },
      card: snapshotOf(characterCard, 'snapshot', ch.id),
      inner: snapshotOf(inner, 'snapshot', ch.id),
      skills: snapshotOf(skills, 'snapshot', ch.id),
      memory: { short, long, critical },
    });
    return { ok: true, payload: detail };
  }

  /**
   * P58-mobile-fix1：手机端可能缓存着旧的/占位的角色 id（第一代的 `'her'`、旧房间 id 等）。
   * 找不到角色时**回退当前角色**并记一条日志，而不是让主人看到「这个角色不在了」——旧客户端
   * 升级后不该被自己的缓存卡死。只有「一个角色都没有」才继续报 MOBILE_STATE_CONFLICT。
   * @param {string} rawId 手机端带来的 characterId（可空）
   * @returns {object|null} { id, name, dir }
   */
  function characterForMobile(rawId = '') {
    const wanted = String(rawId ?? '').trim();
    const direct = wanted ? characterById(wanted) : null;
    if (direct) return direct;
    const fallback = currentCharacter();
    if (wanted && fallback) {
      try { log(`手机端请求的角色不存在（${wanted.slice(0, 40)}），已回退当前角色`); } catch {}
    }
    return fallback;
  }

  /** 该角色主循环是否启用（名册）；没接名册时只有当前角色算启用（单角色行为不变）。 */
  function mainEnabledOf(id = '') {
    const wanted = String(id ?? '').trim();
    if (!wanted) return false;
    if (isMainEnabled) {
      try { return isMainEnabled(wanted) === true; } catch { return false; }
    }
    if (fleetSnapshot) {
      try {
        const snap = fleetSnapshot();
        const row = (Array.isArray(snap?.characters) ? snap.characters : []).find((item) => String(item.id) === wanted);
        if (row) return row.enabled === true;
      } catch {}
    }
    return currentCharacter()?.id === wanted;
  }

  function foregroundOf() {
    if (!fleetSnapshot) return '';
    try { return String(fleetSnapshot()?.foregroundId ?? ''); } catch { return ''; }
  }

  function readDevices() {
    try {
      const result = store?.readDevices?.();
      return result?.ok && Array.isArray(result.devices) ? result.devices : [];
    } catch {
      return [];
    }
  }

  function onlineDevices() {
    try {
      const list = service?.onlineDevices?.();
      return Array.isArray(list) ? list.map(String) : [];
    } catch {
      return [];
    }
  }

  // ── P74-S5 R16 补丁：手机角色回复逐条节奏（生产装配由 index.js 注入 cfg.socialV2.send.pacing；测试可注入假 random/sleep）──
  const getPacingConfig = typeof options.getPacingConfig === 'function'
    ? options.getPacingConfig
    : () => (options.pacing && typeof options.pacing === 'object' ? options.pacing : null);
  const pacingRandom = typeof options.random === 'function' ? options.random : Math.random;
  const pacingSleep = typeof options.sleep === 'function' ? options.sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const pacingIsSleeping = typeof options.isSleeping === 'function' ? options.isSleeping : () => false;
  const typingHoldMs = Number.isFinite(Number(options.typingHoldMs)) ? Math.max(0, Number(options.typingHoldMs)) : 900;
  const recordQueues = new Map(); // characterId -> { items, running, prevRole, prevText }
  function mobilePacing() {
    try {
      const raw = getPacingConfig();
      if (!raw || typeof raw !== 'object' || raw.enabled === false) return null;
      return normalizePacingConfig(raw);
    } catch { return null; }
  }
  function pacingQueueOf(id) {
    const k = String(id || '');
    if (!recordQueues.has(k)) recordQueues.set(k, { items: [], running: false, prevRole: '', prevText: '' });
    return recordQueues.get(k);
  }
  /** 逐条广播记录：首条（用户发言后的第一条 assistant）等 firstDelayMs；连续 assistant 记录按前一条有效字数 + 抖动等；
   *  顺序 = 进队顺序（owner 记录插在队里零延迟，不抢到 assistant 前面）；睡眠时取消剩余实时广播（记录已在 console-log，离线 sync 照常补齐）；
   *  typing 覆盖整个序列：最后一条广播后再保持 typingHoldMs，期间没有新记录才 setTyping(false)。 */
  async function flushRecordQueue(id) {
    const q = pacingQueueOf(id);
    if (q.running) return;
    q.running = true;
    try {
      for (let guard = 0; guard < 2000 && q.items.length; guard += 1) {
        if (pacingIsSleeping()) { q.items.length = 0; await setTyping(id, false); break; }
        const cfg = mobilePacing();
        const item = q.items[0];
        let delay = 0;
        if (cfg && item.record.role === 'assistant') {
          delay = (q.prevRole === 'assistant' && q.prevText)
            ? computeBubbleDelay({ kind: 'text', text: q.prevText }, cfg, pacingRandom)
            : cfg.firstDelayMs;
        }
        if (delay > 0) await pacingSleep(delay);
        if (pacingIsSleeping()) { q.items.length = 0; await setTyping(id, false); break; }
        q.items.shift();
        q.prevRole = item.record.role === 'assistant' ? 'assistant' : 'owner';
        q.prevText = String(item.record.text || '');
        if (typeof service?.broadcast === 'function') {
          try { await service.broadcast({ action: 'record', record: item.record }); } catch {}
        }
        if (item.record.role === 'assistant' && !q.items.length) {
          if (typingHoldMs > 0) await pacingSleep(typingHoldMs);
          if (!q.items.length) await setTyping(id, false);
        }
      }
    } finally {
      q.running = false;
      if (q.items.length && !pacingIsSleeping()) void flushRecordQueue(id);
    }
  }

  // ── P74-S5 R15：手机自家界面的「对方正在输入…」ephemeral typing（只在内存；不入库、不耗 token、不代表发送成功）──
  const TYPING_TTL_MS = 180000;
  const typingTimers = new Map();
  const typingNow = new Map(); // characterId -> { typing, at }
  async function setTyping(characterId, on) {
    const id = String(characterId || '').trim();
    if (!id) return;
    const wasTimer = typingTimers.get(id);
    if (wasTimer) { try { clearTimeout(wasTimer); } catch {} typingTimers.delete(id); }
    const typing = on === true;
    typingNow.set(id, { typing, at: Date.now() });
    if (typeof service?.broadcast === 'function') {
      try { await service.broadcast({ action: 'typing', characterId: id, typing, at: Date.now() }); } catch {}
    }
    if (typing) {
      // 超时兜底：处理/生成一直没结束（或丢事件）时 180s 后自动撤掉，不让界面永远显示「正在输入」。
      const timer = setTimeout(() => {
        typingTimers.delete(id);
        typingNow.set(id, { typing: false, at: Date.now() });
        try { void service?.broadcast?.({ action: 'typing', characterId: id, typing: false, at: Date.now(), reason: 'timeout' }); } catch {}
      }, TYPING_TTL_MS);
      try { timer.unref?.(); } catch {}
      typingTimers.set(id, timer);
    }
  }

  /** P57-R13：把「在听/已发出/没发出去」扇出给在线设备（不含正文/图片/路径）。 */
  async function broadcastPacing(payload) {
    if (typeof service?.broadcast !== 'function') return;
    try {
      await service.broadcast({ action: 'pacing', ...payload });
    } catch {
      log('节奏状态扇出失败（忽略）');
    }
  }

  /**
   * P57-R13：静默窗到了 → 合并的一轮走**同一个** `sendOwner`。
   * 她正在回时 sendOwner → deliverConsole 会自动 steer，不另排队；
   * 主循环关着 → 映射成 MOBILE_MAIN_OFF/MOBILE_MAIN_STARTING，并把这批本地占位标失败。
   */
  async function flushPacingRound(round) {
    const state = consoleState(round.characterId);
    if (!state || state.running !== true) {
      const mapped = mapSendFailure({ code: state?.starting === true ? 'CONSOLE_STARTING' : 'CONSOLE_MAIN_OFF' });
      const failure = { ok: false, code: mapped.code, error: mapped.error, hint: mapped.hint };
      await broadcastPacing({ ...failure, phase: 'failed', count: round.count, clientIds: round.clientIds });
      await setTyping(round.characterId, false);
      return failure;
    }
    let result = null;
    try {
      result = await consoleChat.sendOwner(round.text, {
        source: 'mobile',
        deviceId: round.deviceId,
        characterId: round.characterId,
        // 合并轮的幂等键取第一条的 clientId（记录里 clientId ≤64，手机按它去重）。
        idemKey: round.entries[0].clientId,
        ...(round.image ? { image: round.image } : {}),
        // P65-R8：文件同一轮只带一个（换文件会先 flush）；路径只在 sendOwner 的投递正文里。
        ...(round.file ? { file: round.file } : {}),
        // P57-R13：每一轮（含单条）都把「可以选择继续听」交给她，不只在多条合并时。
        pacingHint: PACING_CONTINUE_HINT,
      });
    } catch (error) {
      log(`合并发送失败：${String(error?.message ?? error).slice(0, 120)}`);
      const failure = { ok: false, code: 'MOBILE_INTERNAL', error: '消息没发出去', hint: '稍后重试' };
      await broadcastPacing({ ...failure, phase: 'failed', count: round.count, clientIds: round.clientIds });
      await setTyping(round.characterId, false);
      return failure;
    }
    if (!result || result.ok !== true) {
      const mapped = mapSendFailure(result);
      const failure = { ok: false, code: mapped.code, error: mapped.error, hint: mapped.hint };
      await broadcastPacing({ ...failure, phase: 'failed', count: round.count, clientIds: round.clientIds });
      await setTyping(round.characterId, false);
      return failure;
    }
    // 消息已被主循环接受、她开始处理：开始显示「对方正在输入…」（仅当轮记忆；回复记录到达 / 失败 / 超时 / 断线时撤掉）。
    await setTyping(round.characterId, true);
    const record = publicRecord(result.message, round.characterId);
    if (record) {
      rememberLastId(round.characterId, record.id);
      // P59-R8：记录扇出**只有** console-chat-service.sendOwner 一个出口（它已经 notifyRecord）。
      // 这里再广播一次会让手机发的话收到两条；pacing 状态广播仍保留在下面。
    }
    await broadcastPacing({
      phase: 'flushed',
      count: round.count,
      clientIds: round.clientIds,
      recordId: record?.id ?? '',
      delivery: result.delivery ?? null,
      steer: round.steer,
    });
    return {
      ok: true,
      message: record,
      delivery: result.delivery ?? null,
      count: round.count,
      clientIds: round.clientIds,
    };
  }

  /** 按设备缓冲；每条新消息重置窗口；到点/超上限时合并成一轮。 */
  const pacing = createPacingBuffer({
    replyWindowMs,
    now: () => at(),
    ...(typeof options.setTimeout === 'function' ? { setTimeout: options.setTimeout } : {}),
    ...(typeof options.clearTimeout === 'function' ? { clearTimeout: options.clearTimeout } : {}),
    onFlush: (round) => flushPacingRound(round),
    isTurnActive: () => consoleState()?.turnActive === true,
  });

  function consoleState(characterId = '') {
    try {
      return typeof supervisor?.consoleState === 'function'
        ? supervisor.consoleState(String(characterId ?? ''))
        : null;
    } catch {
      return null;
    }
  }

  function readMessages(character) {
    if (!character?.dir) return [];
    const page = readConsoleLog(character.dir, { limit: SYNC_LIMIT });
    const messages = Array.isArray(page?.messages) ? page.messages : [];
    return messages.map((record) => publicRecord(record, character.id)).filter(Boolean);
  }

  function lastKnownMessageId(character) {
    const cached = lastIdOf(character?.id);
    if (cached) return cached;
    try {
      const all = readMessages(character);
      if (all.length) rememberLastId(character?.id, all[all.length - 1].id);
    } catch {}
    return lastIdOf(character?.id);
  }

  function buildCurrentRoom(character, state, lastMessageId) {
    return buildRoom({
      character,
      devices: readDevices(),
      online: onlineDevices(),
      cursors: cursorMapOf(character?.id),
      selfOnline: state?.running === true,
      lastMessageId,
      now: at(),
    });
  }

  /** 主循环关/启动中等 console 码 → 手机码；其它 console 码原样透传（保留 code/error/hint）。 */
  function mapSendFailure(result) {
    const code = String(result?.code ?? '');
    const mapped = CONSOLE_TO_MOBILE[code];
    if (mapped) {
      if (code === 'CONSOLE_MAIN_OFF' || code === 'CONSOLE_STARTING') return errorOf(mapped);
      return errorOf(mapped, {
        error: String(result?.error || '还没有当前角色'),
        hint: String(result?.hint || ''),
      });
    }
    return {
      ok: false,
      status: Number(result?.status) || 502,
      code: code || 'MOBILE_INTERNAL',
      error: String(result?.error || '消息没发出去'),
      hint: String(result?.hint || ''),
    };
  }

  /** 手机上传图：只认 store 在 `<数据根>/mobile/uploads` 里找到的那个文件（realpath 已守门）。 */
  function findUploadImage(imageId) {
    if (!store || typeof store.findImage !== 'function') {
      return { ok: false, code: 'MOBILE_INTERNAL', error: '图片存储没有接好', hint: '重启后再试' };
    }
    let found;
    try {
      found = store.findImage(imageId, { scope: 'uploads' });
    } catch {
      return { ok: false, code: 'MOBILE_INTERNAL', error: '图片读不出来', hint: '重新发一次' };
    }
    if (!found || found.ok !== true) {
      return { ok: false, code: String(found?.code ?? 'MOBILE_DOWNLOAD_NOT_FOUND') };
    }
    const mime = String(found.mime ?? '').trim().toLowerCase();
    if (!CONSOLE_IMAGE_MIMES.includes(mime)) {
      return { ok: false, code: 'MOBILE_UPLOAD_TYPE' };
    }
    const bytes = Math.round(Number(found.bytes));
    if (!Number.isSafeInteger(bytes) || bytes <= 0) {
      return { ok: false, code: 'MOBILE_UPLOAD_TOO_LARGE', error: '图片是空的', hint: '重新选一张图' };
    }
    if (bytes > maxImageBytes) return { ok: false, code: 'MOBILE_UPLOAD_TOO_LARGE' };
    const file = String(found.file ?? '').trim();
    if (!file) return { ok: false, code: 'MOBILE_DOWNLOAD_NOT_FOUND' };
    return { ok: true, image: { id: imageId, mime, bytes, path: file } };
  }

  /**
   * P65-R8：手机上传的文件（`send.file = {uploadId,name,mime,bytes}`）。
   * 只认 store 在 `<数据根>/mobile/uploads/<date>/files/` 找到的那个文件（realpath 已守门）；
   * 名字只用于展示/投递，不参与路径；`mime/bytes` 以磁盘为准，客户端声明只做校验。
   */
  function findUploadFile(payload) {
    if (!store || typeof store.findImage !== 'function') {
      return { ok: false, code: 'MOBILE_INTERNAL', error: '文件存储没有接好', hint: '重启后再试' };
    }
    const uploadId = String(payload?.uploadId ?? payload?.id ?? '').trim();
    if (!MOBILE_IMAGE_ID_RE.test(uploadId)) {
      return { ok: false, code: 'MOBILE_ENVELOPE_MALFORMED', error: '文件编号不对', hint: '重新发一次' };
    }
    let found;
    try { found = store.findImage(uploadId, { scope: 'uploads' }); }
    catch { return { ok: false, code: 'MOBILE_INTERNAL', error: '文件读不出来', hint: '重新发一次' }; }
    if (!found || found.ok !== true) return { ok: false, code: String(found?.code ?? 'MOBILE_DOWNLOAD_NOT_FOUND') };
    const bytes = Math.round(Number(found.bytes));
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > CONSOLE_FILE_MAX_BYTES) {
      return { ok: false, code: 'MOBILE_UPLOAD_TOO_LARGE', error: '文件太大', hint: '最多 20MB' };
    }
    const name = normalizeConsoleFileName(payload?.name);
    if (!name) return { ok: false, code: 'MOBILE_UPLOAD_TYPE', error: '文件名不对', hint: '换一个文件再试' };
    const clean = normalizeConsoleFile({ id: uploadId, mime: found.mime, bytes, name });
    if (!clean) return { ok: false, code: 'MOBILE_UPLOAD_TYPE', error: '文件类型不支持', hint: '换一个文件再试' };
    const file = String(found.file ?? '').trim();
    if (!file) return { ok: false, code: 'MOBILE_DOWNLOAD_NOT_FOUND' };
    return { ok: true, file: { ...clean, path: file } };
  }

  async function handleSend(payload, session) {
    const text = String(payload?.text ?? '').trim();
    const chars = Array.from(text).length;
    if (!chars) {
      return errorOf('MOBILE_ENVELOPE_MALFORMED', { error: '正文为空', hint: '至少说一句话再发' });
    }
    if (chars > MOBILE_TEXT_MAX) {
      return errorOf('MOBILE_ENVELOPE_MALFORMED', {
        error: `正文太长：${chars} 字，上限 ${MOBILE_TEXT_MAX} 字`,
        hint: '拆成几条发',
      });
    }
    const clientId = String(payload?.clientId ?? '').trim();
    if (!MOBILE_CLIENT_ID_RE.test(clientId)) {
      return errorOf('MOBILE_ENVELOPE_MALFORMED', { error: '缺少消息编号', hint: '刷新页面再发' });
    }
    const deviceId = String(session?.deviceId ?? '').trim();
    if (!deviceId) return errorOf('MOBILE_DEVICE_UNKNOWN');
    // P58-R13：手机端按角色发；没带就是当前角色。未启用的角色回「还没开机」。
    const requestedCharacterId = String(payload?.characterId ?? '').trim();
    const target = characterForMobile(requestedCharacterId);
    if (!target) {
      return errorOf('MOBILE_STATE_CONFLICT', { error: '这个角色不在了', hint: '刷新角色列表再试' });
    }
    if (!mainEnabledOf(target.id)) {
      return errorOf('MOBILE_MAIN_OFF', {
        error: '还没开机',
        hint: `「${target.name || target.id}」的主循环还没开；到电脑端把它的主循环打开再聊`,
      });
    }
    // P56-R6a：可选图片（先按 id 在 uploads 里找；路径只交给 sendOwner 投递）。
    let image = null;
    const rawImageId = payload?.imageId;
    if (rawImageId !== undefined && rawImageId !== null && String(rawImageId).trim() !== '') {
      const imageId = String(rawImageId).trim();
      if (!MOBILE_IMAGE_ID_RE.test(imageId)) {
        return errorOf('MOBILE_ENVELOPE_MALFORMED', { error: '图片编号不对', hint: '重新发一次' });
      }
      const found = findUploadImage(imageId);
      if (!found.ok) {
        if (found.code === 'MOBILE_UPLOAD_TOO_LARGE') {
          return errorOf('MOBILE_UPLOAD_TOO_LARGE', found.error ? { error: found.error, hint: found.hint } : {});
        }
        if (found.code === 'MOBILE_UPLOAD_TYPE') return errorOf('MOBILE_UPLOAD_TYPE');
        if (found.code === 'MOBILE_INTERNAL') {
          return errorOf('MOBILE_INTERNAL', { error: found.error || '图片读不出来', hint: found.hint || '重新发一次' });
        }
        return errorOf('MOBILE_DOWNLOAD_NOT_FOUND');
      }
      image = found.image;
    }
    // P65-R8：可选文件（`file:{uploadId,name,mime,bytes}`；路径只交给 sendOwner 投递）。
    let attachedFile = null;
    const rawFile = payload?.file;
    if (rawFile !== undefined && rawFile !== null) {
      if (typeof rawFile !== 'object' || Array.isArray(rawFile)) {
        return errorOf('MOBILE_ENVELOPE_MALFORMED', { error: '文件格式不对', hint: '重新发一次' });
      }
      const foundFile = findUploadFile(rawFile);
      if (!foundFile.ok) {
        if (foundFile.code === 'MOBILE_UPLOAD_TOO_LARGE') return errorOf('MOBILE_UPLOAD_TOO_LARGE');
        if (foundFile.code === 'MOBILE_UPLOAD_TYPE') return errorOf('MOBILE_UPLOAD_TYPE');
        if (foundFile.code === 'MOBILE_INTERNAL') {
          return errorOf('MOBILE_INTERNAL', { error: foundFile.error || '文件读不出来', hint: foundFile.hint || '重新发一次' });
        }
        if (foundFile.code === 'MOBILE_ENVELOPE_MALFORMED') return errorOf('MOBILE_ENVELOPE_MALFORMED');
        return errorOf('MOBILE_DOWNLOAD_NOT_FOUND');
      }
      attachedFile = foundFile.file;
    }
    // P57-R13：她不在（主循环关/启动中）仍然立刻回 CONSOLE_* 映射，不把消息塞进缓冲。
    const mainState = consoleState(target.id);
    if (mainState && mainState.running !== true) {
      return mapSendFailure({ code: mainState.starting === true ? 'CONSOLE_STARTING' : 'CONSOLE_MAIN_OFF' });
    }
    let decided;
    try {
      decided = await pacing.note({ deviceId, clientId, text, image, file: attachedFile, characterId: target.id });
    } catch (error) {
      log(`缓冲失败：${String(error?.message ?? error).slice(0, 120)}`);
      return errorOf('MOBILE_INTERNAL', { error: '消息没发出去', hint: '稍后重试' });
    }
    if (!decided.ok) {
      return {
        ok: false,
        status: Number(decided.status) || 502,
        code: String(decided.code || 'MOBILE_INTERNAL'),
        error: String(decided.error || '消息没发出去'),
        hint: String(decided.hint || '稍后重试'),
      };
    }
    if (decided.duplicate) {
      if (!decided.buffered && decided.ack) {
        return {
          ok: true,
          payload: {
            action: 'result',
            clientId,
            ok: true,
            delivery: decided.ack.delivery ?? null,
            message: decided.ack.message ?? null,
            batch: { count: decided.ack.count ?? 0, clientIds: decided.ack.clientIds ?? [] },
            pacing: pacing.stateFor(deviceId, target.id),
            duplicate: true,
          },
        };
      }
      return {
        ok: true,
        payload: {
          action: 'result',
          clientId,
          ok: true,
          delivery: { mode: 'buffered', count: decided.count ?? 0, flushAt: decided.flushAt ?? 0 },
          message: null,
          pacing: pacing.stateFor(deviceId, target.id),
          duplicate: true,
        },
      };
    }
    if (decided.buffered) {
      return {
        ok: true,
        payload: {
          action: 'result',
          clientId,
          ok: true,
          delivery: { mode: 'buffered', count: decided.count, flushAt: decided.flushAt },
          message: null,
          pacing: pacing.stateFor(deviceId, target.id),
        },
      };
    }
    // 超上限/窗口 0 → 已经立即发出。
    const flushResult = decided.result || {};
    return {
      ok: true,
      payload: {
        action: 'result',
        clientId,
        ok: true,
        delivery: flushResult.delivery ?? null,
        message: flushResult.message ?? null,
        batch: { count: decided.round?.count ?? 0, clientIds: decided.round?.clientIds ?? [] },
        pacing: pacing.stateFor(deviceId, target.id),
      },
    };
  }

  function handleSync(payload) {
    // P58-R13：按角色同步；没带就是当前角色。游标/记录各走各的 console-log。
    const ch = characterForMobile(payload?.characterId);
    if (!ch) return errorOf('MOBILE_STATE_CONFLICT', { error: '这个角色不在了', hint: '刷新角色列表再试' });
    let all;
    try { all = readMessages(ch); } catch { return errorOf('MOBILE_INTERNAL', { error: '读取聊天记录失败', hint: '稍后重试' }); }
    const since = safeToken(payload?.since, MESSAGE_ID_MAX);
    let records = all;
    // 找不到 since（换角色/轮转/太旧）→ 回最近窗口，由手机端按 id 去重。
    const sinceIndex = since ? all.findIndex((item) => item.id === since) : -1;
    if (sinceIndex >= 0) records = all.slice(sinceIndex + 1);
    const lastMessageId = records.length
      ? records[records.length - 1].id
      : (all.length ? all[all.length - 1].id : '');
    if (lastMessageId) rememberLastId(ch.id, lastMessageId);
    // P63-R1：只读标记——带了 since 却不在最近窗口里（窗口被截/轮转）时，
    // 这次回的是"整窗"而不是连续增量；手机端据此整窗补拉/按最后一条前进。
    const truncated = Boolean(since) && sinceIndex < 0;
    return {
      ok: true,
      payload: {
        action: 'sync', characterId: ch.id, since, records, lastMessageId, count: records.length, truncated,
      },
    };
  }

  function handleStatus(payload, session) {
    const ch = characterForMobile(payload?.characterId);
    if (!ch) return errorOf('MOBILE_STATE_CONFLICT', { error: '这个角色不在了', hint: '刷新角色列表再试' });
    const state = consoleState(ch.id);
    const lastMessageId = lastKnownMessageId(ch);
    const built = buildCurrentRoom(ch, state, lastMessageId);
    if (!built?.ok) return built;
    const deviceId = String(session?.deviceId ?? '');
    const devices = built.room.members
      .filter((member) => member.kind === 'device')
      .map((member) => ({
        id: member.id, name: member.name, online: member.online, lastSeenAt: member.lastSeenAt,
      }));
    // P57-R4：只读连接方式（在家/出门/未开）；不含 IP 原文、配对票据或设备列表。
    let gateway = null;
    try { gateway = typeof service?.status === 'function' ? service.status() : null; } catch { gateway = null; }
    const tailnetUrl = tailnetUrlOf(gateway);
    const connection = gateway
      ? {
        mode: gateway.gatewayMode === 'remote' ? 'remote' : gateway.gatewayMode === 'home' ? 'home' : 'off',
        remote: {
          enabled: gateway.remote?.enabled === true,
          allowTailnet: gateway.remote?.allowTailnet !== false,
        },
        // P65-R15：只给已配对设备看电脑的 tailnet 地址（用于「连接方式」页/一键检测）；
        // 没有登录/不是 Tailscale 段就不带这个字段（旧手机端忽略）。
        ...(tailnetUrl ? { tailnetUrl } : {}),
      }
      : { mode: 'unknown', remote: { enabled: false, allowTailnet: true } };
    // P58-R13：全部角色 + 每个角色最近一句（已启用才能聊；禁用显示「还没开机」）。
    const foregroundId = foregroundOf();
    const characterRows = [];
    for (const item of characters()) {
      let records = [];
      try { records = readMessages(item); } catch { records = []; }
      const last = records.length ? records[records.length - 1] : null;
      const summary = profileSummaryOf(item);
      characterRows.push({
        id: item.id,
        name: item.name,
        // P59-R5：列表显示对外昵称/签名/头像版本（手机只读；不含 QQ/B站/目录）。
        displayName: summary.displayName,
        signature: summary.signature,
        hasAvatar: summary.hasAvatar,
        avatarVersion: summary.avatarVersion,
        enabled: mainEnabledOf(item.id),
        isForeground: item.id === foregroundId,
        // P59-R11：QQ 通道徽标（只在有通道时给；不显示 token/明文号）。
        qqChannel: qqChannelOf(item.id),
        lastMessageId: last?.id ?? '',
        lastMessage: last,
      });
    }
    return {
      ok: true,
      payload: {
        action: 'status',
        character: { id: ch.id, name: ch.name },
        characters: characterRows,
        main: state,
        room: built.room,
        devices,
        connection,
        lastMessageId,
        // P57-R13：服务端说了算的缓冲状态（手机据此显示「她在听…」）。
        pacing: pacing.stateFor(deviceId, ch.id),
        replyWindowMs: pacing.replyWindowMs,
      },
    };
  }

  function handleAck(payload, session) {
    const ch = characterForMobile(payload?.characterId);
    if (!ch) return errorOf('MOBILE_STATE_CONFLICT', { error: '这个角色不在了', hint: '刷新角色列表再试' });
    const deviceId = String(session?.deviceId ?? '').trim();
    if (!deviceId) return errorOf('MOBILE_DEVICE_UNKNOWN');
    const lastMessageId = safeToken(payload?.lastMessageId, MESSAGE_ID_MAX);
    const built = buildCurrentRoom(ch, consoleState(ch.id), lastKnownMessageId(ch));
    if (!built?.ok) return built;
    const updated = setCursor(built.room, deviceId, lastMessageId);
    if (!updated?.ok) return updated;
    cursorMapOf(ch.id)[deviceId] = updated.room.cursors?.[deviceId] ?? '';
    return { ok: true, payload: { action: 'ack', characterId: ch.id, lastMessageId: cursorMapOf(ch.id)[deviceId] ?? '' } };
  }

  /**
   * 网关动作分发（注入 `createMobileService({onAction})`）。
   * 返回 `{ok:true, payload}` 或 `{ok:false, code, error, hint}`（网关封成 error 信封）。
   */
  async function onAction({ action, payload, session } = {}) {
    try {
      const name = String(action ?? '');
      if (name === 'send') return await handleSend(payload, session);
      if (name === 'sync') return handleSync(payload);
      if (name === 'status') return handleStatus(payload, session);
      if (name === 'profile') return handleProfile(payload);
      if (name === 'profile.detail') return await handleProfileDetail(payload);
      if (name === 'ack') return handleAck(payload, session);
      return errorOf('MOBILE_ACTION_UNKNOWN');
    } catch (error) {
      log(`动作失败：${String(error?.message ?? error).slice(0, 120)}`);
      return errorOf('MOBILE_INTERNAL', { error: '这个操作没做成', hint: '稍后重试' });
    }
  }

  /** 她的话落盘后 → 扇出给所有在线设备（离线设备下次 `sync` 补）。 */
  async function onRecord(record) {
    const fallbackId = String(record?.characterId || currentCharacter()?.id || '');
    const shaped = publicRecord(record, fallbackId);
    if (!shaped) return { ok: false, code: 'MOBILE_ENVELOPE_MALFORMED' };
    rememberLastId(shaped.characterId || fallbackId, shaped.id);
    if (typeof service?.broadcast !== 'function') return { ok: false, code: 'MOBILE_GATEWAY_OFF' };
    const charId = String(shaped.characterId || fallbackId || '');
    // P74-S5 R16 补丁：生产装配注入了统一节奏（cfg.socialV2.send.pacing）→ 记录进逐角色 FIFO、按条延迟广播；
    // 没有注入（旧测试/独立装配）→ 保持原同步广播行为不变。
    if (mobilePacing()) {
      const q = pacingQueueOf(charId);
      if (shaped.role === 'assistant' && typingNow.get(charId)?.typing !== true) void setTyping(charId, true);
      q.items.push({ record: shaped });
      if (!q.running) void flushRecordQueue(charId);
      return { ok: true, queued: true, paced: true, characterId: charId };
    }
    const result = await service.broadcast({ action: 'record', record: shaped });
    // P74-S5 R15：她的回复到达 → 广播记录之后再撤掉「正在输入」（ephemeral，不改变记录正文/入库；没在输入就不多发事件）。
    if (shaped.role === 'assistant' && typingNow.get(charId)?.typing === true) {
      await setTyping(charId, false);
    }
    return result;
  }

  /**
   * P59-R16：群记录落盘后广播给在线设备（阶段八的群界面消费；老客户端忽略未知 action）。
   * 只发 messageShape 白名单字段，不带目录/路径/令牌/思考。
   * P62-R10：附带房间当前话题（同一份 `{text, by, mentioned, at, messageId}` 白名单），
   * 手机群页据此更新顶部话题条；没有话题就不加这个字段（旧信封形状不变）。
   */
  async function onGroupRecord(record, meta = null) {
    const shaped = groupMessageShape(record, { now: Date.now() });
    if (!shaped.ok) return { ok: false, code: shaped.code };
    if (typeof service?.broadcast !== 'function') return { ok: false, code: 'MOBILE_GATEWAY_OFF' };
    const raw = meta?.topic && typeof meta.topic === 'object' && !Array.isArray(meta.topic) ? meta.topic : null;
    const topic = raw ? {
      text: String(raw.text ?? '').slice(0, 80),
      by: String(raw.by ?? '').slice(0, 40),
      mentioned: (Array.isArray(raw.mentioned) ? raw.mentioned : []).map((item) => String(item).slice(0, 24)).slice(0, 5),
      at: String(raw.at ?? '').slice(0, 40),
      messageId: String(raw.messageId ?? '').slice(0, 80),
    } : null;
    return service.broadcast({
      action: 'group-record',
      roomId: shaped.message.roomId,
      record: shaped.message,
      ...(topic && topic.text ? { topic } : {}),
    });
  }

  /** P57-R13：重建网关前把缓冲里的消息发出去（最多等一个静默窗），别静默丢话。 */
  async function dispose() {
    try { await pacing.flushAll('dispose'); } catch { log('重建前 flush 失败（忽略）'); }
    pacing.dispose();
  }

  return {
    onAction,
    onRecord,
    onGroupRecord,
    setTyping,
    typingState: (characterId = '') => ({ ...(typingNow.get(String(characterId)) || { typing: false, at: 0 }) }),
    dispose,
    pacingState: (deviceId, characterId = '') => pacing.stateFor(deviceId, characterId),
    replyWindowMs: pacing.replyWindowMs,
  };
}
