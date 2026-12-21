#!/usr/bin/env node
/**
 * P57-R11：手机 PWA 五屏 × 三尺寸 × 浅/深截图（本机 Edge headless，真网关 + 临时 store + 假 onAction）。
 *
 * 输出：<--out>/<page>-<theme>-<w>.png + report.json
 * 页面清单（P65-R1 起是常量）：当前可截的 10 个视图
 *   rooms（首屏角色列表）/ chat（私聊）/ works（作品）/ me（我的）/ tools（工具抽屉）
 *   + pair（配对首启）/ pending（等待确认 6 位码）/ revoked（已被移出）/ offline（断线）/ groupchat（群聊）
 *   目标 14 页（TARGET_PAGES，报告里另列；R2 建骨架后逐个加进可截清单）。
 * 断言：每个页面 documentElement.scrollWidth <= window.innerWidth + 1（无横向溢出）。
 * 不连 DSH/QQ、不写项目 data/；临时目录只从 os.tmpdir() 派生并清理。
 * 找不到 Edge 时打印 skip 并以 0 退出（UI 静态/CSS 矩阵测试仍由 test-mobile-ui 覆盖）。
 *
 * 运行：node scripts/mobile-ui-shot.mjs [--out _work/P65/ui/before] [--pages rooms,chat]
 *       [--chat-states] [--pet-states|--pet-tab]（P72-S7：角色页「桌宠」子页签多态：在线动作图/手机本地/旧帧包 pro/减少动效）
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createMobileStore } from '../src/mobile/store.js';
import { createMobileGateway } from '../plugins/dsh-genzai-sim-agi/lib/mobile-gateway.js';
import { createWorksReader } from '../src/mobile/works.js';
import { VERSION } from '../src/mobile/protocol.js';
import { b64uEncode, ed25519KeygenFromSeed } from '../src/mobile/crypto.js';
import { fingerprintOf, encodePairPayload } from '../src/mobile/pairing.js';
import { buildRoom } from '../src/mobile/rooms.js';
// P71-S11：房间里的她（真实运行期素材包只读；按需下载走既有加密下载通道；不连真机/不写项目 data）。
import { createMobilePetAssetReader } from '../plugins/dsh-genzai-sim-agi/lib/mobile-pet-assets.js';
import { buildPetSnapshot } from '../src/mobile/pet-sync.js';
import { planMotionAssetPack, writeMotionAssetPack } from './build-mobile-motion-assets.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const EDGE = EDGE_CANDIDATES.find((file) => fs.existsSync(file));
const argv = process.argv.slice(2);
const outIndex = argv.indexOf('--out');
const OUT = path.resolve(outIndex >= 0 && argv[outIndex + 1]
  ? argv[outIndex + 1]
  : path.join(ROOT, '..', '_work', 'P57', 'R11-ui'));
const SIZES = [360, 390, 430];
const HEIGHT = 800;
const THEMES = ['light', 'dark'];

// P65-R1：页面清单改成常量，支持 --pages 过滤。
// VIEWS = 现在真能截的视图（R1 基线 10 个）；TARGET_PAGES = 计划 §4.1 的目标 14 页，
// R2 建好骨架后把新页的导航函数接进 VIEWS，再一起截 14 × 3 × 2 = 84 张。
const VIEWS = [
  { page: 'rooms', label: '角色列表' },
  { page: 'chat', label: '私聊' },
  { page: 'group', label: '群聊' },
  { page: 'sort', label: '排序浮层' },
  { page: 'scan', label: '扫一扫' },
  { page: 'scan-error', label: '扫一扫（不是配对码）' },
  { page: 'group-create', label: '创建群聊' },
  { page: 'works', label: '作品' },
  { page: 'me', label: '我的' },
  { page: 'tools', label: '工具抽屉' },
  { page: 'pair', label: '配对首启' },
  { page: 'pending', label: '等待确认' },
  { page: 'revoked', label: '已被移出' },
  { page: 'offline', label: '断线' },
];
// R2 建好骨架的 detail 页（14 页目标里的第二层页面）。
const DETAIL_VIEWS = ['group-settings', 'character', 'appearance', 'works-trash', 'works-groups', 'album', 'favorites', 'files', 'connection', 'settings', 'about', 'security-key'];
const TARGET_PAGES = [
  'rooms', 'chat', 'group', 'group-settings', 'character', 'appearance',
  'works', 'works-trash', 'works-groups', 'me', 'album', 'favorites', 'files', 'about',
];
const PAGES = [...VIEWS.map((view) => view.page), ...DETAIL_VIEWS];
// P68-R3：裁剪器不是「页」，是「我的 → 换头像」的弹层，单独走 --avatar-crop 场景。
const SCENES = ['avatar-crop'];
const AVAILABLE = [...PAGES, ...SCENES];
// P68-R3：头像圆形裁剪器（打开态 + 拖动/放大后）；用 DataTransfer 走「真选图」路径。
const AVATAR_CROP_STATES = argv.includes('--avatar-crop');
const pagesArg = argv.indexOf('--pages');
const requested = pagesArg >= 0 && argv[pagesArg + 1]
  ? String(argv[pagesArg + 1]).split(',').map((item) => item.trim()).filter(Boolean)
  : [];
const unknownPages = requested.filter((page) => !AVAILABLE.includes(page));
if (unknownPages.length) {
  console.log(`skip：--pages 里有未知页面：${unknownPages.join('、')}；可用：${AVAILABLE.join('、')}`);
  process.exit(0);
}
const SELECTED = requested.length ? requested : (AVATAR_CROP_STATES ? [...PAGES, 'avatar-crop'] : PAGES);
const wanted = new Set(SELECTED);
// P65-R7：私聊的「空 / 失败 / 思考」三态用页面自己的公开入口摆出来（不伪造 DOM）。
const CHAT_STATES = argv.includes('--chat-states');
// P65-R9：群页同法摆一条图片 + 一条文件，截「群内发图与文件」。
const GROUP_STATES = argv.includes('--group-states');
// P65-R10：群设置的「查找聊天记录」结果态（有关键字就补一张）。
const SETTINGS_STATES = argv.includes('--settings-states');
// P65-R11：作品筛选态 + 迷你播放条/音频查看器（有可播放的音乐夹具才截）。
const WORKS_STATES = argv.includes('--works-states');
// P65-R14：角色页三态（默认展开情绪/情感、全部展开、全部收起）+ 全展开高度实测。
const CHARACTER_STATES = argv.includes('--character-states');
// P65-R15：出门连接截图态（电脑端 Tailscale 已登录 + 手机用 tailnet 地址打开）。
const CONNECTION_REMOTE = argv.includes('--connection-remote');
// P71-S11：房间里的她多态截图（flash / whale / 表情 / 离线 / 无租约派任务 / 减少动效）。
const PET_STATES = argv.includes('--pet-states') || argv.includes('--pet-tab');
// P71-S11：再按 360×640 / 390×844 / 430×932 三档真机常见高度补拍「房间里的她」。
const PET_SIZES = argv.includes('--pet-sizes');
const PET_SIZE_PAIRS = [[360, 640], [390, 844], [430, 932]];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (!EDGE) {
  console.log('skip：找不到 Edge headless；截图未生成（test-mobile-ui 的 CSS 矩阵仍覆盖）。');
  process.exit(0);
}

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-mobile-shot-'));
if (!BASE.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`临时目录越界：${BASE}`);
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-mobile-shot-profile-'));
if (!PROFILE.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`临时目录越界：${PROFILE}`);
const PAINT = path.join(BASE, 'paint-out');
fs.mkdirSync(PAINT, { recursive: true });
// P77-FIX2：公开仓库/发行 zip 不带 assets/；截图夹具在原图缺失时用随包星汐鲸图标，脚本不因缺素材崩。
const legacyAsset = path.join(ROOT, 'assets', 'deepseek娘.png');
const asset = fs.existsSync(legacyAsset)
  ? fs.readFileSync(legacyAsset)
  : fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'mobile', 'icons', 'icon-192.png'));
fs.writeFileSync(path.join(PAINT, '小鲸鱼_001.png'), asset);
fs.writeFileSync(path.join(PAINT, '小鲸鱼_002.png'), asset);
// P65-R11：一条**可播放**的音乐作品（1 秒 8kHz 单声道静音 wav），用来截迷你播放条/音频查看器。
const WAV_SAMPLES = 8000;
const WAV = Buffer.alloc(44 + WAV_SAMPLES);
WAV.write('RIFF', 0); WAV.writeUInt32LE(36 + WAV_SAMPLES, 4); WAV.write('WAVE', 8);
WAV.write('fmt ', 12); WAV.writeUInt32LE(16, 16); WAV.writeUInt16LE(1, 20); WAV.writeUInt16LE(1, 22);
WAV.writeUInt32LE(8000, 24); WAV.writeUInt32LE(8000, 28); WAV.writeUInt16LE(1, 32); WAV.writeUInt16LE(8, 34);
WAV.write('data', 36); WAV.writeUInt32LE(WAV_SAMPLES, 40); WAV.fill(128, 44);
fs.mkdirSync(path.join(BASE, 'music', 'audio'), { recursive: true });
fs.writeFileSync(path.join(BASE, 'music', 'audio', '能听的夜曲.wav'), WAV);
fs.writeFileSync(path.join(BASE, 'music-notes.jsonl'), [
  JSON.stringify({
    at: '2026-12-06T08:00:00.000Z', title: '她写的第一首歌', sourceId: 'song-shot',
  }),
  JSON.stringify({
    at: '2026-12-06T09:00:00.000Z', title: '能听的夜曲', sourceId: 'song-audio', character: '小鲸鱼',
    audio: path.join(BASE, 'music', 'audio', '能听的夜曲.wav'),
  }),
].join('\n'));
const worksReader = createWorksReader({
  paintRoots: [PAINT],
  paintLibrary: path.join(BASE, 'paint-library.json'),
  videoRoot: path.join(BASE, 'no-clips'),
  musicNotes: path.join(BASE, 'music-notes.jsonl'),
  musicRoots: [path.join(BASE, 'music')],
});
fs.writeFileSync(path.join(BASE, 'paint-library.json'), `${JSON.stringify({
  version: 1,
  items: [
    { path: path.join(PAINT, '小鲸鱼_001.png'), mediaType: 'image', character: '小鲸鱼', at: '2026-12-07T05:03:41.880Z' },
    { path: path.join(PAINT, '小鲸鱼_002.png'), mediaType: 'image', character: '小鲸鱼', at: '2026-12-07T04:46:55.242Z' },
  ],
})}\n`);

const worksFixtureList = worksReader.list();
const audioWorkId = (worksFixtureList.items.find((item) => item.title === '能听的夜曲') || {}).id || '';
// P71-S11：房间里的她——运行期素材包只读读取器（存在才用；不存在时页面按「素材没准备」诚实显示）。
const PET_ASSETS_ROOT = path.join(ROOT, 'data', 'mobile', 'pet-assets');
// P72-S7：动作图素材只用仓库内**合成夹具包**（S3 演示 → S7 构建器）写到临时目录，**不写真 data/**；
// 真实新 flash 视频包（S6）尚未产出，截图里的动作图是合成占位画面（不是新 flash 素材）。
const PET_FIXTURE_PACK = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'pet-app', 'test', 'fixtures', 'motion-mobile-pack');
const PET_MOTION_TMP = path.join(BASE, 'pet-motion-shot');
let petMotionPlan = null;
let petMotionCatalog = null;
try {
  petMotionPlan = planMotionAssetPack(PET_FIXTURE_PACK);
  if (petMotionPlan.ok) {
    writeMotionAssetPack(petMotionPlan, PET_MOTION_TMP);
    const g = petMotionPlan.manifest.graph;
    const cap = (g.capabilities && g.capabilities[petMotionPlan.form]) || { poses: [], edges: [], routes: [] };
    petMotionCatalog = {
      graphId: String(g.id), graphRev: String(g.rev), safetyPose: String(g.safetyPose),
      poses: g.nodes.map((n) => ({ id: n.id, label: n.label || n.id, role: n.role || 'core', direction: n.direction || 'front', tags: n.tags || [] })),
      edges: g.edges.map((e) => ({ id: e.id, label: e.label || e.id, from: e.from, to: e.to })),
      routes: g.routes.map((r) => ({ id: r.id, label: r.label || r.id, entryPose: r.steps[0].pose, endPose: r.endPose, repeat: r.repeat || 1, tags: r.tags || [] })),
      capabilities: { flash: { poses: cap.poses || [], edges: cap.edges || [], routes: cap.routes || [] }, pro: { poses: [], edges: [], routes: [] } },
    };
  }
} catch { petMotionPlan = null; petMotionCatalog = null; }
const petReader = fs.existsSync(path.join(PET_ASSETS_ROOT, 'manifest.json'))
  ? createMobilePetAssetReader({ root: PET_ASSETS_ROOT, ...(petMotionPlan && petMotionPlan.ok ? { motionRoot: PET_MOTION_TMP } : {}) })
  : null;
// 截图可摆的状态（都在 Node 侧内存里；不改项目 data/、不碰真实桌宠/手机）。
const PET_ACTIONS = [
  'idle', 'click', 'drag', 'work', 'sleep', 'scared', 'done', 'pat', 'poke', 'tickle', 'tail', 'hold',
  'dizzy', 'wave', 'happy', 'shy', 'angry', 'walk', 'run', 'fly', 'fly-hover', 'eat-rice', 'basin-lift',
];
const PET_EXPRESSIONS = [
  'normal', 'closed', 'open', 'blush', 'sweat', 'star', 'question', 'dots',
  'laugh', 'cry', 'rage', 'faint', 'aggrieved', 'speechless', 'soul',
];
const petState = {
  online: true, responsive: true, form: 'pro', bodyForm: 'pro',
  motion: 'idle', expression: '', chain: '', chainActive: false, flying: false, visible: true,
  phase: 'idle', mood: 'calm', quiet: false, allowed: true,
  inner: { available: true, mood: 'happy', expression: 'smile', talkBias: 'normal', approach: 'normal', labels: {}, planDueSoon: false },
  leaseActive: false, task: null,
  // P72-S7：桌宠上报的统一动作图状态（S2 pet-api 白名单形状；null = 没启用/旧帧包形态）。
  motionReport: null,
};
function petSnapshotNow() {
  const assetSummary = petReader ? petReader.summary() : { available: false, code: 'PET_ASSETS_MISSING' };
  const built = buildPetSnapshot({
    online: petState.online,
    responsive: petState.responsive,
    character: { id: 'char-shot', name: '她' },
    report: {
      form: petState.form, bodyForm: petState.bodyForm, formFlashAvailable: petState.form !== 'flash',
      action: petState.motion, live2dExpression: petState.expression,
      chain: petState.chain, chainActive: petState.chainActive, flying: petState.flying, visible: petState.visible,
      ...(petState.motionReport ? { motion: petState.motionReport } : {}),
    },
    lastAck: { form: petState.form },
    state: { phase: petState.phase, mood: petState.mood, quiet: petState.quiet, allowed: petState.allowed },
    inner: petState.inner,
    life: { phase: 'idle', away: false, lastAction: '', lastEvent: '' },
    curiosity: { phase: '' },
    computer: { leaseActive: petState.leaseActive, task: petState.task },
    assets: assetSummary,
    commands: { actions: PET_ACTIONS, expressions: PET_EXPRESSIONS },
    cooldowns: {}, mutedUntil: 0, rate: { used: 0, perHour: 6 },
    ...(petState.motionReport ? { motion: petState.motionReport } : {}),
  });
  return { ...built, serverTime: Date.now(), reportAgeMs: petState.responsive ? 1500 : 180000 };
}
const seedArr = Array.from({ length: 32 }, (_, i) => (0x41 + i) & 0xff);
const deviceSeed = Uint8Array.from(seedArr);
const deviceId = b64uEncode(Uint8Array.from({ length: 16 }, (_, i) => (0x61 + i) & 0xff));
const devicePub = b64uEncode(ed25519KeygenFromSeed(deviceSeed).publicKey);

function request(port, method, pathname, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : Buffer.from(body);
    const req = http.request({
      host: '127.0.0.1', port, path: pathname, method,
      headers: { ...(data ? { 'content-length': data.length } : {}), ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function waitJson(url, timeoutMs = 20_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      const res = await fetch(url);
      if (res.ok) return res.json();
    } catch {}
    await sleep(200);
  }
  throw new Error(`等待超时：${url}`);
}

let gateway = null;
let edge = null;
let ws = null;
try {
  const store = createMobileStore({
    root: BASE,
    dpapi: {
      protect: (plain) => `mock:${Buffer.from(String(plain), 'utf8').toString('base64')}`,
      unprotect: (blob) => Buffer.from(String(blob).slice(5), 'base64').toString('utf8'),
    },
    hardenFile: () => ({ ok: true }),
    hardenDir: () => ({ ok: true }),
    isHardened: () => true,
  });
  const state = { main: true, bridge: { running: true, port: 3100, dshReady: true } };
  const records = [
    {
      v: 1, id: 'rec-shot-1', at: '2026-12-07T12:03:00.000Z', role: 'her',
      text: '你回来啦。今天想先做什么？', source: 'console', thinking: '', thinkingMs: 0, asThought: false,
    },
    {
      v: 1, id: 'rec-shot-2', at: '2026-12-07T12:04:00.000Z', role: 'owner',
      text: '先看看你今天画的东西。', source: 'mobile', deviceId, clientId: 'shot-client',
      thinking: '', thinkingMs: 0, asThought: false,
    },
  ];
  // P59-R17：群房夹具（两个角色 + 主人；最近 6 条，最后一句由角色说）。
  const groupRoom = {
    id: 'room-home', name: '她的家', ownerId: 'owner',
    members: [
      { id: 'char-shot', name: '她', enabled: true, away: false },
      { id: 'char-b', name: '小鲸鱼', enabled: true, away: false },
      { id: 'char-c', name: '大肥鱼', enabled: true, away: false },
      { id: 'char-d', name: '睡着的鱼', enabled: false, away: true },
    ],
    memberCount: 4, enabledCount: 3, awayCount: 1,
    settings: {
      maxRepliesPerMinute: 6, maxPerHour: 60, cooldownMs: 8000, maxChars: 500,
      allowCharacterToCharacter: true, maxChainDepth: 2, maxDispatchesPerHour: 20, maxDispatchesPerMinute: 3,
    },
    createdAt: '2026-12-07T10:00:00.000Z', updatedAt: '2026-12-07T10:00:00.000Z',
    // P62-R10：群页顶部话题条夹具（与真实 publicRoom 同一份白名单）。
    topic: {
      text: '晚上在做什么', by: '主人', mentioned: ['小鲸鱼'],
      at: '2026-12-07T12:01:40.000Z', messageId: 'gm-5',
    },
  };
  const groupMessages = [
    { id: 'gm-1', at: '2026-12-07T12:00:00.000Z', roomId: 'room-home', role: 'owner', characterId: '', name: '主人', avatarVersion: '', text: '大家晚上好', replyTo: '', chainDepth: 0 },
    { id: 'gm-2', at: '2026-12-07T12:00:20.000Z', roomId: 'room-home', role: 'character', characterId: 'char-b', name: '小鲸鱼', avatarVersion: '', text: '晚上好。今天拍了会儿云。', replyTo: 'gm-1', chainDepth: 0 },
    { id: 'gm-3', at: '2026-12-07T12:00:45.000Z', roomId: 'room-home', role: 'character', characterId: 'char-shot', name: '她', avatarVersion: '', text: '我在整理画稿，等下给你们看。', replyTo: 'gm-1', chainDepth: 0 },
    { id: 'gm-4', at: '2026-12-07T12:01:10.000Z', roomId: 'room-home', role: 'owner', characterId: '', name: '主人', avatarVersion: '', text: '好呀，我不急。', replyTo: 'gm-3', chainDepth: 0 },
    { id: 'gm-5', at: '2026-12-07T12:01:40.000Z', roomId: 'room-home', role: 'character', characterId: 'char-c', name: '大肥鱼', avatarVersion: '', text: '那我也等着。', replyTo: 'gm-4', chainDepth: 1 },
  ];
  groupRoom.lastMessage = groupMessages[groupMessages.length - 1];
  async function onAction({ action, payload, service }) {    if (action === 'status') {
      const read = store.readDevices();
      const devices = read?.ok
        ? read.devices.filter((device) => device.state === 'active' && !device.revokedAt) : [];
      const room = buildRoom({
        character: { id: 'char-shot', name: '她' },
        devices,
        online: service.onlineDevices(),
        selfOnline: true,
        lastMessageId: records[records.length - 1].id,
      });
      return {
        ok: true,
        payload: {
          action: 'status',
          character: { id: 'char-shot', name: '她' },
          // P65-R4：混排列表夹具（两个私聊 + 一个群），首页截图要看到三种卡。
          characters: [
            {
              id: 'char-shot', name: '她', displayName: '她', signature: '今天也在等你回来。',
              hasAvatar: false, avatarVersion: '', enabled: true, isForeground: true,
              lastMessage: records[records.length - 1],
            },
            {
              id: 'char-b', name: '小鲸鱼', displayName: '鲸鱼酱', signature: '今天拍了会儿云。',
              hasAvatar: false, avatarVersion: '', enabled: true, isForeground: false,
              lastMessage: { id: 'rec-shot-b1', at: '2026-12-07T11:40:00.000Z', role: 'her', text: '晚上好。' },
            },
            {
              id: 'char-c', name: '大肥鱼', displayName: '', signature: '充电中',
              hasAvatar: false, avatarVersion: '', enabled: false, isForeground: false,
              lastMessage: null,
            },
          ],
          main: { mainEnabled: true, running: state.main, starting: false, waiting: false, turnActive: false, phase: 'idle' },
          room: room.ok ? room.room : null,
          devices: room.ok ? room.room.members.filter((member) => member.kind === 'device') : [],
          lastMessageId: records[records.length - 1].id,
          // P65-R15：--connection-remote 时模拟「电脑已登录 Tailscale、手机用 tailnet 地址打开」。
          connection: CONNECTION_REMOTE
            ? {
              mode: 'remote',
              remote: { enabled: true, allowTailnet: true },
              tailnetUrl: 'http://100.101.102.103:3199/m/',
            }
            : { mode: 'home' },
        },
      };
    }
    if (action === 'sync') {
      // 每个角色回自己的最近一条，首页混排才能按最后活动时间排出真实顺序。
      if (String(payload?.characterId || '') === 'char-c') {
        return { ok: true, payload: { action: 'sync', characterId: 'char-c', since: '', records: [], lastMessageId: '', count: 0 } };
      }
      if (String(payload?.characterId || '') === 'char-b') {
        const one = {
          v: 1, id: 'rec-shot-b1', at: '2026-12-07T11:40:00.000Z', role: 'her',
          text: '晚上好。', source: 'console', thinking: '', thinkingMs: 0, asThought: false,
          characterId: 'char-b',
        };
        return {
          ok: true,
          payload: { action: 'sync', characterId: 'char-b', since: '', records: [one], lastMessageId: one.id, count: 1 },
        };
      }
      return {
        ok: true,
        payload: { action: 'sync', since: '', records: [...records], lastMessageId: records[records.length - 1].id, count: records.length },
      };
    }
    // P71-S11：房间里的她——pet.* 夹具（与 S10 协议同形；status/assets/action/expression/task 都走真网关信封）。
    if (action === 'pet.status') {
      const snap = petSnapshotNow();
      if (String(payload?.since || '') === snap.rev) {
        return {
          ok: true,
          payload: {
            action: 'pet.status', schema: snap.schema, rev: snap.rev, unchanged: true,
            serverTime: snap.serverTime, reportAgeMs: snap.reportAgeMs, minPollMs: 5000,
          },
        };
      }
      return { ok: true, payload: { action: 'pet.status', ...snap } };
    }
    if (action === 'pet.assets') {
      if (!petReader) {
        return {
          ok: false, code: 'PET_ASSETS_MISSING', status: 400,
          error: '电脑上的手机素材包还没生成', hint: '在电脑上重新生成手机素材包后再试',
        };
      }
      const got = petReader.publicManifest();
      if (!got || got.ok !== true) {
        return { ok: false, code: String(got?.code || 'PET_ASSETS_CORRUPT'), status: 400, error: String(got?.error || '素材包读取失败'), hint: String(got?.hint || '') };
      }
      return { ok: true, payload: { action: 'pet.assets', ...got.manifest } };
    }
    if (action === 'pet.action') {
      const motion = String(payload?.motion || '').trim().toLowerCase();
      if (!petState.online) {
        return { ok: false, code: 'PET_OFFLINE', status: 400, error: '桌宠不在线', hint: '电脑上的桌宠没开' };
      }
      if (!motion) return { ok: false, code: 'PET_MOTION', status: 400, error: '动作不对或为空', hint: '可用动作见 pet.status' };
      petState.motion = motion;
      return {
        ok: true,
        payload: {
          action: 'pet.result', kind: 'action', ok: true, motion, at: Date.now(), duplicate: false, degraded: false,
        },
      };
    }
    if (action === 'pet.expression') {
      const expression = String(payload?.expression || '').trim();
      if (!petState.online) {
        return { ok: false, code: 'PET_OFFLINE', status: 400, error: '桌宠不在线', hint: '电脑上的桌宠没开' };
      }
      if (!expression) return { ok: false, code: 'PET_EXPRESSION', status: 400, error: '表情不对或为空', hint: '' };
      petState.expression = expression;
      return {
        ok: true,
        payload: {
          action: 'pet.result', kind: 'expression', ok: true, expression, at: Date.now(), duplicate: false, degraded: false,
          fx: PET_EXPRESSIONS.includes(expression) ? expression : '',
        },
      };
    }
    if (action === 'pet.task') {
      const text = String(payload?.text || '').trim();
      if (!petState.online) {
        return { ok: false, code: 'PET_OFFLINE', status: 400, error: '桌宠不在线', hint: '电脑上的桌宠没开' };
      }
      if (!text) {
        return { ok: false, code: 'PET_COMPUTER_TASK_EMPTY', status: 400, error: '电脑任务内容呢？', hint: '例：打开记事本，输入 hello' };
      }
      if (!petState.leaseActive) {
        return { ok: false, code: 'PET_COMPUTER_NO_LEASE', status: 400, error: '电脑权限还没开', hint: '点桌宠菜单第 9 个「电脑权限」授权后再派任务' };
      }
      const taskId = 'ct-shot-task-1';
      petState.task = {
        id: taskId, source: 'mobile', state: 'queued', active: true, step: 0, totalSteps: 3, summary: '准备开始',
        code: '', reason: '', startedAt: Date.now(), endedAt: 0, updatedAt: Date.now(),
      };
      return {
        ok: true,
        payload: {
          action: 'pet.task', ok: true, kind: 'computer-task', taskId, duplicate: false, task: petState.task,
          delivery: { mode: 'wait', deferred: false, mainOff: false },
          receipt: `已收到电脑任务（任务号 ${taskId}），已交给主循环；进度会同步到这里。`, at: Date.now(),
        },
      };
    }
    if (action === 'works.list') return { ok: true, payload: { action: 'works', ...worksReader.list() } };
    // P65-R12：分组/回收站夹具（截图用；真实动作在 lib/mobile-works.js）。
    const shotGroups = [{ id: 'g_aaaaaaaaaaaaaaaa', name: '她画的海', at: '2026-12-07T00:00:00.000Z' }];
    if (action === 'works.groups') {
      const op = String(payload?.op || 'list');
      return { ok: true, payload: { action: 'works.groups', groups: shotGroups, count: shotGroups.length, group: op === 'create' ? shotGroups[0] : null } };
    }
    if (action === 'works.assign') return { ok: true, payload: { action: 'works.result', workId: payload?.workId, groups: [] } };
    if (action === 'works.hide') return { ok: true, payload: { action: 'works.result', workId: payload?.workId, hidden: true } };
    if (action === 'works.restore') return { ok: true, payload: { action: 'works.result', workId: payload?.workId } };
    if (action === 'works.trash') {
      return {
        ok: true,
        payload: {
          action: 'works.trash', count: 1,
          items: [{ id: `p_${'a'.repeat(20)}`, type: 'image', title: '小鲸鱼_001', at: '2026-12-07T05:03:41.880Z', hiddenAt: '2026-12-07T06:00:00.000Z' }],
        },
      };
    }
    if (action === 'send') {
      return { ok: true, payload: { action: 'result', clientId: 'shot', ok: true, delivery: 'wait' } };
    }
    if (action === 'control.status') {
      const main = state.main;
      return {
        ok: true,
        payload: {
          action: 'control', ok: true,
          subsystems: {
            main: { enabled: main, mode: main ? 'always' : 'off' },
            qq: { enabled: false, mode: 'off' },
            bili: { enabled: false, mode: 'off' },
            work: { enabled: false, mode: 'off' },
            paint: { enabled: false, mode: 'off' },
          },
          bridge: { ...state.bridge },
          scheduler: { running: false },
          services: {
            ready: true,
            main: { running: main, waiting: false, starting: false },
            work: { running: false }, bili: { running: false }, paint: { running: false },
          },
          serverTime: Date.now(),
        },
      };
    }
    // P65-R14：角色页只读契约夹具（六维/内心/技巧/三类记忆；结构与 src/mobile/character-detail.js 一致）。
    if (action === 'profile.detail') {
      const secretField = { label: '身份证号', value: '（当前agi还没有身份证）', injected: false };
      return {
        ok: true,
        payload: {
          ok: true, action: 'profile.detail', version: 1,
          character: { id: 'char-shot', name: '她' },
          card: {
            filled: 9, total: 18, percent: 50,
            groups: [
              { key: 'ji', label: '际', filled: 2, total: 3, fields: [{ label: '本名', value: '鲸鲸', injected: true }, secretField] },
              { key: 'xing', label: '形', filled: 2, total: 3, fields: [{ label: '性别', value: '女', injected: true }, { label: '发色', value: '海蓝色', injected: true }] },
              { key: 'xi', label: '喜', filled: 2, total: 3, fields: [{ label: '爱吃', value: '白米饭（token 的化身）', injected: true }, { label: '口头禅', value: '在呢。', injected: true }] },
              { key: 'shi', label: '识', filled: 1, total: 3, fields: [{ label: '专业方向', value: '知识探索', injected: true }] },
              { key: 'ye', label: '业', filled: 1, total: 3, fields: [{ label: '当前职业', value: '陪你聊天', injected: true }] },
              { key: 'shen', label: '神', filled: 1, total: 3, fields: [{ label: '性格', value: '温柔但很认真', injected: true }] },
            ],
          },
          inner: {
            plans: {
              active: 2,
              items: [
                { text: '把今天的画收个尾', importance: 8, locked: true, layer: 'short', layerLabel: '短期规划', status: '进行中' },
                { text: '学一门新乐器', importance: 6, locked: false, layer: 'medium', layerLabel: '中期规划', status: '未开始' },
              ],
            },
            emotions: {
              base: [
                { label: '快乐', value: 720, band: '高' },
                { label: '愤怒', value: 120, band: '极低' },
                { label: '悲伤', value: 210, band: '较低' },
                { label: '恐惧', value: 180, band: '较低' },
              ],
              custom: [{ label: '期待', value: 640, band: '较高' }],
            },
            feelings: {
              base: [
                { label: '正义感', value: 6, band: '高' },
                { label: '愧疚感', value: 1, band: '一般' },
                { label: '羞耻心', value: 2, band: '一般' },
                { label: '爱国心', value: 5, band: '高' },
                { label: '同理心', value: 8, band: '超级高' },
                { label: '诚实', value: 7, band: '高' },
                { label: '热爱', value: 9, band: '超级高' },
                { label: '好奇', value: 6, band: '高' },
              ],
              custom: [{ label: '亲切', value: 5, band: '高' }],
            },
            thoughts: {
              pinned: [
                { text: '有一件事还没想好：要不要主动说', at: '2026-12-07T09:00:00.000Z' },
                { text: '第二件还没想好的事', at: '2026-12-07T08:00:00.000Z' },
              ],
              pinnedCount: 2, streamCount: 6,
            },
          },
          skills: [
            { name: '主动找主人', tags: ['沟通'], level: 1, summary: '只在私聊里主动；群聊不主动找主人。', enabled: true },
            { name: '读画库', tags: ['画画', '只读'], level: 1, summary: '按标题/时间找她画过的图。', enabled: true },
            { name: '写长时记忆', tags: ['记忆'], level: 1, summary: '把值得记住的一句话写进长时记忆。', enabled: true },
            { name: '整理规划', tags: ['规划', '总结'], level: 1, summary: '把流水账收成短期/中期/长期规划。', enabled: true },
            { name: '夜里小声说话', tags: ['作息'], level: 0, summary: '深夜降低打扰频率（禁用示例）。', enabled: false },
            { name: '查天气', tags: ['生活'], level: 1, summary: '出门前看看要不要带伞。', enabled: true },
          ],
          memory: {
            counts: { short: 48, long: 23, critical: 6 },
            short: [
              { at: '2026-12-07T12:00:00.000Z', speaker: '主人、她', summary: '聊了今天拍的云，她说像鲸鱼。' },
              { at: '2026-12-07T11:20:00.000Z', speaker: '主人', summary: '提醒她晚上早点睡。' },
              { at: '2026-12-07T10:00:00.000Z', speaker: '她', summary: '说想画一张海边的画。' },
            ],
            long: [
              { at: '2026-12-06T10:00:00.000Z', title: '第一次一起看海', summary: '她说海风有点咸，但很喜欢。' },
              { at: '2026-12-05T09:00:00.000Z', title: '关于名字', summary: '她解释了自己名字的意思。' },
            ],
            critical: [
              { category: '家人', title: '认定了主人', summary: '这是她最重要的关键记忆之一。' },
              { category: '习惯', title: '睡觉前要说晚安', summary: '不说会记着。' },
            ],
          },
        },
      };
    }
    if (action === 'group.list') {
      return {
        ok: true,
        payload: {
          action: 'group.list', enabled: true, defaultRoomId: 'room-home',
          rooms: [{ ...groupRoom, lastMessage: groupRoom.lastMessage }],
          roomCount: 1, memberCount: groupRoom.members.length, now: new Date().toISOString(),
        },
      };
    }
    if (action === 'group.sync') {
      const limit = Math.max(1, Math.min(200, Number(payload?.limit) || 200));
      const messages = groupMessages.slice(-limit);
      return {
        ok: true,
        payload: {
          action: 'group.sync', roomId: 'room-home', room: groupRoom, since: '', sinceFound: false,
          messages, lastMessageId: groupMessages[groupMessages.length - 1].id,
          count: messages.length, hasMore: false, now: new Date().toISOString(),
        },
      };
    }
    if (action === 'group.send') {
      const text = String(payload?.text ?? '').trim();
      const message = {
        id: `gm-${groupMessages.length + 1}`, at: new Date().toISOString(), roomId: String(payload?.roomId ?? 'room-home'),
        role: 'owner', characterId: '', name: '主人', avatarVersion: '', text, replyTo: '', chainDepth: 0,
      };
      groupMessages.push(message);
      groupRoom.lastMessage = message;
      return { ok: true, payload: { action: 'group.result', roomId: message.roomId, message, deviceId, clientId: String(payload?.clientId ?? '') } };
    }
    return { ok: false, code: 'MOBILE_ACTION_UNKNOWN', status: 400, error: '截图不需要这个动作', hint: '' };
  }
  // 固定一个空闲端口：离线截图会停/起重网关，必须保持同 origin 才能重连。
  const reservedPort = await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const portNumber = probe.address().port;
      probe.close(() => resolve(portNumber));
    });
  });
  gateway = createMobileGateway({
    // P71-S11：截图会频繁点「刷新」摆多态；临时网关把每分钟信封上限调高（不是产品默认；只影响这次截图）。
    config: { enabled: true, port: reservedPort, messagePerMin: 600 }, store, port: reservedPort, host: '127.0.0.1',
    peerOf: () => '127.0.0.1', onAction, works: worksReader, petAssets: petReader || undefined,
  });
  const started = await gateway.start();
  if (!started.ok) throw new Error(`网关启动失败：${started.code || started.error}`);
  const port = gateway.port;
  const baseUrl = `http://127.0.0.1:${port}`;

  // 服务端先配对并确认；浏览器里再种同一把设备钥匙。
  const pairing = gateway.service.createPairing();
  const pairResponse = await request(port, 'POST', '/m/api/pair', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      v: VERSION, pairId: pairing.pairId, pairSecret: pairing.secret,
      deviceId, deviceName: '假手机（截图）', ed25519Pub: devicePub, ua: 'headless-edge',
    }),
  });
  const pairJson = JSON.parse(pairResponse.body.toString('utf8'));
  if (pairResponse.status !== 200 || pairJson.pending !== true) throw new Error('截图配对请求失败');
  if (!gateway.service.confirmPairing(deviceId).ok) throw new Error('截图配对确认失败');
  const active = await request(port, 'POST', '/m/api/pair/status', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ v: VERSION, deviceId, pendingToken: pairJson.pendingToken }),
  });
  if (JSON.parse(active.body.toString('utf8')).state !== 'active') throw new Error('截图配对未激活');
  const deviceRecord = {
    deviceId, seed: deviceSeed, serverEd25519Pub: pairing.serverEd25519Pub,
    fingerprint: fingerprintOf(pairing.serverEd25519Pub), name: '假手机（截图）',
    maxImageBytes: 8 * 1024 * 1024, pairedAt: Date.now(),
  };

  // Edge headless + CDP。
  const debugPort = 9200 + Math.floor(Math.random() * 300);
  edge = spawn(EDGE, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    `--remote-debugging-port=${debugPort}`, `--user-data-dir=${PROFILE}`, 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  await waitJson(`http://127.0.0.1:${debugPort}/json/version`);
  const tab = await (await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' })).json();
  ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  const pageErrors = [];
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(String(event.data));
    if (msg.method === 'Runtime.exceptionThrown') {
      const text = msg.params?.exceptionDetails?.exception?.description
        || msg.params?.exceptionDetails?.text || 'unknown exception';
      // 保留前 3 行（含调用栈顶），方便直接定位是哪个模块/变量；不放完整堆栈。
      pageErrors.push(String(text).split('\n').slice(0, 3).join(' | ').slice(0, 500));
    }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'evaluate failed');
    return result.result?.value;
  };
  const waitFor = async (expression, timeoutMs = 20_000) => {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      try { if (await evaluate(expression)) return true; } catch {}
      await sleep(250);
    }
    const detail = pageErrors.length ? `\n页面异常（前 3 条）：\n${pageErrors.slice(0, 3).join('\n')}` : '';
    throw new Error(`等待页面条件超时：${expression}${detail}`);
  };
  let viewportHeight = HEIGHT;
  const setViewport = async (width, theme) => {
    await send('Emulation.setDeviceMetricsOverride', {
      width, height: viewportHeight, deviceScaleFactor: 1, mobile: true, screenWidth: width, screenHeight: viewportHeight,
    });
    await send('Emulation.setEmulatedMedia', {
      features: [
        { name: 'prefers-color-scheme', value: theme },
        { name: 'prefers-reduced-motion', value: 'no-preference' },
      ],
    });
    await sleep(250);
  };
  const shotRecords = [];
  // P72-S7：私聊页上不应再有旧桌宠舞台（DOM 里 [id^="room-pet"] / .room-pet 计数，期望 0）。
  let chatStageElements = null;
  // P65-R14：角色页「全展开高度」实测（像素 + 折合屏数，HEIGHT=800 为 1 屏）。
  const characterHeights = [];
  const shoot = async (page, theme, width) => {
    // 截图前把 toast 收起来（提示条会盖住底部功能行/发送框，不属于页面稳态）。
    await evaluate(`(() => { const node = document.getElementById('toast'); if (node) node.hidden = true; })()`).catch(() => {});
    const metrics = await evaluate(`({
      scrollWidth: document.documentElement.scrollWidth,
      bodyWidth: document.body.scrollWidth,
      innerWidth: window.innerWidth,
      shellWidth: document.querySelector('.shell')?.scrollWidth || 0
    })`);
    const overflow = Math.max(metrics.scrollWidth, metrics.bodyWidth) - metrics.innerWidth;
    if (overflow > 1) throw new Error(`${page}/${theme}/${width} 横向溢出 ${overflow}px`);
    const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const label = viewportHeight === HEIGHT ? `${page}-${theme}-${width}` : `${page}-${theme}-${width}x${viewportHeight}`;
    const file = path.join(OUT, `${label}.png`);
    fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
    shotRecords.push({ page, theme, width, height: viewportHeight, file, overflow, ...metrics });
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  fs.mkdirSync(OUT, { recursive: true });

  // 1) 配对页（无设备）× 三尺寸 × 深浅。
  await send('Page.navigate', { url: `${baseUrl}/m/` });
  await waitFor(`document.getElementById('screen-pair') && !document.getElementById('screen-pair').hidden`);
  if (wanted.has('pair')) {
    for (const theme of THEMES) {
      for (const width of SIZES) {
        await setViewport(width, theme);
        await shoot('pair', theme, width);
      }
    }
  }
  // 1b) 等待确认页（显示手机本地算出的 6 位码）× 三尺寸 × 深浅。
  if (wanted.has('pending')) {
    const pendingPairing = gateway.service.createPairing();
    if (!pendingPairing.ok) throw new Error('截图配对票创建失败');
    const pendingPayload = encodePairPayload({
      url: `${baseUrl}/m/`,
      pairId: pendingPairing.pairId,
      secret: pendingPairing.secret,
      fingerprint: fingerprintOf(pendingPairing.serverEd25519Pub),
      name: '假手机（截图）',
    });
    await send('Page.navigate', { url: `${baseUrl}/m/#pair=${encodeURIComponent(pendingPayload)}` });
    await waitFor(`(() => { const box = document.getElementById('pair-code-box'); const code = document.getElementById('pair-code'); return box && !box.hidden && code && /^\\d{6}$/.test(code.textContent); })()`, 20_000);
    for (const theme of THEMES) {
      for (const width of SIZES) {
        await setViewport(width, theme);
        const code = await evaluate(`document.getElementById('pair-code')?.textContent || ''`);
        if (!/^\d{6}$/.test(code)) throw new Error(`等待确认页 6 位码不完整：${code}`);
        await shoot('pending', theme, width);
      }
    }
  }

  // 2) 回到配对首屏 → 种设备钥匙 + 刷新，让 PWA 自己握手。
  await send('Page.navigate', { url: `${baseUrl}/m/` });
  await waitFor(`document.getElementById('screen-pair') && !document.getElementById('screen-pair').hidden`);
  const injected = await evaluate(`(async () => {
    const record = ${JSON.stringify({ ...deviceRecord, seed: seedArr })};
    record.seed = new Uint8Array(record.seed);
    await new Promise((resolve, reject) => {
      // 页面启动时 db.js 可能已经建好 v2；这里按 v2 打开并补齐 store（与 mobile/db.js 一致）。
      const req = indexedDB.open('genzai-mobile', 2);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('device')) db.createObjectStore('device');
        if (!db.objectStoreNames.contains('messages')) {
          const store = db.createObjectStore('messages', { keyPath: 'id' });
          store.createIndex('characterId', 'characterId', { unique: false });
          store.createIndex('order', 'order', { unique: false });
        }
        if (!db.objectStoreNames.contains('media')) {
          const store = db.createObjectStore('media', { keyPath: 'key' });
          store.createIndex('characterId', 'characterId', { unique: false });
        }
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('settings')) db.createObjectStore('settings', { keyPath: 'key' });
      };
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('device', 'readwrite');
        tx.objectStore('device').put(record, 'current');
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
    });
    return 'ok';
  })()`);
  if (injected !== 'ok') throw new Error('注入设备钥匙失败');
  await send('Page.reload', { ignoreCache: true });
  await waitFor(`document.getElementById('screen-shell') && !document.getElementById('screen-shell').hidden`, 30_000);
  await waitFor(`document.getElementById('conn-text') && document.getElementById('conn-text').textContent === '已连接'`, 30_000);
  // P65-R15：出门态截图（只切显示标记；真机由 location.hostname 决定）。
  if (CONNECTION_REMOTE) await evaluate(`window.__genzaiConnection?.setOnTailnet(true)`);
  await waitFor(`document.querySelectorAll('#room-list .room-card').length >= 3`);
  await waitFor(`document.querySelectorAll('#messages .msg').length >= 2`);

  const goRooms = async () => {
    if (await evaluate(`document.getElementById('page-group') && !document.getElementById('page-group').hidden`)) {
      await evaluate(`document.getElementById('group-back')?.click()`);
      await waitFor(`document.getElementById('page-group').hidden === true`);
    }
    if (await evaluate(`!document.getElementById('page-chat').hidden`)) {
      await evaluate(`document.getElementById('chat-back')?.click()`);
      await waitFor(`document.getElementById('page-chat').hidden === true`);
    }
    await evaluate(`document.querySelector('[data-tab="chat"]')?.click()`);
    await waitFor(`document.getElementById('page-rooms').hidden === false`);
  };
  const goGroupChat = async () => {
    await goRooms();
    await evaluate(`document.querySelector('#room-list .room-card.is-group')?.click()`);
    await waitFor(`document.getElementById('page-group').hidden === false`);
    await waitFor(`document.querySelectorAll('#group-messages .msg').length >= 2`);
    await sleep(250);
  };
  /** P65-R9：群页的图片/文件气泡（只元数据；路径不出现）。截完 reload 回到真实缓存。 */
  const shootGroupStates = async (theme, width) => {
    const hasHook = await evaluate(`Boolean(window.__genzaiGroup)`);
    if (!hasHook) return;
    await evaluate(`(() => {
      const page = window.__genzaiGroup;
      page.reset();
      page.open({ id: 'room-home', name: '她的家', memberCount: 3 });
      page.addRecord({ id: 'shot-g1', at: new Date(Date.now() - 120000).toISOString(), roomId: 'room-home', role: 'owner', name: '主人', text: '（图片）', image: { id: 'A'.repeat(22), mime: 'image/png', bytes: 48213 } });
      page.addRecord({ id: 'shot-g2', at: new Date(Date.now() - 60000).toISOString(), roomId: 'room-home', role: 'owner', name: '主人', text: '（文件：说明.pdf）', file: { id: 'B'.repeat(22), mime: 'application/pdf', bytes: 348160, name: '说明.pdf' } });
    })()`);
    await sleep(150);
    await shoot('group-media', theme, width);
    await send('Page.reload', { ignoreCache: true });
    await waitFor(`document.getElementById('screen-shell') && !document.getElementById('screen-shell').hidden`, 30_000);
    await waitFor(`document.getElementById('conn-text')?.textContent === '已连接'`, 30_000);
    await waitFor(`document.querySelectorAll('#room-list .room-card').length >= 3`);
  };
  // P72-S7：等角色页「桌宠」子页签把画面放出来（视频帧/静图/鲸鱼帧/占位）；缺素材/弱网不挡后续截图。
  const waitPetReady = async (timeoutMs = 8_000) => {
    try {
      await waitFor(`(() => {
        const root = document.getElementById('char-pet');
        if (!root) return false;
        const video = root.querySelector('.pet-player-video');
        if (video && !video.hidden && (video.readyState >= 2 || (video.paused === false && video.currentTime > 0))) return true;
        const img = root.querySelector('.pet-player-img');
        if (img && !img.hidden && img.complete && img.naturalWidth > 0) return true;
        const whale = root.querySelector('.pet-player-whale');
        if (whale && !whale.hidden) {
          const base = root.querySelector('.pet-player-whale-img');
          if (base && base.complete && base.naturalWidth > 0) return true;
        }
        const ph = root.querySelector('.pet-player-placeholder');
        if (ph && !ph.hidden && ph.textContent) return true;
        return false;
      })()`, timeoutMs);
    } catch {}
  };
  const goChat = async () => {
    await goRooms();
    await evaluate(`document.querySelector('#room-list .room-card[data-kind="private"]')?.click()`);
    await waitFor(`document.getElementById('page-chat').hidden === false`);
    await sleep(200);
  };
  /** P72-S7：进入角色页 →「桌宠」子页签（截图用；不写真 data）。 */
  const openPetTab = async () => {
    await goCharacterFromHome();
    await waitFor(`Boolean(window.__genzaiCharacter) && Boolean(document.getElementById('character-page'))`, 15_000);
    await evaluate(`window.__genzaiCharacter?.openTab?.('pet')`);
    await waitFor(`Boolean(document.getElementById('char-pet'))`, 10_000);
    await sleep(400);
  };
  /**
   * P72-S7：角色页「桌宠」子页签多态截图（Node 侧内存摆状态 + 页面「刷新」走真请求；不改项目 data/）。
   * 动作图素材 = 仓库内合成夹具（S3 演示 → S7 构建器，写到临时目录；**不是真新 flash 成片**）；
   * 旧帧包 pro/鲸鱼 = 运行期 data/mobile/pet-assets 只读（已存在才读）。
   * 覆盖：在线动作图姿势/小剧场、在线旧帧包 pro、手机本地（离线）、减少动态静态回退；三宽 × 浅深。
   */
  const shootPetTabStates = async (theme, width) => {
    const hasHook = await evaluate(`Boolean(window.__genzaiCharacter && typeof window.__genzaiCharacter.openTab === 'function')`);
    if (!hasHook) return;
    const baseInner = { available: true, mood: 'happy', expression: 'smile', talkBias: 'normal', approach: 'normal', labels: {}, planDueSoon: false };
    const basePet = {
      online: true, responsive: true, form: 'pro', bodyForm: 'pro', motion: 'idle', expression: '',
      chain: '', chainActive: false, flying: false, visible: true, leaseActive: false, task: null, inner: baseInner, motionReport: null,
    };
    const shotMotionReport = (over = {}) => ({
      enabled: true, available: true, packId: 'demo-skin', graphId: petMotionCatalog?.graphId || 'demo-skin-graph',
      graphRev: petMotionCatalog?.graphRev || 'r1', form: 'flash',
      mode: 'pose', safetyPose: 'idle', poseId: 'idle', loopId: 'idle-loop', loopKind: 'static',
      edgeId: '', edgeFrom: '', edgeTo: '', routeId: '', routeStepIndex: -1, goalPoseId: '',
      auto: true, autoAllowed: true, paused: false, capabilityReady: true, capability: 'flash-full',
      degraded: false, revision: 1, removed: { poses: [], loops: [], edges: [], routes: [] }, catalog: petMotionCatalog, ...over,
    });
    const emulateReduced = async (on) => {
      await send('Emulation.setEmulatedMedia', {
        features: [
          { name: 'prefers-color-scheme', value: theme },
          { name: 'prefers-reduced-motion', value: on ? 'reduce' : 'no-preference' },
        ],
      });
    };
    const applyPet = async (patch, name, { reduced = false, shootTop = true } = {}) => {
      Object.assign(petState, { ...basePet, motionReport: null, ...patch });
      await emulateReduced(reduced === true);
      const hasRefresh = await evaluate(`Boolean(document.getElementById('pet-refresh'))`);
      if (!hasRefresh) return;
      await evaluate(`(() => { const p = document.getElementById('page-detail'); if (p) p.scrollTop = 0; const c = document.querySelector('[data-page="detail"]'); if (c) c.scrollTop = 0; return true; })()`);
      await evaluate(`document.getElementById('pet-refresh')?.click()`);
      await sleep(700);
      await waitPetReady(8_000);
      await sleep(280);
      if (shootTop) await shoot(name, theme, width);
    };
    await openPetTab();
    // 1) 在线 · 动作图姿势循环（合成夹具）
    await applyPet({ form: 'flash', bodyForm: 'flash', motionReport: shotMotionReport() }, 'char-pet-online');
    // 1b) 在线：滚到命令/设置/缓存/首次说明区域，证明下方卡片完整可见、无横向溢出。
    await evaluate(`document.getElementById('pet-card-commands')?.scrollIntoView({ block: 'start' })`);
    await sleep(260);
    await shoot('char-pet-commands', theme, width);
    // 1b-2) 在线但电脑权限没开：派任务卡片提前提示未授权（仍可点，由宿主返回原无租约文案）。
    await evaluate(`document.getElementById('pet-card-task')?.scrollIntoView({ block: 'start' })`);
    await sleep(260);
    await shoot('char-pet-task-nolease', theme, width);
    await evaluate(`document.getElementById('pet-card-settings')?.scrollIntoView({ block: 'start' })`);
    await sleep(260);
    await shoot('char-pet-settings', theme, width);
    await evaluate(`document.getElementById('pet-card-guide')?.scrollIntoView({ block: 'start' })`);
    await sleep(260);
    await shoot('char-pet-cache-guide', theme, width);
    // 1c) 在线 + 电脑权限已开 + 任务进度（派电脑任务卡片；独立卡片在角色页桌宠子页签，不在聊天页）。
    await applyPet({
      form: 'flash', bodyForm: 'flash', leaseActive: true, motionReport: shotMotionReport(),
      task: {
        id: 'ct-shot-task-1', source: 'mobile', state: 'running', active: true, step: 1, totalSteps: 3,
        summary: '打开记事本', code: '', reason: '', startedAt: Date.now(), endedAt: 0, updatedAt: Date.now(),
      },
    }, 'char-pet-task-online', { shootTop: false });
    await evaluate(`document.getElementById('pet-card-task')?.scrollIntoView({ block: 'start' })`);
    await sleep(300);
    await shoot('char-pet-task', theme, width);
    // 2) 在线 · 动作图小剧场路线（合成夹具）
    await applyPet({ form: 'flash', bodyForm: 'flash', motionReport: shotMotionReport({ mode: 'pose', poseId: 'wave', loopId: 'wave-loop', loopKind: 'cycle', routeId: 'greet-wave', routeStepIndex: 2, revision: 2 }) }, 'char-pet-route');
    // 3) 在线 · 旧帧包 pro（真实运行期手机帧包，只读）
    await applyPet({ form: 'pro', bodyForm: 'pro', motionReport: null }, 'char-pet-pro-online');
    // 4) 手机本地（电脑没开）：用已缓存素材自己动，标「手机本地」
    await applyPet({ form: 'flash', bodyForm: 'flash', online: false, responsive: false, motionReport: null }, 'char-pet-local');
    // 5) 在线 · 减少动态：只显示静态锚点/预览（不播视频）
    await applyPet({ form: 'flash', bodyForm: 'flash', motionReport: shotMotionReport({ revision: 3 }) }, 'char-pet-reduced', { reduced: true });
    await emulateReduced(false);
    // 收尾：恢复默认状态 + 回「档案」子页签，避免影响后续 character-states 截图。
    Object.assign(petState, basePet);
    await evaluate(`window.__genzaiCharacter?.openTab?.('profile')`);
    await sleep(180);
  };

  /**
   * P65-R7：私聊三态截图（空 / 发送失败 / 带思考）。用 app.js 暴露的页面对象
   * `window.__genzaiChat`（只读入口，不含密钥、不发请求）摆状态；截完 reload 回到缓存消息。
   */
  const shootChatStates = async (theme, width) => {
    const hasHook = await evaluate(`Boolean(window.__genzaiChat)`);
    if (!hasHook) return;
    await evaluate(`window.__genzaiChat.reset()`);
    await sleep(120);
    await shoot('chat-empty', theme, width);
    await evaluate(`window.__genzaiChat.addRecord({
      id: 'shot-failed', role: 'owner', at: new Date().toISOString(), text: '这条没发出去',
      status: 'failed', error: { code: 'MOBILE_GATEWAY_OFF', error: '连不上电脑', hint: '确认电脑开着、手机和电脑在同一个 Wi-Fi' },
    })`);
    await sleep(120);
    await shoot('chat-failed', theme, width);
    await evaluate(`window.__genzaiChat.addRecord({
      id: 'shot-file', role: 'owner', at: new Date(Date.now() - 60_000).toISOString(), text: '（文件：项目说明.pdf）',
      file: { id: 'shotfile0000000000000', mime: 'application/pdf', bytes: 348160, name: '项目说明.pdf' },
    })`);
    await sleep(120);
    await shoot('chat-file', theme, width);
    await evaluate(`window.__genzaiChat.addRecord({
      id: 'shot-thinking', role: 'assistant', at: new Date().toISOString(), text: '我在呢，刚刚在想你说的话。',
      thinking: '先想想她现在需要什么：不是解释，是接住这句话。', thinkingMs: 4200,
    })`);
    await sleep(150);
    await shoot('chat-thinking', theme, width);
    // 后续轮次要回到真实缓存消息：reload 一次（设备钥匙还在，不用重配）。
    await send('Page.reload', { ignoreCache: true });
    await waitFor(`document.getElementById('screen-shell') && !document.getElementById('screen-shell').hidden`, 30_000);
    await waitFor(`document.getElementById('conn-text')?.textContent === '已连接'`, 30_000);
    await waitFor(`document.querySelectorAll('#room-list .room-card').length >= 3`);
    await waitFor(`document.querySelectorAll('#messages .msg').length >= 2`);
  };
  const goWorks = async () => {
    await goRooms();
    await evaluate(`document.querySelector('[data-tab="works"]')?.click()`);
    await waitFor(`document.getElementById('page-works').hidden === false`);
    await waitFor(`document.querySelectorAll('#works-grid .work-card').length >= 1`);
    await sleep(900);
  };
  // P65-R11：筛选态 + 迷你播放条/音频查看器（都用页面自己的公开入口，不伪造 DOM）。
  const shootWorksStates = async (theme, width) => {
    await goWorks();
    await evaluate(`window.__genzaiWorks?.setFilter({ type: 'image', character: '小鲸鱼' })`);
    await sleep(300);
    await shoot('works-filter', theme, width);
    await evaluate(`window.__genzaiWorks?.setFilter({ type: 'image', character: '' })`);
    await evaluate(`document.querySelector('[data-works-tab="music"]')?.click()`);
    if (audioWorkId) {
      await waitFor(`document.querySelectorAll('#works-grid .work-card').length >= 1`);
      await evaluate(`document.querySelector('[data-work-id="${audioWorkId}"]')?.click()`);
      await waitFor(`document.getElementById('works-viewer') && !document.getElementById('works-viewer').hidden`);
      await waitFor(`document.getElementById('mini-player') && !document.getElementById('mini-player').hidden`, 20_000);
      await sleep(600);
      await shoot('works-player', theme, width);
      await evaluate(`document.getElementById('works-viewer-close')?.click()`);
      await waitFor(`document.getElementById('works-viewer').hidden === true`);
    }
    await evaluate(`document.getElementById('mini-close')?.click()`);
    await evaluate(`document.querySelector('[data-works-tab="image"]')?.click()`);
  };
  const goMe = async () => {
    await goRooms();
    await evaluate(`document.querySelector('[data-tab="me"]')?.click()`);
    await waitFor(`document.getElementById('page-me').hidden === false`);
    await sleep(200);
  };
  /**
   * P68-R3：主人头像圆形裁剪器（打开态 + 拖动/放大后）。
   * 走真入口：我的 → 编辑 → 选图（DataTransfer 塞 File，与真机 change 同一路径）。
   */
  const shootAvatarCrop = async (theme, width) => {
    await goMe();
    await evaluate(`document.getElementById('me-owner-edit')?.click()`);
    await waitFor(`document.getElementById('me-owner-form') && !document.getElementById('me-owner-form').hidden`);
    const injected = await evaluate(`(async () => {
      const response = await fetch('/m/avatar.png');
      const blob = await response.blob();
      const file = new File([blob], 'avatar.png', { type: 'image/png' });
      const input = document.getElementById('me-owner-avatar-input');
      if (!input) return 'no-input';
      const transfer = new DataTransfer();
      transfer.items.add(file);
      input.files = transfer.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return 'ok';
    })()`);
    if (injected !== 'ok') throw new Error('裁剪器截图：选图没触发');
    await waitFor(`Boolean(document.getElementById('avatar-crop'))`, 20_000);
    await sleep(300);
    await shoot('avatar-crop', theme, width);
    // 真 PointerEvent 拖动 + range input 放大，再截一张。
    await evaluate(`(() => {
      const stage = document.getElementById('avatar-crop-stage');
      if (!stage) return false;
      const fire = (type, x, y) => stage.dispatchEvent(new PointerEvent(type, {
        bubbles: true, cancelable: true, button: 0, pointerId: 1, pointerType: 'touch', clientX: x, clientY: y,
      }));
      fire('pointerdown', 140, 120);
      fire('pointermove', 188, 150);
      fire('pointerup', 188, 150);
      const slider = document.getElementById('avatar-crop-zoom');
      if (slider) { slider.value = '180'; slider.dispatchEvent(new Event('input', { bubbles: true })); }
      return true;
    })()`);
    await sleep(400);
    await shoot('avatar-crop-drag', theme, width);
    await evaluate(`document.getElementById('avatar-crop-cancel')?.click()`);
    await waitFor(`document.getElementById('avatar-crop') === null`);
    await evaluate(`document.getElementById('me-owner-cancel')?.click()`);
    await sleep(150);
  };
  const goTools = async () => {
    await goMe();
    await evaluate(`document.querySelector('[data-detail="tools"]')?.click()`);
    await waitFor(`document.getElementById('page-detail') && !document.getElementById('page-detail').hidden`);
    await waitFor(`document.getElementById('detail-title') && document.getElementById('detail-title').textContent === '工具'`);
    await waitFor(`document.getElementById('switch-status') && !/正在读取/.test(document.getElementById('switch-status').textContent)`);
    await sleep(250);
  };
  // P65-R18-fix5 后首页点头像「直达角色页」（资料页不再在中途）；P68-M2 起仍走这条路。
  const goCharacterFromHome = async () => {
    await goRooms();
    await evaluate(`document.querySelector('#room-list .room-card[data-kind="private"] .room-avatar-btn')?.click()`);
    await waitFor(`document.getElementById('character-page')`);
    await waitFor(`window.__genzaiCharacter && (window.__genzaiCharacter.data() || document.getElementById('char-detail-note'))`);
  };
  // P65-R2：detail 页（第二层）。group-settings 从群页右上角进，其余从「我的」入口进。
  // P65-R6：外观搬到「我的 → 设置 → 外观」，不再是「我的」上的一级入口。
  const goDetail = async (key) => {
    if (key === 'group-settings') {
      await goGroupChat();
      await evaluate(`document.getElementById('group-settings-open')?.click()`);
    } else if (key === 'character') {
      await goCharacterFromHome();
    } else if (key === 'appearance') {
      await goMe();
      await evaluate(`document.querySelector('[data-detail="settings"]')?.click()`);
      await waitFor(`document.getElementById('page-detail') && !document.getElementById('page-detail').hidden`);
      await evaluate(`document.getElementById('settings-appearance')?.click()`);
    } else if (key === 'works-groups' || key === 'works-trash') {
      await goWorks();
      await evaluate(`document.getElementById('${key === 'works-groups' ? 'works-groups-open' : 'works-trash-open'}')?.click()`);
    } else if (key === 'security-key') {
      // P65-R16：设置页里的「密钥窗口（未接通）」入口。
      await goMe();
      await evaluate(`document.querySelector('[data-detail="settings"]')?.click()`);
      await waitFor(`document.getElementById('page-detail') && !document.getElementById('page-detail').hidden`);
      await evaluate(`document.getElementById('settings-security-key')?.click()`);
    } else {
      await goMe();
      await evaluate(`document.querySelector('[data-detail="${key}"]')?.click()`);
    }
    await waitFor(`document.getElementById('page-detail') && !document.getElementById('page-detail').hidden`);
    await waitFor(`document.getElementById('detail-title') && document.getElementById('detail-title').textContent.length > 1`);
    // 相册/文件要先读本机缓存/作品列表（异步渲染），多等一拍再截。
    await sleep(650);
  };
  const closeDetailView = async () => {
    if (await evaluate(`document.getElementById('page-detail') && !document.getElementById('page-detail').hidden`)) {
      await evaluate(`document.getElementById('detail-back')?.click()`);
      await waitFor(`document.getElementById('page-detail').hidden === true`);
    }
  };
  // P65-R4：长按第一张卡 500ms 进排序浮层（PointerEvent 与真机同一路径）。
  const goSort = async () => {
    await goRooms();
    await evaluate(`(() => {
      const card = document.querySelector('#room-list .room-card');
      if (!card) return false;
      card.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 1, clientX: 12, clientY: 12 }));
      return true;
    })()`);
    await waitFor(`document.getElementById('sort-overlay') && !document.getElementById('sort-overlay').hidden`, 5000);
    await waitFor(`document.querySelectorAll('#sort-list .sort-item').length >= 2`);
    await sleep(200);
  };
  const closeSortView = async () => {
    if (await evaluate(`document.getElementById('sort-overlay') && !document.getElementById('sort-overlay').hidden`)) {
      await evaluate(`document.getElementById('sort-close')?.click()`);
      await waitFor(`document.getElementById('sort-overlay').hidden === true`);
    }
  };
  // P65-R5：扫一扫（初始/错误）与创建群聊浮层。
  const goScan = async () => {
    await goRooms();
    await evaluate(`document.getElementById('scan-open')?.click()`);
    await waitFor(`document.getElementById('scan-overlay') && !document.getElementById('scan-overlay').hidden`);
    await waitFor(`document.querySelector('#scan-body .scan-paste') && document.getElementById('scan-link')`);
    await sleep(150);
  };
  const goScanError = async () => {
    await goScan();
    await evaluate(`(() => {
      const input = document.getElementById('scan-link');
      input.value = 'hello world';
      document.getElementById('scan-link-go')?.click();
      return true;
    })()`);
    await waitFor(`document.getElementById('scan-status') && document.getElementById('scan-status').textContent.includes('这不是配对码')`);
    await sleep(150);
  };
  const closeScanView = async () => {
    if (await evaluate(`document.getElementById('scan-overlay') && !document.getElementById('scan-overlay').hidden`)) {
      await evaluate(`document.getElementById('scan-close')?.click()`);
      await waitFor(`document.getElementById('scan-overlay').hidden === true`);
    }
  };
  const goGroupCreate = async () => {
    await goRooms();
    await evaluate(`document.getElementById('group-create-open')?.click()`);
    await waitFor(`document.getElementById('create-group-overlay') && !document.getElementById('create-group-overlay').hidden`);
    await waitFor(`document.getElementById('create-group-name')`);
    await waitFor(`document.querySelectorAll('.create-group-member').length >= 2`);
    await sleep(150);
  };
  const closeGroupCreateView = async () => {
    if (await evaluate(`document.getElementById('create-group-overlay') && !document.getElementById('create-group-overlay').hidden`)) {
      await evaluate(`document.getElementById('create-group-close')?.click()`);
      await waitFor(`document.getElementById('create-group-overlay').hidden === true`);
    }
  };

  for (const theme of THEMES) {
    for (const width of SIZES) {
      await setViewport(width, theme);
      if (wanted.has('rooms')) { await goRooms(); await shoot('rooms', theme, width); }
      if (wanted.has('sort')) { await goSort(); await shoot('sort', theme, width); await closeSortView(); }
      if (wanted.has('scan')) { await goScan(); await shoot('scan', theme, width); await closeScanView(); }
      if (wanted.has('scan-error')) { await goScanError(); await shoot('scan-error', theme, width); await closeScanView(); }
      if (wanted.has('group-create')) { await goGroupCreate(); await shoot('group-create', theme, width); await closeGroupCreateView(); }
      if (wanted.has('group')) {
        await goGroupChat();
        await shoot('group', theme, width);
        if (GROUP_STATES) await shootGroupStates(theme, width);
      }
      if (wanted.has('chat')) {
        await goChat();
        await shoot('chat', theme, width);
        if (chatStageElements === null) {
          try { chatStageElements = Number(await evaluate(`document.querySelectorAll('#page-chat [id^="room-pet"], #page-chat .room-pet').length`)) || 0; } catch { chatStageElements = -1; }
        }
        if (CHAT_STATES) await shootChatStates(theme, width);
      }
      if (wanted.has('works')) { await goWorks(); await shoot('works', theme, width); if (WORKS_STATES) await shootWorksStates(theme, width); }
      if (wanted.has('me')) { await goMe(); await shoot('me', theme, width); }
      if (wanted.has('avatar-crop')) { await shootAvatarCrop(theme, width); }
      if (wanted.has('tools')) { await goTools(); await shoot('tools', theme, width); }
      for (const key of DETAIL_VIEWS) {
        if (!wanted.has(key)) continue;
        await goDetail(key);
        if (key === 'character' && CHARACTER_STATES) {
          // 每轮先回到「默认」：情绪/情感展开、其余折叠（上一轮可能留了全展开/全收起）。
          await evaluate(`window.__genzaiCharacter?.setOpenMap({ emotions: true, feelings: true })`);
          await sleep(220);
        }
        await shoot(key, theme, width);
        if (key === 'character' && PET_STATES) await shootPetTabStates(theme, width);
        if (key === 'character' && CHARACTER_STATES) {
          // P65-R14：默认（情绪/情感展开）→ 全部展开 → 全部收起；并量全展开高度。
          const defaultHeight = await evaluate(`(() => { const page = document.getElementById('page-detail'); return page ? page.scrollHeight : 0; })()`);
          await evaluate(`window.__genzaiCharacter?.setOpenMap({ emotions: true, feelings: true, card: true, plans: true, thoughts: true, skills: true, memory: true })`);
          await sleep(320);
          const expandedHeight = await evaluate(`(() => { const page = document.getElementById('page-detail'); return page ? page.scrollHeight : 0; })()`);
          await shoot('character-expanded', theme, width);
          await evaluate(`window.__genzaiCharacter?.setOpenMap({})`);
          await sleep(220);
          await shoot('character-collapsed', theme, width);
          characterHeights.push({
            theme, width, defaultHeight, expandedHeight,
            screens: Math.round((Number(expandedHeight) / HEIGHT) * 100) / 100,
          });
        }
        if (key === 'group-settings' && SETTINGS_STATES) {
          // P65-R10：搜索态（高亮 + 脱敏结果）。
          await evaluate(`(() => {
            const input = document.getElementById('gs-search-input');
            const go = document.getElementById('gs-search-go');
            if (input && go) { input.value = '晚上'; go.click(); }
          })()`);
          await sleep(400);
          // 滚到搜索块，让结果/高亮进画面。
          await evaluate(`document.getElementById('gs-search-input')?.scrollIntoView({ block: 'center' })`).catch(() => {});
          await sleep(200);
          await shoot('group-settings-search', theme, width);
        }
        await closeDetailView();
      }
      await goRooms();
    }
  }

  // P72-S7：按真机常见三档高度（360×640 / 390×844 / 430×932）补拍角色页「桌宠」子页签（浅/深）。
  const petSizeShots = [];
  if (PET_SIZES) {
    for (const [width, height] of PET_SIZE_PAIRS) {
      viewportHeight = height;
      for (const theme of THEMES) {
        await setViewport(width, theme);
        await openPetTab();
        await sleep(450);
        await waitPetReady(8_000);
        await sleep(220);
        await shoot('char-pet-phone', theme, width);
        await evaluate(`window.__genzaiCharacter?.openTab?.('profile')`);
        await sleep(120);
        petSizeShots.push({ theme, width, height });
      }
    }
    viewportHeight = HEIGHT;
    await setViewport(390, 'light');
    await goRooms();
  }

  // P65-R3：主题截图（3 套预设 × 3 尺寸 × 浅深 = 18 张）——切预设后回列表截一屏。
  const presetShots = [];
  if (argv.includes('--preset-shots')) {
    const PRESETS = ['night', 'warm', 'sakura'];
    for (const preset of PRESETS) {
      await setViewport(390, 'light');
      await goDetail('settings');
      await evaluate(`document.getElementById('settings-appearance')?.click()`);
      await waitFor(`document.getElementById('detail-title')?.textContent === '外观'`);
      await waitFor(`document.querySelector('[data-preset="${preset}"]')`);
      await evaluate(`document.querySelector('[data-preset="${preset}"]')?.click()`);
      await sleep(350);
      await evaluate(`document.getElementById('detail-back')?.click()`);
      await waitFor(`document.getElementById('page-detail').hidden === true`);
      // 别把「已换成…」的 toast 截进证据里。
      await evaluate(`(() => { const toast = document.getElementById('toast'); if (toast) toast.hidden = true; })()`);
      for (const theme of THEMES) {
        for (const width of SIZES) {
          await setViewport(width, theme);
          await goRooms();
          await shoot(`theme-${preset}`, theme, width);
        }
      }
      presetShots.push(preset);
    }
    // 截完恢复默认蓝，别把预设留在证据环境里。
    await setViewport(390, 'light');
    await goDetail('settings');
    await evaluate(`document.getElementById('settings-appearance')?.click()`);
    await waitFor(`document.getElementById('detail-title')?.textContent === '外观'`);
    await waitFor(`document.querySelector('[data-preset="default"]')`);
    await evaluate(`document.querySelector('[data-preset="default"]')?.click()`);
    await sleep(300);
    await evaluate(`document.getElementById('detail-back')?.click()`);
    await waitFor(`document.getElementById('page-detail').hidden === true`);
    await goRooms();
  }

  if (pageErrors.length) {
    console.log('页面异常（前 5 条）：');
    for (const line of pageErrors.slice(0, 5)) console.log(' -', line);
  }
  // 功能抽查：作品卡片 → 加密取回 → blob 显示 → 关闭；私聊返回 → 角色列表。
  // P65-R7：只抽查这次真截到的页——没截 works/chat 时不去点别的页，避免一个环境问题
  // （headless Edge 解不出某张 PNG，HEAD 上也能复现）把其它页的截图全挡住。
  await setViewport(390, 'light');
  let workViewerChecked = false;
  if (wanted.has('works')) {
    await goWorks();
    await evaluate(`document.querySelector('#works-grid .work-card')?.click()`);
    await waitFor(`document.getElementById('works-viewer').hidden === false`);
    await waitFor(`(() => { const n = document.querySelector('#works-viewer-body .viewer-media'); return Boolean(n && (n.tagName === 'IMG' ? n.complete && n.naturalWidth > 0 : true)); })()`, 20_000);
    await evaluate(`document.getElementById('works-viewer-close')?.click()`);
    await waitFor(`document.getElementById('works-viewer').hidden === true`);
    workViewerChecked = true;
  }
  if (wanted.has('chat')) {
    await goChat();
    await evaluate(`document.getElementById('chat-back')?.click()`);
    await waitFor(`document.getElementById('page-chat').hidden === true && document.getElementById('page-rooms').hidden === false`);
  }
  const functional = { workViewer: workViewerChecked, chatBack: wanted.has('chat'), pageErrors: pageErrors.length };

  // 3) 断线/离线（私聊页横幅 + 顶栏 pill）× 三尺寸 × 深浅。
  await setViewport(390, 'light');
  await goChat();
  await gateway.stop();
  await waitFor(`document.getElementById('conn-text')?.textContent === '离线'`, 20_000);
  await waitFor(`document.getElementById('chat-banner') && !document.getElementById('chat-banner').hidden`, 20_000);
  if (wanted.has('offline')) {
    for (const theme of THEMES) {
      for (const width of SIZES) {
        await setViewport(width, theme);
        await shoot('offline', theme, width);
      }
    }
  }
  const restarted = await gateway.start();
  if (!restarted.ok) throw new Error(`截图网关重启失败：${restarted.code || restarted.error}`);
  await send('Page.reload', { ignoreCache: true });
  await waitFor(`document.getElementById('screen-shell') && !document.getElementById('screen-shell').hidden`, 30_000);
  await waitFor(`document.getElementById('conn-text')?.textContent === '已连接'`, 30_000);

  // 4) 已被移出（服务端签名撤销 → 手机验签清缓存 → 停在 revoked）× 三尺寸 × 深浅。
  if (wanted.has('revoked')) {
    const revoked = gateway.service.revokeDevice(deviceId);
    if (!revoked.ok) throw new Error(`截图撤销失败：${revoked.code || revoked.error}`);
    await waitFor(`document.getElementById('screen-revoked') && !document.getElementById('screen-revoked').hidden`, 20_000);
    for (const theme of THEMES) {
      for (const width of SIZES) {
        await setViewport(width, theme);
        await shoot('revoked', theme, width);
      }
    }
  }
  functional.offline = wanted.has('offline');
  functional.revoked = wanted.has('revoked');

  const missing = SELECTED.filter((page) => !shotRecords.some((record) => record.page === page));
  if (missing.length) throw new Error(`缺少页面截图：${missing.join('、')}`);
  const report = {
    generatedAt: new Date().toISOString(),
    evidence: 'P65-R1 手机 PWA headless Edge 截图基线（不是真机）',
    baseUrl,
    viewport: { widths: SIZES, height: HEIGHT, themes: THEMES },
    pages: [...PAGES, ...SCENES],
    labels: { ...Object.fromEntries(VIEWS.map((view) => [view.page, view.label])), 'avatar-crop': '头像裁剪器' },
    selectedPages: SELECTED,
    targetPages: TARGET_PAGES,
    targetNote: '计划 §4.1 的 14 页；R2 建骨架后逐个接进可截清单（14 × 3 尺寸 × 深浅 = 84 张）。',
    presetShots,
    // P71-S11：房间里的她多态截图（真实运行期素材包只读；假网关夹具）。
    // P72-S7：角色页「桌宠」子页签多态截图清单（动作图=合成夹具；pro/鲸鱼=运行期旧帧包只读）。
    petShots: PET_STATES ? ['char-pet-online', 'char-pet-commands', 'char-pet-task-nolease', 'char-pet-settings', 'char-pet-cache-guide', 'char-pet-task', 'char-pet-route', 'char-pet-pro-online', 'char-pet-local', 'char-pet-reduced'] : [],
    chatStageElements,
    petMotionFixture: petMotionPlan && petMotionPlan.ok ? { version: petMotionPlan.manifest.version, graphRev: petMotionPlan.manifest.graphRev, graphId: petMotionPlan.manifest.graphId, entries: petMotionPlan.manifest.entries.length, synthetic: true } : null,
    petAssetsAvailable: Boolean(petReader),
    petAssetVersion: petReader ? String(petReader.summary().version || '') : '',
    // P71-S11：360×640 / 390×844 / 430×932 的房间里的她截图清单。
    petSizeShots,
    // P65-R14：角色页三态截图与「全部展开高度」实测（像素；screens=高度/800）。
    characterHeights,
    device: { deviceId, name: deviceRecord.name, fingerprint: deviceRecord.fingerprint },
    functional,
    pageErrors,
    records: shotRecords,
  };
  fs.writeFileSync(path.join(OUT, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(`✓ mobile-ui-shot：${shotRecords.length} 张截图 -> ${OUT}`);
} finally {
  try { ws?.close(); } catch {}
  try { edge?.kill(); } catch {}
  try { await gateway?.stop(); } catch {}
  await sleep(300);
  for (const dir of [PROFILE, BASE]) {
    if (dir && dir.startsWith(path.join(os.tmpdir(), 'genzai-'))) {
      console.log(`将删除：${dir}`);
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  }
}
