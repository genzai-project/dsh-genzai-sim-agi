#!/usr/bin/env node
/**
 * P71-S10 R42：手机 ↔ 桌宠互通底座门禁（G10 开发门）。
 *
 * 证明什么（全部隔离 fixture / 临时目录，不连真实网关/不重启 DSH/不调 CUA/不写用户数据）：
 *   1. 素材包契约 manifest 校验（路径/sha/字节/上限/重复/版本/形态引用）与公开视图（无 file/source/绝对路径）；
 *   2. 构建器（从 fixture 源素材 → 运行期输出）幂等/--check；服务端读取器按 id 取字节、路径穿越/未知/缺包/篡改的降级码；
 *   3. 快照纯逻辑：白名单、隐藏标题/正文/路径/token 脱敏、电脑任务摘要擦路径/URL、rev 稳定/敏感；
 *   4. `mobile-pet` 桥：pet.status（since 增量）、pet.assets、pet.action/expression（经 homePet 同闸门 + 幂等 + 失败透传）、
 *      pet.task（强制前缀 → dispatchComputerTask；失败/无租约透传）；
 *   5. 服务端 `/m/api/download` 的 `{petAsset:id}` 分支（设备会话、审计只事件、无路径、损坏包回码）；
 *   6. 真 pet-brain + 真 computer-lease + 假 supervisor：`source:'mobile'` 复用 console-inbox/deliverConsole、
 *      无租约不投递、消息块标「手机」、默认来源仍是 pet_bubble、手机桥幂等；
 *   7. 手机端 helper：status(since)/assets/action/expression/task 封装、素材 sha 校验、形态/动作/表情解析、轮询门槛；
 *   8. 兼容/安全：协议 v 仍 1；新错误码只增；旧 `SHARED_FILES` 不变；S11 起 PWA 入口接入 helper/房间里的她（旧客户端/旧页面结构不变）；
 *      mobile/pet-sync.js 无 innerHTML/内联样式/外部 URL；文档存在且写到 pet.*。
 *
 * 运行：node scripts/test-pet-mobile.mjs
 * 不验：真实手机/浏览器渲染、真实加密 HTTP 全链路（由既有 test-mobile-gateway / security 覆盖，S13 R51 真机验收）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PET_ASSET_PACK_ID, PET_ASSET_MAX_FILE_BYTES, PET_ASSET_MAX_TOTAL_BYTES,
  petAssetSha256, petAssetVersionOf, validatePetAssetManifest, publicPetAssetManifest, petAssetSummary, petAssetFileOk,
} from '../src/mobile/pet-assets.js';
import {
  PET_SYNC_SCHEMA, PET_SYNC_MIN_POLL_MS, sanitizePetStatusText, sanitizePetTaskView, buildPetSnapshot, petSnapshotRev,
} from '../src/mobile/pet-sync.js';
import { ERRORS, VERSION } from '../src/mobile/protocol.js';
import { createMobilePetBridge } from '../plugins/dsh-genzai-sim-agi/lib/mobile-pet.js';
import { createMobilePetAssetReader } from '../plugins/dsh-genzai-sim-agi/lib/mobile-pet-assets.js';
import { createMobileService } from '../plugins/dsh-genzai-sim-agi/lib/mobile-service.js';
import { SHARED_FILES } from '../plugins/dsh-genzai-sim-agi/lib/mobile-gateway.js';
import { createComputerLeaseService } from '../plugins/dsh-genzai-sim-agi/lib/computer-lease.js';
import { createPetBrainService } from '../plugins/dsh-genzai-sim-agi/lib/pet-brain.js';
import { readConsoleInbox } from '../src/subsystems/console-inbox.js';
import { planPetAssetPack, writePetAssetPack, checkPetAssetPack } from './build-mobile-pet-assets.mjs';
import {
  PET_POLL_MS, PET_QUICK_ACTIONS, petClientId, shouldPollPet, petFormOf, resolvePetAssets, listPetCommands,
  verifyPetAsset, createPetSyncClient,
} from '../plugins/dsh-genzai-sim-agi/mobile/pet-sync.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);
const eqCode = (obj, code, label) => ok(obj?.code === code, label, `期望 ${code}，实际 ${obj?.code}`);

const tempDirs = [];
function tempDir(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), tag));
  if (!dir.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`临时目录越界：${dir}`);
  tempDirs.push(dir);
  return dir;
}
function writeAt(root, rel, data) {
  const file = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}
function readAt(root, rel) {
  return fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8');
}

const T0 = 1_700_000_000_000;

/** 源素材 fixture：小尺寸假 WebM/PNG + 真结构的 pack/skin/whale 元数据（不依赖本机运行期素材）。 */
function makeSourceFixture() {
  const data = tempDir('genzai-pm-src-');
  const flashPack = {
    schema: 1, id: 'flash', name: 'flash fixture',
    license: { name: '项目自有', commercialUse: false, attribution: 'fixture flash pack', sources: ['C:/should/not/leak'] },
    source: { width: 32, height: 36, fps: 24, frames: 2 },
    crop: { x: 0, y: 0, w: 32, h: 36 },
    ground: { feetOffset: 20, modelHeight: 18, windowSize: { width: 300, height: 340 } },
    actions: [
      { id: 'idle', file: 'idle.webm', label: '待机', loop: true, oneShot: false },
      { id: 'walk', file: 'walk.webm', label: '走路', loop: true, oneShot: false },
      { id: 'expr-smile', file: 'expr-smile.webm', label: '笑', loop: true, oneShot: false },
    ],
    expressions: { smile: 'expr-smile' },
  };
  writeAt(data, 'pet/packs/flash/manifest.json', JSON.stringify(flashPack));
  writeAt(data, 'pet/packs/flash/idle.webm', 'FLASH-IDLE-DATA');
  writeAt(data, 'pet/packs/flash/walk.webm', 'FLASH-WALK-DATA');
  writeAt(data, 'pet/packs/flash/expr-smile.webm', 'FLASH-SMILE-DATA');
  writeAt(data, 'pet/skins/flash/preview.png', Buffer.from('89504e470d0a1a0a', 'hex'));
  writeAt(data, 'pet/skins/flash/skin.json', JSON.stringify({
    license: { name: '项目自有', commercialUse: true, attribution: 'fixture flash skin' },
    actions: { idle: { frame: 'idle' }, walk: { frame: 'walk' }, wave: { frame: 'walk' }, click: { frame: 'walk' } },
  }));

  const proPack = {
    schema: 1, id: 'genzai-v4', name: 'pro fixture',
    license: { name: '项目自有', commercialUse: false, attribution: 'fixture pro pack' },
    source: { width: 64, height: 72, fps: 24, frames: 2 },
    crop: { x: 0, y: 0, w: 64, h: 72 },
    ground: { feetOffset: 33, modelHeight: 32, windowSize: { width: 300, height: 340 } },
    actions: [
      { id: 'idle', file: 'idle.webm', label: '待机', loop: true, oneShot: false },
      { id: 'talk', file: 'talk.webm', label: '说话', loop: true, oneShot: false },
      { id: 'celebrate', file: 'celebrate.webm', label: '庆祝', loop: false, oneShot: true },
      { id: 'scared', file: 'scared.webm', label: '被吓', loop: false, oneShot: true },
      { id: 'expr-smile', file: 'expr-smile.webm', label: '笑', loop: true, oneShot: false },
    ],
    expressions: { smile: 'expr-smile' },
  };
  writeAt(data, 'pet/packs/genzai-v4/manifest.json', JSON.stringify(proPack));
  writeAt(data, 'pet/packs/genzai-v4/idle.webm', 'PRO-IDLE-DATA');
  writeAt(data, 'pet/packs/genzai-v4/talk.webm', 'PRO-TALK-DATA');
  writeAt(data, 'pet/packs/genzai-v4/celebrate.webm', 'PRO-CELEBRATE-DATA');
  writeAt(data, 'pet/packs/genzai-v4/scared.webm', 'PRO-SCARED-DATA');
  writeAt(data, 'pet/packs/genzai-v4/expr-smile.webm', 'PRO-SMILE-DATA');
  writeAt(data, 'pet/skins/genzai-v4/preview.png', Buffer.from('89504e470d0a1a0a', 'hex'));
  writeAt(data, 'pet/skins/genzai-v4/skin.json', JSON.stringify({
    license: { name: '项目自有', commercialUse: false, attribution: 'fixture pro skin' },
    actions: { idle: { frame: 'idle' }, wave: { frame: 'celebrate' }, scared: { frame: 'scared' }, hold: { frame: 'sleep' } },
  }));

  writeAt(data, 'pet/whale/whale.png', Buffer.from('89504e470d0a1a0a', 'hex'));
  writeAt(data, 'pet/whale/whale-blink.png', Buffer.from('89504e470d0a1a0b', 'hex'));
  writeAt(data, 'pet/whale/whale.json', JSON.stringify({
    size: { width: 384, height: 256 },
    tail: { rootX: 0.72, ampPx: 3.0, ms: 2600 },
    breath: { ms: 3200, scaleX: 0.004, scaleY: 0.018 },
    strips: 28,
    blinkTiming: { durationMs: 120, minGapMs: 4000, maxGapMs: 6000 },
    source: 'fixture.png',
  }));
  writeAt(data, 'pet/skins/genzai-whale/skin.json', JSON.stringify({
    license: { name: '项目自有', commercialUse: true, attribution: 'fixture whale skin' },
  }));
  return data;
}

function makeRawSnapshotInput() {
  return {
    online: true,
    responsive: true,
    character: { id: 'char-1', name: '小测' },
    report: {
      at: T0 - 2000, form: 'flash', bodyForm: 'flash', formFlashAvailable: true, formFlashReason: '',
      action: 'wave', live2dMotion: '', live2dExpression: '', chain: '', chainActive: false, flying: false, visible: true,
      title: 'SECRET_TITLE', windowTitle: 'SECRET_WINDOW', backend: 'frame', hostFile: 'C:\\secret\\host.json',
      fps: 30, windowWidth: 640, formSizes: { pro: 1, flash: 1, whale: 1 },
    },
    lastAck: { form: 'flash', at: 5, reason: 'SECRET_ACK' },
    state: {
      phase: 'idle', mood: 'calm', quiet: false, allowed: true, updatedAt: T0, hints: ['SECRET_HINT'],
      lastEvent: { kind: 'click', at: T0 - 100 }, text: 'SECRET_TEXT',
    },
    inner: {
      available: true, mood: 'happy', expression: 'smile', talkBias: 'normal', approach: 'normal',
      labels: { happiness: '高' }, reactions: { pat: 'smile' }, planDueSoon: false, signature: 'sig',
      raw: { happiness: 800 }, thoughts: 'SECRET_INNER',
    },
    life: {
      phase: 'active', away: false, lastAction: 'wave', lastEvent: 'idle',
      awayActions: [{ what: 'SECRET_LIFE' }], lastDone: { key: 'SECRET_KEY' },
    },
    curiosity: { phase: 'idle', app: 'SECRET_APP' },
    computer: {
      active: true, leaseId: 'lease-secret', serverTime: T0,
      task: {
        id: 'ct-1', source: 'mobile', state: 'running', active: true, step: 2, totalSteps: 5,
        summary: '正在打开 C:\\Users\\me\\secret.txt 和 https://example.test/x 后输入 SECRET',
        code: '', reason: '', startedAt: 1, endedAt: 0, updatedAt: 2, remainingMs: 600000, text: 'SECRET_TASK_BODY',
      },
    },
    assets: { available: true, id: 'genzai-pet-assets', version: 'pet-v1-abcdef123456', count: 2, totalBytes: 10, forms: ['pro', 'flash', 'whale'] },
    commands: { actions: ['idle', 'wave', 'chain:desk-corner-rice'], expressions: ['smile', 'laugh'] },
    cooldowns: {
      pose: { until: T0 + 5000, remainingMs: 4000 },
      expression: { until: T0 + 6000, remainingMs: 3000 },
      click: { until: T0 + 1000, remainingMs: 500 },
    },
    mutedUntil: 0,
    rate: { used: 1, perHour: 6 },
  };
}

/** 真 pet-brain + 真 computer-lease + 假 supervisor/主循环（照 test-pet-s9 的夹具，尽量小）。 */
function makeTaskHarness() {
  const dir = tempDir('genzai-pm-brain-');
  const charDir = path.join(dir, 'character');
  fs.mkdirSync(charDir, { recursive: true });
  const clock = { now: T0 };
  const cancelled = [];
  const handlers = new Map();
  const agent = { id: 's-main', ctx: { isMain: true }, cancel(cause, options) { cancelled.push({ cause, options }); } };
  const other = { id: 's-other', ctx: {} };
  const ctx = {
    on(event, listener) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(listener);
      return () => {};
    },
    get(name) {
      if (name === 'agentPresets') return { composedPreset: (agentCtx) => (agentCtx && agentCtx.isMain ? 'genzai-main' : 'standard') };
      if (name === 'cuaPrograms') return { release: () => Promise.resolve() };
      return null;
    },
    agents: { list: () => [agent, other], get: (id) => (id === agent.id ? agent : id === other.id ? other : null) },
  };
  const settings = { computer: { leaseMinutes: 15, idleMinutes: 2, taskMinutes: 10, maxSteps: 20, approvalSeconds: 60, pauseWhileUserActive: true } };
  const service = createComputerLeaseService({
    stateDir: dir, ctx, getSettings: () => settings, getCharacterId: () => 'char-m', now: () => clock.now,
  });
  service.start();
  const deliverCalls = [];
  const sup = { main: { running: true, waiting: true, turnActive: false }, work: {}, paint: {} };
  const supervisor = {
    status: () => ({ ok: true, ready: true, character: { id: 'char-m', name: '小测' }, ...sup }),
    mainStatus: () => sup.main,
    deliverConsole: async (text, opts) => { deliverCalls.push({ text, opts }); return { ok: true, mode: 'wait' }; },
  };
  const petApi = {
    setPhase: () => {}, setPetState: () => {}, computer: service,
    menuReport: () => ({ idleMs: 0, backend: 'frame', form: 'flash', formFlashAvailable: true, visible: true, stale: false, at: clock.now }),
  };
  const chat = {
    roleInfo: () => ({ id: 'char-m', name: '小测', dir: charDir }),
    status: () => ({ chat: {} }),
    emit: () => {},
    memoryCandidates: () => [],
  };
  const desk = {
    stateForPage: () => ({ ok: true, focus: false, locked: false, last: null }),
    desktopBriefSnapshot: () => ({ ok: false }),
  };
  const brain = createPetBrainService({
    stateDir: dir, petRuntime: { status: () => ({ running: true }) }, petChat: chat, petDesktop: desk,
    gateEvents: { snapshot: () => ({ events: [] }) }, getSupervisor: () => supervisor, getPetApi: () => petApi,
    innerRefreshMs: 0, now: () => clock.now, pluginLog: () => {}, desktopDir: '',
  });
  return { dir, charDir, clock, service, brain, deliverCalls, petApi, supervisor, cancelled };
}

const envBackup = { GENZAI_DATA_HOME: process.env.GENZAI_DATA_HOME };
try {
  // ══════════════════════════════════════════════════════════════════════
  console.log('## 1. 素材包 manifest 纯契约：校验/版本/公开视图/路径白名单');
  {
    ok(petAssetFileOk('flash/idle.webm') && petAssetFileOk('flash/sub/idle.webm'), '合法相对路径通过');
    for (const bad of ['../x.webm', 'flash/../x.webm', '/flash/idle.webm', 'C:/flash/idle.webm', 'flash\\idle.webm', 'flash/evil.exe', '', 'flash//idle.webm']) {
      ok(!petAssetFileOk(bad), `非法路径拒绝：${bad}`);
    }
    ok(/^[a-z0-9]{64}$/.test(petAssetSha256('abc')), 'sha256 hex');
    eq(petAssetVersionOf([{ id: 'b', sha256: '2' }, { id: 'a', sha256: '1' }]), petAssetVersionOf([{ id: 'a', sha256: '1' }, { id: 'b', sha256: '2' }]), '版本与条目顺序无关');
    ok(petAssetVersionOf([{ id: 'a', sha256: '1' }]) !== petAssetVersionOf([{ id: 'a', sha256: '2' }]), '内容变 → 版本变');

    const data = makeSourceFixture();
    const plan = planPetAssetPack({ dataHome: data });
    ok(plan.ok === true, 'fixture 计划生成', JSON.stringify(plan).slice(0, 200));
    const manifest = plan.manifest;
    eq(manifest.id, PET_ASSET_PACK_ID, '素材包 id');
    eq(manifest.version, petAssetVersionOf(manifest.entries), '版本由 entries 派生');
    eq(manifest.entries.length, 13, 'fixture 条目数（flash 3+preview / pro 5+preview / whale 3）');
    ok(validatePetAssetManifest(manifest).ok === true, '生成物通过校验');
    eq(validatePetAssetManifest({ ...manifest, schema: 2 }).ok, false, 'schema 不支持 → 拒');
    eq(validatePetAssetManifest({ ...manifest, id: 'other' }).ok, false, 'id 不对 → 拒');
    eq(validatePetAssetManifest({ ...manifest, version: 'pet-v1-000000000000' }).ok, false, '版本与内容不一致 → 拒');
    eq(validatePetAssetManifest({ ...manifest, generatedAt: 'not-a-date' }).ok, false, 'generatedAt 不合法 → 拒');
    {
      const copy = JSON.parse(JSON.stringify(manifest));
      copy.entries[0].file = '../outside.webm';
      eq(validatePetAssetManifest(copy).ok, false, '条目路径穿越 → 拒');
      const copy2 = JSON.parse(JSON.stringify(manifest));
      copy2.entries[0].mime = 'text/html';
      eq(validatePetAssetManifest(copy2).ok, false, 'mime 与扩展名不一致 → 拒');
      const copy3 = JSON.parse(JSON.stringify(manifest));
      copy3.entries[0].sha256 = 'zz';
      eq(validatePetAssetManifest(copy3).ok, false, 'sha 非法 → 拒');
      const copy4 = JSON.parse(JSON.stringify(manifest));
      copy4.entries[0].bytes = PET_ASSET_MAX_FILE_BYTES + 1;
      eq(validatePetAssetManifest(copy4).ok, false, '单文件超限 → 拒（版本检查前）');
      const copy5 = JSON.parse(JSON.stringify(manifest));
      copy5.entries[1].id = copy5.entries[0].id;
      eq(validatePetAssetManifest(copy5).ok, false, '条目 id 重复 → 拒');
      const copy6 = JSON.parse(JSON.stringify(manifest));
      copy6.forms.pro.default = 'nope-id';
      eq(validatePetAssetManifest(copy6).ok, false, '形态 default 引用不存在 → 拒');
      const copy7 = JSON.parse(JSON.stringify(manifest));
      copy7.forms.flash.actions = { wave: 'pro-idle' };
      eq(validatePetAssetManifest(copy7).ok, false, '形态动作引用别的形态 → 拒');
      const copy8 = JSON.parse(JSON.stringify(manifest));
      copy8.entries = Array.from({ length: 7 }, (_, i) => ({
        id: `flash-big-${i}`, form: 'flash', kind: 'video', file: `flash/big${i}.webm`, mime: 'video/webm',
        bytes: PET_ASSET_MAX_FILE_BYTES, sha256: '0'.repeat(64), label: '大', loop: true, oneShot: false,
      }));
      copy8.version = petAssetVersionOf(copy8.entries);
      eq(validatePetAssetManifest(copy8).ok, false, '总字节超预算 → 拒');
      ok(PET_ASSET_MAX_TOTAL_BYTES < 7 * PET_ASSET_MAX_FILE_BYTES, 'fixture 预算关系正确');
    }
    const pub = publicPetAssetManifest(manifest);
    const pubJson = JSON.stringify(pub);
    ok(!pubJson.includes('"file"') && !pubJson.includes('"source"'), '公开视图不带 file/source');
    ok(!pubJson.includes(path.resolve(data)) && !pubJson.includes('C:\\\\') && !pubJson.includes('C:/should'), '公开视图不带绝对路径');
    eq(pub.count, 13, '公开视图 count');
    eq(pub.totalBytes, manifest.entries.reduce((sum, entry) => sum + entry.bytes, 0), '公开视图 totalBytes');
    eq(pub.entries.find((entry) => entry.id === 'flash-idle').bytes, Buffer.byteLength('FLASH-IDLE-DATA'), '条目 bytes 一致');
    eq(pub.forms.flash.default, 'flash-idle', 'flash 默认条目');
    eq(pub.forms.flash.actions.wave, 'flash-walk', 'flash 语义动作映射（skin wave→walk）');
    eq(pub.forms.flash.expressions.laugh, 'flash-expr-smile', 'flash 夸张表情 → 基础表情素材');
    eq(pub.forms.flash.expressions.normal, 'flash-idle', 'normal 回落默认');
    eq(pub.forms.flash.expressions.sweat, 'flash-idle', 'fixture 缺 sleepy → 近似映射回落默认（不假装）');
    eq(pub.forms.pro.expressions.soul, 'pro-idle', 'fixture 缺 sleepy → pro 夸张表情回落默认（不假装）');
    eq(pub.forms.pro.expressions.closed, 'pro-idle', 'pro 缺 sleepy 素材时回落默认（不假装支持）');
    eq(pub.forms.pro.expressionFx.soul, 'soul', '夸张表情 fx 名');
    eq(pub.forms.pro.actions.wave, 'pro-celebrate', 'pro 语义动作映射（skin wave→celebrate）');
    eq(pub.forms.pro.actions.hold, undefined, 'pro 未纳入的 frame 不在映射里');
    eq(pub.forms.whale.default, 'whale-base', '鲸鱼默认');
    eq(pub.forms.whale.blink, 'whale-blink', '鲸鱼眨眼条目');
    eq(pub.forms.whale.meta, 'whale-meta', '鲸鱼参数条目');
    eq(pub.forms.whale.anim.tail.rootX, 0.72, '鲸鱼摆尾参数');
    eq(pub.forms.whale.anim.blink.durationMs, 120, '鲸鱼眨眼参数');
    eq(pub.licenses.flash.commercialUse, true, '许可来自 skin（flash）');
    eq(pub.licenses.whale.commercialUse, true, '许可来自 whale skin');
    ok(!('sources' in pub.licenses.flash), '许可里的 sources 不透传');
    eq(pub.entries.find((entry) => entry.id === 'flash-walk').loop, true, '视频条目带 loop');
    eq(pub.entries.find((entry) => entry.id === 'flash-walk').oneShot, false, '视频条目带 oneShot');
    eq(petAssetSummary(manifest).available, true, '摘要 available');
    eq(petAssetSummary(manifest).count, 13, '摘要 count');
    eq(petAssetSummary(null).available, false, '无 manifest 摘要 available:false');
    // P72-S9：旧 packs/flash + skins/flash 已归档 → 新源只生成 pro/whale（flash 形态可选；新 flash 走独立 motion 素材）。
    {
      const noFlashData = makeSourceFixture();
      fs.rmSync(path.join(noFlashData, 'pet', 'packs', 'flash'), { recursive: true, force: true });
      fs.rmSync(path.join(noFlashData, 'pet', 'skins', 'flash'), { recursive: true, force: true });
      fs.rmSync(path.join(noFlashData, 'pet', 'skins', 'genzai-whale'), { recursive: true, force: true });
      const p2 = planPetAssetPack({ dataHome: noFlashData });
      ok(p2.ok === true && !p2.manifest.forms.flash && Boolean(p2.manifest.forms.pro) && Boolean(p2.manifest.forms.whale), 'P72-S9：无旧 flash 源时只生成 pro/whale 形态（flash 旧帧可选，不再必需）');
      ok(p2.ok === true && p2.manifest.entries.every((entry) => entry.form !== 'flash') && p2.manifest.entries.length === 9, 'P72-S9：无旧 flash 源 → 9 条（pro 5+preview / whale 3）/ 无 flash 帧条目');
      ok(p2.ok === true && validatePetAssetManifest(p2.manifest).ok === true, 'P72-S9：pro/whale 两形态清单通过校验');
    }
  }

  // ══════════════════════════════════════════════════════════════════════
  console.log('## 2. 构建器 + 读取器：写出/幂等/--check/按 id 取/篡改与缺包降级');
  const dataHome = makeSourceFixture();
  const plan = planPetAssetPack({ dataHome });
  ok(plan.ok === true, '计划（b）');
  const out = tempDir('genzai-pm-pack-');
  const written = writePetAssetPack({ out, plan });
  ok(written.ok === true && written.written === 13 && written.kept === 0, '写出全部条目');
  eq(written.version, plan.manifest.version, '写出返回版本');
  const writtenAgain = writePetAssetPack({ out, plan });
  ok(writtenAgain.ok === true && writtenAgain.written === 0 && writtenAgain.kept === 13, '内容没变 → 重跑只复用不重写');
  const checked = checkPetAssetPack({ out, plan });
  ok(checked.ok === true && checked.count === 13 && checked.version === plan.manifest.version, '--check 通过');
  const diskManifest = JSON.parse(readAt(out, 'manifest.json'));
  eq(diskManifest.version, plan.manifest.version, '落盘 manifest 版本');
  const reader = createMobilePetAssetReader({ root: out });
  {
    const summary = reader.summary();
    ok(summary.available === true && summary.count === 13 && summary.version === plan.manifest.version, '读取器摘要（无路径）');
    ok(!JSON.stringify(summary).includes(path.resolve(out)), '摘要不含路径');
    const pub = reader.publicManifest();
    ok(pub.ok === true && pub.manifest.action === undefined && pub.manifest.entries.length === 13, '读取器公开清单');
    ok(!JSON.stringify(pub.manifest).includes('"file"'), '读取器公开清单无 file');
    const got = reader.resolve('flash-idle');
    ok(got.ok === true && got.mime === 'video/webm' && got.bytes === Buffer.byteLength('FLASH-IDLE-DATA'), '按 id 取 flash-idle');
    eq(got.data.toString(), 'FLASH-IDLE-DATA', '取回字节一致');
    eq(got.sha256, petAssetSha256('FLASH-IDLE-DATA'), '取回 sha 一致');
    eqCode(reader.resolve('../manifest.json'), 'PET_ASSET_NOT_FOUND', '路径穿越 id → 不存在');
    eqCode(reader.resolve('nope'), 'PET_ASSET_NOT_FOUND', '未知 id → 不存在');
    eqCode(reader.resolve(''), 'PET_ASSET_NOT_FOUND', '空 id → 不存在');
    eqCode(reader.resolve('__proto__'), 'PET_ASSET_NOT_FOUND', '__proto__ → 不存在');
  }
  {
    // 篡改：大小/内容变 → PET_ASSET_CORRUPT；恢复后可再取
    writeAt(out, 'flash/walk.webm', 'TAMPERED-LONGER-BYTES');
    eqCode(reader.resolve('flash-walk'), 'PET_ASSET_CORRUPT', '文件被改 → 校验失败');
    const badPlan = checkPetAssetPack({ out, plan });
    eqCode(badPlan, 'PET_ASSETS_CORRUPT', '--check 发现篡改');
    writeAt(out, 'flash/walk.webm', 'FLASH-WALK-DATA');
    ok(reader.resolve('flash-walk').ok === true, '恢复后能取');
    ok(checkPetAssetPack({ out, plan }).ok === true, '恢复后 --check 通过');
  }
  {
    // 缺 manifest / 非 JSON / 结构坏
    const emptyRoot = path.join(tempDir('genzai-pm-empty-'), 'pet-assets');
    const emptyReader = createMobilePetAssetReader({ root: emptyRoot });
    ok(emptyReader.summary().available === false && emptyReader.summary().code === 'PET_ASSETS_MISSING', '缺包摘要 → PET_ASSETS_MISSING');
    eqCode(emptyReader.publicManifest(), 'PET_ASSETS_MISSING', '缺包公开清单 → PET_ASSETS_MISSING');
    eqCode(emptyReader.resolve('flash-idle'), 'PET_ASSETS_MISSING', '缺包取素材 → PET_ASSETS_MISSING');
    const broken = tempDir('genzai-pm-broken-');
    writeAt(broken, 'manifest.json', 'not json');
    eqCode(createMobilePetAssetReader({ root: broken }).summary(), 'PET_ASSETS_CORRUPT', 'manifest 不是 JSON → 坏包');
    writeAt(broken, 'manifest.json', JSON.stringify({ ...plan.manifest, version: 'pet-v1-000000000000' }));
    eqCode(createMobilePetAssetReader({ root: broken }).summary(), 'PET_ASSETS_CORRUPT', 'manifest 版本不对 → 坏包');
  }
  {
    let threw = false;
    try { planPetAssetPack({ dataHome: tempDir('genzai-pm-nosrc-') }); } catch { threw = true; }
    ok(threw, '源素材缺失 → 构建器报错（不写半包）');
  }

  // ══════════════════════════════════════════════════════════════════════
  console.log('## 3. 快照纯逻辑：白名单/脱敏/rev；电脑任务摘要');
  {
    eq(sanitizePetStatusText('  a\n b\tc  ', 20), 'a b c', '摘要压空白');
    ok(!sanitizePetStatusText('看 C:\\Users\\me\\secret.txt 和 https://x.test/y', 120).includes('secret'), '摘要擦 Windows 路径');
    ok(!sanitizePetStatusText('看 C:\\Users\\me\\secret.txt 和 https://x.test/y', 120).includes('http'), '摘要擦 URL');
    eq(Array.from(sanitizePetStatusText('一二三四五六', 4)).length, 4, '摘要按码点截断');
    const tv = sanitizePetTaskView({ id: 'ct-1', source: 'mobile', state: 'running', active: true, step: 2, totalSteps: 5, summary: 'x\\y', text: 'SECRET', remainingMs: 999 });
    ok(tv && tv.id === 'ct-1' && tv.state === 'running' && tv.step === 2 && tv.totalSteps === 5, '任务摘要白名单字段');
    ok(!('text' in tv) && !('remainingMs' in tv), '任务摘要不带正文/剩余毫秒');
    eq(sanitizePetTaskView({ state: 'evil', step: -5, totalSteps: 999 }).state, 'idle', '未知任务态 → idle');
    eq(sanitizePetTaskView({ state: 'done', step: -5, totalSteps: 999 }).step, 0, '步数夹紧');
    eq(sanitizePetTaskView({ state: 'done', totalSteps: 999 }).totalSteps, 50, '总步数夹紧');

    const raw = makeRawSnapshotInput();
    const snap = buildPetSnapshot(raw);
    eq(snap.schema, PET_SYNC_SCHEMA, '快照 schema');
    eq(snap.form, 'flash', '形态');
    eq(snap.bodyForm, 'flash', '身体形态');
    eq(snap.activity.motion, 'wave', '当前动作（activity，不与响应 action 撞名）');
    eq(snap.state.phase, 'idle', '相位');
    eq(snap.inner.mood, 'happy', '心情摘要');
    ok(!('happiness' in snap.inner.labels) === false && snap.inner.labels.happiness === '高', 'inner labels 白名单');
    eq(snap.life.phase, 'active', '生活相位');
    eq(snap.curiosity.phase, 'idle', '好奇相位');
    eq(snap.computer.leaseActive, true, '电脑租约有效');
    eq(snap.computer.task.state, 'running', '电脑任务态');
    eq(snap.computer.task.step, 2, '电脑任务步数');
    eq(snap.assets.available, true, '素材摘要');
    eq(snap.commands.actions.includes('chain:desk-corner-rice'), true, '动作链 id 可下发');
    eq(snap.cooldowns.poseUntil, T0 + 5000, '冷却用稳定 until（不用会每秒变的剩余毫秒）');
    eq(snap.cooldowns.moveUntil, 0, '没有移动冷却 → 0');
    eq(snap.mutedUntil, 0, '安静截止');
    eq(snap.rate.used, 1, '说话额度');
    eq(snap.minPollMs, PET_SYNC_MIN_POLL_MS, '最慢轮询提示');
    const text = JSON.stringify(snap);
    for (const secret of ['SECRET_TITLE', 'SECRET_WINDOW', 'SECRET_HINT', 'SECRET_TEXT', 'SECRET_ACK', 'SECRET_INNER', 'SECRET_LIFE', 'SECRET_KEY', 'SECRET_APP', 'SECRET_TASK_BODY', 'host.json', 'lease-secret']) {
      ok(!text.includes(secret), `快照不泄露：${secret}`);
    }
    ok(!text.includes('C:\\\\Users') && !text.includes('https://example.test'), '任务摘要/报告路径+URL 被擦');
    ok(!text.includes('remainingMs'), '快照不含剩余毫秒（rev 稳定）');
    ok(!('hints' in snap.state) && !('hints' in (snap.state || {})), '不转发 hints');
    ok(!('report' in snap) && !('lastAck' in snap), '不整包转发 report/lastAck');
    eq(snap.rev, petSnapshotRev(snap), 'rev 可由快照复算');
    const raw2 = makeRawSnapshotInput();
    raw2.report.at = T0 - 5000;
    raw2.state.updatedAt = T0 + 12345;
    raw2.computer.task.remainingMs = 1;
    raw2.now = T0 + 99999;
    eq(buildPetSnapshot(raw2).rev, snap.rev, '时间戳/剩余毫秒变 → rev 不变');
    const raw3 = makeRawSnapshotInput();
    raw3.report.form = 'pro';
    ok(buildPetSnapshot(raw3).rev !== snap.rev, '形态变 → rev 变');
    const raw4 = makeRawSnapshotInput();
    raw4.report.form = 'unknown-form';
    eq(buildPetSnapshot(raw4).form, 'flash', '未知形态回落 lastAck.form 而不是透传');
    const raw5 = makeRawSnapshotInput();
    raw5.report = {};
    raw5.lastAck = {};
    raw5.computer = null;
    raw5.assets = { available: false, code: 'PET_ASSETS_MISSING' };
    const snap5 = buildPetSnapshot(raw5);
    eq(snap5.form, '', '没有上报/回执 → 形态空');
    eq(snap5.computer.leaseActive, false, '没有电脑服务 → 未授权');
    eq(snap5.computer.task, null, '没有任务 → null');
    eq(snap5.assets.available, false, '素材不可用');
    eq(snap5.assets.code, 'PET_ASSETS_MISSING', '素材不可用码');
  }

  // ══════════════════════════════════════════════════════════════════════
  console.log('## 4. mobile-pet 桥：status/assets/action/expression/task + 幂等 + 失败透传');
  const pageFixture = () => ({
    state: { phase: 'idle', mood: 'calm', quiet: false, allowed: true, lastEvent: { kind: 'click', at: T0 - 500 }, updatedAt: T0, hints: ['SECRET_HINT'] },
    inner: { available: true, mood: 'happy', expression: 'smile', talkBias: 'normal', approach: 'normal', labels: { happiness: '高' }, reactions: { pat: 'smile' }, planDueSoon: false, signature: 'sig' },
    life: { phase: 'active', away: false, lastAction: 'wave', lastEvent: 'idle' },
    curiosity: { phase: 'idle' },
    cooldowns: { pose: { until: T0 + 4000, remainingMs: 4000 }, expression: { until: T0 + 3000, remainingMs: 3000 }, click: { until: T0 + 1000 } },
    mutedUntil: 0,
    rate: { used: 2, perHour: 6 },
    lastAck: { form: 'flash' },
  });
  // release-privacy:allow local-abs-path 脱敏测试用的假 Windows 路径，不对应真实文件
  const computerFixture = () => ({
    active: true,
    task: {
      id: 'ct-abc', source: 'mobile', state: 'running', active: true, step: 2, totalSteps: 5,
      summary: '进行中 C:\\secret.txt https://x.test/y', code: '', reason: '', startedAt: 1, endedAt: 0, updatedAt: 2,
      remainingMs: 600000, text: 'SECRET_TASK_TEXT',
    },
  });
  function makeBridgeHarness({
    online = true, assetsReader = reader, homePetResult = null, dispatchResult = null,
    report = {}, computerStatus = undefined, page = pageFixture(), reportAgeMs = 1000, role = { id: 'char-m', name: '小测' },
  } = {}) {
    const calls = { homePet: [], dispatch: [], audits: [] };
    const nowBox = { now: T0 + 10_000 };
    const brain = {
      stateForPage: () => (typeof page === 'function' ? page() : page),
      homePet: (arg) => {
        calls.homePet.push(arg);
        return typeof homePetResult === 'function' ? homePetResult(arg) : homePetResult;
      },
      dispatchComputerTask: async (arg) => {
        calls.dispatch.push(arg);
        return typeof dispatchResult === 'function' ? dispatchResult(arg) : dispatchResult;
      },
    };
    const petApi = {
      menuReport: () => ({
        at: nowBox.now - reportAgeMs, form: 'flash', bodyForm: 'flash', formFlashAvailable: true, formFlashReason: '',
        action: 'wave', live2dMotion: '', live2dExpression: '', chain: '', chainActive: false, flying: false, visible: true,
        title: 'SECRET_TITLE', backend: 'frame', ...report,
      }),
    };
    const computer = { status: () => (computerStatus === undefined ? computerFixture() : computerStatus) };
    const runtime = { status: () => ({ running: online, hostFile: 'C:\\secret\\host.json' }) };
    const bridge = createMobilePetBridge({
      getBrain: () => brain, getPetApi: () => petApi, getComputer: () => computer, getRuntime: () => runtime,
      getCurrentCharacter: () => role, assets: assetsReader, audit: (event) => calls.audits.push(event), now: () => nowBox.now,
    });
    return { bridge, calls, nowBox, brain };
  }
  const SESSION = { deviceId: 'dev-1' };
  {
    const h = makeBridgeHarness();
    const res = await h.bridge.onAction({ action: 'pet.status', payload: {}, session: SESSION });
    ok(res.ok === true && res.payload.action === 'pet.status', 'pet.status 成功', JSON.stringify(res).slice(0, 400));
    const snap = res.payload;
    eq(snap.schema, PET_SYNC_SCHEMA, 'status schema');
    eq(snap.online, true, 'online');
    eq(snap.responsive, true, 'responsive（1 秒前上报）');
    eq(snap.form, 'flash', 'form');
    eq(snap.activity.motion, 'wave', 'motion');
    eq(snap.inner.mood, 'happy', 'inner mood');
    eq(snap.computer.task.state, 'running', '任务态');
    eq(snap.assets.version, plan.manifest.version, '素材版本');
    eq(snap.cooldowns.poseUntil, T0 + 4000, '冷却 until');
    eq(snap.serverTime, h.nowBox.now, 'serverTime');
    eq(snap.reportAgeMs, 1000, 'reportAgeMs');
    eq(snap.minPollMs, PET_SYNC_MIN_POLL_MS, 'minPollMs');
    ok(!JSON.stringify(snap).includes('SECRET'), '桥快照不泄露（标题/正文）');
    ok(!JSON.stringify(snap).includes('C:\\\\secret.txt'), '任务摘要擦路径');
    const again = await h.bridge.onAction({ action: 'pet.status', payload: { since: snap.rev }, session: SESSION });
    ok(again.ok === true && again.payload.unchanged === true && again.payload.rev === snap.rev, 'since 命中 → unchanged');
    ok(!('form' in again.payload) && !('computer' in again.payload), 'unchanged 只回游标/时间，不下整包');
    eq(again.payload.serverTime, h.nowBox.now, 'unchanged 带 serverTime');
    const wrong = await h.bridge.onAction({ action: 'pet.status', payload: { since: 'r-deadbeefdeadbeef' }, session: SESSION });
    ok(wrong.payload.unchanged !== true && wrong.payload.form === 'flash', 'since 不匹配 → 回整包');
    eq(h.calls.audits.length, 0, 'status 轮询不写审计（不刷 audit.jsonl）');
  }
  {
    const h = makeBridgeHarness({ online: false });
    const res = await h.bridge.onAction({ action: 'pet.status', payload: {}, session: SESSION });
    eq(res.payload.online, false, '桌宠没跑 → online:false');
    eq(res.payload.responsive, false, '桌宠没跑 → responsive:false');
    const stalePage = pageFixture();
    stalePage.lastAck = {};
    const h2 = makeBridgeHarness({ reportAgeMs: 300_000, page: stalePage });
    const res2 = await h2.bridge.onAction({ action: 'pet.status', payload: {}, session: SESSION });
    eq(res2.payload.form, '', '上报过期（>2 分钟）→ 不把旧形态当现状');
    eq(res2.payload.responsive, false, '上报过期 → responsive:false');
    eq(res2.payload.reportAgeMs, 300_000, 'reportAgeMs 给客户端判断');
  }
  {
    const h = makeBridgeHarness({ assetsReader: reader });
    const res = await h.bridge.onAction({ action: 'pet.assets', payload: {}, session: SESSION });
    ok(res.ok === true && res.payload.action === 'pet.assets', 'pet.assets 成功');
    ok(Array.isArray(res.payload.entries) && res.payload.entries.length === 13, 'pet.assets 带条目');
    ok(!('file' in res.payload.entries[0]) && !JSON.stringify(res.payload).includes('"file"'), 'pet.assets 无文件路径');
    eq(res.payload.forms.pro.default, 'pro-idle', 'pet.assets 形态表');
    eq(h.calls.audits.length, 1, 'pet.assets 审计一次');
    eq(h.calls.audits[0].action, 'pet-assets', '审计动作名');
    eq(h.calls.audits[0].meta.version, plan.manifest.version, '审计只记版本/数量');
    const emptyReader = createMobilePetAssetReader({ root: path.join(tempDir('genzai-pm-nopack-'), 'pet-assets') });
    const h2 = makeBridgeHarness({ assetsReader: emptyReader });
    const miss = await h2.bridge.onAction({ action: 'pet.assets', payload: {}, session: SESSION });
    eqCode(miss, 'PET_ASSETS_MISSING', '缺素材包 → PET_ASSETS_MISSING');
    const h3 = makeBridgeHarness({ assetsReader: null });
    eqCode(await h3.bridge.onAction({ action: 'pet.assets', payload: {}, session: SESSION }), 'PET_ASSETS_MISSING', '未接读取器 → PET_ASSETS_MISSING');
  }
  {
    const h = makeBridgeHarness({
      homePetResult: (arg) => ({
        ok: true, action: arg.action, remaining: 5, backend: 'frame', mode: 'frame', degraded: false,
        ...(arg.action === 'expression' ? { expression: 'laugh', fx: 'laugh' } : {}),
        directive: { id: 7, kind: arg.action, secret: 'SECRET_DIRECTIVE' },
      }),
    });
    const res = await h.bridge.onAction({ action: 'pet.action', payload: { motion: 'wave', seconds: 4, clientId: 'act-1' }, session: SESSION });
    ok(res.ok === true && res.payload.action === 'pet.result' && res.payload.kind === 'action', 'pet.action 成功回执');
    eq(h.calls.homePet.length, 1, '调用 homePet 一次');
    const call = h.calls.homePet[0];
    eq(call.action, 'pose', '手机动作 → homePet pose（走全部互锁/冷却）');
    eq(call.motion, 'wave', 'motion 透传');
    eq(call.source, 'mobile', 'source=mobile');
    eq(call.seconds, 4, 'seconds 透传');
    eq(res.payload.motion, 'wave', '回执 motion');
    eq(res.payload.backend, 'frame', '回执 backend');
    eq(res.payload.mode, 'frame', '回执 mode');
    eq(res.payload.remaining, 5, '回执额度');
    ok(!('directive' in res.payload) && !JSON.stringify(res.payload).includes('SECRET_DIRECTIVE'), '不回内部 directive');
    const dup = await h.bridge.onAction({ action: 'pet.action', payload: { motion: 'wave', seconds: 4, clientId: 'act-1' }, session: SESSION });
    ok(dup.ok === true && dup.payload.duplicate === true && dup.payload.motion === 'wave', '同设备同 clientId 重发 → duplicate');
    eq(h.calls.homePet.length, 1, 'duplicate 不再 enqueue');
    const otherDev = await h.bridge.onAction({ action: 'pet.action', payload: { motion: 'wave', clientId: 'act-1' }, session: { deviceId: 'dev-2' } });
    ok(otherDev.ok === true && otherDev.payload.duplicate === undefined, '不同设备同 clientId 不互吞');
    eq(h.calls.homePet.length, 2, '不同设备会再 enqueue（冷却在 brain 里）');
    const noId = await h.bridge.onAction({ action: 'pet.action', payload: { motion: 'pat' }, session: SESSION });
    ok(noId.ok === true && noId.payload.duplicate === undefined, '不带 clientId 也可用（不缓存幂等）');
    eq(h.calls.homePet.length, 3, '无 clientId 不缓存');
    eq(h.calls.audits.filter((item) => item.action === 'pet-action' && item.ok === true).length, 3, '成功命令审计 3 条');
    eq(h.calls.audits[0].meta.motion, 'wave', '审计记动作名');
    ok(!JSON.stringify(h.calls.audits).includes('SECRET'), '审计不含内部 payload/标题');
  }
  {
    const exprResult = () => ({
      ok: true, action: 'expression', remaining: 4, backend: 'live2d', mode: 'live2d', degraded: false,
      expression: 'laugh', fx: 'laugh', directive: { id: 9, kind: 'expression' },
    });
    const h = makeBridgeHarness({ homePetResult: exprResult });
    const res = await h.bridge.onAction({ action: 'pet.expression', payload: { expression: 'laugh', seconds: 3, clientId: 'exp-1' }, session: SESSION });
    ok(res.ok === true && res.payload.kind === 'expression', 'pet.expression 成功回执');
    eq(h.calls.homePet[0].action, 'expression', 'homePet action=expression');
    eq(h.calls.homePet[0].expression, 'laugh', 'expression 透传');
    eq(h.calls.homePet[0].source, 'mobile', 'expression source=mobile');
    eq(h.calls.homePet[0].seconds, 3, 'expression seconds');
    eq(res.payload.expression, 'laugh', '回执规范表情');
    eq(res.payload.fx, 'laugh', '回执 fx');
    eq(res.payload.degraded, false, '回执 degraded');
    const dup = await h.bridge.onAction({ action: 'pet.expression', payload: { expression: 'laugh', clientId: 'exp-1' }, session: SESSION });
    ok(dup.ok === true && dup.payload.duplicate === true, '表情幂等');
    eq(h.calls.homePet.length, 1, '表情 duplicate 不再调 brain');
    // 皮肤不支持 / 未知表情 → 宿主 code/error/hint 原样回（不假装支持）
    const h2 = makeBridgeHarness({ homePetResult: { ok: false, action: 'expression', code: 'PET_EXPRESSION_UNSUPPORTED', error: '当前皮肤（frame）没有表情「star」', hint: '换一个' } });
    const unsupported = await h2.bridge.onAction({ action: 'pet.expression', payload: { expression: 'star' }, session: SESSION });
    eqCode(unsupported, 'PET_EXPRESSION_UNSUPPORTED', '不支持的表情 → 宿主 code 透传');
    ok(/换一个/.test(unsupported.hint), 'hint 透传');
    eq(h2.calls.audits[0].ok, false, '失败命令也审计');
    ok(!JSON.stringify(h2.calls.audits).includes('当前皮肤'), '审计不含错误正文');
    const empty = await h.bridge.onAction({ action: 'pet.expression', payload: { expression: '  ' }, session: SESSION });
    eqCode(empty, 'PET_EXPRESSION', '空表情 → PET_EXPRESSION');
    const emptyAction = await h.bridge.onAction({ action: 'pet.action', payload: {}, session: SESSION });
    eqCode(emptyAction, 'PET_MOTION', '空动作 → PET_MOTION');
    const badId = await h.bridge.onAction({ action: 'pet.action', payload: { motion: 'wave', clientId: 'bad id!' }, session: SESSION });
    eqCode(badId, 'MOBILE_ENVELOPE_MALFORMED', '非法 clientId → MOBILE_ENVELOPE_MALFORMED');
    const noDevice = await h.bridge.onAction({ action: 'pet.action', payload: { motion: 'wave' }, session: {} });
    eqCode(noDevice, 'MOBILE_DEVICE_UNKNOWN', '没有设备会话 → MOBILE_DEVICE_UNKNOWN');
    const h3 = makeBridgeHarness({ homePetResult: { ok: false, action: 'pose', code: 'PET_ACTION_COOLDOWN', error: '这个动作刚做过，3 秒后再试', hint: '移动动作 30 秒冷却' } });
    const cooldown = await h3.bridge.onAction({ action: 'pet.action', payload: { motion: 'come' }, session: SESSION });
    eqCode(cooldown, 'PET_ACTION_COOLDOWN', '冷却 → 宿主 code 透传');
    eq(cooldown.error, '这个动作刚做过，3 秒后再试', 'error 透传');
    const h4 = makeBridgeHarness({ homePetResult: { ok: false, code: 'PET_OFFLINE', error: '桌宠没在运行', hint: '先到「桌宠」页点「启动」' } });
    eqCode(await h4.bridge.onAction({ action: 'pet.action', payload: { motion: 'wave' }, session: SESSION }), 'PET_OFFLINE', '桌宠离线 → PET_OFFLINE');
    const h5 = makeBridgeHarness({ homePetResult: null });
    eqCode(await h5.bridge.onAction({ action: 'pet.action', payload: { motion: 'wave' }, session: SESSION }), 'PET_ACTION_REJECTED', 'brain 抛/空结果 → PET_ACTION_REJECTED');
    const unknown = await h.bridge.onAction({ action: 'pet.evil', payload: {}, session: SESSION });
    eqCode(unknown, 'MOBILE_ACTION_UNKNOWN', '未知 pet.* → MOBILE_ACTION_UNKNOWN');
  }
  {
    const taskResult = (arg, overrides = {}) => ({
      ok: true, kind: 'computer-task', taskId: 'ct-abc123', duplicate: false,
      task: { id: 'ct-abc123', source: 'mobile', state: 'queued', active: true, step: 0, totalSteps: 5, summary: '', code: '', reason: '', startedAt: 0, endedAt: 0, updatedAt: T0, text: 'SECRET_TASK_TEXT' },
      delivery: { mode: 'wait', deferred: false, mainOff: false, secret: 'SECRET_DELIVERY' },
      receipt: 'desktop 专用：要停就在桌宠菜单再点「电脑权限」图标（右键不会自动收回）',
      ...overrides,
    });
    const h = makeBridgeHarness({ dispatchResult: (arg) => taskResult(arg) });
    const res = await h.bridge.onAction({ action: 'pet.task', payload: { text: '打开记事本，输入 hello', clientId: 'task-1' }, session: SESSION });
    ok(res.ok === true && res.payload.action === 'pet.task' && res.payload.kind === 'computer-task', 'pet.task 成功');
    eq(h.calls.dispatch.length, 1, '调用 dispatchComputerTask 一次');
    eq(h.calls.dispatch[0].text, '电脑任务：打开记事本，输入 hello', '没有前缀 → 补「电脑任务：」');
    eq(h.calls.dispatch[0].source, 'mobile', 'dispatch source=mobile');
    eq(h.calls.dispatch[0].clientId, 'task-1', 'clientId 透传');
    eq(res.payload.taskId, 'ct-abc123', '回执任务号');
    eq(res.payload.task.state, 'queued', '回执任务态');
    ok(!JSON.stringify(res.payload).includes('SECRET'), '回执不含任务正文/内部字段');
    ok(!/右键/.test(res.payload.receipt) && /进度会同步/.test(res.payload.receipt), '手机回执用手机口径（桌面右键文案不照搬）');
    eq(res.payload.delivery.mode, 'wait', 'delivery 白名单 mode');
    ok(!('secret' in res.payload.delivery), 'delivery 白名单去内部字段');
    const dup = await h.bridge.onAction({ action: 'pet.task', payload: { text: '打开记事本，输入 hello', clientId: 'task-1' }, session: SESSION });
    ok(dup.ok === true && dup.payload.duplicate === true, '同 clientId 重发 → duplicate');
    eq(h.calls.dispatch.length, 1, 'duplicate 不再 dispatch');
    const prefixed = await h.bridge.onAction({ action: 'pet.task', payload: { text: '电脑任务：查看桌面', clientId: 'task-2' }, session: SESSION });
    ok(prefixed.ok === true, '已带前缀可用');
    eq(h.calls.dispatch[1].text, '电脑任务：查看桌面', '已带前缀不重复补');
    const natural = await h.bridge.onAction({ action: 'pet.task', payload: { text: '帮我用电脑打开记事本', clientId: 'task-3' }, session: SESSION });
    eq(h.calls.dispatch[2].text, '帮我用电脑打开记事本', '自然语言任务句原样投递');
    ok(natural.ok === true, '自然语言任务成功');
    // 无租约 / 忙 / 暂停 / 投递失败：宿主 code/error/hint 原样回；失败不缓存（授权后同一 clientId 可重试）
    const denied = (arg) => ({ ok: false, code: 'PET_COMPUTER_NO_LEASE', error: '还没有有效的电脑权限', hint: '点桌宠菜单第 9 个「电脑权限」授权后再派电脑任务' });
    const h2 = makeBridgeHarness({ dispatchResult: denied });
    const noLease = await h2.bridge.onAction({ action: 'pet.task', payload: { text: '打开记事本', clientId: 't-deny' }, session: SESSION });
    eqCode(noLease, 'PET_COMPUTER_NO_LEASE', '无租约 → PET_COMPUTER_NO_LEASE 透传');
    ok(/电脑权限/.test(noLease.hint), '无租约 hint 提示授权');
    eq(h2.calls.audits[0].ok, false, '失败任务审计');
    ok(!JSON.stringify(h2.calls.audits).includes('打开记事本'), '审计不记任务正文');
    eqCode(await h2.bridge.onAction({ action: 'pet.task', payload: { text: '打开记事本', clientId: 't-deny' }, session: SESSION }), 'PET_COMPUTER_NO_LEASE', '失败结果不缓存 → 再试仍走宿主');
    eq(h2.calls.dispatch.length, 2, '失败后同 clientId 可重试');
    const busy = makeBridgeHarness({ dispatchResult: { ok: false, code: 'PET_COMPUTER_TASK_BUSY', error: '已经有一个电脑任务在进行', hint: '等它做完' } });
    eqCode(await busy.bridge.onAction({ action: 'pet.task', payload: { text: '打开计算器' }, session: SESSION }), 'PET_COMPUTER_TASK_BUSY', '任务占用 → TASK_BUSY');
    const empty = await h.bridge.onAction({ action: 'pet.task', payload: { text: '   ' }, session: SESSION });
    eqCode(empty, 'PET_COMPUTER_TASK_EMPTY', '空任务 → PET_COMPUTER_TASK_EMPTY');
    const tooLong = await h.bridge.onAction({ action: 'pet.task', payload: { text: '很长的任务'.repeat(200) }, session: SESSION });
    eqCode(tooLong, 'PET_COMPUTER_TASK_TOO_LONG', '超长任务 → PET_COMPUTER_TASK_TOO_LONG');
    const noBrain = createMobilePetBridge({ getBrain: () => null, assets: reader, now: () => T0 });
    eqCode(await noBrain.onAction({ action: 'pet.task', payload: { text: '打开记事本' }, session: SESSION }), 'PET_COMPUTER_TASK_NOT_READY', '未接 brain → PET_COMPUTER_TASK_NOT_READY');
    eqCode(await noBrain.onAction({ action: 'pet.action', payload: { motion: 'wave' }, session: SESSION }), 'PET_NOT_READY', '未接 brain → pet.action PET_NOT_READY');
  }

  // ══════════════════════════════════════════════════════════════════════
  console.log('## 5. 服务端下载分支（/m/api/download 的 petAsset）：同一会话/审计/无路径/坏包');
  {
    const audits = [];
    const service = createMobileService({
      config: {},
      store: { loadServerIdentity() { return { ok: false }; }, audit(event) { audits.push(event); } },
      petAssets: reader,
    });
    const session = { deviceId: 'dev-1' };
    const got = service.download(session, { action: 'download', petAsset: 'flash-idle' });
    ok(got.ok === true && got.raw.mime === 'video/webm' && got.raw.imageId === 'flash-idle', '下载分支成功（按 id）');
    eq(got.raw.data.toString(), 'FLASH-IDLE-DATA', '下载字节一致');
    const auditRow = audits[audits.length - 1];
    eq(auditRow.action, 'pet-asset-download', '下载审计动作');
    eq(auditRow.deviceId, 'dev-1', '审计带设备 id');
    eq(auditRow.meta.asset, 'flash-idle', '审计只记素材 id');
    eq(auditRow.meta.bytes, Buffer.byteLength('FLASH-IDLE-DATA'), '审计记字节数');
    ok(!JSON.stringify(auditRow).includes('flash/idle') && !JSON.stringify(auditRow).includes('manifest'), '审计无路径/文件名');
    eqCode(service.download(session, { action: 'download', petAsset: 'nope' }), 'PET_ASSET_NOT_FOUND', '未知 id → PET_ASSET_NOT_FOUND');
    eqCode(service.download(session, { action: 'download', petAsset: '../manifest.json' }), 'PET_ASSET_NOT_FOUND', '路径穿越 → PET_ASSET_NOT_FOUND');
    writeAt(out, 'flash/walk.webm', 'TAMPERED-LONGER-BYTES');
    eqCode(service.download(session, { action: 'download', petAsset: 'flash-walk' }), 'PET_ASSET_CORRUPT', '篡改文件 → PET_ASSET_CORRUPT');
    writeAt(out, 'flash/walk.webm', 'FLASH-WALK-DATA');
    const noAssets = createMobileService({ config: {}, store: { loadServerIdentity() { return { ok: false }; }, audit() {} } });
    eqCode(noAssets.download(session, { action: 'download', petAsset: 'flash-idle' }), 'PET_ASSETS_MISSING', '未接读取器 → PET_ASSETS_MISSING');
  }

  // ══════════════════════════════════════════════════════════════════════
  console.log('## 6. 真 pet-brain + 真 computer-lease：手机派任务复用现有 console-inbox/主循环；无租约不投递');
  {
    const h = makeTaskHarness();
    const audits = [];
    const bridge = createMobilePetBridge({
      getBrain: () => h.brain, getPetApi: () => h.petApi, getComputer: () => h.service,
      getRuntime: () => ({ status: () => ({ running: true }) }),
      getCurrentCharacter: () => ({ id: 'char-m', name: '小测' }),
      assets: reader, audit: (event) => audits.push(event), now: () => h.clock.now,
    });
    const session = { deviceId: 'dev-1' };
    // 无租约：提示授权、不写收件箱、不叫醒主循环
    const denied = await bridge.onAction({ action: 'pet.task', payload: { text: '打开记事本', clientId: 'mt-0' }, session });
    eqCode(denied, 'PET_COMPUTER_NO_LEASE', '手机无租约派任务 → PET_COMPUTER_NO_LEASE');
    ok(/电脑权限/.test(denied.hint), '提示点菜单授权');
    eq(readConsoleInbox(h.charDir).items.length, 0, '无租约不写 console-inbox');
    eq(h.deliverCalls.length, 0, '无租约不叫醒主循环');
    eq(h.service.status().task, null, '无租约不建任务记录');
    // 授权后：同一 clientId 可重试（失败未缓存）
    h.service.grant({ source: 'menu' });
    const sent = await bridge.onAction({ action: 'pet.task', payload: { text: '打开记事本，输入 hello', clientId: 'mt-0' }, session });
    ok(sent.ok === true && sent.payload.action === 'pet.task' && sent.payload.kind === 'computer-task', '授权后手机派任务成功');
    ok(sent.payload.taskId && sent.payload.task?.state === 'queued', '任务 queued + 任务号');
    eq(h.service.status().task.source, 'mobile', '任务来源标 mobile');
    const inbox = readConsoleInbox(h.charDir);
    eq(inbox.items.length, 1, '手机任务写现有 console-inbox 1 条');
    ok(inbox.items[0].text.includes('【电脑任务】') && inbox.items[0].text.includes('打开记事本，输入 hello'), '收件箱是同一【电脑任务】块（含任务正文）');
    ok(inbox.items[0].text.includes('主人通过手机交给你一个电脑任务'), '消息块标明来源「手机」');
    eq(h.deliverCalls.length, 1, '经现有 supervisor.deliverConsole 叫醒 1 次');
    eq(h.deliverCalls[0].text, inbox.items[0].text, '投递内容与收件箱同一条块');
    ok(/进度会同步/.test(sent.payload.receipt) && !/右键/.test(sent.payload.receipt), '手机回执文案（不含桌面右键指引）');
    // 幂等：同 clientId 重发不重复写/不重复叫醒
    const dup = await bridge.onAction({ action: 'pet.task', payload: { text: '打开记事本，输入 hello', clientId: 'mt-0' }, session });
    ok(dup.ok === true && dup.payload.duplicate === true, '同 clientId 重发 → duplicate');
    eq(readConsoleInbox(h.charDir).items.length, 1, 'duplicate 不重复写收件箱');
    eq(h.deliverCalls.length, 1, 'duplicate 不重复叫醒');
    // 不同 clientId 同文本（15 秒内）→ 任务服务去重 duplicate（不重复执行）
    const sameText = await bridge.onAction({ action: 'pet.task', payload: { text: '打开记事本，输入 hello', clientId: 'mt-1' }, session });
    ok(sameText.ok === true && sameText.payload.duplicate === true, '同文本短窗口重复提交 → 任务服务 duplicate');
    eq(readConsoleInbox(h.charDir).items.length, 1, '任务服务去重后仍 1 条');
    eq(h.service.status().task.source, 'mobile', '任务记录来源仍 mobile');
    // 审计只有事件/短 id，无任务正文
    ok(audits.some((item) => item.action === 'pet-task' && item.ok === true), '成功任务有审计');
    ok(!JSON.stringify(audits).includes('打开记事本'), '审计不含任务正文');
    h.service.stop();
  }
  {
    // 默认来源仍是 pet_bubble（S9 既有行为不回归）：直接调 brain.dispatchComputerTask
    const h = makeTaskHarness();
    h.service.grant({ source: 'menu' });
    const r = await h.brain.dispatchComputerTask({ text: '电脑任务：看看桌面' });
    ok(r.ok === true, '默认来源派任务成功');
    eq(h.service.status().task.source, 'pet_bubble', '默认 source=pet_bubble（S9 不变）');
    ok(h.deliverCalls[0].text.includes('桌宠气泡'), '默认消息块仍标「桌宠气泡」');
    h.service.stop();
  }

  // ══════════════════════════════════════════════════════════════════════
  console.log('## 7. 手机端 helper：封装/校验/形态解析/轮询门槛');
  {
    const id = petClientId();
    ok(/^[A-Za-z0-9_-]{22}$/.test(id), 'clientId 22 字符 base64url');
    ok(petClientId() !== id, 'clientId 不重复');
    eq(PET_POLL_MS, 5000, '轮询间隔 5 秒');
    ok(Array.isArray(PET_QUICK_ACTIONS) && PET_QUICK_ACTIONS.includes('wave'), '快速动作条建议');
    ok(shouldPollPet({ visible: true, connected: true, now: 10_000, lastAt: 4_000 }) === true, '可见+在线+满 5 秒 → 轮询');
    ok(shouldPollPet({ visible: true, connected: true, now: 10_000, lastAt: 7_000 }) === false, '未满 5 秒 → 不轮询');
    ok(shouldPollPet({ visible: false, connected: true, now: 10_000, lastAt: 0 }) === false, '房间不可见 → 不轮询');
    ok(shouldPollPet({ visible: true, connected: false, now: 10_000, lastAt: 0 }) === false, '离线 → 不轮询');
    eq(petFormOf({ form: 'flash' }), 'flash', 'petFormOf');
    eq(petFormOf({ form: 'weird' }), 'pro', '未知形态 → pro 默认');
  }
  {
    const pubManifest = publicPetAssetManifest(plan.manifest);
    const flashSnap = { online: true, form: 'flash', activity: { motion: 'wave', expression: '' }, state: { phase: 'idle' }, inner: {}, computer: {} };
    const r1 = resolvePetAssets(flashSnap, pubManifest);
    eq(r1.form, 'flash', '解析形态');
    eq(r1.assetId, 'flash-walk', '动作 → 素材（wave→walk）');
    eq(r1.kind, 'action', '解析类型 action');
    eq(r1.entry?.id, 'flash-walk', '解析 entry');
    const exprSnap = { ...flashSnap, activity: { motion: 'wave', expression: 'laugh' } };
    const r2 = resolvePetAssets(exprSnap, pubManifest);
    eq(r2.assetId, 'flash-expr-smile', '表情优先于动作 → 基础表情素材');
    eq(r2.kind, 'expression', '解析类型 expression');
    eq(r2.fx, 'laugh', '解析 fx 名');
    const whaleSnap = { online: true, form: 'whale', action: {} };
    const r3 = resolvePetAssets(whaleSnap, pubManifest);
    eq(r3.form, 'whale', '鲸鱼形态');
    eq(r3.assetId, 'whale-base', '鲸鱼默认素材');
    eq(r3.kind, 'default', '鲸鱼 default');
    const unknownForm = resolvePetAssets({ form: 'mystery', action: {} }, pubManifest);
    ok(unknownForm.formMissing === true && unknownForm.form === 'pro', '未知形态 → pro + formMissing');
    ok(resolvePetAssets({ form: 'flash', activity: { motion: 'nope' } }, pubManifest).assetId === 'flash-idle', '找不到动作 → 回落默认 idle');
    eq(resolvePetAssets({ form: 'flash', action: {} }, null).entry, null, '没有素材包 → entry:null（S11 显示静态/离线）');
    eq(resolvePetAssets({ form: 'flash', action: {}, online: false }, pubManifest).online, false, '离线透传');
    const commands = listPetCommands({ form: 'flash', commands: { actions: ['wave', 'fly'], expressions: ['smile', 'soul', 'nope'] } }, pubManifest);
    eq(commands.actions.find((item) => item.id === 'wave')?.assetId, 'flash-walk', '命令动作映射素材');
    eq(commands.actions.find((item) => item.id === 'wave')?.available, true, '有素材 → available');
    eq(commands.actions.find((item) => item.id === 'fly')?.available, false, '没素材 → available:false（不假装支持）');
    eq(commands.expressions.find((item) => item.id === 'soul')?.assetId, 'flash-idle', 'fixture 缺 sleepy → 表情命令回落默认素材');
    eq(commands.expressions.find((item) => item.id === 'soul')?.fx, 'soul', '表情命令 fx');
    eq(commands.expressions.find((item) => item.id === 'nope')?.available, false, '未知表情 → unavailable');
  }
  {
    // 素材字节校验（crypto.subtle）
    const pubManifest = publicPetAssetManifest(plan.manifest);
    const entry = pubManifest.entries.find((item) => item.id === 'flash-idle');
    const bytes = new TextEncoder().encode('FLASH-IDLE-DATA');
    eq(await verifyPetAsset(entry, bytes), true, 'sha/字节一致 → 校验通过');
    eq(await verifyPetAsset(entry, new TextEncoder().encode('FLASH-IDLE-DATX')), false, '改 1 字节 → 校验失败');
    eq(await verifyPetAsset(entry, bytes.slice(0, 5)), false, '长度不足 → 校验失败');
    const a = await import('../plugins/dsh-genzai-sim-agi/mobile/pet-sync.js');
    eq(typeof a.sha256Hex, 'function', 'sha256Hex 导出');
  }
  {
    // createPetSyncClient：注入假 request/download，看它发什么、如何缓存/增量/校验
    const requests = [];
    const downloads = [];
    const statusPayload = {
      action: 'pet.status', schema: 1, rev: 'r-1111222233334444', online: true, responsive: true, form: 'flash',
      activity: { motion: 'wave', expression: '' }, commands: { actions: ['wave'], expressions: ['smile'] }, assets: { available: true, version: 'v' },
    };
    const assetsPayload = { action: 'pet.assets', ...publicPetAssetManifest(plan.manifest) };
    const fakeRequest = async (payload) => {
      requests.push(payload);
      if (payload.action === 'pet.status') {
        if (payload.since === statusPayload.rev) return { action: 'pet.status', schema: 1, rev: statusPayload.rev, unchanged: true, serverTime: 123 };
        return statusPayload;
      }
      if (payload.action === 'pet.assets') return assetsPayload;
      if (payload.action === 'pet.action') return { action: 'pet.result', kind: 'action', ok: true, motion: payload.motion, clientId: payload.clientId };
      if (payload.action === 'pet.expression') return { action: 'pet.result', kind: 'expression', ok: true, expression: payload.expression, clientId: payload.clientId };
      if (payload.action === 'pet.task') return { action: 'pet.task', ok: true, taskId: 'ct-x', duplicate: false };
      throw new Error(`unexpected action ${payload.action}`);
    };
    const fakeDownload = async (payload, opts) => {
      downloads.push({ payload, opts });
      const entry = publicPetAssetManifest(plan.manifest).entries.find((item) => item.id === payload.petAsset);
      const data = entry.id === 'flash-idle' ? new TextEncoder().encode('FLASH-IDLE-DATA') : new TextEncoder().encode('TAMPERED');
      return { url: 'blob:fake', bytes: data, mime: entry.mime };
    };
    const client = createPetSyncClient({ request: fakeRequest, download: fakeDownload, now: () => 1000 });
    const first = await client.status();
    ok(first.snapshot?.form === 'flash' && client.rev() === statusPayload.rev, '首次 status 存 rev');
    ok(requests[0].action === 'pet.status' && !('since' in requests[0]), '首次不带 since');
    const second = await client.status();
    ok(second.unchanged === true && second.snapshot?.form === 'flash', 'unchanged 回上次快照');
    eq(requests[1].since, statusPayload.rev, '第二次带 since=rev');
    const third = await client.status({ force: true });
    ok(third.action === 'pet.status' && third.form === 'flash' && requests[2].since === undefined, 'force 不带 since');
    await client.assets();
    await client.assets();
    eq(requests.filter((item) => item.action === 'pet.assets').length, 1, '素材清单缓存（不重复请求）');
    await client.assets({ refresh: true });
    eq(requests.filter((item) => item.action === 'pet.assets').length, 2, 'refresh 重取');
    const act = await client.action('wave');
    eq(requests[requests.length - 1].action, 'pet.action', 'helper action 发 pet.action');
    eq(requests[requests.length - 1].motion, 'wave', 'helper action motion');
    ok(/^[A-Za-z0-9_-]{22}$/.test(requests[requests.length - 1].clientId), 'helper 自动生成 clientId');
    eq(act.kind, 'action', 'helper action 回执');
    const exp = await client.expression('smile');
    eq(requests[requests.length - 1].action, 'pet.expression', 'helper expression 发 pet.expression');
    eq(exp.kind, 'expression', 'helper expression 回执');
    const task = await client.task('打开记事本');
    eq(requests[requests.length - 1].action, 'pet.task', 'helper task 发 pet.task');
    eq(requests[requests.length - 1].text, '打开记事本', 'helper task 原样文本');
    eq(task.taskId, 'ct-x', 'helper task 回执');
    const got = await client.fetchAsset('flash-idle');
    ok(got.entry.id === 'flash-idle' && got.verified !== false, 'helper 下载素材');
    eq(downloads[0].payload.petAsset, 'flash-idle', '下载走 petAsset id');
    ok(Array.isArray(downloads[0].opts.mimes) && downloads[0].opts.mimes[0] === 'video/webm', '下载 mimes 限本条目类型');
    let failed = false;
    try { await client.fetchAsset('flash-walk'); } catch (error) { failed = /校验/.test(String(error?.message || '')); }
    ok(failed, '下载字节与 sha 不符 → 拒绝（不播放/不缓存）');
    let badId = false;
    try { await client.action('wave', { clientId: 'bad id!' }); } catch (error) { badId = /编号/.test(String(error?.message || '')); }
    ok(badId, 'helper 拒绝非法 clientId');
    client.reset();
    ok(client.rev() === '' && client.manifest() === null && client.lastStatus() === null, 'reset 清本地状态');
  }

  // ══════════════════════════════════════════════════════════════════════
  console.log('## 8. 兼容/安全/文档：协议 v1、只增码、旧客户端不受影响、无危险模式');
  {
    eq(VERSION, 1, '协议版本仍为 1（只增动作/字段/错误码）');
    for (const code of ['PET_NOT_READY', 'PET_OFFLINE', 'PET_ACTION_COOLDOWN', 'PET_RATE_LIMIT', 'PET_QUIET', 'PET_FOCUS', 'PET_FULLSCREEN', 'PET_WORKING', 'PET_BUSY', 'PET_ACTION', 'PET_MOTION', 'PET_EXPRESSION', 'PET_EXPRESSION_UNSUPPORTED', 'PET_ASSETS_MISSING', 'PET_ASSETS_CORRUPT', 'PET_ASSET_NOT_FOUND', 'PET_ASSET_MISSING', 'PET_ASSET_CORRUPT']) {
      ok(Boolean(ERRORS[code]) && Number.isInteger(ERRORS[code].status) && ERRORS[code].message, `新错误码已登记：${code}`);
    }
    for (const code of ['MOBILE_ACTION_UNKNOWN', 'MOBILE_DOWNLOAD_NOT_FOUND', 'MOBILE_ENVELOPE_MALFORMED', 'MOBILE_PAIR_PENDING']) {
      ok(Boolean(ERRORS[code]), `旧错误码仍在：${code}`);
    }
    ok(Array.isArray(SHARED_FILES) && SHARED_FILES.length === 4 && !SHARED_FILES.includes('pet-assets.js') && !SHARED_FILES.includes('pet-sync.js'), '/m/shared/ 仍只挂 4 个同构文件（不新增浏览器共享面）');
    const read = (rel) => fs.readFileSync(path.join(ROOT, ...rel.split('/')), 'utf8');
    const appSource = read('plugins/dsh-genzai-sim-agi/mobile/app.js');
    // P71-S11：S10 曾断言「PWA 未接入 pet.*（留给 S11）」；S11 已按计划接入房间里的她，旧客户端兼容口径不变：
    // 旧缓存页仍是同一份 app.js/index.html，只增 pet.* 动作与独立模块；不新增页签/静态页面块。
    ok(/createPetSyncClient/.test(appSource) && /pet-sync\.js/.test(appSource), 'PWA 入口仍接入 S10 helper（createPetSyncClient / pet-sync.js；现供角色页桌宠子页签）');
    ok(!/room-pet\.js|createRoomPet|syncRoomPet|roomPet/.test(appSource), 'P72-S7：不再装配/轮询聊天页旧「房间里的她」舞台');
    const characterSource = read('plugins/dsh-genzai-sim-agi/mobile/pages/character.js');
    ok(/createCharacterPetTab/.test(characterSource) && /character-pet/.test(characterSource), 'P72-S7：角色页装配「桌宠」子页签（character-pet.js）');
    ok(!/pet\.(status|assets)/.test(read('plugins/dsh-genzai-sim-agi/mobile/index.html')) && !/room-pet/.test(read('plugins/dsh-genzai-sim-agi/mobile/index.html')), 'index.html 仍无 pet 页面块/旧聊天舞台（角色页子页签动态渲染，旧页面结构不变）');
    const helper = read('plugins/dsh-genzai-sim-agi/mobile/pet-sync.js');
    ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|new Function|eval\s*\(/.test(helper), '手机 helper 无 HTML 注入/eval');
    ok(!/localStorage|sessionStorage/.test(helper), '手机 helper 不用 localStorage/sessionStorage');
    ok(!/https?:\/\//i.test(helper), '手机 helper 无外部 URL');
    ok(!/\.style(?:\.|\[)/.test(helper), '手机 helper 不写内联样式');
    const gatewaySource = read('plugins/dsh-genzai-sim-agi/lib/mobile-gateway.js');
    ok(!/\/m\/api\/pet/.test(gatewaySource) && !/pathname\s*===\s*['"]\/m\/pet/.test(gatewaySource), '未新增端口/HTTP 路由（复用 /m/api/e + /m/api/download）');
    ok(/petAssets:\s*options\.petAssets/.test(gatewaySource), '网关把 petAssets 注入 service');
    ok(/petAssets:\s*mobilePetAssets/.test(read('plugins/dsh-genzai-sim-agi/lib/index.js')), 'index 把素材读取器交给网关');
    ok(/startsWith\('pet\.'\)/.test(read('plugins/dsh-genzai-sim-agi/lib/index.js')), 'index 动作分发接 pet.*');
    ok(/payload\?\.petAsset/.test(read('plugins/dsh-genzai-sim-agi/lib/mobile-service.js')), '下载分支认 petAsset');
    // 文档：协议/离线契约/手机说明都已写（只做存在+关键字的弱校验，内容由 lead 审）
    const protocolDoc = read('docs/MOBILE-PROTOCOL.md');
    for (const key of ['pet.status', 'pet.assets', 'pet.action', 'pet.expression', 'pet.task', 'petAsset', 'PET_ASSETS_MISSING', '只增']) {
      ok(protocolDoc.includes(key), `协议文档写到：${key}`);
    }
    ok(fs.existsSync(path.join(ROOT, 'docs', 'MOBILE-PET-OFFLINE.md')), '离线契约文档存在');
    const offlineDoc = read('docs/MOBILE-PET-OFFLINE.md');
    for (const key of ['pet-assets', 'manifest', 'sha256', '离线', '下一代', 'Live2D']) {
      ok(offlineDoc.includes(key), `离线契约写到：${key}`);
    }
    ok(fs.existsSync(path.join(ROOT, 'docs', 'cases', '2026-12-16-p71-s10-mobile-sync.md')), 'case 文档存在');
    const caseDoc = read('docs/cases/2026-12-16-p71-s10-mobile-sync.md');
    ok(/pet\.status/.test(caseDoc) && /pet-assets/.test(caseDoc), 'case 记录 S10 协议与素材');
  }

  console.log(`\n✅ test-pet-mobile 通过（${passed} 断言）`);
} finally {
  if (envBackup.GENZAI_DATA_HOME === undefined) delete process.env.GENZAI_DATA_HOME;
  else process.env.GENZAI_DATA_HOME = envBackup.GENZAI_DATA_HOME;
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}
