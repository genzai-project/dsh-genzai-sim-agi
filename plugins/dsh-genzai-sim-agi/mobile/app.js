/**
 * @file mobile/app.js
 * @role P56-R9 手机 PWA 入口：扫码配对 → 指纹核对 → 等电脑确认 → 握手 → SSE → 聊天/开关/我的。
 * @exports boot
 * @deps /m/shared/{crypto,protocol,pairing}.js（与网关同构）、./client-core.js、./db.js、./ui.js、
 *       ./pages/*.js（P65-R2：页面层）；无框架、无打包器。
 * @note CSP：外部模块走 'self'，index 的 import map 由网关每请求 nonce 放行；
 *       本文件不写内联脚本/内联事件/内联 style，用户内容只用 textContent。
 *       设备 Ed25519 seed 只进 IndexedDB；pendingToken / 配对 secret 只在内存；
 *       撤销只有验签通过且 deviceId 匹配才清本地；明文 401/无签名事件不清。
 * @ai 改这里前：① 发送必须串行分配 c2s ctr（request/upload 共用一个队列）；
 *     ② 上传 AAD 用 client-core.uploadAad，AAD 错就解不开；③ 任何用户内容用 textContent；
 *     ④ 诊断/日志不含 seed/token/路径。
 */

import {
  VERSION, createHandshakeClient, createReplayWindow, envelopeNonce, errorOf, openEnvelope, sealEnvelope,
  verifyRevokeNotice,
} from '/m/shared/protocol.js';
import {
  aeadDecrypt, aeadEncrypt, b64uDecode, b64uEncode, ed25519KeygenFromSeed, randomBytes, utf8,
} from '/m/shared/crypto.js';
import { decodePairPayload, fingerprintOf, normalizeDeviceName, pairCodeOf } from '/m/shared/pairing.js';
import {
  APP_VERSION, IMAGE_LONG_EDGE_LIMIT, PAIR_POLL_MS, UPLOAD_DEFAULT_MAX_BYTES, UPLOAD_MAX_BYTES,
  WORKS_MAX_BYTES, WORKS_MIMES, classifyErrorBody, decideImageSend, formatDiagnostics,
  openDownloadBody, planImageCompression, resumePlan, guardResumePlan, uploadAad, verifyPairActive, verifyPairReply,
} from './client-core.js';
import * as db from './db.js';
import {
  $, $$, clear, confirmDialog, copyText, el, formatClock, formatDay, setTab, showScreen, toast,
} from './ui.js';
import { createChatPage } from './pages/chat.js';
import { createSwitchPage } from './switch.js';
import { createRoomsPage, mixedRoomsOf } from './pages/rooms.js';
import { createWorksPage } from './pages/works.js';
// P65-R11：全局迷你播放条（一个 audio，切页继续）+ 作品纯逻辑（文件名/下载方式）。
import { createMiniPlayer } from './mini-player.js';
import { downloadFileName, downloadPlan } from './works-view.js';
import { createProfilePage } from './pages/profile.js';
// P59-R17：群房间页（顶栏/消息流/发送中/失败重发/离线只读）。
import { createGroupPage } from './pages/group.js';
// P65-R2：页面层（我的 / 详情页骨架）；app.js 只做装配、状态与网络。
import { createMePage } from './pages/me.js';
import { DETAIL_PAGES, createDetailPage } from './pages/detail.js';
// P65-R3：外观页 + 主题（预设/背景/主色/动效/主题包）。
import { createAppearancePage } from './pages/appearance.js';
import { applySavedTheme, effectiveDark } from './theme.js';
// P65-R4：主人本机资料（昵称/签名/头像）与首页混排顺序（纯逻辑在 owner.js/order.js）。
// P68-R3：换头像先走圆形裁剪器，只存裁好的 256×256（cropOwnerAvatar）。
import {
  cropOwnerAvatar, emptyOwnerProfile, loadOwnerProfile, saveOwnerProfile, validateOwnerProfile,
} from './owner.js';
import { createSortSheet } from './sort.js';
import { createScanPage } from './scan.js';
import { createGroupCreatePage } from './group-create.js';
import { addFavorite, removeFavorite, addDownloadRecord, normalizeDownloads } from './me-data.js';
import { colorIndexOf, initialOf } from './components.js';
// P59-R7：重连增量/游标/去重的纯逻辑（可单测）。
import { applyStatusRows, charactersToSync, planSync, shouldMarkUnread } from './sync-plan.js';
// P71-S11：手机房间里的她——S10 helper + 素材缓存 + 独立舞台模块（不新建页签/子系统，不改聊天协议）。
import { createPetSyncClient } from './pet-sync.js';
import { createPetAssetCache } from './pet-cache.js';

// P59-R6：本地缓存加密（浏览器走 /m/shared；与 src/mobile/cache-crypto.js 同一份代码）。
// 用**动态** import：没重启网关时 /m/shared/cache-crypto.js 还是 404，旧页面也要能正常打开
// （此时缓存整体降级为不可用，在线聊天不受影响；重启网关后自动恢复加密缓存）。
let cacheCryptoModule = null;
let cacheCryptoFailed = false;
async function ensureCacheCrypto() {
  if (cacheCryptoModule) return true;
  if (cacheCryptoFailed) return false;
  try {
    const mod = await import('/m/shared/cache-crypto.js');
    db.configureCacheCrypto(mod);
    cacheCryptoModule = mod;
    return true;
  } catch {
    cacheCryptoFailed = true;
    return false;
  }
}

const FATAL_RECEIVE = new Set([
  'MOBILE_REPLAY', 'MOBILE_CTR_JUMP', 'MOBILE_DECRYPT_FAILED', 'MOBILE_ENVELOPE_MALFORMED', 'MOBILE_SID_UNKNOWN',
]);

// P63-R1：在线兜底同步。SSE 仍是实时主路径，这里只补漏：每 20 秒当前角色、每 60 秒全部角色；
// 回前台/online/pageshow/focus 各补一次；隐藏时跳过；与正在跑的同步互斥（syncInFlight）。
const SYNC_POLL_MS = 20000;
const SYNC_FULL_EVERY = 3;
const SYNC_RESUME_THROTTLE_MS = 2000;

// P68-R1：回前台恢复。切后台/锁屏几分钟再回来时，EventSource 常常已经半死（readyState 仍 OPEN
// 但不来心跳），而旧的 resumeForegroundSync 只在 connection==='online' 时才补同步、否则直接 return，
// 所以一直停在断线态，只能整页重开。现在：先按 resumePlan 探测/重握手；握手本身也有看门狗，
// 避免后台里挂住的 fetch 让 state.connecting 永远为 true、后续 connect() 全被挡掉。
const CONNECT_TIMEOUT_MS = 15000;
const PROBE_TIMEOUT_MS = 6000;
const RESUME_FORCE_AFTER_MS = 5000;

const state = {
  device: null,
  session: null,
  es: null,
  connection: 'boot',
  connectionMode: '',
  // P65-R15：这台手机是不是用电脑的 Tailscale 地址打开的（看 location.hostname，不信页面参数）。
  onTailnet: false,
  // P65-R15：电脑给的 tailnet 地址（status 里有就显示；没有就是空串）。
  tailnetUrl: '',
  main: null,
  character: null,
  characters: [],
  activeCharacterId: '',
  room: null,
  devices: [],
  rooms: [{ kind: 'private', id: 'her' }],
  // P59-R17：群聊（房间来自 group.list；消息缓存进 IndexedDB，kind='group'、characterId=roomId）。
  groups: [],
  groupLastMessages: {},
  groupLastSeen: {},
  groupCursors: {},
  activeGroup: null,
  groupsEnabled: true,
  tab: 'chat',
  activeRoom: null,
  // P59-R5：资料页（只读）。`profileCursor` 记返回时要滚回的角色列表位置。
  profileOpen: false,
  profileTarget: null,
  profileCache: {},
  profileCursor: 0,
  // P59-R6：本地缓存 v2——每角色游标 / 最后一句 / 名册 / 头像 blob（都来自 IndexedDB）。
  cursors: {},
  lastMessages: {},
  rosterCached: false,
  avatarUrls: {},
  avatarVersions: {},
  avatarInflight: new Set(),
  cacheStatus: null,
  unread: 0,
  drawerOpen: false,
  viewerOpen: false,
  photoOpen: false,
  // P65-R4：主人本机资料 + 首页排序浮层 / 扫一扫浮层。
  owner: { nickname: '', signature: '', avatar: '', updatedAt: 0 },
  sortOpen: false,
  scanOpen: false,
  createOpen: false,
  worksLoaded: false,
  settings: {
    theme: 'system', font: 'normal',
    // P65-R3：主题与会话本机设置（IndexedDB settings；换手机重选）。
    themePreset: 'default', themePack: null, themeBackground: '',
    // P65-R4：首页自定义顺序（房间 key 数组）与「长按可调顺序」只提示一次。
    roomOrder: [], sortHintShown: false,
  },
  // P65-R2：详情页栈（同一时间只有一个 detail 页；detailScroll 记住回来时的位置）。
  detail: '',
  detailScroll: 0,
  // P65-R14：角色页的目标角色 + 「从哪来」（资料页/私聊；返回时逐级退）。
  characterDetailTarget: null,
  detailReturn: null,
  revoked: false,
  needsPair: false,
  connecting: false,
  reconnectAttempt: 0,
  reconnectTimer: null,
  // P68-R1：每次 connect() 一个 runId；旧的握手回来时不许覆盖新会话。
  connectRun: 0,
  connectStartedAt: 0,
  connectWatchdog: null,
  // 最近一次证明「电脑还活着」的时刻（SSE ready/hb/任意 s2c、任意请求成功、握手成功）。
  lastPongAt: 0,
  // 页面被切走的时间；回来后用来看后台了多久（只影响文案/诊断，判定主要看心跳）。
  hiddenAt: 0,
  // 会话被服务端判过期（401 SID_UNKNOWN 等）→ 回前台时直接 re-auth（重握手，不重配对）。
  reauthNeeded: false,
  // 本机设备钥匙不可用（被移除/存储坏了）→ 回配对页；resumePlan 的 relogin 分支。
  authLost: false,
  // 正在做回前台探测（单飞，避免 visible/pageshow/focus 连发三条 status）。
  resumeProbe: null,
  lastResumePlan: null,
  syncFallback: null,
  // P63-R1：在线兜底同步（20s 当前角色 / 60s 全部角色）；同一时间只跑一轮。
  syncInFlight: null,
  syncTimer: null,
  syncTick: 0,
  fullSyncInFlight: Object.create(null),
  lastResumeAt: 0,
  lastSyncAt: 0,
  lastRecordId: '',
  lastCode: '',
  pairRun: 0,
  pairPayload: null,
  pairIdentity: null,
  pacing: null,
  pacingPollTimer: null,
  pacingPolls: 0,
  booted: false,
};

/**
 * P65-R15：只认 Tailscale 地址段（100.64.0.0/10 / fd7a:115c:a1e0::/48），
 * 用来判断「这台手机现在是不是用出门地址打开的」。只读 location，不接受查询参数。
 */
function isTailnetHost(host) {
  const text = String(host || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!text) return false;
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(text)) return true;
  return text === 'fd7a:115c:a1e0' || text.startsWith('fd7a:115c:a1e0:');
}
try { state.onTailnet = isTailnetHost(location.hostname); } catch { state.onTailnet = false; }

let chat = null;
let petSync = null;
let petCache = null;
let switchPage = null;
let roomsPage = null;
let worksPage = null;
let miniPlayer = null;
let worksGroupsCache = [];
let worksGroupsUnavailable = false;
let profilePage = null;
let groupPage = null;
let mePage = null;
let detailPage = null;
let appearancePage = null;
// P65-R14：角色页实例（detail.js 懒建，建好后通过 onReady 交回来；截图/调试用）。
let characterPageRef = null;
let sortSheet = null;
let scanPage = null;
let groupCreatePage = null;
let lastFocus = null;
let historyReady = false;

function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (Array.isArray(value)) return new Uint8Array(value);
  throw new Error('钥匙格式不对');
}

function serverPublicKeyBytes() {
  const value = state.device?.serverEd25519Pub;
  if (value instanceof Uint8Array) return value;
  if (typeof value === 'string' && value) return b64uDecode(value);
  throw new Error('缺少电脑公钥');
}

function makeClientId() {
  return b64uEncode(randomBytes(16));
}

function bytesOfSeed() {
  const seed = toBytes(state.device?.seed);
  if (seed.length !== 32) throw new Error('设备钥匙不完整');
  return seed;
}

// ── 导航（安卓壳返回键 = 网页后退）─────────────────────────────────────────

const scrollPositions = new Map();

function pageOf(tab) {
  if (tab === 'chat') return $('#page-rooms');
  if (tab === 'works') return $('#page-works');
  if (tab === 'me') return $('#page-me');
  if (tab === 'profile') return $('#page-profile');
  return null;
}

function navSnapshot(extra = {}) {
  return {
    v: 1,
    tab: state.tab,
    room: state.activeRoom ? 'her' : '',
    group: state.activeGroup ? String(state.activeGroup.id || '') : '',
    profile: state.profileOpen ? String(state.profileTarget?.characterId || state.profileTarget?.id || '') : '',
    detail: state.detail ? String(state.detail) : '',
    viewer: state.viewerOpen === true,
    photo: state.photoOpen === true,
    sort: state.sortOpen === true,
    scan: state.scanOpen === true,
    create: state.createOpen === true,
    ...extra,
  };
}

function pushNav(extra = {}) {
  if (!historyReady) return;
  try { history.pushState(navSnapshot(extra), ''); } catch {}
}

function replaceNav(extra = {}) {
  if (!historyReady) return;
  try { history.replaceState(navSnapshot(extra), ''); } catch {}
}

function saveScroll() {
  const page = pageOf(state.tab);
  if (page) scrollPositions.set(state.tab, page.scrollTop || 0);
}

function restoreScroll(tab) {
  const page = pageOf(tab);
  if (page) page.scrollTop = scrollPositions.get(tab) || 0;
}

function setDetail(open) {
  const shell = $('#screen-shell');
  if (shell) shell.classList.toggle('is-detail', open === true);
  const chatPage = $('#page-chat');
  const roomsPageNode = $('#page-rooms');
  const groupPageNode = $('#page-group');
  const listBar = $('#topbar-list');
  const chatBar = $('#topbar-chat');
  const groupBar = $('#topbar-group');
  if (chatPage) chatPage.hidden = !open;
  if (roomsPageNode) roomsPageNode.hidden = open === true;
  if (groupPageNode) groupPageNode.hidden = true;
  if (listBar) listBar.hidden = open === true;
  if (chatBar) chatBar.hidden = open !== true;
  if (groupBar) groupBar.hidden = true;
}

/** P59-R5：资料页是第二层（和私聊平级），打开时藏角色列表、显示自己的顶栏。 */
function setProfileView(open) {
  const shell = $('#screen-shell');
  if (shell) shell.classList.toggle('is-profile', open === true);
  const page = $('#page-profile');
  const roomsNode = $('#page-rooms');
  const chatPage = $('#page-chat');
  const groupPageNode = $('#page-group');
  const listBar = $('#topbar-list');
  const chatBar = $('#topbar-chat');
  const groupBar = $('#topbar-group');
  const profileBar = $('#topbar-profile');
  if (page) page.hidden = open !== true;
  if (roomsNode) roomsNode.hidden = open === true;
  if (chatPage) chatPage.hidden = true;
  if (groupPageNode) groupPageNode.hidden = true;
  if (listBar) listBar.hidden = open === true;
  if (chatBar) chatBar.hidden = true;
  if (groupBar) groupBar.hidden = true;
  if (profileBar) profileBar.hidden = open !== true;
}

/** P59-R17：群页是第二层；打开时藏角色列表、显示群自己的顶栏。 */
function setGroupView(open) {
  const shell = $('#screen-shell');
  if (shell) shell.classList.toggle('is-detail', open === true);
  const page = $('#page-group');
  const roomsNode = $('#page-rooms');
  const chatPage = $('#page-chat');
  const profilePageNode = $('#page-profile');
  const listBar = $('#topbar-list');
  const chatBar = $('#topbar-chat');
  const profileBar = $('#topbar-profile');
  const groupBar = $('#topbar-group');
  if (page) page.hidden = open !== true;
  if (roomsNode) roomsNode.hidden = open === true;
  if (chatPage) chatPage.hidden = true;
  if (profilePageNode) profilePageNode.hidden = true;
  if (listBar) listBar.hidden = open === true;
  if (chatBar) chatBar.hidden = true;
  if (profileBar) profileBar.hidden = true;
  if (groupBar) groupBar.hidden = open !== true;
}

// ── P65-R2：详情页栈（角色/群设置/外观/回收站/…）────────────────────────────

/** 只收起详情页的「壳」（页面 + 顶栏 + 页签显隐类），不动 state.detail。 */
function hideDetailChrome() {
  const shell = $('#screen-shell');
  if (shell) shell.classList.remove('is-detail');
  const page = $('#page-detail');
  if (page) page.hidden = true;
  const bar = $('#topbar-detail');
  if (bar) bar.hidden = true;
}

/** 打开一个 detail 页：先离开聊天/群/资料，再显示页面 + 自己的顶栏；页签隐藏。
 *  P65-R18-fix5：可选 override（例如首页点头像直接看某个角色），不再只认当前角色。 */
function openDetail(rawKey, override = null) {
  const key = String(rawKey || '');
  const page = DETAIL_PAGES.find((item) => item.key === key);
  if (!page) return;
  // P65-R14：角色页先留快照——资料页/私聊马上会被关掉（state 会清），返回时还要逐级退回去。
  if (key === 'character') {
    const forcedId = String(override?.characterId || '');
    const profileTarget = !forcedId && state.profileOpen && state.profileTarget ? { ...state.profileTarget } : null;
    const room = !forcedId && !profileTarget && state.activeRoom ? { ...state.activeRoom } : null;
    const characterId = String(
      forcedId || profileTarget?.characterId || profileTarget?.id || room?.characterId || room?.id
      || state.activeCharacterId || state.character?.id || '',
    );
    state.characterDetailTarget = {
      characterId,
      from: forcedId ? String(override?.from || 'home') : profileTarget ? 'profile' : room ? 'chat' : '',
      room,
    };
    state.detailReturn = forcedId
      ? null
      : profileTarget
        ? { kind: 'profile', target: profileTarget }
        : room ? { kind: 'chat', room } : null;
  }
  if (state.activeRoom) closeRoom({ history: false });
  // P65-R10：群设置是从群页进的——先留住这个群，返回时直接回到群聊，不让设置页显示「还没选群」。
  if (key === 'group-settings' && state.activeGroup) state.groupSettingsTarget = state.activeGroup;
  if (state.activeGroup) closeGroup({ history: false });
  if (state.profileOpen) closeProfile({ history: false });
  saveScroll();
  state.detail = key;
  hideDetailChrome();
  const shell = $('#screen-shell');
  if (shell) shell.classList.add('is-detail');
  for (const section of $$('[data-page]')) section.hidden = true;
  const detailNode = $('#page-detail');
  if (detailNode) {
    detailNode.hidden = false;
    detailNode.scrollTop = Number(state.detailScroll) || 0;
  }
  const listBar = $('#topbar-list');
  if (listBar) listBar.hidden = true;
  const chatBar = $('#topbar-chat');
  if (chatBar) chatBar.hidden = true;
  const profileBar = $('#topbar-profile');
  if (profileBar) profileBar.hidden = true;
  const groupBar = $('#topbar-group');
  if (groupBar) groupBar.hidden = true;
  const bar = $('#topbar-detail');
  if (bar) bar.hidden = false;
  const title = $('#detail-title');
  if (title) title.textContent = page.title;
  const subtitle = $('#detail-sub');
  if (subtitle) subtitle.textContent = page.subtitle;
  detailPage?.cleanup();
  if (key === 'appearance' && appearancePage) void appearancePage.open();
  else detailPage?.render(key);
  pushNav({ detail: key, room: '', profile: '', group: '', drawer: false, viewer: false });
}

/** 返回上一级：详情 → 页签页；滚动位置按页签恢复。 */
function closeDetail({ history = true } = {}) {
  if (!state.detail) return;
  const detailNode = $('#page-detail');
  state.detailScroll = detailNode ? detailNode.scrollTop || 0 : 0;
  const wasDetail = Boolean(state.detail);
  state.detail = '';
  detailPage?.cleanup();
  hideDetailChrome();
  for (const section of $$('[data-page]')) {
    section.hidden = section.getAttribute('data-page') !== state.tab;
  }
  const listBar = $('#topbar-list');
  if (listBar) listBar.hidden = false;
  const chatBar = $('#topbar-chat');
  if (chatBar) chatBar.hidden = true;
  const profileBar = $('#topbar-profile');
  if (profileBar) profileBar.hidden = true;
  const groupBar = $('#topbar-group');
  if (groupBar) groupBar.hidden = true;
  restoreScroll(state.tab);
  renderRooms();
  // P65-R14：从角色页返回 → 回到进来前的资料页/私聊（replaceState，不新增历史）。
  const backView = state.detailReturn;
  state.detailReturn = null;
  if (backView?.kind === 'profile' && backView.target?.characterId && !state.revoked && state.device) {
    state.profileOpen = true;
    state.profileTarget = backView.target;
    profilePage?.open(backView.target);
    setProfileView(true);
    if (history && wasDetail) {
      try { history.replaceState(navSnapshot({ profile: String(backView.target.characterId), room: '' }), ''); } catch {}
      return;
    }
  }
  if (backView?.kind === 'chat' && backView.room && !state.revoked && state.device) {
    state.activeRoom = backView.room;
    if (backView.room.characterId) state.activeCharacterId = String(backView.room.characterId);
    setDetail(true);
    const title = $('#chat-title');
    if (title) title.textContent = backView.room.name || state.character?.name || 'ta';
    refreshChatAvatar();
    updatePresence();
    renderRooms();
    if (history && wasDetail) {
      try { history.replaceState(navSnapshot({ detail: '', room: 'her' }), ''); } catch {}
      return;
    }
  }
  // P65-R10：从群设置返回 → 回到刚才那个群（不新增历史、不重开列表）。
  const backGroup = state.groupSettingsTarget;
  state.groupSettingsTarget = null;
  if (backGroup?.id && !state.revoked && state.device) {
    state.activeGroup = backGroup;
    groupPage?.open(backGroup);
    groupPage?.setConnection(state.connection, state.connection === 'offline' ? '电脑没开，暂时只能看' : '正在连电脑…');
    groupPage?.setLinkDown?.(state.connection !== 'online');
    groupPage?.setReadOnly(state.connection === 'unverified', state.connection === 'unverified' ? '电脑身份待确认，暂时只能看' : '电脑没开，暂时只能看');
    setGroupView(true);
    void loadCachedGroup(backGroup.id).then(() => {
      if (state.connection === 'online') void syncGroup(backGroup.id);
    });
    // 用 replaceState 把「详情」这条历史换成「群页」，避免再 back 一次又被 onPopState 关掉群。
    if (history && wasDetail) {
      try {
        history.replaceState({ tab: state.tab, room: '', group: String(backGroup.id), drawer: false, viewer: false }, '');
      } catch {}
      return;
    }
  }
  if (history && wasDetail && history.state?.detail) history.back();
}

function roomsView() {
  return {
    rooms: state.rooms,
    characters: state.characters,
    activeCharacterId: state.activeCharacterId,
    characterName: state.character?.name || 'ta',
    lastMessage: chat?.lastMessage() || null,
    unread: state.unread,
    groups: groupViewRows(),
    // P65-R4：本机自定义顺序（只覆盖顺序，不隐藏/不删房间）。
    roomOrder: Array.isArray(state.settings?.roomOrder) ? state.settings.roomOrder : [],
    connection: state.connection,
    main: state.main,
    connectionMode: state.connectionMode,
  };
}

/** P59-R17：群卡要的东西：群友（带头像）、最后一句（带说话人）、未读。 */
function groupViewRows() {
  const roster = Array.isArray(state.characters) ? state.characters : [];
  return (Array.isArray(state.groups) ? state.groups : []).map((room) => {
    const id = String(room?.id || '');
    const members = (Array.isArray(room?.members) ? room.members : []).map((member) => {
      const row = roster.find((item) => String(item.id) === String(member.id)) || null;
      return {
        id: String(member.id || ''),
        name: String(member.name || row?.name || member.id || '群友'),
        enabled: member.enabled !== false,
        away: member.away === true,
        avatarUrl: String(row?.avatarUrl || ''),
        hasAvatar: row?.hasAvatar === true,
      };
    });
    return {
      kind: 'group',
      id,
      name: String(room?.name || '群聊'),
      // P65-R18-fix13：群头像字段必须带进首页视图（之前只拼了名字/角色，首页永远看不到新头像）。
      hasAvatar: room?.hasAvatar === true,
      avatarVersion: String(room?.avatarVersion || ''),
      members,
      memberCount: Number(room?.memberCount) || members.length,
      enabledCount: Number(room?.enabledCount) || 0,
      available: state.connection === 'online' || Object.prototype.hasOwnProperty.call(state.groupLastMessages, id),
      lastMessage: state.groupLastMessages[id] || null,
      unread: groupUnreadOf(id),
    };
  });
}

/** 群未读：最后一条不是自己已看过的（打开群即清零，存 meta.groupLastSeen）。 */
function groupUnreadOf(roomId) {
  const id = String(roomId || '');
  if (!id || String(state.activeGroup?.id || '') === id) return false;
  const last = state.groupLastMessages[id];
  if (!last?.id) return false;
  return String(state.groupLastSeen[id] || '') !== String(last.id);
}

/** 打开群/收到群记录时记住最后一句（房间列表预览用）。 */
function rememberGroupMessage(roomId, record) {
  const id = String(roomId || '').trim();
  if (!id || !record?.id) return;
  state.groupLastMessages[id] = record;
  if (record.id) state.groupCursors[id] = String(record.id);
}

function markGroupSeen(roomId) {
  const id = String(roomId || '').trim();
  if (!id) return;
  const last = state.groupLastMessages[id];
  if (last?.id) state.groupLastSeen[id] = String(last.id);
  else state.groupLastSeen[id] = '';
  scheduleGroupMeta();
}

/** 群元数据（房间/最后一句/游标/已读）合并写，避免每条都写 4 个 meta。 */
let groupMetaTimer = null;
function scheduleGroupMeta(delay = 600) {
  if (groupMetaTimer) clearTimeout(groupMetaTimer);
  groupMetaTimer = setTimeout(() => {
    groupMetaTimer = null;
    void persistGroupMeta();
  }, delay);
}

async function persistGroupMeta() {
  try {
    const rooms = (Array.isArray(state.groups) ? state.groups : []).map((room) => ({
      id: String(room?.id || ''),
      name: String(room?.name || ''),
      ownerId: String(room?.ownerId || ''),
      settings: room?.settings && typeof room.settings === 'object' ? room.settings : {},
      members: (Array.isArray(room?.members) ? room.members : []).map((member) => ({
        id: String(member?.id || ''),
        name: String(member?.name || ''),
        enabled: member?.enabled !== false,
        away: member?.away === true,
      })),
      memberCount: Number(room?.memberCount) || 0,
      enabledCount: Number(room?.enabledCount) || 0,
      createdAt: String(room?.createdAt || ''),
      updatedAt: String(room?.updatedAt || ''),
      // P62-R10：离线首屏也能看到上次的话题（只存白名单字段，不存正文/路径）。
      topic: room?.topic && typeof room.topic === 'object' ? {
        text: String(room.topic.text || '').slice(0, 80),
        by: String(room.topic.by || '').slice(0, 40),
        mentioned: (Array.isArray(room.topic.mentioned) ? room.topic.mentioned : []).map((item) => String(item).slice(0, 24)).slice(0, 5),
        at: String(room.topic.at || '').slice(0, 40),
        messageId: String(room.topic.messageId || '').slice(0, 80),
      } : null,
    })).filter((room) => room.id);
    const lastMessages = { ...(state.groupLastMessages || {}) };
    const jobs = [
      db.saveMeta('groupLastSeen', state.groupLastSeen || {}),
      db.saveMeta('groupCursors', state.groupCursors || {}),
      db.saveMetaEncrypted('groupLastMessages', lastMessages),
    ];
    if (rooms.length) jobs.push(db.saveMetaEncrypted('groupRooms', rooms));
    await Promise.all(jobs);
  } catch { /* 缓存写失败不影响在线使用 */ }
}

/** 离线首屏：从加密 meta 恢复群房/最后一句/已读（消息本身在 messages store）。 */
async function readCachedGroups() {
  try {
    const [rooms, lastMessages, lastSeen, cursors] = await Promise.all([
      db.loadMetaEncrypted('groupRooms'),
      db.loadMetaEncrypted('groupLastMessages'),
      db.loadMeta('groupLastSeen'),
      db.loadMeta('groupCursors'),
    ]);
    if (Array.isArray(rooms)) {
      state.groups = rooms.filter((row) => row && row.id).map((row) => ({ ...row, members: Array.isArray(row.members) ? row.members : [] }));
    }
    if (lastMessages && typeof lastMessages === 'object') state.groupLastMessages = { ...lastMessages };
    if (lastSeen && typeof lastSeen === 'object') state.groupLastSeen = { ...lastSeen };
    if (cursors && typeof cursors === 'object') state.groupCursors = { ...cursors };
  } catch { /* 坏缓存不挡群页 */ }
}

/** P59-R6：按角色从 IndexedDB v2 读缓存（每条消息的图片单独从 media 里水合）。 */
async function loadCachedFor(characterId) {
  const id = String(characterId || '').trim();
  if (!id) return;
  let rows = [];
  try {
    rows = await db.loadMessages({ characterId: id, limit: 1000 });
  } catch { /* 本地缓存坏了不挡聊天 */ }
  chat?.loadCached(rows);
  chat?.setRoom(state.room);
  chat?.render();
  // 图片：优先用加密缓存里的缩略图；没有就保持占位（不裂图、不发请求）。
  for (const row of rows) {
    if (!row?.id || !row.image) continue;
    try {
      const media = await db.loadMedia(`${id}:${row.id}`);
      if (!media) continue;
      const url = URL.createObjectURL(new Blob([media.data], { type: media.mime }));
      chat?.setImageUrl(row.id, url);
    } catch { /* 单张坏图跳过 */ }
  }
}

/** 本地缓存里的一张图 → blob URL（离线时用）。 */
async function cachedMediaUrl(key) {
  try {
    const media = await db.loadMedia(key);
    if (!media) return '';
    return URL.createObjectURL(new Blob([media.data], { type: media.mime }));
  } catch {
    return '';
  }
}

/** 把任意图片字节缩成 ≤320px JPEG（缩略图；原图不落盘）。 */
async function makeThumbnailBytes(bytes, mime, { maxEdge = 320, quality = 0.72 } = {}) {
  if (!bytes || !bytes.length) return null;
  if (typeof document === 'undefined' || typeof createImageBitmap !== 'function') return null;
  if (!String(mime || '').toLowerCase().startsWith('image/')) return null;
  let bitmap = null;
  try {
    bitmap = await createImageBitmap(new Blob([bytes], { type: mime || 'image/jpeg' }));
    const longEdge = Math.max(bitmap.width || 0, bitmap.height || 0);
    if (!longEdge) return null;
    const ratio = Math.min(1, maxEdge / longEdge);
    const width = Math.max(1, Math.round(bitmap.width * ratio));
    const height = Math.max(1, Math.round(bitmap.height * ratio));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) return null;
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, width, height);
    context.drawImage(bitmap, 0, 0, width, height);
    const blob = await new Promise((resolve) => {
      try { canvas.toBlob((value) => resolve(value), 'image/jpeg', quality); } catch { resolve(null); }
    });
    if (!blob) return null;
    return new Uint8Array(await blob.arrayBuffer());
  } catch {
    return null;
  } finally {
    try { bitmap?.close?.(); } catch {}
  }
}

/** 她/我发过的图：下载或上传成功后存一份加密缩略图（原图不落盘）。 */
async function cacheImageThumbnail({ characterId, messageId, bytes, mime }) {
  const chId = String(characterId || '').trim();
  const msgId = String(messageId || '').trim();
  if (!chId || !msgId) return false;
  try {
    const thumb = await makeThumbnailBytes(bytes, mime);
    if (!thumb) return false;
    return await db.saveMedia({
      characterId: chId, messageId: msgId, kind: 'message', mime: 'image/jpeg', data: thumb,
    });
  } catch {
    return false;
  }
}

/** 头像地址：优先本地加密缓存，其次服务端 /m/avatar/<id>。 */
function avatarUrlFor(character) {
  const id = String(character?.characterId || character?.id || '').trim();
  if (!id) return '';
  if (state.avatarUrls[id]) return state.avatarUrls[id];
  if (character?.hasAvatar !== true) return '';
  const version = String(character?.avatarVersion || '').trim();
  return `/m/avatar/${encodeURIComponent(id)}${version ? `?v=${encodeURIComponent(version)}` : ''}`;
}

/** 从 media 缓存恢复头像（离线也有头像；没有就回退首字色块）。 */
async function hydrateAvatar(characterId) {
  const id = String(characterId || '').trim();
  if (!id || state.avatarUrls[id]) return Boolean(state.avatarUrls[id]);
  const url = await cachedMediaUrl(`avatar:${id}`);
  if (!url) return false;
  state.avatarUrls[id] = url;
  for (const row of state.characters) {
    if (String(row.id) === id) row.avatarUrl = url;
  }
  if (state.profileTarget && String(state.profileTarget.characterId) === id) {
    state.profileTarget.avatarUrl = url;
    profilePage?.render();
  }
  renderRooms();
  refreshChatAvatar();
  return true;
}

/** 拉一次头像 → 加密存 media → 给列表/资料页用；同版本不重复拉。 */
async function ensureAvatar(character) {
  const id = String(character?.characterId || character?.id || '').trim();
  const version = String(character?.avatarVersion || '').trim();
  if (!id || character?.hasAvatar !== true) return false;
  if (state.avatarUrls[id] && state.avatarVersions[id] === version) return true;
  if (state.avatarInflight.has(id)) return false;
  state.avatarInflight.add(id);
  try {
    const res = await fetch(`/m/avatar/${encodeURIComponent(id)}${version ? `?v=${encodeURIComponent(version)}` : ''}`, {
      cache: 'no-store', credentials: 'same-origin',
    });
    if (!res.ok) return hydrateAvatar(id);
    const mime = String(res.headers.get('content-type') || 'image/jpeg').split(';')[0].trim() || 'image/jpeg';
    const data = new Uint8Array(await res.arrayBuffer());
    if (!data.length) return hydrateAvatar(id);
    await db.saveMedia({ characterId: id, kind: 'avatar', mime, data });
    state.avatarVersions[id] = version;
    // 换版：旧对象 URL 先回收，再水合新图。
    if (state.avatarUrls[id]) { try { URL.revokeObjectURL(state.avatarUrls[id]); } catch {} delete state.avatarUrls[id]; }
    return await hydrateAvatar(id);
  } catch {
    return hydrateAvatar(id); // 离线：用缓存里的旧头像
  } finally {
    state.avatarInflight.delete(id);
  }
}

/** 离线首屏：从加密 meta 里恢复名册（签名/最后一句也是加密的）。 */
async function readCachedRoster() {
  try {
    const [roster, cursors, lastMessages, activeId] = await Promise.all([
      db.loadMetaEncrypted('roster'),
      db.loadMeta('cursors'),
      db.loadMetaEncrypted('lastMessages'),
      db.loadMeta('activeCharacterId'),
    ]);
    if (Array.isArray(roster) && roster.length) {
      state.characters = roster.filter((row) => row && row.id).map((row) => ({ ...row }));
      state.rosterCached = true;
    }
    if (cursors && typeof cursors === 'object') state.cursors = { ...cursors };
    if (lastMessages && typeof lastMessages === 'object') state.lastMessages = { ...lastMessages };
    if (!state.activeCharacterId && typeof activeId === 'string' && activeId) state.activeCharacterId = activeId;
    if (!state.activeCharacterId && state.characters.length) {
      const first = state.characters.find((row) => row.enabled === true) || state.characters[0];
      state.activeCharacterId = String(first.id || '');
    }
    // 列表预览：从加密消息里取每个角色最后一条（lastMessages 只存指针）。
    for (const row of state.characters) {
      if (row.lastMessage) continue;
      try {
        const last = await db.loadMessages({ characterId: String(row.id), limit: 1 });
        if (last.length) row.lastMessage = last[0];
      } catch {}
    }
    for (const row of state.characters) {
      if (row.hasAvatar === true) void ensureAvatar({ ...row, characterId: row.id, avatarUrl: '' });
    }
    return state.characters.length > 0;
  } catch {
    return false;
  }
}

/** 把名册/游标/最后一句写进加密 meta（连不上时首屏就靠它们）。 */
async function persistCacheMeta() {
  try {
    const roster = state.characters.map((row) => ({
      id: String(row.id || ''),
      name: String(row.name || ''),
      displayName: String(row.displayName || ''),
      signature: String(row.signature || ''),
      hasAvatar: row.hasAvatar === true,
      avatarVersion: String(row.avatarVersion || ''),
      enabled: row.enabled === true,
      isForeground: row.isForeground === true,
      lastMessageId: String(row.lastMessageId || state.cursors[String(row.id)] || ''),
    })).filter((row) => row.id);
    const lastMessages = {};
    for (const row of state.characters) {
      const id = String(row.id || '');
      if (!id) continue;
      const last = row.lastMessage || state.lastMessages[id] || null;
      if (last) lastMessages[id] = last;
    }
    await Promise.all([
      roster.length ? db.saveMetaEncrypted('roster', roster) : Promise.resolve(false),
      db.saveMeta('cursors', state.cursors),
      db.saveMetaEncrypted('lastMessages', lastMessages),
      db.saveMeta('activeCharacterId', state.activeCharacterId || ''),
      db.saveMeta('lastSyncAt', state.lastSyncAt || 0),
    ]);
  } catch { /* 缓存写失败不影响在线使用 */ }
}

function rememberLastMessage(characterId, record) {
  const id = String(characterId || '').trim();
  if (!id || !record) return;
  state.lastMessages[id] = record;
  const row = state.characters.find((item) => String(item.id) === id);
  if (row) {
    row.lastMessage = record;
    if (record.id) row.lastMessageId = String(record.id);
  }
}

/** 元数据（名册/游标/最后一句）合并写，避免每条记录都写 5 个 meta。 */
let cacheMetaTimer = null;
function scheduleCacheMeta(delay = 600) {
  if (cacheMetaTimer) clearTimeout(cacheMetaTimer);
  cacheMetaTimer = setTimeout(() => {
    cacheMetaTimer = null;
    void persistCacheMeta();
  }, delay);
}

function renderRooms() {
  roomsPage?.render();
  updateOfflineNote();
  updateRemoteNote();
}



function applyTab(tab, { history = false, force = false } = {}) {
  const target = ['chat', 'works', 'me'].includes(tab) ? tab : 'chat';
  if (state.detail) closeDetail({ history: false });
  if (!force && target === state.tab && !state.activeRoom && !state.profileOpen && !state.activeGroup) {
    restoreScroll(target);
    return;
  }
  saveScroll();
  // 换页签就离开资料页/群页（返回键/切页签都不会把详情留在背后）。
  if (state.profileOpen) {
    state.profileOpen = false;
    state.profileTarget = null;
    profilePage?.close();
    setProfileView(false);
  }
  if (state.activeGroup) {
    const id = String(state.activeGroup.id || '');
    state.activeGroup = null;
    groupPage?.reset();
    setGroupView(false);
    if (id) markGroupSeen(id);
  }
  state.tab = target;
  state.activeRoom = null;
  setDetail(false);
  setTab(target);
  if (target === 'works' && !state.worksLoaded) void loadWorksPage();
  if (target === 'me') renderMe();
  renderRooms();
  restoreScroll(target);
  if (history) pushNav({ tab: target, room: '', group: '', drawer: false, viewer: false });
}

function openRoom(room) {
  if (state.detail) closeDetail({ history: false });
  // 从群页点私聊（理论上不出现）：先把群页收起来，避免两层详情叠着。
  if (state.activeGroup) {
    const groupId = String(state.activeGroup.id || '');
    state.activeGroup = null;
    groupPage?.reset();
    setGroupView(false);
    if (groupId) markGroupSeen(groupId);
  }
  // P58-mobile-fix1：角色 id 必须是**真实存在的角色**。旧缓存/首屏占位会给出 'her' 或房间 id，
  // 直接当 characterId 发出去服务端就会回「这个角色不在了」。
  const knownCharacters = Array.isArray(state.characters) ? state.characters : [];
  const fallbackCharacter = knownCharacters.find((item) => item.enabled === true) || knownCharacters[0] || null;
  const target = room
    || knownCharacters.find((item) => item.id === state.activeCharacterId)
    || fallbackCharacter
    || state.rooms.find((item) => item.kind !== 'group' && item.characterId)
    || { kind: 'private', id: 'her' };
  // P58-R13：没启用的角色点进去只提示「还没开机」，不进聊天页。
  if (target && target.enabled === false) {
    toast('还没开机：先到电脑端把这个角色的主循环打开', 'warn');
    return;
  }
  const wantedId = String(target.characterId || '').trim()
    || String(knownCharacters.some((item) => item.id === target.id) ? target.id : '').trim();
  const nextId = String(wantedId || fallbackCharacter?.id || state.character?.id || state.activeCharacterId || '');
  state.activeRoom = target;
  state.unread = 0;
  if (nextId && nextId !== state.activeCharacterId) {
    state.activeCharacterId = nextId;
    chat?.reset();
    void loadCachedFor(nextId);
  }
  setDetail(true);
  const title = $('#chat-title');
  // P65-R7：顶上只有返回 + 头像 + 名字，状态小字由聊天页跟在名字后面（不再占一行 subtitle）。
  if (title) title.textContent = target.name || state.character?.name || 'ta';
  refreshChatAvatar();
  updatePresence();
  chat?.scroll(true);
  renderRooms();
  pushNav({ tab: 'chat', room: String(target.id || 'her'), drawer: false, viewer: false });
  // 切角色后重新拉该角色的房间/消息（服务端按 characterId 隔离）。
  void refreshStatus().then(() => syncSince()).catch(() => {});
}

function closeRoom({ history = true } = {}) {
  if (!state.activeRoom) return;
  state.activeRoom = null;
  setDetail(false);
  setTab(state.tab === 'chat' ? 'chat' : state.tab);
  renderRooms();
  if (history && history.state?.room) history.back();
}

// ── P59-R17：群房间（列表 → 群页；按 id 去重；离线只读；已读存 meta）──────────

function groupAvatarFor(characterId) {
  const id = String(characterId || '').trim();
  if (!id) return '';
  if (state.avatarUrls[id]) return state.avatarUrls[id];
  const row = (Array.isArray(state.characters) ? state.characters : []).find((item) => String(item.id) === id);
  const version = String(row?.avatarVersion || '').trim();
  if (row?.hasAvatar === true) {
    return `/m/avatar/${encodeURIComponent(id)}${version ? `?v=${encodeURIComponent(version)}` : ''}`;
  }
  return '';
}

function groupSubtitleOf(room) {
  const count = Math.max(0, Number(room?.memberCount) || (Array.isArray(room?.members) ? room.members.length : 0));
  return `群聊 · ${count} 人`;
}

/** P65-R18-fix7：群页顶栏的群头像（有图用图，没有回退「群」）。 */
function applyGroupTopMark(room) {
  const mark = $('#group-top-mark');
  if (!mark) return;
  clear(mark);
  const id = String(room?.id || '');
  if (room?.hasAvatar && id) {
    mark.className = 'group-mark group-mark-sm group-top-avatar';
    mark.append(el('img', {
      className: 'group-top-avatar-img',
      attrs: { src: `/m/group-avatar/${encodeURIComponent(id)}?v=${encodeURIComponent(room.avatarVersion || '')}`, alt: '' },
    }));
    return;
  }
  mark.className = 'group-mark group-mark-sm';
  mark.textContent = '群';
}

function openGroup(room) {
  const id = String(room?.id || '').trim();
  if (!id) return;
  if (state.detail) closeDetail({ history: false });
  saveScroll();
  state.activeRoom = null;
  state.profileOpen = false;
  state.activeGroup = room;
  markGroupSeen(id);
  groupPage?.open(room);
  groupPage?.setConnection(state.connection, state.connection === 'offline' ? '电脑没开，暂时只能看' : '正在连电脑…');
  groupPage?.setLinkDown?.(state.connection !== 'online');
  groupPage?.setReadOnly(state.connection === 'unverified', state.connection === 'unverified' ? '电脑身份待确认，暂时只能看' : '电脑没开，暂时只能看');
  setGroupView(true);
  const title = $('#group-title');
  const subtitle = $('#group-subtitle');
  if (title) title.textContent = String(room.name || '群聊');
  if (subtitle) subtitle.textContent = groupSubtitleOf(room);
  applyGroupTopMark(room);
  renderRooms();
  pushNav({ tab: 'chat', room: '', group: id, drawer: false, viewer: false });
  void loadCachedGroup(id).then(() => {
    if (state.connection === 'online') void syncGroup(id);
  });
}

function closeGroup({ history = true } = {}) {
  if (!state.activeGroup) return;
  const id = String(state.activeGroup.id || '');
  state.activeGroup = null;
  groupPage?.reset();
  setGroupView(false);
  setTab(state.tab === 'chat' ? 'chat' : state.tab);
  renderRooms();
  if (id) markGroupSeen(id);
  if (history && history.state?.group) history.back();
}

/** 读某群本地缓存（消息、头像）→ 群页；再去增量同步。 */
async function loadCachedGroup(roomId) {
  const id = String(roomId || '').trim();
  if (!id) return;
  let rows = [];
  try {
    rows = await db.loadMessages({ characterId: id, limit: 300, kind: 'group' });
  } catch { /* 本地缓存坏了不挡群页 */ }
  groupPage?.loadCached(rows);
  // 群友头像走已有的加密头像缓存（groupViewRows 里按名册给 URL）。
  for (const character of state.characters) {
    if (character?.hasAvatar === true) void ensureAvatar({ ...character, characterId: character.id });
  }
}

/** 拉最近 200 条群消息；按 id 去重后落缓存。 */
async function syncGroup(roomId) {
  const id = String(roomId || '').trim();
  if (!id || state.connection !== 'online') return 0;
  try {
    const payload = await request({ action: 'group.sync', roomId: id, limit: 200 });
    if (payload?.action !== 'group.sync') return 0;
    const room = payload.room && typeof payload.room === 'object' ? payload.room : null;
    if (room) {
      const index = state.groups.findIndex((item) => String(item.id) === id);
      if (index >= 0) state.groups[index] = { ...state.groups[index], ...room };
      if (String(state.activeGroup?.id || '') === id) {
        state.activeGroup = { ...state.activeGroup, ...room };
        groupPage?.setTopic(state.activeGroup.topic);
        const subtitle = $('#group-subtitle');
        if (subtitle) subtitle.textContent = groupSubtitleOf(state.activeGroup);
      }
    }
    const incoming = Array.isArray(payload.messages) ? payload.messages : [];
    const rows = [];
    for (const record of incoming) {
      if (!record?.id) continue;
      const row = { ...record, kind: 'group', characterId: id };
      if (String(state.activeGroup?.id || '') === id) groupPage?.addRecord(row, { renderNow: false });
      rows.push(row);
    }
    if (rows.length) {
      await db.saveMessages(rows).catch(() => 0);
      const last = rows[rows.length - 1];
      rememberGroupMessage(id, last);
    }
    if (payload.lastMessageId && !state.groupLastMessages[id]) {
      rememberGroupMessage(id, { id: String(payload.lastMessageId), at: '', role: 'owner', text: '', name: '主人' });
    }
    if (String(state.activeGroup?.id || '') === id) {
      groupPage?.render();
      groupPage?.scroll();
      markGroupSeen(id);
    }
    scheduleGroupMeta();
    renderRooms();
    return rows.length;
  } catch {
    return 0;
  }
}

/** 手机发群消息：device+clientId 幂等（服务端 10 分钟窗口），失败可同一 clientId 重发。 */
async function sendGroupMessage({ text, clientId, image, doc, onProgress } = {}) {
  const roomId = String(state.activeGroup?.id || '').trim();
  if (!roomId) throw { code: 'MOBILE_GROUP_ROOM', error: '还没选群', hint: '刷新群列表再试' };
  // P65-R9：群内发图/文件走与私聊同一套加密上传；群里只带 opaque id，不带路径。
  let imageId = '';
  let filePayload = null;
  if (image) {
    const prepared = await prepareImageForSend(image, onProgress);
    if (typeof onProgress === 'function') onProgress({ text: '正在发送图片…' });
    const uploaded = await uploadImage(prepared);
    imageId = String(uploaded.id || '');
  }
  if (doc) filePayload = await uploadFile(doc, onProgress);
  const payload = { action: 'group.send', roomId, text, clientId };
  if (imageId) payload.image = { uploadId: imageId };
  if (filePayload) payload.file = filePayload;
  const result = await request(payload);
  if (!result || result.action !== 'group.result' || !result.message) {
    throw { code: 'MOBILE_GROUP_SEND', error: '电脑没回群消息', hint: '稍后重试' };
  }
  const record = { ...result.message, kind: 'group', characterId: roomId };
  rememberGroupMessage(roomId, record);
  // P62-R10：主人这条消息会把话题往前推；用服务端回的同一份 topic 更新顶部条。
  if (result.topic && typeof result.topic === 'object') {
    if (String(state.activeGroup?.id || '') === roomId) {
      state.activeGroup = { ...state.activeGroup, topic: result.topic };
      groupPage?.setTopic(result.topic);
    }
    const index = state.groups.findIndex((item) => String(item?.id || '') === roomId);
    if (index >= 0) state.groups[index] = { ...state.groups[index], topic: result.topic };
  }
  const last = state.groupLastMessages[roomId];
  markGroupSeen(roomId);
  void db.saveMessages([record]).catch(() => 0);
  void persistGroupMeta();
  renderRooms();
  return { message: record, last };
}

/** 按房间刷新群列表（在线才请求；失败保留缓存，离线不吓人）。 */
async function refreshGroups() {
  if (state.connection !== 'online') return false;
  try {
    const payload = await request({ action: 'group.list' });
    if (payload?.action !== 'group.list') return false;
    state.groupsEnabled = payload.enabled !== false;
    state.groups = Array.isArray(payload.rooms) ? payload.rooms : [];
    for (const room of state.groups) {
      if (room?.lastMessage?.id) state.groupLastMessages[String(room.id)] = room.lastMessage;
    }
    scheduleGroupMeta();
    renderRooms();
    return true;
  } catch {
    return false;
  }
}

/** 群记录（SSE）：当前群直接追加；别的群只更新预览/未读，并落加密缓存。 */
function handleGroupRecord(payload) {
  const record = payload?.record;
  const roomId = String(payload?.roomId || record?.roomId || '').trim();
  if (!roomId || !record?.id) return;
  const row = { ...record, kind: 'group', characterId: roomId };
  rememberGroupMessage(roomId, row);
  // P62-R10：SSE 信封带同一份房间话题；当前群页立即换顶部条，其它群只更新缓存行。
  if (payload?.topic && typeof payload.topic === 'object' && String(payload.topic.text || '').trim()) {
    const index = state.groups.findIndex((item) => String(item?.id || '') === roomId);
    if (index >= 0) state.groups[index] = { ...state.groups[index], topic: payload.topic };
    if (String(state.activeGroup?.id || '') === roomId) {
      state.activeGroup = { ...state.activeGroup, topic: payload.topic };
      groupPage?.setTopic(payload.topic);
    }
  }
  if (String(state.activeGroup?.id || '') === roomId) {
    groupPage?.addRecord(row);
    groupPage?.scroll();
    markGroupSeen(roomId);
  }
  void db.saveMessages([row]).catch(() => 0);
  scheduleGroupMeta();
  renderRooms();
}

// ── P59-R5：资料页（点头像进；只读；返回手势回到列表原位）──────────────────

function profileCacheKey(characterId) {
  return String(characterId || '').trim();
}

/**
 * P65-R14：角色页的目标（头像/昵称/签名/在线/上次说话）。资料页缓存优先，其次名册/房间；
 * 只读、不发请求——真正的六维/内心/技巧/记忆由页面自己走 `profile.detail`。
 */
function characterDetailTargetOf() {
  const base = state.characterDetailTarget || {};
  const id = String(base.characterId || state.activeCharacterId || state.character?.id || '');
  const row = (Array.isArray(state.characters) ? state.characters : [])
    .find((item) => String(item.id) === id) || {};
  const profilePayload = state.profileCache[id] || null;
  const profile = profilePayload?.profile || null;
  const room = base.room || null;
  const lastSpokeAt = String(
    profilePayload?.lastMessageAt || room?.lastMessage?.at || state.lastMessages[id]?.at || '',
  );
  return {
    characterId: id,
    name: String(row.name || room?.name || state.character?.name || 'ta'),
    displayName: String(profile?.displayName || row.displayName || row.name || room?.name || 'ta'),
    signature: String(profile?.signature ?? row.signature ?? ''),
    hasAvatar: profile ? profile.hasAvatar === true : row.hasAvatar === true,
    avatarUrl: state.avatarUrls[id] || avatarUrlFor({ ...row, characterId: id }),
    enabled: row.enabled !== false,
    connection: state.connection,
    lastSpokeAt,
  };
}

/** 打开资料页：先用列表行垫底（离线也有东西看），再拉服务端 profile 动作覆盖。 */
function openProfile(room) {
  if (state.detail) closeDetail({ history: false });
  const target = room || {};
  const wantedId = String(target.characterId || target.id || target.characterId || '').trim();
  if (!wantedId) return;
  const known = Array.isArray(state.characters) ? state.characters : [];
  const row = known.find((item) => String(item.id) === wantedId) || null;
  const base = row ? { ...target, ...row, characterId: wantedId } : { ...target, characterId: wantedId };
  const roomsPageNode = $('#page-rooms');
  state.profileCursor = roomsPageNode ? roomsPageNode.scrollTop || 0 : 0;
  state.profileOpen = true;
  state.profileTarget = base;
  profilePage?.open(base);
  setProfileView(true);
  const title = $('#profile-top-title');
  if (title) title.textContent = base.displayName || base.name || '资料';
  pushNav({ profile: wantedId, room: '', viewer: false });
  void refreshProfile(wantedId);
}

async function refreshProfile(characterId) {
  const id = String(characterId || '').trim();
  if (!id || !state.profileOpen) return;
  try {
    const payload = await request({ action: 'profile', characterId: id });
    if (!state.profileOpen || String(state.profileTarget?.characterId || '') !== id) return;
    if (payload?.action === 'profile') {
      state.profileCache[id] = payload;
      // P59-R6：本地缓存头像优先（离线/换了网络都能看）；没有缓存才用服务端地址。
      if (payload.profile && typeof payload.profile === 'object') {
        payload.profile.avatarUrl = state.avatarUrls[id] || payload.profile.avatarUrl || '';
      }
      profilePage?.setData(payload);
      void ensureAvatar({ characterId: id, ...state.profileTarget, ...(payload.profile || {}) });
      const title = $('#profile-top-title');
      if (title) title.textContent = payload.profile?.displayName || payload.character?.name || '资料';
      return;
    }
    throw { code: 'MOBILE_INTERNAL', error: '电脑没回资料' };
  } catch (error) {
    if (!state.profileOpen || String(state.profileTarget?.characterId || '') !== id) return;
    // 离线/旧服务端：能拿到缓存就用缓存；再不行就用列表行垫底并标明「离线」。
    const cached = state.profileCache[id];
    if (cached) profilePage?.setData(cached);
    else profilePage?.setOffline();
    if (error?.code && error.code !== 'MOBILE_GATEWAY_OFF') state.lastCode = String(error.code);
  }
}

function closeProfile({ history = true } = {}) {
  if (!state.profileOpen) return;
  const scrollTop = Number(state.profileCursor) || 0;
  state.profileOpen = false;
  state.profileTarget = null;
  profilePage?.close();
  setProfileView(false);
  setTab(state.tab === 'chat' ? 'chat' : state.tab);
  const roomsPageNode = $('#page-rooms');
  if (roomsPageNode) {
    roomsPageNode.hidden = false;
    roomsPageNode.scrollTop = scrollTop;
  }
  const listBar = $('#topbar-list');
  if (listBar) listBar.hidden = false;
  renderRooms();
  if (history && history.state?.profile) history.back();
}

/** P65-R6：工具页（原抽屉）打开时读一次开关状态；没会话就回到「连接后读取」。 */
function loadTools() {
  if (state.session) switchPage?.load({ quiet: false });
  else switchPage?.reset();
}

/** P65-R6：详情页共享的只读视图（相册/收藏/文件/设置/关于都用它）。 */
function detailView() {
  return {
    settings: state.settings,
    owner: state.owner,
    device: state.device,
    devices: state.devices,
    connection: state.connection,
    connectionMode: state.connectionMode,
    // P65-R15：连接方式页 / 未读数（本机是否用 tailnet 打开、电脑地址、会话钥匙是否在手）。
    onTailnet: state.onTailnet === true,
    tailnetUrl: state.tailnetUrl || '',
    hasDevice: Boolean(state.device),
    sessionEncrypted: Boolean(state.session?.keys?.c2sKey && state.session?.keys?.s2cKey),
    lastCode: state.lastCode || '',
    lastSyncAt: state.lastSyncAt,
    cacheStatus: state.cacheStatus,
    cacheAvailable: state.cacheAvailable,
    version: APP_VERSION,
    favorites: Array.isArray(state.settings?.favorites) ? state.settings.favorites : [],
    downloads: Array.isArray(state.settings?.downloads) ? state.settings.downloads : [],
  };
}

/** 相册：本机缓存里带 image 的消息 + media 缩略图（离线可看；原图不落盘）。 */
async function loadAlbumItems() {
  const containers = [
    ...(Array.isArray(state.characters) ? state.characters : []).map((row) => ({
      id: String(row.id || ''), name: String(row.displayName || row.name || 'ta'), kind: 'private',
    })),
    ...(Array.isArray(state.groups) ? state.groups : []).map((room) => ({
      id: String(room.id || ''), name: String(room.name || '群聊'), kind: 'group',
    })),
  ];
  const items = [];
  for (const container of containers) {
    if (!container.id) continue;
    let rows = [];
    try {
      rows = await db.loadMessages({
        characterId: container.id, limit: 1000,
        ...(container.kind === 'group' ? { kind: 'group' } : {}),
      });
    } catch { rows = []; }
    for (const row of rows) {
      if (!row?.image) continue;
      let url = '';
      try {
        const media = await db.loadMedia(`${container.id}:${row.id}`);
        if (media?.data?.length) url = URL.createObjectURL(new Blob([media.data], { type: media.mime }));
      } catch { /* 单张坏图跳过，仍保留位置 */ }
      items.push({
        characterId: container.id,
        characterName: container.name,
        kind: container.kind,
        messageId: row.id,
        at: row.at,
        url,
        text: String(row.text || ''),
      });
    }
  }
  return items;
}

/** 文件页：作品媒体只读清单（复用 works.list）。 */
async function loadWorksItems() {
  if (!state.session) return [];
  try {
    const payload = await request({ action: 'works.list' });
    return Array.isArray(payload?.items) ? payload.items : [];
  } catch {
    return [];
  }
}

function persistSettingsSoon() {
  void persistSettings();
}

/** P65-R6：清空消息缓存（设置页与我的页共用；不动设备钥匙/主人资料）。 */
async function clearMessageCache() {
  const ok = await confirmDialog({
    title: '清空消息缓存？',
    body: '只清这台手机上缓存的消息；设备钥匙和服务端配对都保留，下次会从电脑重新同步。',
    confirmText: '清空缓存',
  });
  if (!ok) return;
  try { await db.clearMessages(); } catch {}
  chat?.reset();
  chat?.setRoom(state.room);
  // P65-R11：清缓存同时停掉迷你播放条（字节只在本机内存，停了才真清干净）。
  miniPlayer?.stop();
  state.lastSyncAt = 0;
  state.lastRecordId = '';
  state.unread = 0;
  toast('已清空消息缓存', 'ok');
  renderMe();
  renderRooms();
  if (state.detail) detailPage?.render(state.detail);
}

/** P65-R6：复制诊断信息（不含密钥/路径）。 */
async function copyDiagnostics() {
  const text = formatDiagnostics({
    version: APP_VERSION,
    deviceId: state.device?.deviceId || '',
    name: state.device?.name || '',
    fingerprint: state.device?.fingerprint || '',
    connected: state.connection === 'online',
    lastSyncAt: state.lastSyncAt,
    lastCode: state.lastCode,
    userAgent: navigator.userAgent,
  });
  const ok = await copyText(text);
  const area = $('#me-diag');
  if (area) {
    if (ok) { area.hidden = true; area.value = ''; toast('诊断信息已复制（不含密钥/路径）', 'ok'); }
    else { area.hidden = false; area.value = text; area.focus(); area.select(); toast('复制不可用，已显示出来，可长按复制', 'error'); }
  } else {
    toast(ok ? '诊断信息已复制' : '复制不可用', ok ? 'ok' : 'error');
  }
}

/** P65-R6：设置页跳外观。 */
function openAppearance() {
  openDetail('appearance');
}

/** 收藏：只动本机 settings.favorites（R7 私聊长按已接；R11 作品再接）。 */
function addLocalFavorite(item) {
  state.settings.favorites = addFavorite(state.settings.favorites, item);
  persistSettingsSoon();
  renderMe();
  return state.settings.favorites;
}

/**
 * P65-R7：私聊长按「收藏」——只存本机；服务端记录 id 跨重启稳定，收藏项按 kind+id 去重。
 * @param {object} message 聊天页消息（白名单字段；不存路径）
 */
function addMessageFavorite(message) {
  if (!message?.id) return;
  const characterId = String(message.characterId || state.activeCharacterId || '');
  const name = String(
    message.role === 'owner'
      ? (state.owner?.nickname || '主人')
      : (state.character?.name || state.activeRoom?.name || 'ta'),
  );
  addLocalFavorite({
    kind: 'message',
    id: String(message.id),
    characterId,
    text: String(message.text || '').slice(0, 4000),
    name,
    at: String(message.at || new Date().toISOString()),
    hasImage: Boolean(message.image),
    hasFile: Boolean(message.file),
  });
  toast('已收藏（只在这台手机）', 'ok');
}

/** P65-R7：长按「删除」只删本机这一条（不碰电脑上的记录/记忆）。 */
async function deleteLocalMessage(message) {
  if (!message?.id) return;
  const id = String(message.id);
  try { await db.deleteMessage(id); } catch { /* 缓存坏了也不挡删 */ }
  if (state.settings.favorites) {
    state.settings.favorites = removeFavorite(state.settings.favorites, { kind: 'message', id });
    persistSettingsSoon();
  }
}

/** P65-R8/R9：打开文件消息（私聊/群聊共用）——已下载过就复用 blob URL；否则加密下载。 */
async function openMessageFile(message, target = null) {
  const page = target || chat;
  const file = message?.file || {};
  const fileId = String(file.id || '');
  if (!message?.id || !fileId) { toast('这个文件不在了，让电脑端重发一次', 'error'); return; }
  const cached = page?.getFileUrl?.(message.id) || '';
  if (cached) {
    try { window.open(cached, '_blank', 'noopener'); return; } catch {}
  }
  if (!state.session || state.session.closed) { toast('还没连上电脑，稍等再试', 'error'); return; }
  try {
    const got = await downloadEncrypted({ action: 'download', id: fileId });
    page?.setFileUrl?.(message.id, got.url);
    try { window.open(got.url, '_blank', 'noopener'); }
    catch { toast('下载好了，但浏览器不让自动打开；再点一次「打开」', 'warn'); }
  } catch (error) {
    toast(`文件没取回来：${error?.error || '重试一次'}${error?.hint ? `（${error.hint}）` : ''}`, 'error');
  }
}

/** P65-R9：群里的图片按 opaque id 加密取回（与私聊同一把锁），成功后交给群页显示。 */
async function openGroupImage(message) {
  const image = message?.image || {};
  const imageId = String(image.id || '');
  if (!message?.id || message.role === 'owner') return;
  if (groupPage?.hasImageUrl?.(message.id)) return;
  if (!imageId) { toast('这张图不在了，让电脑端重发一次', 'error'); return; }
  if (!state.session || state.session.closed) { toast('还没连上电脑，稍等再试', 'error'); return; }
  try {
    const got = await downloadEncrypted({ action: 'download', id: imageId });
    groupPage?.setImageUrl?.(message.id, got.url);
  } catch (error) {
    toast(`图片没取回来：${error?.error || '重试一次'}${error?.hint ? `（${error.hint}）` : ''}`, 'error');
  }
}

function removeLocalFavorite(item) {
  state.settings.favorites = removeFavorite(state.settings.favorites, item);
  persistSettingsSoon();
  renderMe();
  detailPage?.render(state.detail);
}

/** 收藏点开：消息回私聊（按角色），作品去作品页。 */
function openFavorite(item) {
  if (!item) return;
  if (item.kind === 'work') {
    applyTab('works', { history: true });
    return;
  }
  const character = (Array.isArray(state.characters) ? state.characters : [])
    .find((row) => String(row.id) === String(item.characterId));
  if (!character) {
    toast('这个角色不在了；收藏先留着', 'warn');
    return;
  }
  const id = String(item.characterId || '');
  closeDetail({ history: false });
  openRoom({ ...character, characterId: id });
}

function openPhoto({ url, title } = {}) {
  if (!url) return;
  state.photoOpen = true;
  const overlay = $('#photo-viewer');
  const body = $('#photo-viewer-body');
  const titleNode = $('#photo-viewer-title');
  if (titleNode) titleNode.textContent = String(title || '照片');
  if (body) {
    clear(body);
    body.append(el('img', { className: 'viewer-media', attrs: { src: url, alt: '' } }));
  }
  if (overlay) overlay.hidden = false;
  pushNav({ photo: true, room: '', viewer: false });
}

function closePhoto({ history = true } = {}) {
  if (!state.photoOpen) return;
  state.photoOpen = false;
  const overlay = $('#photo-viewer');
  if (overlay) overlay.hidden = true;
  const body = $('#photo-viewer-body');
  if (body) clear(body);
  if (history && history.state?.photo) history.back();
}

function onPopState(event) {
  if (!historyReady) return;
  if (state.sortOpen) { closeSort({ history: false }); return; }
  if (state.scanOpen) { closeScan({ history: false }); return; }
  if (state.createOpen) { closeGroupCreate({ history: false }); return; }
  if (state.photoOpen) { closePhoto({ history: false }); return; }
  if (state.viewerOpen) { worksPage?.closeViewer(); return; }
  if (state.detail) { closeDetail({ history: false }); return; }
  if (state.profileOpen) { closeProfile({ history: false }); return; }
  if (state.activeGroup) { closeGroup({ history: false }); return; }
  if (state.activeRoom) { closeRoom({ history: false }); return; }
  const tab = String(event.state?.tab || 'chat');
  applyTab(tab, { force: true });
}

/**
 * P65-R7：状态小字改由聊天页统一写（#chat-presence 跟在名字后面）；
 * app.js 只把最新连接/主循环状态交给页面，不再自己拼「在线/离线」。
 */
function updatePresence() {
  chat?.refreshStatus?.();
}

/** 顶栏她的头像：优先加密缓存 blob，其次 /m/avatar/<id>，没有就保留默认图。 */
function refreshChatAvatar() {
  const node = $('#chat-avatar');
  if (!node) return;
  const id = String(state.activeCharacterId || '');
  const row = (Array.isArray(state.characters) ? state.characters : [])
    .find((item) => String(item.id) === id) || state.character || {};
  const url = avatarUrlFor({ ...row, characterId: id });
  if (url) node.src = url;
  else node.src = '/m/avatar.png';
}

/** P59-R7：首屏「离线，看到的是上次的」提示（有缓存才显示，没缓存不吓人）。 */
function updateOfflineNote() {
  const node = $('#rooms-offline');
  if (!node) return;
  const hasCache = state.rosterCached || state.characters.length > 0;
  if (!hasCache || state.connection === 'online') { node.hidden = true; return; }
  node.hidden = false;
  node.textContent = state.connection === 'connecting'
    ? '正在连电脑…先显示上次的缓存'
    : state.connection === 'unverified'
      ? '电脑身份待确认；先显示上次的缓存'
      : '离线，看到的是上次的（电脑没开）';
}

/** P65-R15：出门时首页顶部细条「你在外面，走的是 Tailscale」（只认地址，不看设置）。 */
function updateRemoteNote() {
  const node = $('#remote-note');
  if (!node) return;
  node.hidden = state.onTailnet !== true;
}

/**
 * P65-R15：截图/调试用的显示态开关（只改「在不在 tailnet」这一个展示标记，
 * 不含密钥、不发请求、不改电脑端任何设置；真机仍由 location.hostname 决定）。
 */
function setOnTailnet(value) {
  state.onTailnet = value === true;
  updateRemoteNote();
  renderMe();
  if (state.detail === 'connection') detailPage?.render('connection');
}

function setConnPill(kind, text) {
  state.connection = kind;
  const pill = $('#conn-pill');
  const node = $('#conn-text');
  if (node) node.textContent = text;
  if (pill) pill.className = `pill ${kind === 'online' ? 'is-ok' : kind === 'offline' ? 'is-bad' : kind === 'unverified' ? 'is-warn' : 'is-warn'}`;
  updatePresence();
  updateOfflineNote();
  renderRooms();
  if (state.profileOpen) profilePage?.render();
}

function setChatConnection(kind, text, actionLabel = '', action = null, short = '') {
  setConnPill(kind, kind === 'online' ? '已连接' : kind === 'offline' ? '离线' : kind === 'unverified' ? '待确认' : '连接中');
  chat?.setConnection(kind, text, actionLabel, action, short);
  chat?.setLinkDown?.(kind !== 'online');
  // P72-S7-fix3：连接探测/短暂离线/重连中不再锁输入框（否则连字都打不了、选图回来被当成离线丢弃）。
  // 只有「电脑身份待确认」这种真正不可信的状态才锁；offline/connecting 仍可输入/选图，提交进本地 pending，恢复后自动续传。
  const composeLocked = kind === 'unverified';
  const lockText = composeLocked ? '电脑身份待确认，暂时只能看' : '电脑没开，暂时只能看';
  chat?.setReadOnly(composeLocked, lockText);
  // P59-R17 / P72-S7-fix3：群页同样只在身份待确认时锁；离线/重连中保留草稿与已选图片/文件。
  groupPage?.setConnection(kind, kind === 'offline' ? '电脑没开，暂时只能看' : '正在连电脑…');
  groupPage?.setLinkDown?.(kind !== 'online');
  groupPage?.setReadOnly(composeLocked, lockText);
  // P63-R1：连上才开在线兜底同步；断开/连接中/会话过期立刻停表。
  if (kind === 'online') startSyncLoop();
  else stopSyncLoop();
}

function applyMain(main) {
  state.main = main && typeof main === 'object' ? main : null;
  chat?.setMainState(state.main);
  updatePresence();
  renderRooms();
  if (state.profileOpen) profilePage?.render();
}

// ── P57-R13：回话节奏（缓冲/已发出/没发出去都是服务端说了算）────────────────

function applyPacing(pacing) {
  state.pacing = pacing && typeof pacing === 'object' ? pacing : null;
  chat?.setPacing(state.pacing);
  if (state.pacing?.buffering === true) schedulePacingPoll();
  else {
    if (state.pacingPollTimer) { clearTimeout(state.pacingPollTimer); state.pacingPollTimer = null; }
    state.pacingPolls = 0;
  }
}

/** 缓冲期间每 1.5 秒问一次服务端状态（不本地猜），最多 12 次。 */
function schedulePacingPoll(delay = 1500) {
  if (state.pacingPollTimer) return;
  if (state.pacingPolls >= 12) return;
  state.pacingPollTimer = setTimeout(async () => {
    state.pacingPollTimer = null;
    state.pacingPolls += 1;
    if (!state.session || state.session.closed) return;
    if (!state.pacing?.buffering) return;
    try { await refreshStatus(); } catch { /* 下次再问 */ }
    if (state.pacing?.buffering) schedulePacingPoll();
  }, delay);
}

/** 合并发出后，主循环可能过一会儿才进入 turn（「她正在想…」），补两次状态。 */
function schedulePacingSettle() {
  for (const delay of [800, 2500]) {
    setTimeout(() => {
      if (!state.session || state.session.closed) return;
      refreshStatus().catch(() => {});
    }, delay);
  }
}

function applyAppearance() {
  const root = document.documentElement;
  const theme = ['light', 'dark'].includes(state.settings?.theme) ? state.settings.theme : '';
  if (theme) root.setAttribute('data-theme', theme);
  else root.removeAttribute('data-theme');
  const font = ['small', 'normal', 'large'].includes(state.settings?.font) ? state.settings.font : 'normal';
  if (font === 'normal') root.removeAttribute('data-font');
  else root.setAttribute('data-font', font);
  // P65-R3：主题包（预设/自定义）+ 本机背景图，只写白名单 CSS 变量。
  applySavedTheme(document, state.settings || {}, {
    dark: effectiveDark(state.settings?.theme || 'system', (query) => window.matchMedia(query)),
  });
}

async function persistSettings() {
  try { await db.saveSettings(state.settings); } catch {}
}

async function updateSetting(key, value) {
  if (key === 'theme') state.settings.theme = ['light', 'dark', 'system'].includes(value) ? value : 'system';
  if (key === 'font') state.settings.font = ['small', 'normal', 'large'].includes(value) ? value : 'normal';
  applyAppearance();
  await persistSettings();
  renderMe();
  toast('外观已保存', 'ok');
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── P65-R4：主人本机资料（顶栏 + 我的页头部 + 简版编辑）────────────────────────

let ownerDraftAvatar = null;

function ownerNameOf(owner) {
  const nickname = String(owner?.nickname || '').trim();
  return nickname || '主人';
}

/** 顶栏左：主人头像 + 昵称（没头像用首字色块）；我的页头部同一份资料。 */
function renderOwner() {
  const owner = state.owner || emptyOwnerProfile();
  const name = ownerNameOf(owner);
  const avatar = $('#owner-avatar');
  if (avatar) {
    const url = String(owner.avatar || '').trim();
    if (url) {
      avatar.className = 'avatar avatar-sm topbar-owner';
      avatar.textContent = '';
      avatar.append(el('img', { className: 'avatar-img', attrs: { src: url, alt: '' } }));
    } else {
      avatar.className = `avatar avatar-sm avatar-initial avatar-c${colorIndexOf(name)} topbar-owner`;
      avatar.textContent = initialOf(name);
    }
  }
  const nameNode = $('#owner-name');
  if (nameNode) nameNode.textContent = name;
  const open = $('#owner-open');
  if (open) open.setAttribute('aria-label', `我的：${name}`);
  renderMe();
}

/** 顶栏点主人 → 切到「我的」（不叠详情）。 */
function openMeTab() {
  applyTab('me', { history: true });
}

function setOwnerForm(open) {
  const view = $('#me-owner-view');
  const form = $('#me-owner-form');
  if (view) view.hidden = open === true;
  if (form) form.hidden = open !== true;
  const error = $('#me-owner-error');
  if (error) error.hidden = true;
  if (open === true) {
    ownerDraftAvatar = null;
    const nameInput = $('#me-owner-name-input');
    const signInput = $('#me-owner-signature-input');
    if (nameInput) nameInput.value = String(state.owner?.nickname || '');
    if (signInput) signInput.value = String(state.owner?.signature || '');
    const note = $('#me-owner-avatar-note');
    if (note) note.textContent = '头像只存这台手机，最大 2MB。';
  }
}

function showOwnerError(message) {
  const node = $('#me-owner-error');
  if (!node) return;
  node.hidden = false;
  node.textContent = String(message || '资料没保存下来');
}

async function saveOwnerForm() {
  const nameInput = $('#me-owner-name-input');
  const signInput = $('#me-owner-signature-input');
  const draft = {
    nickname: String(nameInput?.value || ''),
    signature: String(signInput?.value || ''),
    avatar: ownerDraftAvatar ?? String(state.owner?.avatar || ''),
  };
  const checked = validateOwnerProfile({ ...draft, updatedAt: Date.now() });
  if (!checked.ok) { showOwnerError(checked.errors[0] || '资料格式不对'); return; }
  try {
    const saved = await saveOwnerProfile(checked.profile);
    if (!saved.ok) { showOwnerError(saved.errors?.[0] || '资料没保存下来'); return; }
    state.owner = saved.profile;
    state.settings.ownerProfile = saved.profile;
    renderOwner();
    setOwnerForm(false);
    toast('资料已保存（只在这台手机上）', 'ok');
  } catch {
    showOwnerError('本机存储不可用，资料没存下来');
  }
}

async function pickOwnerAvatar(file) {
  if (!file) return;
  const note = $('#me-owner-avatar-note');
  if (note) note.textContent = '拖动圆圈里的位置，调好点「用这张」。';
  // P68-R3：选图 → 圆形裁剪 → 只拿裁好的 256×256；取消不算失败。
  const result = await cropOwnerAvatar(file);
  if (result.canceled === true) {
    if (note) note.textContent = '头像没换（只存裁好的 256×256）。';
    return;
  }
  if (!result.ok) {
    if (note) note.textContent = '头像没换';
    showOwnerError(`${result.error || '头像没换'}${result.hint ? `（${result.hint}）` : ''}`);
    return;
  }
  ownerDraftAvatar = result.avatar;
  if (note) {
    const size = Number(result.size) || 256;
    note.textContent = `头像裁好了（${size}×${size}），点保存后生效。`;
  }
}

// ── P65-R4：排序浮层（长按卡片 / 上下拖动 / 上移下移 / Esc·返回·点空白退出）──

function persistRoomOrder(keys) {
  state.settings.roomOrder = Array.isArray(keys) ? [...keys] : [];
  void persistSettings();
  renderRooms();
}

function openSort() {
  if (!sortSheet || state.sortOpen) return;
  lastFocus = document.activeElement;
  state.sortOpen = true;
  const overlay = $('#sort-overlay');
  if (overlay) overlay.hidden = false;
  sortSheet.open(state.settings.roomOrder);
  setTimeout(() => { try { $('#sort-close')?.focus(); } catch {} }, 0);
  pushNav({ sort: true, room: '', drawer: false, viewer: false });
}

function closeSort({ history = true } = {}) {
  if (!state.sortOpen) return;
  const keys = sortSheet ? sortSheet.close() : state.settings.roomOrder;
  state.settings.roomOrder = Array.isArray(keys) ? [...keys] : [];
  state.sortOpen = false;
  const overlay = $('#sort-overlay');
  if (overlay) overlay.hidden = true;
  void persistSettings();
  renderRooms();
  if (lastFocus && typeof lastFocus.focus === 'function') { try { lastFocus.focus(); } catch {} }
  lastFocus = null;
  if (history && history.state?.sort) history.back();
}

/** 首次进首页给一句「长按卡片可以调顺序」（存本机，只提示一次）。 */
function maybeShowSortHint() {
  if (state.settings.sortHintShown === true) return;
  if (mixedRoomsOf(roomsView()).length < 2) return;
  state.settings.sortHintShown = true;
  void persistSettings();
  setTimeout(() => { toast('长按卡片可以调顺序'); }, 600);
}

// ── P65-R4/R5：扫一扫浮层（R5 接真实拍图解码；先保留入口与粘贴兜底）──────────

function openScan() {
  if (state.scanOpen) return;
  state.scanOpen = true;
  scanPage?.reset();
  const overlay = $('#scan-overlay');
  if (overlay) overlay.hidden = false;
  $('#scan-open')?.setAttribute('aria-expanded', 'true');
  pushNav({ scan: true, room: '', drawer: false, viewer: false });
  setTimeout(() => { try { $('#scan-close')?.focus(); } catch {} }, 0);
}

function closeScan({ history = true } = {}) {
  if (!state.scanOpen) return;
  state.scanOpen = false;
  const overlay = $('#scan-overlay');
  if (overlay) overlay.hidden = true;
  $('#scan-open')?.setAttribute('aria-expanded', 'false');
  if (history && history.state?.scan) history.back();
}

// ── P65-R5：创建群聊浮层（选角色 + 起群名 → group.create 真建）─────────────────

function openGroupCreate() {
  if (state.createOpen) return;
  state.createOpen = true;
  groupCreatePage?.reset();
  const overlay = $('#create-group-overlay');
  if (overlay) overlay.hidden = false;
  $('#group-create-open')?.setAttribute('aria-expanded', 'true');
  pushNav({ create: true, room: '', drawer: false, viewer: false });
  setTimeout(() => { try { $('#create-group-close')?.focus(); } catch {} }, 0);
}

function closeGroupCreate({ history = true } = {}) {
  if (!state.createOpen) return;
  state.createOpen = false;
  const overlay = $('#create-group-overlay');
  if (overlay) overlay.hidden = true;
  $('#group-create-open')?.setAttribute('aria-expanded', 'false');
  if (history && history.state?.create) history.back();
}

/** 建群：真写电脑端 groups.json；成功后刷新群列表并进群。旧后端按 code 给「重启后可用」。 */
async function createGroup({ name, members } = {}) {
  const payload = await request({ action: 'group.create', name, members });
  if (!payload || payload.action !== 'group.result' || !payload.room?.id) {
    throw { code: 'MOBILE_GROUP_CREATE', error: '电脑没回群信息', hint: '稍后重试' };
  }
  const room = { ...payload.room, kind: 'group' };
  const index = state.groups.findIndex((item) => String(item?.id || '') === String(room.id));
  if (index >= 0) state.groups[index] = { ...state.groups[index], ...room };
  else state.groups = [...state.groups, room];
  scheduleGroupMeta();
  renderRooms();
  closeGroupCreate();
  openGroup(room);
  toast('群建好了', 'ok');
  return room;
}


// ── HTTP ─────────────────────────────────────────────────────────────────

function transportError() {
  return {
    ok: false,
    code: 'MOBILE_GATEWAY_OFF',
    error: '连不上电脑',
    hint: '确认电脑开着、手机网关已打开、手机和电脑在同一个 Wi-Fi（访客网络可能互相隔离）',
    transport: true,
  };
}

/**
 * P65-R18-fix：弱网/中继下 fetch 可能一直挂着（TCP 重传），导致「连接中…」永不复位。
 * 统一加超时：JSON 20 秒、原始/二进制 60–120 秒；超时按传输错误处理，交给重连。
 */
async function fetchWithTimeout(input, init = {}, timeoutMs = 20_000) {
  const canAbort = typeof AbortController === 'function';
  const controller = canAbort ? new AbortController() : null;
  const timer = canAbort ? setTimeout(() => { try { controller.abort(); } catch {} }, timeoutMs) : null;
  try {
    return await fetch(input, { ...init, ...(controller ? { signal: controller.signal } : {}) });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function postJson(pathname, body, timeoutMs = 20_000) {
  let response;
  try {
    response = await fetchWithTimeout(pathname, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {}),
      cache: 'no-store',
      credentials: 'same-origin',
    }, timeoutMs);
  } catch {
    throw transportError();
  }
  let json = null;
  try { json = await response.json(); } catch {}
  if (!response.ok || (json && json.ok === false)) {
    const error = classifyErrorBody(json, response.status);
    error.transport = false;
    throw error;
  }
  return { status: response.status, json };
}

async function postRaw(pathname, headers, body) {
  let response;
  try {
    response = await fetchWithTimeout(pathname, {
      method: 'POST',
      headers,
      body,
      cache: 'no-store',
      credentials: 'same-origin',
    }, 60_000);
  } catch {
    throw transportError();
  }
  let json = null;
  try { json = await response.json(); } catch {}
  if (!response.ok || (json && json.ok === false)) {
    const error = classifyErrorBody(json, response.status);
    error.transport = false;
    throw error;
  }
  return { status: response.status, json };
}

/** P56-R6b：下载原始密文（`/m/api/download` 回 octet-stream，不是 JSON）。 */
async function postBinary(pathname, headers, body) {
  let response;
  try {
    response = await fetchWithTimeout(pathname, {
      method: 'POST',
      headers,
      body,
      cache: 'no-store',
      credentials: 'same-origin',
    }, 120_000);
  } catch {
    throw transportError();
  }
  if (!response.ok) {
    let json = null;
    try { json = await response.json(); } catch {}
    const error = classifyErrorBody(json, response.status);
    error.transport = false;
    throw error;
  }
  const buffer = new Uint8Array(await response.arrayBuffer());
  return {
    sid: String(response.headers.get('x-genzai-sid') || ''),
    ctr: Number(response.headers.get('x-genzai-ctr') || 0),
    ts: Number(response.headers.get('x-genzai-ts') || 0),
    mime: String(response.headers.get('x-genzai-mime') || ''),
    bytes: Number(response.headers.get('x-genzai-bytes') || 0),
    buffer,
  };
}

// ── 配对页 ───────────────────────────────────────────────────────────────

const pairTitle = () => $('#pair-title');
const pairDetail = () => $('#pair-detail');
const pairError = () => $('#pair-error');
const pairCodeBox = () => $('#pair-code-box');
const pairCodeNode = () => $('#pair-code');
const pairGuide = () => $('#pair-guide');
const pairRetryBtn = () => $('#pair-retry');
const pairRestartBtn = () => $('#pair-restart');
const pairLink = () => $('#pair-link');

function setPairText(node, text) {
  if (node) node.textContent = String(text ?? '');
}

function showPairGuide(message = '') {
  state.bootDone = true;
  try { clearTimeout(bootTimer); } catch {}
  state.pairRun += 1;
  state.pairPayload = null;
  state.pairIdentity = null;
  showScreen('pair');
  setPairText(pairTitle(), '配对这台手机');
  setPairText(pairDetail(), message || '在电脑上打开「系统 → 手机端」，生成配对二维码，用手机相机扫码。');
  if (pairCodeBox()) pairCodeBox().hidden = true;
  if (pairError()) pairError().hidden = true;
  if (pairGuide()) pairGuide().hidden = false;
  if (pairRetryBtn()) pairRetryBtn().hidden = true;
  if (pairRestartBtn()) {
    pairRestartBtn().hidden = false;
    pairRestartBtn().textContent = '重新在电脑上生成';
  }
}

function showPairFailure(error, { retryable = false, title = '配对没完成' } = {}) {
  if (!retryable) {
    state.pairIdentity = null;
    state.pairPayload = null;
    state.pairRun += 1;
  }
  showScreen('pair');
  setPairText(pairTitle(), title);
  setPairText(pairDetail(), '在电脑上「系统 → 手机端」重新生成一个配对码，然后再扫码。');
  if (pairCodeBox()) pairCodeBox().hidden = true;
  if (pairGuide()) pairGuide().hidden = true;
  if (pairRetryBtn()) pairRetryBtn().hidden = !retryable;
  if (pairRestartBtn()) {
    pairRestartBtn().hidden = false;
    pairRestartBtn().textContent = '重新在电脑上生成';
  }
  const node = pairError();
  if (node) {
    node.hidden = false;
    const code = String(error?.code || 'MOBILE_INTERNAL');
    const hint = String(error?.hint || '');
    node.textContent = `${code} · ${error?.error || '配对没完成'}${hint ? `（${hint}）` : ''}`;
  }
  state.lastCode = String(error?.code || '');
}

function showPairPending(pending) {
  showScreen('pair');
  setPairText(pairTitle(), '在电脑上确认');
  setPairText(pairDetail(), '手机已经连上电脑。核对两边的 6 位码一致，然后在电脑上点「确认配对」。');
  if (pairCodeNode()) pairCodeNode().textContent = pending.pairCode;
  if (pairCodeBox()) pairCodeBox().hidden = false;
  if (pairError()) pairError().hidden = true;
  if (pairGuide()) pairGuide().hidden = true;
  if (pairRetryBtn()) pairRetryBtn().hidden = true;
  if (pairRestartBtn()) pairRestartBtn().hidden = false;
  if (pairRestartBtn()) pairRestartBtn().textContent = '换一个配对码';
}

function sameOriginAsPage(url) {
  try {
    const target = new URL(String(url || ''), location.href);
    return target.origin === location.origin;
  } catch {
    return false;
  }
}

function readPairFromLocation() {
  const hash = String(location.hash || '');
  if (!hash.includes('#pair=')) return null;
  const raw = hash;
  try { history.replaceState(null, '', `${location.pathname}${location.search}`); } catch {}
  const decoded = decodePairPayload(raw);
  return decoded;
}

async function beginPairing(payload, { reuseIdentity = false } = {}) {
  if (!payload?.ok) return;
  const value = payload.payload;
  if (!sameOriginAsPage(value.url)) {
    showPairFailure({ code: 'MOBILE_PAIR_SECRET', error: '配对链接和当前页面不是同一个地址', hint: '用手机扫电脑上显示的二维码' });
    return;
  }
  const runId = state.pairRun + 1;
  state.pairRun = runId;
  state.pairPayload = payload;
  state.needsPair = false;
  if (!reuseIdentity || !state.pairIdentity || state.pairIdentity.pairId !== value.pairId) {
    const deviceId = b64uEncode(randomBytes(16));
    const seed = randomBytes(32);
    const keypair = ed25519KeygenFromSeed(seed);
    const ua = String(navigator.userAgent || '');
    const name = normalizeDeviceName(/iPhone|iPad|iPod/i.test(ua) ? 'iPhone' : /Android/i.test(ua) ? 'Android 手机' : '手机');
    state.pairIdentity = { pairId: value.pairId, deviceId, seed, publicKey: b64uEncode(keypair.publicKey), deviceName: name };
  }
  const identity = state.pairIdentity;
  showScreen('pair');
  setPairText(pairTitle(), '正在配对');
  setPairText(pairDetail(), '手机把设备公钥交给电脑；随后要在电脑上核对 6 位码。');
  if (pairCodeBox()) pairCodeBox().hidden = true;
  if (pairError()) pairError().hidden = true;
  if (pairGuide()) pairGuide().hidden = true;
  if (pairRetryBtn()) pairRetryBtn().hidden = true;
  if (pairRestartBtn()) pairRestartBtn().hidden = false;

  let reply;
  try {
    reply = await postJson('/m/api/pair', {
      v: VERSION,
      pairId: value.pairId,
      pairSecret: value.secret,
      deviceId: identity.deviceId,
      deviceName: identity.deviceName,
      ed25519Pub: identity.publicKey,
      ua: String(navigator.userAgent || '').slice(0, 80),
    });
  } catch (error) {
    if (runId !== state.pairRun) return;
    showPairFailure(error, { retryable: error.transport === true });
    return;
  }
  if (runId !== state.pairRun) return;
  // P56-R11：用本机设备公钥重算 6 位码，不信任电脑下发的码；换设备公钥的 MITM 会在这里暴露。
  const verified = verifyPairReply({
    payload: value,
    reply: reply.json,
    fingerprintOf,
    pairCodeOf,
    deviceId: identity.deviceId,
    deviceEd25519Pub: identity.publicKey,
  });
  if (!verified.ok) {
    showPairFailure(verified);
    return;
  }
  identity.pairCode = verified.pairCode;
  identity.pendingToken = verified.pendingToken;
  identity.expiresAt = verified.expiresAt || (Date.now() + 5 * 60 * 1000);
  identity.maxImageBytes = verified.maxImageBytes;
  showPairPending(verified);
  pollPairing(runId);
}

async function pollPairing(runId) {
  while (runId === state.pairRun) {
    await delay(PAIR_POLL_MS);
    if (runId !== state.pairRun) return;
    const identity = state.pairIdentity;
    if (!identity || !identity.pendingToken) return;
    if (identity.expiresAt && Date.now() > identity.expiresAt + 5000) {
      showPairFailure({ code: 'MOBILE_PAIR_EXPIRED', error: '配对码过期了', hint: '让电脑重新生成' });
      return;
    }
    let reply;
    try {
      reply = await postJson('/m/api/pair/status', {
        v: VERSION,
        deviceId: identity.deviceId,
        pendingToken: identity.pendingToken,
      });
    } catch (error) {
      if (runId !== state.pairRun) return;
      if (error.code === 'MOBILE_RATE_LIMITED') { await delay(3000); continue; }
      showPairFailure(error, { retryable: error.transport === true || error.code === 'MOBILE_INTERNAL' });
      return;
    }
    if (runId !== state.pairRun) return;
    if (reply.json?.state === 'pending') {
      const remoteCode = String(reply.json.pairCode || '');
      const localCode = String(identity.pairCode || '');
      // P56-R11：只显示本机算出来的码；轮询里电脑给的码必须与之一致，否则按 MITM 处理停住。
      if (remoteCode && localCode && remoteCode !== localCode) {
        showPairFailure({ code: 'MOBILE_PAIR_SECRET', error: '配对确认码和电脑显示的不一致', hint: '可能有人在中间；取消后换回主网络重试' });
        return;
      }
      if (localCode) {
        if (pairCodeNode()) pairCodeNode().textContent = localCode;
        if (pairCodeBox()) pairCodeBox().hidden = false;
      }
      continue;
    }
    if (reply.json?.state === 'active') {
      const active = verifyPairActive({ payload: state.pairPayload?.payload, reply: reply.json, fingerprintOf });
      if (!active.ok) { showPairFailure(active); return; }
      await finishPairing(identity, active);
      return;
    }
    showPairFailure({ code: 'MOBILE_PAIR_NOT_FOUND', error: '配对状态不对', hint: '在电脑上重新生成一个码' });
    return;
  }
}

async function finishPairing(identity, active) {
  state.pairRun += 1;
  state.pairIdentity = null;
  state.pairPayload = null;
  const device = {
    deviceId: identity.deviceId,
    seed: identity.seed,
    serverEd25519Pub: active.serverEd25519Pub,
    fingerprint: active.fingerprint,
    name: identity.deviceName,
    maxImageBytes: identity.maxImageBytes || UPLOAD_DEFAULT_MAX_BYTES,
    pairedAt: Date.now(),
  };
  try { await db.saveDevice(device); } catch { toast('配对成功，但本机存储不可用；关了页面要重新配对', 'error'); }
  state.device = device;
  state.revoked = false;
  state.needsPair = false;
  state.authLost = false;
  state.reauthNeeded = false;
  state.lastPongAt = 0;
  state.room = null;
  state.devices = [];
  state.lastCode = '';
  chat.setImageMaxBytes(device.maxImageBytes);
  uiShellEnter();
  toast('配对成功', 'ok');
  await connect();
}

function uiShellEnter() {
  state.bootDone = true;
  try { clearTimeout(bootTimer); } catch {}
  showScreen('shell');
  historyReady = true;
  state.activeGroup = null;
  groupPage?.reset();
  setDetail(false);
  applyTab('chat', { force: true });
  replaceNav();
  chat?.setRoom(state.room);
  chat?.setContext();
  renderOwner();
  renderRooms();
  maybeShowSortHint();
}

// ── 会话/SSE ─────────────────────────────────────────────────────────────

function closeStream() {
  const es = state.es;
  state.es = null;
  if (es) { try { es.close(); } catch {} }
}

function failSession(code) {
  const value = String(code || 'MOBILE_SID_UNKNOWN');
  state.lastCode = value;
  // P68-R1：这几种是「会话废了、设备钥匙还在」→ 回前台直接 re-auth（重握手），不用主人重配。
  if (value === 'MOBILE_SID_UNKNOWN' || value === 'MOBILE_HANDSHAKE_EXPIRED'
    || value === 'MOBILE_DECAP_FAILED' || value === 'MOBILE_REPLAY'
    || value === 'MOBILE_CTR_JUMP' || value === 'MOBILE_ENVELOPE_MALFORMED'
    || value === 'MOBILE_DECRYPT_FAILED') state.reauthNeeded = true;
  const session = state.session;
  if (session) session.closed = true;
  state.session = null;
  closeStream();
  scheduleReconnect();
}

function scheduleReconnect() {
  if (state.revoked) return;
  if (state.reconnectTimer) return;
  state.reconnectAttempt += 1;
  const delayMs = Math.min(30_000, 1000 * (2 ** Math.min(5, state.reconnectAttempt - 1)));
  // P68-R1：退避 3 次还连不上，顶栏短字改成「连不上」；横幅里的按钮仍可手动重试。
  const short = state.reconnectAttempt >= 3 ? '连不上' : '离线';
  setChatConnection('offline', `连接中断，${Math.round(delayMs / 1000)} 秒后重连…`, '立即重试', () => {
    if (state.reconnectTimer) { clearTimeout(state.reconnectTimer); state.reconnectTimer = null; }
    connect();
  }, short);
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    connect();
  }, delayMs);
}

function handleAuthError(error) {
  const code = String(error?.code || '');
  if (code === 'MOBILE_DEVICE_REVOKED') {
    if (error.notice) void handleRevokedNotice(error.notice);
    else showUnverifiedRevoke();
    return true;
  }
  if (code === 'MOBILE_DEVICE_UNKNOWN' || code === 'MOBILE_BAD_CLIENT_SIG') {
    state.authLost = true;
    state.session = null;
    state.needsPair = true;
    closeStream();
    if (state.reconnectTimer) { clearTimeout(state.reconnectTimer); state.reconnectTimer = null; }
    showPairFailure({
      code,
      error: '这台手机被移除了',
      hint: '让电脑端重新配对（重新生成配对码，再扫一次）',
    });
    return true;
  }
  if (code === 'MOBILE_SID_UNKNOWN' || code === 'MOBILE_HANDSHAKE_EXPIRED' || code === 'MOBILE_DECAP_FAILED') {
    // 会话过期但设备钥匙还在：重握手即可，**不重新配对**。
    state.reauthNeeded = true;
    failSession(code);
    return true;
  }
  return false;
}

function armConnectWatchdog(runId) {
  if (state.connectWatchdog) { clearTimeout(state.connectWatchdog); state.connectWatchdog = null; }
  state.connectWatchdog = setTimeout(() => {
    state.connectWatchdog = null;
    if (runId !== state.connectRun || !state.connecting) return;
    // 后台里被冻结的 fetch 可能永远不 reject：这里主动复位，让下一次 connect() 能进来。
    state.connecting = false;
    state.lastCode = 'MOBILE_HANDSHAKE_TIMEOUT';
    scheduleReconnect();
  }, CONNECT_TIMEOUT_MS);
}

async function connect() {
  if (!state.device || state.revoked || state.needsPair || state.connecting) return;
  if (state.reconnectTimer) { clearTimeout(state.reconnectTimer); state.reconnectTimer = null; }
  const runId = (state.connectRun += 1);
  state.connecting = true;
  state.connectStartedAt = Date.now();
  closeStream();
  if (state.session) { try { state.session.closed = true; } catch {} }
  state.session = null;
  setChatConnection('connecting', '连接中…');
  armConnectWatchdog(runId);
  try {
    const client = createHandshakeClient({
      deviceId: String(state.device.deviceId),
      deviceEd25519Seed: bytesOfSeed(),
      serverEd25519PublicKey: serverPublicKeyBytes(),
    });
    const hello = client.start();
    if (!hello.ok) throw hello;
    const helloReply = await postJson('/m/api/session/hello', hello.message);
    if (runId !== state.connectRun) return;
    const finish = client.handleServerHello(helloReply.json);
    if (!finish.ok) throw finish;
    const finishReply = await postJson('/m/api/session/finish', finish.message);
    if (runId !== state.connectRun) return;
    const opened = client.handleSessionOpen(finishReply.json);
    if (!opened.ok) throw opened;
    const session = {
      sid: opened.sid,
      streamToken: opened.streamToken,
      keys: opened.keys,
      sendCtr: 0,
      s2cWindow: createReplayWindow(),
      queue: Promise.resolve(),
      pending: 0,
      closed: false,
      readyHandled: false,
    };
    state.session = session;
    state.reconnectAttempt = 0;
    state.reauthNeeded = false;
    state.authLost = false;
    state.lastCode = '';
    state.lastPongAt = Date.now();
    openStream(session);
    // P77-S10：生命状态卡已搬到角色页「状态」页签；只有它当前还开着才顺手刷新（按当前角色）。
    try { characterPageRef?.life?.()?.refresh(); } catch {}
  } catch (error) {
    if (runId !== state.connectRun) return;
    if (handleAuthError(error)) return;
    const code = String(error?.code || '');
    if (!code) {
      state.lastCode = 'MOBILE_DEVICE_UNKNOWN';
      state.needsPair = true;
      showPairFailure({ code: 'MOBILE_DEVICE_UNKNOWN', error: '本机设备钥匙不完整', hint: '在电脑上重新生成配对码，再扫一次' });
      return;
    }
    if (code === 'MOBILE_CLOCK_SKEW') {
      state.lastCode = code;
      setChatConnection('offline', '手机时间和电脑差太多；把手机时间设成自动后再试。', '重试', () => connect());
      return;
    }
    if (code === 'MOBILE_BAD_SERVER_SIG' || code === 'MOBILE_FINGERPRINT') {
      state.lastCode = code;
      setChatConnection('unverified', `电脑身份校验失败，已停止连接。${error.hint || ''}`, '重试', () => connect());
      return;
    }
    scheduleReconnect();
    return;
  } finally {
    if (runId === state.connectRun && state.connectWatchdog) {
      clearTimeout(state.connectWatchdog);
      state.connectWatchdog = null;
    }
    if (runId === state.connectRun) state.connecting = false;
  }
}

function openStream(session) {
  closeStream();
  const url = `/m/api/stream?sid=${encodeURIComponent(session.sid)}&token=${encodeURIComponent(session.streamToken)}`;
  let es;
  try { es = new EventSource(url); } catch { failSession('MOBILE_SID_UNKNOWN'); return; }
  state.es = es;
  state.syncFallback = setTimeout(() => { if (state.session === session && !session.readyHandled) void afterStreamReady(session); }, 2500);
  es.addEventListener('ready', () => {
    if (state.session !== session) return;
    state.lastPongAt = Date.now();
    void afterStreamReady(session);
  });
  es.addEventListener('hb', () => {
    if (state.session !== session) return;
    state.lastPongAt = Date.now();
  });
  es.addEventListener('e', (event) => {
    if (state.session !== session) return;
    // 只要还收得到加密事件，就说明这条会话是活的（回前台判定用）。
    state.lastPongAt = Date.now();
    let envelope;
    try { envelope = JSON.parse(event.data); } catch { return; }
    const opened = openS2c(session, envelope);
    if (!opened.ok) {
      if (FATAL_RECEIVE.has(opened.code)) failSession(opened.code);
      return;
    }
    handlePayload(opened.payload);
  });
  es.addEventListener('revoked', (event) => {
    if (state.session !== session) return;
    let notice;
    try { notice = JSON.parse(event.data); } catch { notice = null; }
    void handleRevokedNotice(notice);
  });
  es.addEventListener('expired', () => {
    if (state.session !== session) return;
    handleExpired();
  });
  es.onerror = () => {
    if (state.session !== session) return;
    // P65-R18-fix5：弱网/中继下 EventSource 会自己重连（readyState=CONNECTING）。
    // 这时先把界面标成离线并给一个「立即重试」，不要立刻把会话判死；只有连接彻底关闭（CLOSED）才重握手。
    // P68-R1：退避 3 次后顶栏写「连不上」，横幅按钮仍可手动重试（不再只靠 30 秒定时器）。
    setChatConnection('offline', '连接中断，正在重连…', '立即重试', () => failSession('MOBILE_SID_UNKNOWN'),
      state.reconnectAttempt >= 3 ? '连不上' : '离线');
    if (es.readyState === EventSource.CLOSED) failSession('MOBILE_SID_UNKNOWN');
  };
}

async function afterStreamReady(session) {
  if (session.readyHandled || state.session !== session) return;
  session.readyHandled = true;
  state.lastPongAt = Date.now();
  if (state.syncFallback) { clearTimeout(state.syncFallback); state.syncFallback = null; }
  setChatConnection('online', '已连接');
  chat?.setResumeHint('');
  try { await refreshStatus(); } catch (error) { /* 状态失败不挡聊天 */ }
  try { characterPageRef?.life?.()?.refresh(); } catch {}
  try { await syncSince(); } catch (error) { /* 同步失败会在重连时再补 */ }
  try { await refreshGroups(); } catch (error) { /* 群列表失败保留缓存 */ }
  if (state.activeGroup) void syncGroup(state.activeGroup.id);
  renderMe();
}

async function refreshStatus() {
  const payload = await request({
    action: 'status',
    ...(state.activeCharacterId ? { characterId: state.activeCharacterId } : {}),
  });
  if (payload?.action === 'status') {
    applyMain(payload.main);
    if (payload.pacing) applyPacing(payload.pacing);
    state.character = payload.character && typeof payload.character === 'object' ? payload.character : null;
    // P58-R13：全部角色 + 每个角色一个房间；没启用主循环的显示「还没开机」。
    // P63-R1：status 只更新名册/最后一句预览，**不写 state.cursors**——
    // 服务端 lastMessageId 是「最新一条」，拿它当已同步位置会让随后的 sync 跳过中间那段。
    const status = applyStatusRows({
      characters: Array.isArray(payload.characters) ? payload.characters : [],
      activeCharacterId: state.activeCharacterId,
      cursors: state.cursors,
    });
    state.characters = status.characters;
    if (!state.activeCharacterId && state.character?.id) state.activeCharacterId = String(state.character.id);
    // P59-R6：名册/游标/最后一句写加密缓存（离线首屏靠它）；头像也缓存一份。
    for (const [id, preview] of Object.entries(status.previews)) rememberLastMessage(id, preview);
    for (const row of state.characters) {
      if (row.hasAvatar === true) void ensureAvatar({ ...row, characterId: String(row.id) });
    }
    state.rosterCached = state.characters.length > 0;
    void persistCacheMeta();
    state.room = payload.room || null;
    state.devices = Array.isArray(payload.devices) ? payload.devices : [];
    // P57-R4：电脑端连接模式（在家/出门/未开）；只读展示，不改任何设置。
    const mode = String(payload.connection?.mode || '');
    state.connectionMode = (mode === 'home' || mode === 'remote' || mode === 'off') ? mode : '';
    // P65-R15：电脑的 tailnet 地址（旧宿主没有这个字段 → 空串）。
    state.tailnetUrl = String(payload.connection?.tailnetUrl || '');
    chat?.setRoom(state.room);
    const title = $('#chat-title');
    if (title) title.textContent = state.character?.name || 'ta';
    if (state.tab === 'works') void loadWorksPage({ quiet: true });
  }
  renderMe();
  renderRooms();
}

/** 把一个角色的 sync 计划落库/上屏，并只在**真正交付了记录**时前进游标。 */
async function applySyncPlan(characterId, plan) {
  const id = String(characterId || '');
  if (!id) return 0;
  const added = plan.records.length;
  if (added) {
    await db.saveMessages(plan.records).catch(() => 0);
    if (id === String(state.activeCharacterId || '')) {
      for (const record of plan.records) chat.addRecord(record, { renderNow: false });
      chat.render();
      // 只在她/主人本来就在底部时跟随；向上翻历史时不被拉回。
      chat.scroll();
      state.lastRecordId = String(plan.nextCursor || '');
    }
    rememberLastMessage(id, plan.lastMessage);
  }
  if (plan.nextCursor && plan.nextCursor !== String(state.cursors[id] || '')) {
    state.cursors[id] = plan.nextCursor;
  }
  return added;
}

/** 按角色增量同步：每个角色用自己的游标，去重按 id（chat.addRecord 天然幂等）。 */
async function syncCharacter(characterId, { allowFull = true } = {}) {
  const id = String(characterId || '').trim();
  if (!id) return 0;
  if (state.fullSyncInFlight[id]) return 0;
  const since = String(state.cursors[id] || '');
  const payload = await request({ action: 'sync', since, characterId: id });
  if (payload?.action !== 'sync') return 0;
  const plan = planSync({
    characterId: id,
    since,
    records: Array.isArray(payload.records) ? payload.records : [],
    lastMessageId: payload.lastMessageId,
    cursors: state.cursors,
  });
  let added = await applySyncPlan(id, plan);
  // P63-R1：本次没交付记录、但服务端最新 id 已经比本地游标新 = 窗口被跳/被截。
  // 保留本地游标，整窗补拉一次（since=''）；带防重入，补完按最后一条前进，不做第二次。
  if (allowFull && plan.refetchFull) {
    state.fullSyncInFlight[id] = true;
    try {
      const full = await request({ action: 'sync', since: '', characterId: id });
      if (full?.action === 'sync') {
        added += await applySyncPlan(id, planSync({
          characterId: id,
          since: '',
          records: Array.isArray(full.records) ? full.records : [],
          lastMessageId: full.lastMessageId,
          cursors: state.cursors,
        }));
      }
    } finally {
      delete state.fullSyncInFlight[id];
    }
  }
  return added;
}

/** 在线兜底轮询一拍：20 秒当前角色、60 秒（每 3 拍）全部角色；隐藏/离线跳过。 */
async function syncTickOnce() {
  if (!state.session || state.session.closed || state.revoked) return 0;
  if (typeof document !== 'undefined' && (document.hidden || document.visibilityState === 'hidden')) return 0;
  if (state.connection !== 'online') return 0;
  state.syncTick = (Number(state.syncTick) || 0) + 1;
  const full = state.syncTick % SYNC_FULL_EVERY === 0;
  const only = full ? '' : String(state.activeCharacterId || '');
  try {
    return await syncSince({ only });
  } catch {
    return 0; // 兜底失败等下一拍/下一次重连，不打断聊天
  }
}

function startSyncLoop() {
  if (state.syncTimer) return;
  state.syncTimer = setInterval(() => { void syncTickOnce(); }, SYNC_POLL_MS);
}

function stopSyncLoop() {
  if (!state.syncTimer) return;
  clearInterval(state.syncTimer);
  state.syncTimer = null;
}

/**
 * 按角色增量同步。不带 only 时同步全部角色（重连/回前台）；带 only 时只同步那一个（周期兜底）。
 * 同一时间只跑一轮：正在跑就沿用/排在它后面，避免周期同步和重连同步互相叠加。
 */
function syncSince({ only = '' } = {}) {
  const wanted = String(only || '').trim();
  if (state.syncInFlight) {
    // 正在跑的那轮可能没覆盖这个角色（例如刚切房间）：等它结束再补一轮，免得等 20 秒。
    const after = () => syncSince({ only: wanted });
    return state.syncInFlight.then(after, after);
  }
  const run = runSyncSince(wanted).finally(() => { state.syncInFlight = null; });
  state.syncInFlight = run;
  return run;
}

async function runSyncSince(only = '') {
  const wanted = String(only || '').trim();
  const ids = wanted ? [wanted] : charactersToSync({
    characters: state.characters,
    activeCharacterId: state.activeCharacterId,
    fallbackCharacterId: state.character?.id,
  });
  let added = 0;
  let firstError = null;
  for (const id of ids) {
    try { added += await syncCharacter(id); } catch (error) { firstError = firstError || error; }
  }
  if (firstError) throw firstError;
  state.lastSyncAt = Date.now();
  if (state.connection !== 'online') setChatConnection('online', '已连接');
  if (added) {
    await persistCacheMeta();
    renderMe();
    renderRooms();
    chat.render();
  }
  return added;
}

function openS2c(session, envelope) {
  if (!envelope || typeof envelope !== 'object') {
    return { ok: false, code: 'MOBILE_ENVELOPE_MALFORMED', error: '消息格式不对', hint: '重连一次' };
  }
  const pre = session.s2cWindow.check(envelope.ctr);
  if (!pre.ok) return pre;
  const opened = openEnvelope(envelope, {
    key: session.keys.s2cKey, sid: session.sid, dir: 's2c', now: Date.now(),
  });
  if (!opened.ok) return opened;
  session.s2cWindow.commit(envelope.ctr);
  return opened;
}

function enqueue(session, task) {
  // P72-S7-fix3：记录队列里未完成的任务数（供 probeSession 判断队列是否繁忙，避免探测排在慢请求后面超时误判）。
  session.pending = Math.max(0, Number(session.pending) || 0) + 1;
  const run = session.queue.then(() => {
    if (session.closed) {
      const error = { ok: false, code: 'MOBILE_SID_UNKNOWN', error: '会话已过期', hint: '正在重连', transport: true };
      throw error;
    }
    return task();
  }, () => {
    if (session.closed) {
      const error = { ok: false, code: 'MOBILE_SID_UNKNOWN', error: '会话已过期', hint: '正在重连', transport: true };
      throw error;
    }
    return task();
  });
  session.queue = run.then(() => undefined, () => undefined);
  // 无论成功/失败都归还 pending 计数；失败不毒化后续队列（session.queue 已接住 reject）。
  run.then(() => { session.pending = Math.max(0, (Number(session.pending) || 1) - 1); },
    () => { session.pending = Math.max(0, (Number(session.pending) || 1) - 1); });
  return run;
}

function request(payload, { timeoutMs = 20_000 } = {}) {
  const session = state.session;
  if (!session || session.closed) {
    const error = transportError();
    return Promise.reject(error);
  }
  return enqueue(session, async () => {
    const ctr = session.sendCtr + 1;
    const ts = Date.now();
    session.sendCtr = ctr;
    const envelope = sealEnvelope({
      sid: session.sid, dir: 'c2s', ctr, ts, key: session.keys.c2sKey, payload,
    });
    let reply;
    try {
      reply = await postJson('/m/api/e', envelope, timeoutMs);
    } catch (error) {
      // P72-S7-fix3：旧会话的迟到错误不能把已经建立的新会话判死（并发/重连竞态）。
      if (state.session === session && !session.closed) {
        if (FATAL_RECEIVE.has(error?.code)) failSession(error.code);
        handleAuthError(error);
      }
      throw error;
    }
    const opened = openS2c(session, reply.json);
    if (!opened.ok) {
      if (state.session === session && !session.closed && FATAL_RECEIVE.has(opened.code)) failSession(opened.code);
      throw opened;
    }
    const body = opened.payload;
    if (body && body.action === 'error') {
      const error = classifyErrorBody({ ok: false, ...body }, 200);
      error.code = String(body.code || 'MOBILE_INTERNAL');
      error.error = String(body.error || '没做成');
      error.hint = String(body.hint || '');
      error.transport = false;
      if (error.code === 'MOBILE_MAIN_OFF') applyMain({ ...(state.main || {}), running: false, starting: false });
      if (error.code === 'MOBILE_MAIN_STARTING') applyMain({ ...(state.main || {}), starting: true });
      state.lastCode = error.code;
      throw error;
    }
    // 请求能回来说明会话活着；回前台用这条时间判断「要不要探测」。
    state.lastPongAt = Date.now();
    return body;
  });
}

/** 当前会话允许的图片明文上限（服务端下发；默认 20MB、硬顶 24MB）。 */
function imageLimitBytes() {
  const n = Number(state.device?.maxImageBytes);
  if (!Number.isFinite(n) || n <= 0) return UPLOAD_DEFAULT_MAX_BYTES;
  return Math.min(UPLOAD_MAX_BYTES, Math.max(64 * 1024, n));
}

/** 解码图片（createImageBitmap 优先；失败回退 <img>）。调用方负责 release()。 */
async function decodeImageSource(file) {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        release: () => { try { bitmap.close?.(); } catch {} },
      };
    } catch { /* 回退 <img> */ }
  }
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    await new Promise((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject({ code: 'MOBILE_UPLOAD_TYPE', error: '这张图读不出来', hint: '换一张图再试' });
      image.src = url;
    });
    return {
      source: image,
      width: image.naturalWidth || image.width || 0,
      height: image.naturalHeight || image.height || 0,
      release: () => { try { URL.revokeObjectURL(url); } catch {} },
    };
  } catch (error) {
    try { URL.revokeObjectURL(url); } catch {}
    throw error;
  }
}

function canvasToBlob(canvas, mime, quality) {
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject({ code: 'MOBILE_INTERNAL', error: '图片压缩失败', hint: '换一张图或重试一次' });
      }, mime, quality);
    } catch {
      reject({ code: 'MOBILE_INTERNAL', error: '图片压缩失败', hint: '换一张图或重试一次' });
    }
  });
}

/**
 * P57-R12：把超过上限/长边的图逐级降质+缩边，装得下就停。
 * 纯决策在 client-core.planImageCompression；这里只负责 canvas 编码与进度。
 */
async function compressDecodedImage(file, decoded, decision, onProgress) {
  const plan = planImageCompression({
    maxBytes: decision.maxBytes,
    longEdge: decoded.width >= decoded.height ? decoded.width : decoded.height,
    longEdgeLimit: IMAGE_LONG_EDGE_LIMIT,
  });
  const base = Math.max(1, Math.max(decoded.width, decoded.height));
  for (let i = 0; i < plan.steps.length; i += 1) {
    const step = plan.steps[i];
    const ratio = Math.min(1, step.maxEdge / base);
    const width = Math.max(1, Math.round(decoded.width * ratio));
    const height = Math.max(1, Math.round(decoded.height * ratio));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw { code: 'MOBILE_INTERNAL', error: '这台手机不能压缩图片', hint: '到电脑上压到 20MB 以内再发' };
    context.fillStyle = plan.background;
    context.fillRect(0, 0, width, height);
    context.drawImage(decoded.source, 0, 0, width, height);
    const blob = await canvasToBlob(canvas, step.mime, step.quality);
    if (typeof onProgress === 'function') {
      onProgress({ text: `正在压缩（第 ${i + 1} 次，${width}×${height}）…`, bytes: blob.size, step: i + 1 });
    }
    if (blob.size <= plan.maxBytes) {
      const name = String(file.name || 'image').replace(/\.[^./\\]+$/, '') + '.jpg';
      if (typeof File === 'function') return new File([blob], name, { type: step.mime, lastModified: Date.now() });
      return blob;
    }
  }
  throw { code: 'MOBILE_UPLOAD_TOO_LARGE', error: '压缩后还是太大', hint: '换一张小一点的图，或到电脑上压一下' };
}

/**
 * P57-R12：发送前准备图片——默认发原图；只有超过服务端上限或长边 >8192 才压缩。
 * @returns {Promise<Blob|File>}
 */
async function prepareImageForSend(file, onProgress) {
  if (!file) return file;
  const maxBytes = imageLimitBytes();
  const type = String(file.type || '').toLowerCase();
  if (!type.startsWith('image/')) return file;
  if (file.size > 64 * 1024 * 1024) {
    throw {
      code: 'MOBILE_UPLOAD_TOO_LARGE',
      error: `图片太大（${(file.size / 1024 / 1024).toFixed(1)}MB），手机里压不动`,
      hint: '先在外面压到 20MB 以内再发',
    };
  }
  if (typeof onProgress === 'function') onProgress({ text: '正在读取图片…' });
  const decoded = await decodeImageSource(file);
  try {
    const decision = decideImageSend({
      bytes: file.size,
      width: decoded.width,
      height: decoded.height,
      maxBytes,
      longEdgeLimit: IMAGE_LONG_EDGE_LIMIT,
    });
    if (!decision.ok) throw decision;
    if (!decision.needed) {
      if (typeof onProgress === 'function') onProgress({ text: '' });
      return file;
    }
    return await compressDecodedImage(file, decoded, decision, onProgress);
  } finally {
    if (typeof decoded.release === 'function') decoded.release();
  }
}

async function uploadImage(file) {
  const session = state.session;
  if (!session || session.closed) throw transportError();
  const buffer = new Uint8Array(await file.arrayBuffer());
  const bytes = buffer.length;
  return enqueue(session, async () => {
    const ctr = session.sendCtr + 1;
    const ts = Date.now();
    session.sendCtr = ctr;
    const mime = String(file.type || '').toLowerCase();
    const imageId = b64uEncode(randomBytes(16));
    const aad = utf8(uploadAad({ v: VERSION, sid: session.sid, ctr, ts, mime, bytes }));
    const body = aeadEncrypt(session.keys.c2sKey, envelopeNonce('c2s', ctr), aad, buffer);
    let reply;
    try {
      reply = await postRaw('/m/api/upload', {
        'content-type': 'application/octet-stream',
        'x-genzai-sid': session.sid,
        'x-genzai-ctr': String(ctr),
        'x-genzai-ts': String(ts),
        'x-genzai-mime': mime,
        'x-genzai-image-id': imageId,
        'x-genzai-bytes': String(bytes),
      }, body);
    } catch (error) {
      if (state.session === session && !session.closed) {
        if (FATAL_RECEIVE.has(error?.code)) failSession(error.code);
        handleAuthError(error);
      }
      throw error;
    }
    const opened = openS2c(session, reply.json);
    if (!opened.ok) {
      if (state.session === session && !session.closed && FATAL_RECEIVE.has(opened.code)) failSession(opened.code);
      throw opened;
    }
    const image = opened.payload?.image;
    if (!image?.id) {
      const error = { ok: false, code: 'MOBILE_UPLOAD_MAGIC', error: '电脑没存下这张图', hint: '换一张图再试', transport: false };
      throw error;
    }
    return image;
  });
}

/**
 * P65-R8：上传一个文件（加密信封 + `?kind=file`）。服务端只回 `{id,mime,bytes}` 元数据；
 * 文件名只在手机侧展示/发 `file.name` 时出现，不参与上传路径。失败可直接用同一 clientId 重试。
 * @param {File} doc
 * @param {Function} [onProgress]
 * @returns {Promise<{uploadId:string, name:string, mime:string, bytes:number}>}
 */
async function uploadFile(doc, onProgress) {
  const session = state.session;
  if (!session || session.closed) throw transportError();
  const size = Math.round(Number(doc.size) || 0);
  if (!size) throw { code: 'MOBILE_UPLOAD_TOO_LARGE', error: '这个文件是空的', hint: '换一个文件再试' };
  // 服务端硬顶 20MB；手机侧先拦一次，省得传完才失败（不把大文件读进内存）。
  if (size > 20 * 1024 * 1024) {
    throw { code: 'MOBILE_UPLOAD_TOO_LARGE', error: `文件太大（${(size / 1024 / 1024).toFixed(1)}MB，最多 20MB）`, hint: '换一个小一点的文件' };
  }
  if (typeof onProgress === 'function') onProgress({ text: `正在读取文件（${(size / 1024 / 1024).toFixed(1)}MB）…`, bytes: size });
  const buffer = new Uint8Array(await doc.arrayBuffer());
  const bytes = buffer.length;
  return enqueue(session, async () => {
    const ctr = session.sendCtr + 1;
    const ts = Date.now();
    session.sendCtr = ctr;
    const mime = String(doc.type || 'application/octet-stream').toLowerCase() || 'application/octet-stream';
    const extMatch = /\.([A-Za-z0-9]{1,8})$/.exec(String(doc.name || ''));
    const fileExt = extMatch ? extMatch[1].toLowerCase() : '';
    const uploadId = b64uEncode(randomBytes(16));
    const aad = utf8(uploadAad({ v: VERSION, sid: session.sid, ctr, ts, mime, bytes }));
    const body = aeadEncrypt(session.keys.c2sKey, envelopeNonce('c2s', ctr), aad, buffer);
    if (typeof onProgress === 'function') onProgress({ text: `正在上传文件（${(bytes / 1024 / 1024).toFixed(1)}MB，请不要关页面）…`, bytes });
    let reply;
    try {
      reply = await postRaw('/m/api/upload?kind=file', {
        'content-type': 'application/octet-stream',
        'x-genzai-sid': session.sid,
        'x-genzai-ctr': String(ctr),
        'x-genzai-ts': String(ts),
        'x-genzai-mime': mime,
        'x-genzai-image-id': uploadId,
        'x-genzai-bytes': String(bytes),
        ...(fileExt ? { 'x-genzai-file-ext': fileExt } : {}),
      }, body);
    } catch (error) {
      if (state.session === session && !session.closed) {
        if (FATAL_RECEIVE.has(error?.code)) failSession(error.code);
        handleAuthError(error);
      }
      throw error;
    }
    const opened = openS2c(session, reply.json);
    if (!opened.ok) {
      if (state.session === session && !session.closed && FATAL_RECEIVE.has(opened.code)) failSession(opened.code);
      throw opened;
    }
    const uploaded = opened.payload?.file;
    if (!uploaded?.id) {
      throw { ok: false, code: 'MOBILE_UPLOAD_MAGIC', error: '电脑没存下这个文件', hint: '换一个文件再试', transport: false };
    }
    if (typeof onProgress === 'function') onProgress({ text: '' });
    return { uploadId: String(uploaded.id), name: String(doc.name || '文件').slice(0, 120), mime: String(uploaded.mime || mime), bytes: Number(uploaded.bytes) || bytes };
  });
}

async function sendMessage({ text, file, doc, clientId, onProgress }) {
  try {
    let imageId = '';
    let preparedImage = null;
    let uploadedFile = null;
    if (file) {
      preparedImage = await prepareImageForSend(file, onProgress);
      if (typeof onProgress === 'function') onProgress({ text: '正在发送图片…' });
      const image = await uploadImage(preparedImage);
      imageId = String(image.id);
    }
    // P65-R8：文件走 /m/api/upload?kind=file（白名单 + 魔数 + 20MB）；手机只拿元数据，不拿路径。
    if (doc) {
      uploadedFile = await uploadFile(doc, onProgress);
    }
    const payload = { action: 'send', text, clientId };
    const characterId = String(state.activeCharacterId || '');
    if (characterId) payload.characterId = characterId;
    if (imageId) payload.imageId = imageId;
    if (uploadedFile) payload.file = uploadedFile;
    const result = await request(payload);
    if (!result || result.action !== 'result' || result.ok !== true) {
      const error = classifyErrorBody(result, 200);
      error.transport = false;
      throw error;
    }
    if (result.pacing) applyPacing(result.pacing);
    // P59-R6：自己发的图也缓存一张加密缩略图（原图不落盘）。
    if (preparedImage && result.message?.id && characterId) {
      void preparedImage.arrayBuffer().then((buffer) => cacheImageThumbnail({
        characterId,
        messageId: result.message.id,
        bytes: new Uint8Array(buffer),
        mime: String(preparedImage.type || file.type || 'image/jpeg'),
      })).catch(() => {});
    }
    if (result.message?.id && characterId) {
      rememberLastMessage(characterId, result.message);
      // P63-R1：自己发的记录不在这里推进 sync 游标——游标只由 sync 真正交付的记录推进，
      // 否则先到的 SSE 记录会把中间漏掉那条盖过去；下一轮 sync 会带回它并按 id 去重。
      scheduleCacheMeta();
    }
    renderRooms();
    return result;
  } catch (error) {
    if (error?.code === 'MOBILE_MAIN_OFF') applyMain({ ...(state.main || {}), running: false, starting: false });
    if (error?.code === 'MOBILE_MAIN_STARTING') applyMain({ ...(state.main || {}), starting: true });
    throw error;
  }
}

/** 加密信封请求原始密文 → 解密 → blob URL（聊天图片与作品媒体共用同一把锁）。 */
async function downloadEncrypted(payload, { mimes, maxBytes } = {}) {
  const session = state.session;
  if (!session || session.closed) throw transportError();
  return enqueue(session, async () => {
    const ctr = session.sendCtr + 1;
    const ts = Date.now();
    session.sendCtr = ctr;
    const envelope = sealEnvelope({
      sid: session.sid, dir: 'c2s', ctr, ts, key: session.keys.c2sKey, payload,
    });
    let reply;
    try {
      reply = await postBinary('/m/api/download', { 'content-type': 'application/json' }, JSON.stringify(envelope));
    } catch (error) {
      if (state.session === session && !session.closed) {
        if (FATAL_RECEIVE.has(error?.code)) failSession(error.code);
        handleAuthError(error);
      }
      throw error;
    }
    const pre = session.s2cWindow.check(reply.ctr);
    if (!pre.ok) throw pre;
    const opened = openDownloadBody({
      headers: reply,
      body: reply.buffer,
      sid: session.sid,
      ...(mimes ? { mimes } : {}),
      ...(maxBytes ? { maxBytes } : {}),
      decrypt: (aad, downloadCtr, data) => aeadDecrypt(
        session.keys.s2cKey, envelopeNonce('s2c', downloadCtr), utf8(aad), data,
      ),
    });
    if (!opened.ok) {
      if (state.session === session && !session.closed && FATAL_RECEIVE.has(opened.code)) failSession(opened.code);
      throw opened;
    }
    session.s2cWindow.commit(reply.ctr);
    const blob = new Blob([opened.bytes], { type: opened.mime });
    // P59-R6：同时把原始字节交回调用方，用来生成加密缩略图（原图仍不落盘）。
    return { url: URL.createObjectURL(blob), bytes: opened.bytes, mime: opened.mime };
  });
}

/**
 * P56-R6b：她发来的图片 → 加密下载 → 解密 → Blob URL 显示。
 * 只在用户点「查看图片」时调用；原图只放 blob URL 在内存，IndexedDB 只存加密缩略图。
 */
async function downloadImage(message) {
  const image = message?.image || {};
  const imageId = String(image.id || '');
  if (!message?.id || message.role === 'owner') return;
  if (chat?.hasImageUrl(message.id)) return;
  if (!imageId) { toast('这张图不在了，让电脑端重发一次', 'error'); return; }
  if (!state.session || state.session.closed) { toast('还没连上电脑，稍等再试', 'error'); return; }
  try {
    const got = await downloadEncrypted({ action: 'download', id: imageId });
    chat?.setImageUrl(message.id, got.url);
    const characterId = String(message.characterId || state.activeCharacterId || '');
    if (characterId) {
      void cacheImageThumbnail({
        characterId, messageId: message.id, bytes: got.bytes, mime: got.mime,
      });
    }
  } catch (error) {
    const hint = error?.hint ? `（${error.hint}）` : '';
    toast(`图片没取回来：${error?.error || '重试一次'}${hint}`, 'error');
  }
}

/** P57-R10：作品媒体按 opaque id 走同一个加密下载；字节不经过任何带 token 的 URL。 */
async function downloadWorksMedia(mediaId) {
  if (!state.session || state.session.closed) throw transportError();
  const got = await downloadEncrypted(
    { action: 'download', worksId: String(mediaId || '') },
    { mimes: WORKS_MIMES, maxBytes: WORKS_MAX_BYTES },
  );
  return got?.url || '';
}

// ── P65-R11：作品列表（含 R12 的分组）+ 存到手机 ──────────────────────────

/** 读作品列表；顺带读分组（旧宿主没有 works.groups 时只标记，不报错）。 */
async function fetchWorksPayload() {
  const payload = await request({ action: 'works.list' });
  if (payload?.action !== 'works') throw { code: 'MOBILE_INTERNAL', error: '电脑没回作品列表' };
  let groups = [];
  worksGroupsUnavailable = false;
  try {
    const listed = await request({ action: 'works.groups', op: 'list' });
    if (Array.isArray(listed?.groups)) groups = listed.groups;
    else if (Array.isArray(listed?.payload?.groups)) groups = listed.payload.groups;
  } catch (error) {
    if (String(error?.code || '') === 'MOBILE_ACTION_UNKNOWN') worksGroupsUnavailable = true;
  }
  worksGroupsCache = groups
    .filter((group) => group && typeof group === 'object' && group.id)
    .map((group) => ({ id: String(group.id), name: String(group.name || '分组') }));
  return { ...payload, groups: worksGroupsCache };
}

/** Uint8Array → base64（分块拼接，避免超大数组爆参数栈）。 */
function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

/** 安卓壳桥返回值是 JSON 字符串；坏字符串当失败，不抛给页面。 */
function parseBridgeResult(raw) {
  try {
    const value = JSON.parse(String(raw ?? ''));
    return value && typeof value === 'object' ? value : { ok: false, code: 'BRIDGE_BAD_RESULT' };
  } catch {
    return { ok: false, code: 'BRIDGE_BAD_RESULT' };
  }
}

/**
 * 壳桥保存：saveBegin(name,mime,size) → saveChunk(base64) × N → saveEnd()。
 * 任一步失败都 saveAbort() 并回 `{ok:false}`，调用方回落 `<a download>`。
 */
async function shellSaveFile({ name, mime, bytes }) {
  const bridge = window.GenzaiShell;
  if (!bridge || typeof bridge.saveBegin !== 'function' || typeof bridge.saveChunk !== 'function' || typeof bridge.saveEnd !== 'function') {
    return { ok: false, code: 'NO_BRIDGE' };
  }
  const begin = parseBridgeResult(bridge.saveBegin(String(name), String(mime), Number(bytes.length) || 0));
  if (begin.ok !== true) return { ok: false, code: String(begin.code || 'BEGIN_FAILED'), message: String(begin.message || '') };
  const CHUNK = 48 * 1024;
  try {
    for (let offset = 0; offset < bytes.length; offset += CHUNK) {
      const slice = bytes.subarray(offset, Math.min(bytes.length, offset + CHUNK));
      const result = parseBridgeResult(bridge.saveChunk(bytesToBase64(slice)));
      if (result.ok !== true) {
        try { bridge.saveAbort?.(); } catch {}
        return { ok: false, code: String(result.code || 'CHUNK_FAILED'), message: String(result.message || '') };
      }
    }
    const end = parseBridgeResult(bridge.saveEnd());
    if (end.ok !== true) return { ok: false, code: String(end.code || 'END_FAILED'), message: String(end.message || '') };
    return { ok: true, via: 'shell' };
  } catch (error) {
    try { bridge.saveAbort?.(); } catch {}
    return { ok: false, code: 'BRIDGE_FAILED', message: String(error?.message || '') };
  }
}

/** 浏览器 `<a download>`（blob URL；文件名已清洗）。 */
function anchorDownload({ name, url }) {
  const link = document.createElement('a');
  link.href = url;
  link.download = String(name || 'ta 想给你的作品');
  link.rel = 'noopener';
  try {
    document.body.append(link);
    link.click();
    link.remove();
    return true;
  } catch {
    try { link.remove(); } catch {}
    return false;
  }
}

/**
 * 存一件作品到手机：加密取回 → 壳桥优先 → 失败回落 `<a download>` → 写本机下载记录。
 * @returns {Promise<{ok:boolean, name?:string, via?:string, error?:string}>}
 */
async function downloadWorksFile(item) {
  if (!state.session || state.session.closed) return { ok: false, error: '还没连上电脑' };
  const mediaId = String(item?.mediaId || '');
  if (!mediaId) return { ok: false, error: '这条没有可下载的文件' };
  let got;
  try {
    got = await downloadEncrypted(
      { action: 'download', worksId: mediaId },
      { mimes: WORKS_MIMES, maxBytes: WORKS_MAX_BYTES },
    );
  } catch (error) {
    return { ok: false, error: String(error?.error || error?.hint || '没取回来') };
  }
  const bytes = got?.bytes || new Uint8Array(0);
  const name = downloadFileName({ title: item?.title, type: item?.type, mime: got?.mime });
  const hasBridge = Boolean(window.GenzaiShell && typeof window.GenzaiShell.saveBegin === 'function');
  const plan = downloadPlan({ bridge: hasBridge, hasUrl: Boolean(got?.url), bytes: bytes.length });
  if (plan === 'none') {
    try { URL.revokeObjectURL(got?.url || ''); } catch {}
    return { ok: false, error: '文件是空的' };
  }
  let via = 'browser';
  if (plan === 'shell') {
    const saved = await shellSaveFile({ name, mime: got?.mime || 'application/octet-stream', bytes });
    if (saved.ok) via = 'shell';
    else {
      anchorDownload({ name, url: got.url });
      if (saved.code !== 'NO_BRIDGE') toast('壳里保存没用上，已改用浏览器下载', 'warn');
    }
  } else {
    anchorDownload({ name, url: got.url });
  }
  setTimeout(() => { try { URL.revokeObjectURL(got?.url || ''); } catch {} }, 60_000);
  state.settings.downloads = addDownloadRecord(state.settings.downloads, {
    id: `${String(item?.id || '')}:${Date.now()}`,
    name,
    type: String(item?.type || ''),
    bytes: bytes.length,
    at: Date.now(),
  });
  persistSettingsSoon();
  renderMe();
  return { ok: true, name, via };
}

/** R12 分组/回收站动作统一出口；旧后端缺动作时给「电脑端还没更新」。 */
async function worksAction(action, payload = {}) {
  try {
    return await request({ action, ...payload });
  } catch (error) {
    if (String(error?.code || '') === 'MOBILE_ACTION_UNKNOWN') {
      const friendly = { code: 'MOBILE_ACTION_UNKNOWN', error: '电脑端还没更新，重启后可用', hint: '退出 DSH 再启动一次手机端网关' };
      throw friendly;
    }
    throw error;
  }
}

async function loadWorksPage({ quiet = false } = {}) {
  if (!worksPage) return;
  try {
    state.worksLoaded = (await worksPage.load({ quiet })) === true;
  } catch {
    state.worksLoaded = false;
  }
}

function handlePayload(payload) {
  if (!payload || typeof payload !== 'object') return;
  const action = String(payload.action || '');
  // P59-R17：群记录实时广播（只发 10 字段白名单；老客户端会忽略）。
  if (action === 'group-record') { handleGroupRecord(payload); return; }
  if (action === 'record') {
    const record = payload.record;
    if (!record?.id) return;
    // P58-R13：只把当前房间角色的记录放进消息流；别的角色只更新列表预览/未读。
    const recordCharacterId = String(record.characterId || state.activeCharacterId || '');
    if (recordCharacterId) record.characterId = recordCharacterId;
    const sameRoom = !recordCharacterId || recordCharacterId === state.activeCharacterId;
    if (sameRoom) {
      chat.addRecord(record);
      state.lastRecordId = String(record.id);
      state.lastSyncAt = Date.now();
    }
    if (shouldMarkUnread({
      activeRoom: Boolean(state.activeRoom),
      recordCharacterId,
      activeCharacterId: state.activeCharacterId,
    })) state.unread += 1;
    if (recordCharacterId) {
      rememberLastMessage(recordCharacterId, record);
      // P63-R1：SSE 实时投递只更新预览/未读，**不推进 sync 游标**——
      // SSE 可能漏一条（断线/重连窗口），游标只由 sync 真正交付的记录推进，漏的那条才补得回来。
    }
    db.saveMessages([record]).catch(() => {});
    scheduleCacheMeta();
    renderMe();
    renderRooms();
    return;
  }
  if (action === 'typing') {
    // P74-S5 R15：宿主/网关的「对方正在输入…」ephemeral 状态（不入库、不耗 token、不代表已发送）。
    // 只对当前房间的角色显示；结束/错误/超时/断线会收到 typing:false 或由连接状态撤掉。
    const typingId = String(payload.characterId || '');
    if (!typingId || typingId === String(state.activeCharacterId || '')) chat.setTyping?.(payload.typing === true);
    return;
  }
  if (action === 'result') { if (payload.pacing) applyPacing(payload.pacing); chat.resolveSend(payload); return; }
  if (action === 'pacing') {
    const phase = String(payload.phase || '');
    if (phase === 'flushed') {
      applyPacing({ buffering: false, count: 0, chars: 0, flushAt: 0 });
      chat.dropBuffered(payload.clientIds);
      schedulePacingSettle();
    } else if (phase === 'failed') {
      applyPacing({ buffering: false, count: 0, chars: 0, flushAt: 0 });
      const changed = chat.markClientFailed(payload.clientIds, payload);
      toast(`${payload.error || '消息没发出去'}${payload.hint ? `（${payload.hint}）` : ''}`, 'error');
      if (changed) state.lastCode = String(payload.code || 'MOBILE_INTERNAL');
    } else {
      applyPacing(payload);
    }
    return;
  }
  if (action === 'sync') {
    // P63-R1：SSE 推来的 sync 回包也算"真正交付"——按 planSync 的规则落库/上屏/前进游标，
    // 不再直接拿 payload.lastMessageId 当游标（那是"最新一条"，不是"本条已交付"）。
    const characterId = String(payload.characterId || state.activeCharacterId || '').trim();
    const plan = planSync({
      characterId,
      since: String(state.cursors[characterId] || ''),
      records: Array.isArray(payload.records) ? payload.records : [],
      lastMessageId: payload.lastMessageId,
      cursors: state.cursors,
    });
    if (plan.records.length) {
      db.saveMessages(plan.records).catch(() => {});
      if (characterId && characterId === String(state.activeCharacterId || '')) {
        for (const record of plan.records) chat.addRecord(record, { renderNow: false });
        chat.render();
        chat.scroll();
      }
      if (characterId) rememberLastMessage(characterId, plan.lastMessage);
    }
    if (characterId && plan.nextCursor) state.cursors[characterId] = plan.nextCursor;
    scheduleCacheMeta();
    renderRooms();
    return;
  }
  if (action === 'status') {
    applyMain(payload.main);
    if (payload.pacing) applyPacing(payload.pacing);
    state.character = payload.character && typeof payload.character === 'object' ? payload.character : state.character;
    // P63-R1：同 refreshStatus——status 只更新名册/最后一句，不写游标。
    const status = applyStatusRows({
      characters: Array.isArray(payload.characters) ? payload.characters : state.characters,
      activeCharacterId: state.activeCharacterId,
      cursors: state.cursors,
    });
    state.characters = status.characters;
    if (!state.activeCharacterId && state.character?.id) state.activeCharacterId = String(state.character.id);
    for (const [id, preview] of Object.entries(status.previews)) rememberLastMessage(id, preview);
    for (const row of state.characters) {
      if (row.hasAvatar === true) void ensureAvatar({ ...row, characterId: String(row.id) });
    }
    if (state.characters.length) { state.rosterCached = true; scheduleCacheMeta(); }
    // P59-R5：资料页开着时，用最新名册行刷新「开机/在线」与对外昵称（头像换版号下次打开再取）。
    if (state.profileOpen && state.profileTarget) {
      const targetId = String(state.profileTarget.characterId || '');
      const row = state.characters.find((item) => String(item.id) === targetId);
      if (row) {
        state.profileTarget = { ...state.profileTarget, ...row, characterId: targetId };
        profilePage?.setTargetEnabled(row.enabled === true);
        const title = $('#profile-top-title');
        if (title) title.textContent = row.displayName || row.name || '资料';
      }
    }
    state.room = payload.room || null;
    state.devices = Array.isArray(payload.devices) ? payload.devices : [];
    const mode = String(payload.connection?.mode || '');
    if (mode === 'home' || mode === 'remote' || mode === 'off') state.connectionMode = mode;
    // P65-R15：电脑的 tailnet 地址（旧宿主没有这个字段 → 空串）。
    state.tailnetUrl = String(payload.connection?.tailnetUrl || '');
    chat.setRoom(state.room);
  chat.setTyping?.(false); // P74-S5 R15：切房间/重载时清掉上一间的「正在输入」（ephemeral，不跨房间串）
    const title = $('#chat-title');
    if (title) title.textContent = state.character?.name || 'ta';
    renderMe();
    renderRooms();
    return;
  }
  // P60-R3：主机看护事件（断了 / 降级 / 从没起来）。老壳收到未知 action 会落到末尾的 default 分支
  // 直接忽略，所以这行对新旧客户端都安全；只提示，不提供任何「启动」入口（探测与自愈解耦）。
  if (action === 'health') {
    const healthTitle = String(payload.title || '电脑那边有链路不通');
    const healthText = String(payload.text || '');
    toast(healthText ? `${healthTitle}：${healthText}` : healthTitle, payload.level === 'restored' ? 'ok' : 'warn');
    return;
  }
  if (action === 'error') {
    state.lastCode = String(payload.code || 'MOBILE_INTERNAL');
    toast(`${payload.error || '没做成'}${payload.hint ? `（${payload.hint}）` : ''}`, 'error');
  }
}

async function handleRevokedNotice(notice) {
  if (state.revoked) return;
  if (!notice || typeof notice !== 'object') { showUnverifiedRevoke(); return; }
  let verified;
  try {
    verified = verifyRevokeNotice({
      notice,
      serverEd25519PublicKey: serverPublicKeyBytes(),
      expectedDeviceId: String(state.device?.deviceId || ''),
    });
  } catch {
    verified = { ok: false };
  }
  if (!verified.ok) { showUnverifiedRevoke(); return; }
  state.revoked = true;
  state.session = null;
  if (state.reconnectTimer) { clearTimeout(state.reconnectTimer); state.reconnectTimer = null; }
  if (state.syncFallback) { clearTimeout(state.syncFallback); state.syncFallback = null; }
  closeStream();
  state.device = null;
  state.room = null;
  state.devices = [];
  state.character = null;
  state.activeRoom = null;
  state.activeGroup = null;
  state.groups = [];
  state.groupLastMessages = {};
  state.groupLastSeen = {};
  state.groupCursors = {};
  state.drawerOpen = false;
  state.viewerOpen = false;
  state.unread = 0;
  state.worksLoaded = false;
  historyReady = false;
  const keepSettings = { ...state.settings };
  try {
    await db.deleteAll();
    await db.saveSettings(keepSettings);
  } catch {}
  chat.reset();
  groupPage?.reset();
  switchPage.reset();
  roomsPage?.render();
  worksPage?.reset();
  miniPlayer?.stop();
  petSync?.reset();
  // P72-S7：被移出/撤销时桌宠子页签（若开着）也立刻停播停表；缓存在下面清掉。
  try { characterPageRef?.pet?.()?.setVisible(false); } catch {}
  try { void petCache?.clear(); } catch {}
  showScreen('revoked');
  state.lastCode = 'MOBILE_DEVICE_REVOKED';
}

function showUnverifiedRevoke() {
  state.lastCode = 'MOBILE_REVOKE_UNVERIFIED';
  setChatConnection('unverified', '收到撤销通知，但签名没验过；数据先保留，稍后再试。', '重新连接', () => connect());
  toast('无法确认撤销，稍后重试', 'error');
}

function handleExpired() {
  state.lastCode = 'MOBILE_SESSION_EXPIRED';
  state.reauthNeeded = true;
  state.session = null;
  closeStream();
  setChatConnection('connecting', '会话过期，正在重新握手…');
  setTimeout(() => { connect(); }, 200);
}

function meView() {
  const devices = Array.isArray(state.room?.members)
    ? state.room.members.filter((member) => member.kind === 'device') : [];
  return {
    device: state.device,
    devices,
    connection: state.connection,
    connectionMode: state.connectionMode,
    onTailnet: state.onTailnet === true,
    tailnetUrl: state.tailnetUrl || '',
    hasSession: Boolean(state.session),
    lastSyncAt: state.lastSyncAt,
    cacheStatus: state.cacheStatus,
    cacheAvailable: state.cacheAvailable,
    settings: state.settings,
    owner: state.owner,
    version: APP_VERSION,
    // P65-R11/R12：本机下载记录 + 作品分组（分组由电脑端存，旧宿主为空）。
    downloads: normalizeDownloads(state.settings?.downloads),
    workGroups: worksGroupsCache,
    workGroupsUnavailable: worksGroupsUnavailable,
  };
}

function renderMe() {
  mePage?.render();
}

// ── 页签/启动 ────────────────────────────────────────────────────────────

function activateTab(tab) {
  const target = String(tab || 'chat');
  if (target === 'switch' || target === 'tools') { openDetail('tools'); return; }
  applyTab(target, { history: true });
}

function bindUi() {
  for (const button of document.querySelectorAll('[data-tab]')) {
    button.addEventListener('click', () => activateTab(button.getAttribute('data-tab') || 'chat'));
  }
  const chatBack = $('#chat-back');
  if (chatBack) chatBack.addEventListener('click', () => closeRoom());
  const profileBack = $('#profile-back');
  if (profileBack) profileBack.addEventListener('click', () => closeProfile());
  const groupBack = $('#group-back');
  if (groupBack) groupBack.addEventListener('click', () => closeGroup());
  // P65-R2：详情页（页面栈第二层）与临时入口。
  const detailBack = $('#detail-back');
  if (detailBack) detailBack.addEventListener('click', () => closeDetail());
  for (const button of document.querySelectorAll('[data-detail]')) {
    button.addEventListener('click', () => openDetail(button.getAttribute('data-detail') || ''));
  }
  const groupSettingsOpen = $('#group-settings-open');
  if (groupSettingsOpen) groupSettingsOpen.addEventListener('click', () => openDetail('group-settings'));
  const profileCharacterOpen = $('#profile-character-open');
  if (profileCharacterOpen) profileCharacterOpen.addEventListener('click', () => openDetail('character'));
  // P65-R14：私聊右上角「角色页」（资料页右上角也指向同一页，返回逐级退）。
  const chatCharacterOpen = $('#chat-character-open');
  if (chatCharacterOpen) chatCharacterOpen.addEventListener('click', () => openDetail('character'));
  // P65-R4：顶栏主人（点头进我的）、扫一扫、创建群聊（R5 接真实动作）。
  const ownerOpen = $('#owner-open');
  if (ownerOpen) ownerOpen.addEventListener('click', openMeTab);
  const scanOpenBtn = $('#scan-open');
  if (scanOpenBtn) scanOpenBtn.addEventListener('click', openScan);
  const groupCreateOpen = $('#group-create-open');
  if (groupCreateOpen) groupCreateOpen.addEventListener('click', openGroupCreate);
  // 两个浮层：关闭按钮 / 点空白都走统一收尾（有历史就退一级）。
  const scanCloseBtn = $('#scan-close');
  if (scanCloseBtn) scanCloseBtn.addEventListener('click', () => closeScan());
  const sortCloseBtn = $('#sort-close');
  if (sortCloseBtn) sortCloseBtn.addEventListener('click', () => closeSort());
  const createCloseBtn = $('#create-group-close');
  if (createCloseBtn) createCloseBtn.addEventListener('click', () => closeGroupCreate());
  const scanBackdrop = $('#scan-backdrop');
  if (scanBackdrop) scanBackdrop.addEventListener('click', () => closeScan());
  const sortBackdrop = $('#sort-backdrop');
  if (sortBackdrop) sortBackdrop.addEventListener('click', () => closeSort());
  const createBackdrop = $('#create-group-backdrop');
  if (createBackdrop) createBackdrop.addEventListener('click', () => closeGroupCreate());
  // P65-R4：我的页头部简版编辑（R6 再收成 QQ 那样）。
  const ownerEdit = $('#me-owner-edit');
  if (ownerEdit) ownerEdit.addEventListener('click', () => setOwnerForm(true));
  const ownerCancel = $('#me-owner-cancel');
  if (ownerCancel) ownerCancel.addEventListener('click', () => setOwnerForm(false));
  const ownerSave = $('#me-owner-save');
  if (ownerSave) ownerSave.addEventListener('click', () => { void saveOwnerForm(); });
  const ownerAvatarInput = $('#me-owner-avatar-input');
  if (ownerAvatarInput) ownerAvatarInput.addEventListener('change', (event) => {
    void pickOwnerAvatar(event?.target?.files?.[0]);
    try { event.target.value = ''; } catch {}
  });
  window.addEventListener('popstate', onPopState);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (state.sortOpen) { closeSort(); return; }
      if (state.scanOpen) { closeScan(); return; }
      if (state.createOpen) { closeGroupCreate(); return; }
      if (state.photoOpen) { closePhoto(); return; }
      if (state.viewerOpen) { worksPage?.closeViewer(); return; }
      if (state.detail) { closeDetail(); return; }
      if (state.activeGroup) { closeGroup(); return; }
      if (state.activeRoom) { closeRoom(); }
      return;
    }
  });
  // 键盘弹起：安卓壳是 adjustResize；这里再用 visualViewport 兜底滚动输入岛，不写内联 style。
  const applyKeyboard = () => {
    const vv = window.visualViewport;
    if (!vv) return;
    const overlap = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
    const open = overlap > 120;
    document.documentElement.setAttribute('data-kb', open ? '1' : '0');
    if (open) {
      const input = $('#composer-input');
      if (input && document.activeElement === input) {
        try { input.scrollIntoView({ block: 'end' }); } catch {}
      }
    }
  };
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', applyKeyboard);
    window.visualViewport.addEventListener('scroll', applyKeyboard);
    applyKeyboard();
  }
  const linkGo = $('#pair-link-go');
  const linkInput = pairLink();
  if (linkGo && linkInput) {
    linkGo.addEventListener('click', () => {
      const value = String(linkInput.value || '').trim();
      if (!value) { toast('先粘贴电脑上的配对链接', 'error'); return; }
      const decoded = decodePairPayload(value);
      if (!decoded.ok) { showPairFailure(decoded); return; }
      beginPairing(decoded);
    });
    linkInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); linkGo.click(); }
    });
  }
  const restart = pairRestartBtn();
  if (restart) restart.addEventListener('click', () => showPairGuide('在电脑上「系统 → 手机端」重新生成一个配对码，然后再扫码。'));
  const retry = pairRetryBtn();
  if (retry) retry.addEventListener('click', () => {
    if (state.pairPayload?.ok) beginPairing(state.pairPayload, { reuseIdentity: true });
    else showPairGuide();
  });
  const revoked = $('#revoked-restart');
  if (revoked) revoked.addEventListener('click', () => { state.revoked = false; showPairGuide('在电脑上「系统 → 手机端」重新生成一个配对码，然后再扫码。'); });
  try {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      if (state.settings?.theme === 'system') applyAppearance();
    });
  } catch {}
  try {
    window.matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', () => {
    });
  } catch {}
  const unpair = $('#me-unpair');
  if (unpair) unpair.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: '退出配对？',
      body: '会删除这台手机上的设备钥匙、电脑公钥和消息缓存。要再用，得在电脑上重新生成配对码。电脑上的设备记录不会自动删，可以在电脑端踢掉。',
      confirmText: '退出配对', danger: true, strong: true,
    });
    if (!ok) return;
    state.session = null;
    closeStream();
    state.device = null;
    state.room = null;
    state.devices = [];
    state.character = null;
    state.activeRoom = null;
    state.activeGroup = null;
    state.groups = [];
    state.groupLastMessages = {};
    state.groupLastSeen = {};
    state.groupCursors = {};
    state.drawerOpen = false;
    state.viewerOpen = false;
    state.unread = 0;
    state.worksLoaded = false;
    state.lastSyncAt = 0;
    state.lastRecordId = '';
    state.revoked = false;
    state.needsPair = true;
    historyReady = false;
    const keepSettings = { ...state.settings };
    try {
      await db.deleteAll();
      await db.saveSettings(keepSettings);
    } catch {}
    chat.reset();
    groupPage?.reset();
    switchPage.reset();
    roomsPage?.render();
    worksPage?.reset();
    miniPlayer?.stop();
    petSync?.reset();
    try { characterPageRef?.pet?.()?.setVisible(false); } catch {}
    try { await petCache?.clear(); } catch {}
    showPairGuide('这台手机已退出配对。在电脑上重新生成配对码后再扫码。');
    toast('已退出配对', 'ok');
  });
  const copy = $('#me-copy');
  if (copy) copy.addEventListener('click', () => { void copyDiagnostics(); });
}

/**
 * P65-R18-fix15：启动看门狗。
 * 以前 boot() 里任何一步没返回（本地库打不开/模块加载卡住/会话握手不返回），页面就永远停在
 * 「正在准备」，用户既看不到原因也没法重试。现在：每阶段更新提示，15 秒没进界面就显示卡在哪一步 + 重试。
 */
const BOOT_TIMEOUT_MS = 15000;
let bootTimer = 0;

function bootStage(text) {
  state.bootStage = String(text || '');
  const node = $('#boot-text');
  if (node) node.textContent = `正在${state.bootStage}…`;
}

function bootFail(error) {
  const detail = String(error?.code || error?.error || error?.message || '启动超时').slice(0, 160);
  // 已经进过 shell 后再出错：启动页被隐藏，用全屏浮层显示，避免只剩黑屏。
  if (state.bootDone) {
    const box = el('div', { className: 'fatal-overlay', text: `出错了：${detail}\n\n点这里重试` });
    box.addEventListener('click', () => { try { location.reload(); } catch {} });
    document.body.append(box);
    return;
  }
  try { clearTimeout(bootTimer); } catch {}
  const screen = $('#screen-boot');
  const card = screen?.querySelector('.boot-card');
  if (!card) return;
  clear(card);
  card.append(el('h1', { text: '没启动起来' }));
  card.append(el('p', { className: 'screen-note', text: `卡在：${state.bootStage || '启动'} · ${detail}` }));
  card.append(el('p', { className: 'screen-note', text: '先彻底关掉 App 再开；还不行就在这里点重试，并把上面这行发我。' }));
  const retry = el('button', { className: 'btn btn-primary', text: '重试', attrs: { type: 'button' } });
  retry.addEventListener('click', () => { try { location.reload(); } catch {} });
  card.append(retry);
}

async function boot() {
  if (state.booted) return;
  state.booted = true;
  bootTimer = setTimeout(() => { bootFail({ code: 'BOOT_TIMEOUT' }); }, BOOT_TIMEOUT_MS);
  try {
    await bootInner();
  } catch (error) {
    bootFail(error);
  } finally {
    clearTimeout(bootTimer);
  }
}

async function bootInner() {
  bindUi();
  chat = createChatPage({
    root: $('#page-chat'),
    onSend: sendMessage,
    onSwitchTab: (tab) => activateTab(tab),
    onOpenTools: () => openDetail('tools'),
    makeClientId,
    getDevice: () => state.device,
    maxImageBytes: state.device?.maxImageBytes,
    onOpenImage: (message) => { void downloadImage(message); },
    onOpenFile: (message) => { void openMessageFile(message); },
    getOwner: () => state.owner || {},
    getCharacter: () => {
      const id = String(state.activeCharacterId || '');
      const row = (Array.isArray(state.characters) ? state.characters : [])
        .find((item) => String(item.id) === id) || state.character || {};
      return { name: String(row.displayName || row.name || state.activeRoom?.name || 'ta'), avatarUrl: avatarUrlFor({ ...row, characterId: id }) };
    },
    onFavorite: (message) => addMessageFavorite(message),
    onDeleteLocal: (message) => { void deleteLocalMessage(message); },
    // P59-R7：离线点发送只给明确提示，不发请求。
    onOfflineSend: () => {
      const error = errorOf('MOBILE_OFFLINE_READONLY');
      state.lastCode = String(error.code || 'MOBILE_OFFLINE_READONLY');
      toast(error.error || '电脑没开，暂时只能看', 'error');
    },
  });
  // P65-R7：截图/调试用只读入口（页面栈内对象；不含密钥、不发请求）。手机端脚本全是本域。
  try { window.__genzaiChat = chat; } catch {}
  // P71-S11：房间里的她（S10 helper 走既有加密 request/downloadEncrypted；缓存独立库；不碰聊天缓存）。
  petSync = createPetSyncClient({
    request: (payload) => request(payload),
    download: (payload, opts) => downloadEncrypted(payload, opts),
  });
  petCache = createPetAssetCache();
  // P65-R15：截图/调试用「在不在 tailnet」显示开关（只切一个布尔，不碰网络/密钥）。
  try { window.__genzaiConnection = { setOnTailnet }; } catch {}
  // P59-R17：群页与私聊共用设备钥匙/头像缓存；发送失败用同一 clientId 重发。
  groupPage = createGroupPage({
    root: $('#page-group'),
    onSend: (payload) => sendGroupMessage(payload),
    makeClientId,
    getAvatar: (characterId) => groupAvatarFor(characterId),
    onOpenImage: (message) => { void openGroupImage(message); },
    onOpenFile: (message) => { void openMessageFile(message, groupPage); },
    onOfflineSend: () => {
      const error = errorOf('MOBILE_OFFLINE_READONLY');
      state.lastCode = String(error.code || 'MOBILE_OFFLINE_READONLY');
      toast(error.message || error.error || '电脑没开，暂时只能看', 'error');
    },
  });
  switchPage = createSwitchPage({
    root: $('#page-switch'),
    requestAction: (payload) => request(payload),
  });
  // P65-R9：截图/调试用只读入口（群页面对象；不含密钥、不发请求）。
  try { window.__genzaiGroup = groupPage; } catch {}
  roomsPage = createRoomsPage({
    root: $('#page-rooms'),
    // P58-mobile-fix1：原来这里把卡片参数丢了（openRoom() 无参），openRoom 只能拿到初始占位
    // `{id:'her'}`，于是 activeCharacterId 被写成 'her'，发消息就回「这个角色不在了」。
    // P59-R17：群卡进群页，私聊卡进私聊（QQ 手感：头像进资料、整行进聊天）。
    onOpen: (room) => (room?.kind === 'group' ? openGroup(room) : openRoom(room)),
    // P65-R18-fix5：点头像直接进「角色页」（看被点的那个角色），不再先绕资料页。
    onOpenProfile: (room) => {
      const id = String(room?.characterId || room?.id || '');
      openDetail('character', { characterId: id, from: 'home' });
    },
    // P65-R4：长按 500ms 进排序浮层（不触发点开）。
    onLongPress: () => openSort(),
    getView: roomsView,
  });
  profilePage = createProfilePage({
    root: $('#page-profile'),
    getConnection: () => state.connection,
    onChange: () => {},
  });
  // P65-R11：全局迷你播放条（整个页面只有一个 audio；切页/切 tab 继续放）。
  miniPlayer = createMiniPlayer({
    root: $('#mini-player'),
    audio: $('#mini-audio'),
    resolveMedia: (mediaId) => downloadWorksMedia(mediaId),
  });
  worksPage = createWorksPage({
    root: $('#page-works'),
    onLoad: () => fetchWorksPayload(),
    onOpenMedia: (mediaId) => downloadWorksMedia(mediaId),
    onDownload: (item) => downloadWorksFile(item),
    miniPlayer,
    getRoster: () => (Array.isArray(state.characters) ? state.characters : [])
      // 作品里的 `character` 是画库写的**角色名**（不是对外昵称）；重名交给 works-view 判未归属。
      .map((row) => String(row?.name || ''))
      .filter(Boolean)
      .concat(state.character?.name ? [String(state.character.name)] : []),
    onOpenGroups: () => openDetail('works-groups'),
    onOpenTrash: () => openDetail('works-trash'),
    onAction: (action, payload) => worksAction(action, payload),
    onHide: async (item) => {
      const result = await worksAction('works.hide', { workId: item.id });
      await loadWorksPage({ quiet: true });
      renderMe();
      return result;
    },
    onViewerChange: (open) => {
      if (open) {
        if (!state.viewerOpen) {
          state.viewerOpen = true;
          pushNav({ viewer: true, room: '', drawer: false });
        }
        setTimeout(() => { try { $('#works-viewer-close')?.focus(); } catch {} }, 0);
      } else if (state.viewerOpen) {
        state.viewerOpen = false;
        if (historyReady && history.state?.viewer) history.back();
      }
    },
  });
  // P65-R11：截图/调试用只读入口（筛选/打开都走页面自己的路径；不含密钥、不发请求）。
  try { window.__genzaiWorks = worksPage; } catch {}
  mePage = createMePage({
    root: $('#page-me'),
    getView: meView,
  });
  detailPage = createDetailPage({
    root: $('#page-detail'),
    getView: detailView,
    getAlbumItems: loadAlbumItems,
    getFilesItems: loadWorksItems,
    onOpenFavorite: (item) => openFavorite(item),
    onRemoveFavorite: (item) => removeLocalFavorite(item),
    onOpenPhoto: (payload) => openPhoto(payload),
    onOpenWorks: () => applyTab('works', { history: true }),
    onSetting: (key, value) => { void updateSetting(key, value); },
    onOpenAppearance: openAppearance,
    onClearCache: () => { void clearMessageCache(); },
    onClearDownloads: () => {
      state.settings.downloads = [];
      persistSettingsSoon();
      renderMe();
      if (state.detail === 'files') detailPage?.render('files');
      toast('已清空下载记录', 'ok');
    },
    onCopyDiagnostics: () => { void copyDiagnostics(); },
    onOpenTools: loadTools,
    // P74-S8 R28：工具抽屉顶部的主人跨会话记忆审批卡（仅配对设备；加密信封 memoryAccess.*）。
    memoryAccess: {
      onAction: (action, body) => request({ action, ...(body && typeof body === 'object' ? body : {}) }),
    },
    // P65-R16：密钥窗口入口（设置/关于都走这一页；页面只说明，不读不传密钥）。
    onOpenSecurityKey: () => openDetail('security-key'),
    // P65-R15：连接方式页（一键检测 = 重发既有 status，只读；不新增动作）。
    connection: {
      getView: detailView,
      onCheck: async () => {
        try { await refreshStatus(); } catch {}
        return detailView();
      },
    },
    // P65-R14：角色页（六维/内心/技巧/三类记忆 + 五个开关；数据只读，开关复用 control）。
    character: {
      getTarget: characterDetailTargetOf,
      onAction: async (action, payload) => {
        const name = String(action || '');
        if (name === 'profile.detail' || name === 'control.status' || name === 'subsystems.apply') {
          return request({ action: name, ...(payload || {}) });
        }
        throw { code: 'MOBILE_ACTION_UNKNOWN', error: '不认识的操作' };
      },
      confirm: confirmDialog,
      // P77-S10：角色页「状态」子页签的生命状态卡（唯一实例由 character.js 懒建/销毁；这里只注入网关与离线判定）。
      life: {
        request: (payload) => request(payload),
        isReady: () => Boolean(state.session),
        toast,
      },
      // P72-S7：角色页「桌宠」子页签（与聊天页无关；旧私聊舞台已撤）。共用同一份 S10 helper + `genzai-mobile-pet` 缓存。
      pet: {
        getConnection: () => state.connection || 'connecting',
        client: petSync,
        cache: petCache,
        fetchEntry: (entry) => petSync.fetchAssetEntry(entry),
        getSettings: () => ({
          size: state.settings.petSize || 'm',
          reduceMotion: state.settings.petReduceMotion === true,
          autoActivity: state.settings.petAutoActivity !== false,
        }),
        onSetting: async (key, value) => {
          if (key === 'size') state.settings.petSize = ['s', 'm', 'l'].includes(value) ? value : 'm';
          if (key === 'reduceMotion') state.settings.petReduceMotion = value === true;
          if (key === 'autoActivity') state.settings.petAutoActivity = value !== false;
          await persistSettings();
        },
        readReducedMotion: () => {
          try {
            if (document.documentElement.getAttribute('data-motion') === '0') return true;
            return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
          } catch { return false; }
        },
        confirm: confirmDialog,
        toast,
      },
      onReady: (page) => {
        characterPageRef = page;
        // P65-R14：截图/调试用只读入口（页面对象；不含密钥，动作仍走加密请求）。
        try { window.__genzaiCharacter = page; } catch {}
      },
    },
    // P65-R10：群设置页（群名/备注/公告=话题/管理/应用/搜索/昵称/解散）。
    // P65-R12：作品分组 / 回收站（只改 works.json 元数据；旧宿主缺动作时提示重启）。
    worksLibrary: {
      getGroups: () => worksGroupsCache,
      getWorks: async () => (await fetchWorksPayload()).items,
      getTrash: () => worksAction('works.trash'),
      onAction: (action, payload) => worksAction(action, payload),
      isUnavailable: () => worksGroupsUnavailable,
      onChanged: async () => {
        await loadWorksPage({ quiet: true });
        renderMe();
      },
    },
    groupSettings: {
      getRoom: () => state.groupSettingsTarget || state.activeGroup,
      getCharacters: () => state.characters,
      getLocal: () => state.settings,
      getMediaCounts: () => {
        const list = groupPage?.messages?.() || [];
        return { image: list.filter((item) => item.image).length, file: list.filter((item) => item.file).length };
      },
      onAction: (action, payload) => request({ action, ...payload }),
      onLocal: (patch) => {
        state.settings = { ...state.settings, ...patch };
        persistSettingsSoon();
      },
      onChanged: (room) => {
        if (!room?.id) return;
        const index = state.groups.findIndex((item) => String(item?.id || '') === String(room.id));
        if (index >= 0) state.groups[index] = { ...state.groups[index], ...room };
        if (String(state.groupSettingsTarget?.id || '') === String(room.id)) {
          state.groupSettingsTarget = { ...state.groupSettingsTarget, ...room };
        }
        if (String(state.activeGroup?.id || '') === String(room.id)) {
          state.activeGroup = { ...state.activeGroup, ...room };
          const title = $('#group-title');
          const subtitle = $('#group-subtitle');
          if (title) title.textContent = String(room.name || '群聊');
          if (subtitle) subtitle.textContent = groupSubtitleOf(state.activeGroup);
          applyGroupTopMark(state.activeGroup);
        }
        renderRooms();
      },
      onOpenChat: () => closeDetail(),
      onRemoved: (roomId) => {
        state.groups = state.groups.filter((item) => String(item?.id || '') !== String(roomId || ''));
        state.groupSettingsTarget = null;
        state.activeGroup = null;
        closeDetail({ history: false });
        setGroupView(false);
        renderRooms();
        void refreshGroups();
      },
    },
  });
  appearancePage = createAppearancePage({
    root: $('#detail-body'),
    getTheme: () => state.settings?.theme || 'system',
    onChange: (next) => {
      state.settings = { ...state.settings, ...next };
      renderMe();
    },
  });
  // P65-R4：排序浮层（上下拖动 + 上移/下移兜底）；顺序只写本机 settings.roomOrder。
  sortSheet = createSortSheet({
    root: $('#sort-overlay'),
    getRooms: () => mixedRoomsOf(roomsView()),
    onSave: (keys) => persistRoomOrder(keys),
  });
  // P65-R5：扫一扫（BarcodeDetector 优先；不支持就粘贴兜底）+ 创建群聊。
  scanPage = createScanPage({
    root: $('#scan-overlay'),
    getPaired: () => Boolean(state.device),
    decodePair: decodePairPayload,
    onPair: (parsed) => { closeScan(); void beginPairing(parsed); },
  });
  groupCreatePage = createGroupCreatePage({
    root: $('#create-group-overlay'),
    getCharacters: () => (Array.isArray(state.characters) ? state.characters : []),
    onCreate: (payload) => createGroup(payload),
  });
  bootStage('读本机设置');
  try {
    const saved = await db.loadSettings();
    state.settings = {
      theme: ['light', 'dark', 'system'].includes(saved.theme) ? saved.theme : 'system',
      font: ['small', 'normal', 'large'].includes(saved.font) ? saved.font : 'normal',
      themePreset: typeof saved.themePreset === 'string' && saved.themePreset ? saved.themePreset : 'default',
      themePack: saved.themePack && typeof saved.themePack === 'object' ? saved.themePack : null,
      themeBackground: typeof saved.themeBackground === 'string' ? saved.themeBackground : '',
      // P65-R4：本机顺序 / 只提示一次的长按提示（旧数据缺失就是空数组 + 还没提示）。
      roomOrder: Array.isArray(saved.roomOrder)
        ? saved.roomOrder.filter((key) => typeof key === 'string' && key.length <= 160).slice(0, 200)
        : [],
      sortHintShown: saved.sortHintShown === true,
      ownerProfile: saved.ownerProfile && typeof saved.ownerProfile === 'object' ? saved.ownerProfile : null,
      // P65-R11：本机下载记录（最多 200；不存 blob URL/路径）。
      downloads: normalizeDownloads(saved.downloads),
    };
  } catch {}
  try { state.owner = await loadOwnerProfile(); } catch { state.owner = emptyOwnerProfile(); }
  state.settings.ownerProfile = state.owner;
  applyAppearance();
  showScreen('boot');
  const fromHash = readPairFromLocation();
  if (fromHash) {
    if (fromHash.ok) { await beginPairing(fromHash); return; }
    showPairGuide('扫码内容不完整；在电脑上重新生成配对码后再扫。');
    showPairFailure(fromHash);
    return;
  }
  bootStage('检查本机配对');
  let device = null;
  try { device = await db.loadDevice(); } catch { device = null; }
  if (device?.deviceId && device?.seed && device?.serverEd25519Pub) {
    state.device = device;
    state.needsPair = false;
    chat.setImageMaxBytes(device.maxImageBytes);
    // P59-R6：先吃本地加密缓存（名册/游标/消息/头像），不等网络。
    // 旧网关还没 /m/shared/cache-crypto.js 时降级：缓存不可用，但页面照常在线使用。
    bootStage('打开本地缓存');
    state.cacheAvailable = await ensureCacheCrypto();
    if (state.cacheAvailable) {
      try { await readCachedRoster(); } catch {}
      try { await readCachedGroups(); } catch {}
      try {
        // v1 明文 → v2 加密（缺钥匙/失败都不删旧库）。
        const migrated = await db.migrateLegacy({ characterId: state.activeCharacterId });
        if (migrated && migrated.ok === false) state.lastCode = String(migrated.code || 'MOBILE_CACHE_MIGRATE');
      } catch {}
      state.lastRecordId = state.activeCharacterId ? String(state.cursors[state.activeCharacterId] || '') : '';
      if (state.activeCharacterId) await loadCachedFor(state.activeCharacterId);
      db.getCacheStatus().then((status) => { state.cacheStatus = status; }).catch(() => {});
    } else {
      state.cacheStatus = {
        ok: false, supported: db.isSupported(), cacheVersion: 1, keyAvailable: false,
        keySalt: 'missing', migration: { ok: false, code: 'MOBILE_CACHE_KEY_MISSING' }, legacyRows: 0,
      };
    }
    try {
      state.lastSyncAt = Number(await db.loadMeta('lastSyncAt')) || 0;
    } catch {}
    // 连上之前先按「连接中/只能看」渲染缓存，别让发送框看起来能用。
    bootStage('进入界面');
    setChatConnection('connecting', '连接中…');
    uiShellEnter();
    bootStage('连接电脑');
    await connect();
    return;
  }
  bootStage('准备配对');
  showPairGuide();
}

window.addEventListener('hashchange', () => {
  const fromHash = readPairFromLocation();
  if (fromHash?.ok) beginPairing(fromHash);
});
/**
 * P68-R1：把 EventSource/session 归一成 resumePlan 认识的 socketState。
 * 半死连接常表现为 readyState=OPEN 但心跳早没了——那由 lastPongAt 的年龄判定，不在这里猜。
 */
function socketStateOf() {
  const es = state.es;
  if (es) {
    const ready = Number(es.readyState);
    if (ready === 1) return 'open';
    if (ready === 0) return 'connecting';
    return 'closed';
  }
  if (state.reauthNeeded) return 'expired';
  if (state.session) return 'connecting';
  return 'closed';
}

/** 本机还能不能自动握手：有设备钥匙、没被移除/撤销、没在重新配对。 */
function resumeAuthed() {
  return Boolean(state.device) && !state.revoked && !state.needsPair && !state.authLost;
}

/**
 * P68-R1：立即重握手（重置退避）。`re-auth` 与 `reconnect-now` 都走这里：
 * 设备钥匙不变，所以不会重新配对；也不会等 30 秒退避定时器。
 */
function forceReconnect(reason = '') {
  if (!state.device || state.revoked || state.needsPair || state.authLost) return false;
  if (state.connecting && Date.now() - (Number(state.connectStartedAt) || 0) < RESUME_FORCE_AFTER_MS) {
    // 刚起的握手还在跑，别打断它（后台里挂住的情况由 connect 看门狗兜底）。
    return false;
  }
  state.lastResumePlan = { action: 'reconnect-now', reason: String(reason || 'resume') };
  state.reconnectAttempt = 0;
  state.reauthNeeded = false;
  state.lastPongAt = 0;
  state.connecting = false;
  if (state.reconnectTimer) { clearTimeout(state.reconnectTimer); state.reconnectTimer = null; }
  if (state.connectWatchdog) { clearTimeout(state.connectWatchdog); state.connectWatchdog = null; }
  closeStream();
  // P72-S7-fix3：旧会话标记 closed，旧队列里还没开始的任务立刻失败（聊天层会保留 pending 并在新会话用同 clientId 续传）。
  if (state.session) { try { state.session.closed = true; } catch {} }
  state.session = null;
  void connect();
  // 放在 connect() 之后：connect 同步会把连接字改成「连接中」，这里再盖回「接一下…」，
  // 等握手成功（afterStreamReady）或失败（scheduleReconnect）会自然换掉。
  if (state.connecting) setChatConnection('connecting', '接一下…', '', null, '接一下…');
  return true;
}

/** 设备被移除/钥匙不可用：回配对页，原因写成主人看得懂的话。 */
function requireRelogin() {
  if (state.revoked || state.needsPair) return;
  state.authLost = true;
  state.needsPair = true;
  state.lastPongAt = 0;
  closeStream();
  state.session = null;
  if (state.reconnectTimer) { clearTimeout(state.reconnectTimer); state.reconnectTimer = null; }
  showPairFailure({
    code: 'MOBILE_DEVICE_UNKNOWN',
    error: '这台手机被移除了',
    hint: '让电脑端重新配对（重新生成配对码，再扫一次）',
  });
}

/**
 * P68-R1：回前台先探测（最便宜的 `status`），证明会话还活着就复用，不再无脑重连。
 * 单飞：visible/pageshow/focus 连发时只跑一条。探测期间顶栏临时写「接一下…」。
 */
function probeSession() {
  if (state.resumeProbe) return state.resumeProbe;
  const session = state.session;
  if (!session || session.closed) { forceReconnect('no-session'); return Promise.resolve(false); }
  // P72-S7-fix3：队列里已有请求在跑/排队（慢上传、同步、发送…）时不做探测：
  // 探测排在它们后面超时并不代表会话死了，反而会误触发重连/打断正在进行的请求。
  if ((Number(session.pending) || 0) > 0) return Promise.resolve(true);
  chat?.setResumeHint('接一下…');
  const run = new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (value, reason = '') => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      state.resumeProbe = null;
      chat?.setResumeHint('');
      // P72-S7-fix3：探测超时/一次临时传输错误都不强制重连（普通前台/慢请求/弱网不再被误断）；
      // 只有鉴权/会话明确失效（handleAuthError → failSession/requireRelogin）或 socket 已死的事件路径才重连。
      if (value !== true && reason) state.lastProbeError = String(reason);
      resolve(value === true);
    };
    timer = setTimeout(() => finish(false, 'probe-timeout'), PROBE_TIMEOUT_MS);
    // 探测的 fetch 也按 PROBE_TIMEOUT_MS 设超时（超时即 abort，释放会话队列，不让后续请求被一条迟到探测堵住）。
    request({ action: 'status' }, { timeoutMs: PROBE_TIMEOUT_MS })
      .then((payload) => {
        if (settled) return;
        if (state.session !== session || session.closed) { finish(false, 'stale-probe'); return; }
        state.lastPongAt = Date.now();
        state.lastProbeError = '';
        if (payload?.action === 'status') {
          applyMain(payload.main);
          if (payload.pacing) applyPacing(payload.pacing);
        }
        if (state.connection !== 'online') setChatConnection('online', '已连接');
        startSyncLoop();
        void syncSince();
        void refreshGroups();
        if (state.activeGroup) void syncGroup(state.activeGroup.id);
        finish(true);
      })
      .catch((error) => {
        if (settled) return;
        // 旧会话的迟到错误不能影响已经换上的新会话。
        if (state.session !== session) { finish(false, 'stale-probe'); return; }
        const code = String(error?.code || '');
        // BE-50（P69-S2）：设备被移除/撤销/会话钥匙失效时，必须走和握手失败相同的鉴权路径
        // （handleAuthError → 配对页/重握手），不能 finish(true) 静默把会话当活的，否则 UI 不跳配对页。
        if (handleAuthError(error)) {
          finish(true);
          return;
        }
        // 指纹/电脑身份不符不在 handleAuthError 里：和 connect 路径同口径进「未验证」横幅，不自动重连。
        if (code === 'MOBILE_FINGERPRINT') {
          state.lastCode = code;
          finish(true);
          setChatConnection('unverified', `电脑身份校验失败，已停止连接。${error.hint || ''}`, '重试', () => connect());
          return;
        }
        if (code === 'MOBILE_CLOCK_SKEW') {
          finish(true);
          setChatConnection('offline', '手机时间和电脑差太多；把手机时间设成自动后再试。', '重试', () => connect());
          return;
        }
        // 其余（超时/网络抖动/MOBILE_INTERNAL/服务端临时错误）：只结束探测、清掉「接一下…」，不断会话。
        finish(false, code || 'probe-failed');
      });
  });
  state.resumeProbe = run;
  return run;
}

/**
 * P63-R1：回前台 / 网络恢复 / 页面恢复时补一次私聊 + 群聊增量（2 秒节流）。
 * SSE 仍是实时主路径，这里只兜底：SSE 漏一条/断一下时不用等到下一条消息或下一次重连。
 * P68-R1：先按 resumePlan 决定「复用 / 探测 / 立即重连 / 重握手 / 回配对」，
 * 不再出现「已经断线却什么都不做、只能退出 App 重进」。
 */
function resumeForegroundSync(options = {}) {
  const origin = String(options.origin || 'foreground');
  if (!state.device || state.revoked || state.pairIdentity) return;
  if (state.connecting) return;
  const now = Date.now();
  const resumedFromBackground = origin === 'visible' || origin === 'pageshow';
  const rawSocketState = socketStateOf();
  const rawPlan = resumePlan({
    now,
    lastPongAt: state.lastPongAt,
    socketState: rawSocketState,
    resumedFromBackground,
    backoffAttempt: state.reconnectAttempt,
    authed: resumeAuthed(),
  });
  // P72-S7-fix3：前台 focus/online 且 socket 仍 OPEN 时，不拿 4s/20s 阈值直接强制重连（心跳本来 25s 一次）；
  // 低于心跳宽限直接复用，超过也只做非破坏性探测。真正的 visible/pageshow 恢复仍沿用 resumePlan。
  const plan = guardResumePlan(rawPlan, {
    origin,
    socketState: rawSocketState,
    lastPongAt: state.lastPongAt,
    now,
    hiddenForMs: Number(options.hiddenForMs) > 0 ? Number(options.hiddenForMs) : (state.hiddenAt ? Math.max(0, now - state.hiddenAt) : 0),
    backoffAttempt: state.reconnectAttempt,
  });
  state.lastResumePlan = plan;
  if (plan.action === 'relogin') { requireRelogin(); return; }
  if (plan.action === 're-auth') { forceReconnect(plan.reason); return; }
  if (plan.action === 'reconnect-now') { forceReconnect(plan.reason); return; }
  if (plan.action === 'probe') { void probeSession(); return; }
  if (state.connection !== 'online') return;
  if (now - (Number(state.lastResumeAt) || 0) < SYNC_RESUME_THROTTLE_MS) return;
  state.lastResumeAt = now;
  startSyncLoop();
  void syncSince();
  void refreshGroups();
  if (state.activeGroup) void syncGroup(state.activeGroup.id);
}

window.addEventListener('online', () => { resumeForegroundSync({ origin: 'online' }); });
window.addEventListener('pageshow', (event) => {
  resumeForegroundSync({ origin: 'pageshow', persisted: event?.persisted === true, hiddenForMs: state.hiddenAt ? Math.max(0, Date.now() - state.hiddenAt) : 0 });
});
window.addEventListener('focus', () => { resumeForegroundSync({ origin: 'focus' }); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') {
    // 记录切走时刻：只用于诊断和「后台多久」；判定仍以心跳年龄为准。
    state.hiddenAt = Date.now();
    // P72-S7：切后台/锁屏 → 角色页桌宠子页签（若开着）立即停播/停本地 tick。
    try { characterPageRef?.pet?.()?.onVisibilityChange?.(); } catch {}
    return;
  }
  const hiddenForMs = state.hiddenAt ? Math.max(0, Date.now() - state.hiddenAt) : 0;
  state.hiddenAt = 0;
    try { characterPageRef?.pet?.()?.onVisibilityChange?.(); } catch {}
    try { characterPageRef?.life?.()?.refresh(); } catch {}
    resumeForegroundSync({ origin: 'visible', hiddenForMs });
});

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => { boot(); });
else boot();

export { boot };
