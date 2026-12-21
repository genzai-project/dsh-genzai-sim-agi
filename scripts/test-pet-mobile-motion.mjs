#!/usr/bin/env node
// @domain mobile,voice-pet
// P72-S7 R22/R23 手机动作图运行时 · 互通协议 · 素材构建/读取/缓存门禁（Node 纯逻辑；不连网关/真机/不碰 data）。
//
// 证明什么：
//   1. 构建器消费 S3 手机清单 + S1 动作图（仓库内合成夹具包，**不是**真新 flash）→ 内部 manifest（版本/条目/图交叉一致）；
//      内容不变重跑不重写；--check 一致；坏 sha / 缺文件 / 缺图 / 超限 → 构建失败不落盘；
//   2. 公开视图：graph src 改写成 asset:<id>（不泄 pack 相对路径/file/绝对路径）；validatePublicMotionManifest 通过；
//   3. 读取器：旧帧包 + 动作图目录合并 → pet.assets.motion / summary.motion / resolve(motion id) 走既有下载分支口径；
//      动作图坏包/缺包只影响 motion（旧帧包/鲸鱼照常）；未知/路径式 id 拒绝；
//   4. 快照/桥：buildPetSnapshot 只增 motion 白名单字段（无路径/正文/未知键泄漏；rev 随姿势变化；旧无 motion 输入稳定默认）；
//      bridge 把新鲜上报的 motion 带进 pet.status；pet.action 支持 pose:<id>/route:<id>/chain:<id> 走 homePet；
//      同一 clientId 幂等（只 homePet 一次、duplicate）；失败码透传；不合法写法本地拒绝；旧动作不回归；审计不含正文；
//   5. 手机纯逻辑：按缓存裁剪动作图（不调度缺素材的姿势/边/路线）；本地引擎 auto 只走已缓存边、支持路线/点击反应口径；
//      在线/手机本地判定；PC 姿势/小剧场命令清单（缺素材置灰/未缓存可点/needs）；旧动作清单；减少动态候选顺序；
//   6. 统一 loader：缓存命中复核 sha、坏缓存删除重下、离线不假装、下载校验失败不缓存。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { planMotionAssetPack, writeMotionAssetPack, checkMotionAssetPack } from './build-mobile-motion-assets.mjs';
import { createMobilePetAssetReader } from '../plugins/dsh-genzai-sim-agi/lib/mobile-pet-assets.js';
import { createMobilePetBridge } from '../plugins/dsh-genzai-sim-agi/lib/mobile-pet.js';
import {
  PET_ASSET_MAX_TOTAL_BYTES, petAssetVersionOf, publicPetAssetManifest, validatePetAssetManifest,
} from '../src/mobile/pet-assets.js';
import {
  PET_MOTION_KIND, petMotionSha256, publicPetMotionManifest, validatePetMotionManifest,
} from '../src/mobile/pet-motion-assets.js';
import { buildPetSnapshot, sanitizePetMotionView } from '../src/mobile/pet-sync.js';
import {
  validatePublicMotionManifest, motionEntryMaps, pruneMotionGraphForCache, buildLocalMotionEngine, localTapReaction,
  petSyncMode, petPresence, describeMotionState, pcMotionChoices, legacyActionChoices, motionPlaybackCandidates,
} from '../plugins/dsh-genzai-sim-agi/mobile/pet-motion.js';
import { createPetAssetLoader } from '../plugins/dsh-genzai-sim-agi/mobile/pet-asset-loader.js';
import { createPetAssetCache, createMemoryPetCacheBackend, petAssetCacheKey } from '../plugins/dsh-genzai-sim-agi/mobile/pet-cache.js';

let passed = 0;
let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; } else { failures += 1; console.error(`✗ ${label}${extra ? `：${extra}` : ''}`); }
}
const eq = (a, b, label) => ok(a === b, label, `期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`);
const has = (text, needle, label) => ok(String(text).includes(needle), label, `缺 ${needle} @ ${String(text).slice(0, 120)}`);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
const FIXTURE_PACK = path.join(PLUGIN, 'pet-app', 'test', 'fixtures', 'motion-mobile-pack');
const read = (rel) => fs.readFileSync(path.join(ROOT, ...rel.split('/')), 'utf8');
const enc = (text) => new TextEncoder().encode(text);
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const tmpDirs = [];
function tempDir(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-s7-${tag}-`));
  tmpDirs.push(dir);
  return dir;
}

// ── 旧帧包夹具（最小合法 legacy manifest；不是运行期 data/）────────────────────
function writeLegacyPack(root) {
  const entries = [];
  const mk = (id, form, kind, file, extra = {}) => {
    const bytes = enc(`LEGACY:${id}`);
    const ext = file.split('.').pop();
    entries.push({
      id, form, kind, file, mime: ext === 'webm' ? 'video/webm' : ext === 'png' ? 'image/png' : 'application/json',
      bytes: bytes.length, sha256: sha(bytes), ...extra,
    });
    const full = path.join(root, ...file.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, bytes);
  };
  mk('flash-idle', 'flash', 'video', 'flash/idle.webm', { action: 'idle', loop: true, oneShot: false, label: '待机' });
  mk('flash-preview', 'flash', 'image', 'flash/preview.png', { role: 'preview', label: '预览' });
  mk('pro-idle', 'pro', 'video', 'pro/idle.webm', { action: 'idle', loop: true, oneShot: false, label: '待机' });
  mk('pro-pat', 'pro', 'video', 'pro/pat.webm', { action: 'pat', loop: true, oneShot: false, label: '被摸' });
  mk('pro-preview', 'pro', 'image', 'pro/preview.png', { role: 'preview', label: '预览' });
  mk('whale-base', 'whale', 'image', 'whale/whale.png', { role: 'sprite', label: '小鲸鱼' });
  mk('whale-blink', 'whale', 'image', 'whale/blink.png', { role: 'blink', label: '眨眼' });
  const version = petAssetVersionOf(entries);
  const manifest = {
    schema: 1, id: 'genzai-pet-assets', version, generatedAt: '2026-12-17T00:00:00.000Z', minClientVersion: '1.28.0', protocol: 1,
    forms: {
      flash: { label: 'Q 版', render: 'frames', default: 'flash-idle', preview: 'flash-preview', actions: { idle: 'flash-idle' }, expressions: { normal: 'flash-idle' } },
      pro: { label: '少女版', render: 'frames', default: 'pro-idle', preview: 'pro-preview', actions: { idle: 'pro-idle', pat: 'pro-pat' }, expressions: { normal: 'pro-idle' } },
      whale: {
        label: '小鲸鱼', render: 'sprites', default: 'whale-base', preview: 'whale-base', blink: 'whale-blink',
        actions: { idle: 'whale-base' }, expressions: {},
        anim: { tail: { rootX: 0.72, ampPx: 3, ms: 2600 }, breath: { ms: 3200, scaleX: 0.004, scaleY: 0.018 }, blink: { durationMs: 120, minGapMs: 4000, maxGapMs: 6000 } },
      },
    },
    entries,
  };
  const checked = validatePetAssetManifest(manifest);
  if (!checked.ok) throw new Error(`legacy fixture invalid: ${checked.error}`);
  fs.writeFileSync(path.join(root, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

const report = { ok: true, enabled: true, packId: 'demo-skin', graphId: 'demo-skin-graph', graphRev: 'r1', form: 'flash', available: true, mode: 'pose', safetyPose: 'idle', poseId: 'idle', loopId: 'idle-loop', loopKind: 'static', edgeId: '', routeId: '', routeStepIndex: -1, goalPoseId: '', auto: true, paused: false, capabilityReady: true, capability: 'flash-full', degraded: false, revision: 3, removed: { poses: [], loops: [], edges: [], routes: [] }, catalog: null };
const T0 = 1_800_000_000_000;

try {
  // ══════════════════════════════════════════════════════════════════════
  // 1. 构建器/契约
  const outDir = tempDir('motion-out');
  const plan = planMotionAssetPack(FIXTURE_PACK);
  ok(plan.ok === true, '合成夹具 pack（S3 演示）构建计划通过', JSON.stringify(plan.issues || []).slice(0, 300));
  eq(plan.files.length, 10, '夹具 pack 10 个素材（3 锚点+3 循环+4 边）');
  eq(plan.manifest.entries.length, 10, '内部 manifest 10 条');
  has(plan.manifest.version, 'petm-v1-', '版本号 petm-v1-<hash>');
  ok(/^petm-v1-[a-f0-9]{12}$/.test(plan.manifest.version), '内容版本格式');
  ok(plan.manifest.core.includes('anchor-idle') && plan.manifest.core.includes('loop-idle-loop'), '核心预载含安全姿势锚点+循环');
  ok(plan.manifest.onDemand.includes('anchor-sit') && !plan.manifest.core.includes('anchor-sit'), '非核心姿势按需');
  eq(plan.manifest.kind, PET_MOTION_KIND, '内部 kind');
  ok(validatePetMotionManifest(plan.manifest).ok === true, '内部 manifest 自校验通过');
  ok(plan.manifest.entries.every((entry) => plan.manifest.graph.nodes.concat(plan.manifest.graph.edges).length > 0 && entry.sha256.length === 64), '每条带 sha256');
  const w1 = writeMotionAssetPack(plan, outDir);
  ok(w1.ok === true && w1.written > 0, '写入输出目录');
  const c1 = checkMotionAssetPack(outDir, plan);
  ok(c1.ok === true && c1.version === plan.manifest.version, '--check 与 pack 一致');
  const w2 = writeMotionAssetPack(plan, outDir);
  ok(w2.ok === true && w2.written === 0 && w2.skipped === w1.written, '内容不变重跑不重写（全复用）');
  // 坏 sha / 缺文件 / 缺图 → 不落盘
  const badPack = tempDir('bad-pack');
  fs.cpSync(FIXTURE_PACK, badPack, { recursive: true });
  const badManifest = JSON.parse(fs.readFileSync(path.join(badPack, 'mobile-manifest.json'), 'utf8'));
  badManifest.entries[0].sha256 = '0'.repeat(64);
  fs.writeFileSync(path.join(badPack, 'mobile-manifest.json'), JSON.stringify(badManifest));
  const badPlan = planMotionAssetPack(badPack);
  ok(badPlan.ok === false && badPlan.issues.some((i) => i.code === 'ENTRY_SHA_MISMATCH'), 'pack 声明 sha 不符 → 构建拒绝');
  const badOut = tempDir('bad-out');
  const badWrite = writeMotionAssetPack(badPlan, badOut);
  ok(badWrite.ok === false && fs.readdirSync(badOut).length === 0, '构建失败不写盘');
  const missingPack = tempDir('missing-pack');
  fs.cpSync(FIXTURE_PACK, missingPack, { recursive: true });
  fs.rmSync(path.join(missingPack, 'loops', 'sit-loop.webm'));
  const missingPlan = planMotionAssetPack(missingPack);
  ok(missingPlan.ok === false && missingPlan.issues.some((i) => i.code === 'ENTRY_FILE_MISSING'), '缺素材文件 → 构建拒绝');
  const noGraph = tempDir('no-graph');
  fs.cpSync(FIXTURE_PACK, noGraph, { recursive: true });
  fs.rmSync(path.join(noGraph, 'motion-graph.json'));
  ok(planMotionAssetPack(noGraph).ok === false, '缺 motion-graph.json → 构建拒绝');
  ok(planMotionAssetPack('').ok === false, '空 pack 参数 → 拒绝');
  // 篡改输出文件 → check 失败
  const tampered = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
  const tamperFile = path.join(outDir, ...tampered.entries[0].file.split('/'));
  const original = fs.readFileSync(tamperFile);
  fs.writeFileSync(tamperFile, Buffer.concat([original, Buffer.from('x')]));
  ok(checkMotionAssetPack(outDir, plan).ok === false, '输出素材被改 → check 失败');
  fs.writeFileSync(tamperFile, original);
  ok(checkMotionAssetPack(outDir, plan).ok === true, '恢复后 check 通过');
  // 公开视图：不泄路径；graph 可校验
  const pubMotion = publicPetMotionManifest(tampered);
  const pubText = JSON.stringify(pubMotion);
  ok(!/"file"\s*:/.test(pubText) && !/"source"\s*:/.test(pubText), '公开动作图清单不含 file/source');
  ok(!pubText.includes('flash/motion/') && !pubText.includes('anchors/idle.png') && !pubText.includes('loops/idle-loop.webm'), '公开清单不泄内部相对路径');
  ok(pubMotion.graph.nodes.every((n) => String(n.anchor.src).startsWith('asset:anchor-')), 'graph src 改写为 asset:<entryId>');
  const pubCheck = validatePublicMotionManifest(pubMotion);
  ok(pubCheck.ok === true, '公开动作图清单通过手机侧校验', JSON.stringify(pubCheck));
  ok(validatePublicMotionManifest({ ...pubMotion, version: 'bad' }).ok === false, '公开清单坏版本被拒');
  ok(validatePublicMotionManifest({ ...pubMotion, entries: pubMotion.entries.slice(1) }).ok === false, '公开清单缺条目被拒');
  ok(petMotionSha256('abc') === sha(enc('abc')), 'petMotionSha256 同算法');

  // ══════════════════════════════════════════════════════════════════════
  // 2. 读取器：旧帧包 + 动作图目录
  const dataRoot = tempDir('reader');
  const legacyManifest = writeLegacyPack(dataRoot);
  writeMotionAssetPack(plan, path.join(dataRoot, 'motion'));
  const reader = createMobilePetAssetReader({ root: dataRoot, now: () => T0 });
  const pub = reader.publicManifest();
  ok(pub.ok === true && pub.manifest && pub.manifest.motion, 'pet.assets 公开清单含 motion');
  ok(validatePublicMotionManifest(pub.manifest.motion).ok === true, '读取器给出的 motion 公开清单合法');
  ok(pub.manifest.entries.length === legacyManifest.entries.length, '旧帧包 entries 数量不变（只增 motion 字段）');
  ok(!JSON.stringify(pub.manifest).includes('flash/motion/') && !JSON.stringify(pub.manifest).includes('"file"'), '公开视图无内部文件路径');
  const sum = reader.summary();
  ok(sum.available === true && sum.motion && sum.motion.available === true && sum.motion.version === plan.manifest.version && sum.motion.graphRev === 'r1', 'summary 带 motion 紧凑摘要');
  const resolved = reader.resolve('loop-idle-loop');
  ok(resolved.ok === true && resolved.id === 'loop-idle-loop' && resolved.mime === 'video/webm' && Buffer.isBuffer(resolved.data) && resolved.data.length === resolved.bytes, 'resolve 动作图条目走既有下载分支');
  ok(reader.resolve('anchor-idle').ok === true, 'resolve 锚点条目');
  ok(reader.resolve('pro-idle').ok === true, '旧帧包条目仍可 resolve');
  eq(reader.resolve('../../manifest.json').code, 'PET_ASSET_NOT_FOUND', '路径式 id 被拒');
  eq(reader.resolve('no-such-entry').code, 'PET_ASSET_NOT_FOUND', '未知 id → PET_ASSET_NOT_FOUND');
  ok(reader.loadMotion({ refresh: true }).ok === true, 'loadMotion 独立校验');
  // 坏动作图文件：只影响 motion，旧帧包照常
  const badFile = path.join(dataRoot, 'motion', ...tampered.entries[0].file.split('/'));
  const savedBad = fs.readFileSync(badFile);
  fs.writeFileSync(badFile, Buffer.concat([savedBad, Buffer.from('!')]));
  const reader2 = createMobilePetAssetReader({ root: dataRoot, now: () => T0 + 1 });
  const pub2 = reader2.publicManifest();
  ok(pub2.ok === true && pub2.manifest.motion === null && pub2.manifest.motionError && Boolean(pub2.manifest.entries.length), '动作图坏包 → motion:null + motionError，旧帧包仍可用');
  ok(reader2.resolve('pro-idle').ok === true, '动作图坏包时旧帧包仍可 resolve');
  eq(reader2.resolve('anchor-idle').code, 'PET_ASSET_NOT_FOUND', '动作图坏包时动作图条目不可下载');
  fs.writeFileSync(badFile, savedBad);
  const reader3 = createMobilePetAssetReader({ root: dataRoot, now: () => T0 + 2 });
  ok(reader3.publicManifest().manifest.motion && reader3.publicManifest().manifest.motion.version === plan.manifest.version, '修复后恢复 motion');
  // 缺动作图目录：旧帧包正常、motion:null
  const legacyOnly = tempDir('legacy-only');
  writeLegacyPack(legacyOnly);
  const rLegacy = createMobilePetAssetReader({ root: legacyOnly });
  const pLegacy = rLegacy.publicManifest();
  ok(pLegacy.ok === true && pLegacy.manifest.motion === null && pLegacy.manifest.motionError.code === 'PET_ASSETS_MISSING', '没有动作图目录 → motion:null（旧客户端/旧包兼容）');
  ok(rLegacy.summary().motion.available === false, '没有动作图目录 summary.motion.available=false');

  // ══════════════════════════════════════════════════════════════════════
  // 3. 快照与协议只增
  const rawMotion = {
    ...report, poseId: 'wave', loopId: 'wave-loop', form: 'flash', graphRev: 'r9', routeId: 'greet-wave', edgeId: 'idle-to-wave',
    goalPoseId: 'sit', auto: true, paused: false, secret: 'SHOULD_NOT_LEAK', path: 'C:\\secret\\x', token: 'tok-123',
    catalog: {
      graphId: 'demo-skin-graph', graphRev: 'r9', safetyPose: 'idle',
      poses: [{ id: 'idle', label: '站立待机', role: 'core', direction: 'front', tags: ['calm'], loops: [{ id: 'idle-loop' }] }, { id: 'wave', label: '挥手', role: 'ext' }],
      edges: [{ id: 'idle-to-wave', label: '挥手', from: 'idle', to: 'wave' }],
      routes: [{ id: 'greet-wave', label: '打个招呼', entryPose: 'idle', endPose: 'idle', repeat: 1, tags: ['greet'], steps: [{ kind: 'pose', pose: 'idle' }] }],
      capabilities: { flash: { poses: ['idle', 'wave'], loops: ['idle-loop', 'wave-loop'], edges: ['idle-to-wave'], routes: ['greet-wave'] }, pro: { poses: [], edges: [], routes: [] } },
      legacy: { chainAliases: { 'desk-corner-rice': 'meal-rice' } },
    },
  };
  const snap = buildPetSnapshot({
    online: true, responsive: true, character: { id: 'c1', name: '她' },
    report: { form: 'flash', action: 'wave', live2dExpression: 'happy', visible: true, motion: rawMotion },
    state: { phase: 'idle', mood: 'calm', quiet: false, allowed: true }, inner: {}, life: {}, curiosity: {},
    computer: { leaseActive: false, task: null }, assets: { available: true, version: 'pet-v1-aaaaaaaaaaaa', count: 34, totalBytes: 100, forms: ['pro', 'flash', 'whale'], motion: { available: true, version: plan.manifest.version, graphId: 'demo-skin-graph', graphRev: 'r1', form: 'flash' } },
    commands: { actions: ['wave', 'pose:wave', 'route:greet-wave'], expressions: ['smile'] }, cooldowns: {}, mutedUntil: 0, rate: { used: 0, perHour: 6 },
    motion: rawMotion,
  });
  eq(snap.motion.available, true, 'snapshot.motion.available');
  eq(snap.motion.poseId, 'wave', 'snapshot.motion.poseId');
  eq(snap.motion.loopId, 'wave-loop', 'snapshot.motion.loopId');
  eq(snap.motion.edgeId, 'idle-to-wave', 'snapshot.motion.edgeId');
  eq(snap.motion.routeId, 'greet-wave', 'snapshot.motion.routeId');
  eq(snap.motion.goalPoseId, 'sit', 'snapshot.motion.goalPoseId');
  eq(snap.motion.graphRev, 'r9', 'snapshot.motion.graphRev');
  eq(snap.motion.auto, true, 'snapshot.motion.auto');
  const snapText = JSON.stringify(snap.motion);
  ok(!snapText.includes('SHOULD_NOT_LEAK') && !snapText.includes('secret') && !snapText.includes('tok-123') && !snapText.includes('C:\\\\'), 'motion 快照丢弃未知/路径/token 字段');
  eq(snap.motion.catalog.poses.length, 2, 'catalog 姿势白名单保留（供手机列命令）');
  eq(snap.motion.catalog.routes[0].label, '打个招呼', 'catalog 路线中文标签保留');
  eq(snap.assets.motion.version, plan.manifest.version, 'snapshot.assets.motion 摘要');
  eq(snap.assets.motion.available, true, 'snapshot.assets.motion.available');
  eq(snap.commands.actions.includes('route:greet-wave'), true, '旧字段 commands.actions 保留（只增）');
  const snap2 = buildPetSnapshot({ online: true, responsive: true, report: { form: 'flash', action: 'wave', motion: { ...rawMotion, poseId: 'idle', loopId: 'idle-loop' } }, motion: { ...rawMotion, poseId: 'idle', loopId: 'idle-loop' }, assets: snap.assets, commands: snap.commands });
  ok(snap.rev !== snap2.rev, '电脑换姿势 → 快照 rev 变化（手机轮询能看到）');
  const snapOld = buildPetSnapshot({ online: true, responsive: true, report: { form: 'pro', action: 'idle' }, state: {}, inner: {}, assets: { available: false } });
  ok(snapOld.motion && snapOld.motion.available === false && snapOld.motion.poseId === '', '旧宿主不传 motion → 确定性默认 available:false');
  eq(sanitizePetMotionView(null).mode, 'unavailable', '空 motion → mode unavailable');
  eq(sanitizePetMotionView({ available: true, mode: 'pose', poseId: 'idle', graphRev: 'r 1<script>' }).graphRev, 'r1script', 'graphRev 只留安全字符');
  ok(snap.motion.revision === 3, 'revision 数值保留');

  // ══════════════════════════════════════════════════════════════════════
  // 4. 手机桥：pet.status.motion / pet.action 高层写法 / 幂等 / 旧动作
  const calls = [];
  const audits = [];
  let brainResult = { ok: true, mode: 'pose', backend: 'flash', degraded: false, remaining: 5 };
  const fakeBrain = {
    homePet(arg) { calls.push(arg); return { ...brainResult }; },
    dispatchComputerTask: async () => ({ ok: false, code: 'PET_COMPUTER_NO_LEASE', error: 'x', hint: '' }),
  };
  const fakePetApi = { menuReport: () => ({ at: T0, form: 'flash', action: 'idle', visible: true, motion: rawMotion }) };
  const resources = [];
  const bridge = createMobilePetBridge({
    getBrain: () => fakeBrain, getPetApi: () => fakePetApi, getComputer: () => ({ status: () => ({ active: false, task: null }) }),
    getRuntime: () => ({ status: () => ({ running: true }) }), getCurrentCharacter: () => ({ id: 'c1', name: '她' }),
    assets: reader, audit: (event) => audits.push(event), log: () => {}, now: () => T0,
  });
  const bs = await bridge.onAction({ action: 'pet.status', payload: {}, session: { deviceId: 'dev-1' } });
  ok(bs.ok === true && bs.payload.motion && bs.payload.motion.poseId === 'wave' && bs.payload.motion.routeId === 'greet-wave', 'pet.status.motion 透出电脑当前姿势/路线');
  eq(bs.payload.motion.revision, 3, 'pet.status.motion.revision');
  eq(bs.payload.form, 'flash', 'pet.status 旧字段 form 保留');
  const ba = await bridge.onAction({ action: 'pet.assets', payload: {}, session: { deviceId: 'dev-1' } });
  ok(ba.ok === true && ba.payload.motion && ba.payload.motion.version === plan.manifest.version, 'pet.assets 返回 motion 字段');
  ok(!JSON.stringify(ba.payload.motion).includes('"file"'), 'pet.assets 不泄文件路径');
  eq(audits.filter((a) => a.action === 'pet-assets').length, 1, 'pet.assets 审计只记事件');
  const actPose = await bridge.onAction({ action: 'pet.action', payload: { motion: 'pose:hug', clientId: 'cid-pose-1' }, session: { deviceId: 'dev-1' } });
  ok(actPose.ok === true && actPose.payload.ok === true && actPose.payload.kind === 'action' && actPose.payload.motion === 'pose:hug', 'pet.action pose:<id> 成功回执保留 motion');
  eq(actPose.payload.graphMotion, true, 'pet.result 只增 graphMotion');
  eq(actPose.payload.requested, true, 'pet.result 只增 requested（等电脑回显，不谎报已播）');
  ok(calls.length === 1 && calls[0].action === 'pose' && calls[0].motion === 'pose:hug' && calls[0].source === 'mobile', 'pose:<id> 走 homePet({action:pose, source:mobile})');
  const dup = await bridge.onAction({ action: 'pet.action', payload: { motion: 'pose:hug', clientId: 'cid-pose-1' }, session: { deviceId: 'dev-1' } });
  ok(dup.ok === true && dup.payload.duplicate === true && calls.length === 1, '同一 clientId 幂等：不重复 homePet、回 duplicate');
  const actRoute = await bridge.onAction({ action: 'pet.action', payload: { motion: 'route:greet-wave', clientId: 'cid-route-1' }, session: { deviceId: 'dev-1' } });
  ok(actRoute.ok === true && calls.length === 2 && calls[1].motion === 'route:greet-wave' && calls[1].action === 'pose', 'route:<id> 走同一 pet.action→homePet');
  ok(!('directive' in (actRoute.payload || {})), '回执不含内部 directive');
  const chainAct = await bridge.onAction({ action: 'pet.action', payload: { motion: 'chain:desk-corner-rice', clientId: 'cid-chain-1' }, session: { deviceId: 'dev-1' } });
  ok(chainAct.ok === true && calls.length === 3 && calls[2].motion === 'chain:desk-corner-rice', 'chain:<旧别名> 走同一通道（由家端图解析）');
  const legacyAct = await bridge.onAction({ action: 'pet.action', payload: { motion: 'wave', clientId: 'cid-legacy-1' }, session: { deviceId: 'dev-1' } });
  ok(legacyAct.ok === true && legacyAct.payload.graphMotion === undefined && calls.length === 4 && calls[3].motion === 'wave', '旧动作 wave 不带 graphMotion，仍走 homePet');
  const badMotion = await bridge.onAction({ action: 'pet.action', payload: { motion: 'pose:Bad!', clientId: 'cid-bad-1' }, session: { deviceId: 'dev-1' } });
  eq(badMotion.code, 'PET_MOTION', '不合法动作图写法本地拒绝');
  ok(calls.length === 4, '不合法写法不调用 homePet');
  brainResult = { ok: false, code: 'PET_ROUTE_COOLDOWN', error: '刚演完', hint: '稍等 30 秒' };
  const cool = await bridge.onAction({ action: 'pet.action', payload: { motion: 'route:greet-wave', clientId: 'cid-cool-1' }, session: { deviceId: 'dev-1' } });
  ok(cool.ok === false && cool.code === 'PET_ROUTE_COOLDOWN' && String(cool.hint || '').includes('稍等'), '宿主闸门失败码/提示原样透传（冷却/安静/专注等同一 path）', JSON.stringify(cool));
  ok(audits.filter((a) => a.action === 'pet-action').every((a) => !JSON.stringify(a).includes('secret')), '审计不含正文/路径');
  // 旧宿主：report 不带 motion → pet.status.motion 默认 available:false
  const oldBridge = createMobilePetBridge({
    getBrain: () => fakeBrain, getPetApi: () => ({ menuReport: () => ({ at: T0, form: 'pro', action: 'idle', visible: true }) }),
    getComputer: () => null, getRuntime: () => ({ status: () => ({ running: false }) }), getCurrentCharacter: () => null,
    assets: null, audit: () => {}, log: () => {}, now: () => T0,
  });
  const oldSnap = await oldBridge.onAction({ action: 'pet.status', payload: {}, session: { deviceId: 'dev-1' } });
  ok(oldSnap.ok === true && oldSnap.payload.motion && oldSnap.payload.motion.available === false, '旧宿主/没上报 → pet.status.motion.available:false');
  ok(oldSnap.payload.form === 'pro' && oldSnap.payload.online === false && oldSnap.payload.activity.motion === 'idle', '旧字段 form/activity/online 保持原语义');
  const oldAssets = await oldBridge.onAction({ action: 'pet.assets', payload: {}, session: { deviceId: 'dev-1' } });
  eq(oldAssets.code, 'PET_ASSETS_MISSING', '没素材包 → PET_ASSETS_MISSING 原码保留');

  // ══════════════════════════════════════════════════════════════════════
  // 5. 手机纯逻辑：缓存裁剪 / 本地引擎 / 状态模式 / 命令 / 候选
  const manifestPub = pub.manifest.motion;
  const maps = motionEntryMaps(manifestPub);
  eq(maps.anchors.get('idle').id, 'anchor-idle', 'entry map: anchor idle');
  eq(maps.loops.get('sit-loop').id, 'loop-sit-loop', 'entry map: loop');
  eq(maps.edges.get('idle-to-wave').id, 'edge-idle-to-wave', 'entry map: edge');
  const emptyPrune = pruneMotionGraphForCache(manifestPub.graph, manifestPub, () => false);
  ok(emptyPrune.ok === false && emptyPrune.code === 'PET_LOCAL_NO_SAFETY', '没缓存任何素材 → 本地不能建图（不假装能播）');
  const idleOnly = new Set(['anchor-idle', 'loop-idle-loop', 'edge-idle-to-sit', 'edge-idle-to-wave', 'edge-sit-to-idle', 'edge-wave-to-idle']);
  const pruned1 = pruneMotionGraphForCache(manifestPub.graph, manifestPub, (entry) => idleOnly.has(entry.id));
  ok(pruned1.ok === true && pruned1.graph.nodes.length === 1 && pruned1.graph.nodes[0].id === 'idle', '只缓存 idle 核心 → 本地图只剩 idle');
  ok(pruned1.graph.edges.length === 0 && pruned1.graph.routes.length === 0, '缺 sit/wave 素材的边与路线被剪掉');
  ok(pruned1.availablePoses.length === 1 && pruned1.availablePoses[0] === 'idle', '可用能力只剩 idle');
  ok(!pruned1.graph.capabilities.flash.poses.includes('sit'), '能力被子集收敛');
  const allIds = new Set(manifestPub.entries.map((e) => e.id));
  const prunedAll = pruneMotionGraphForCache(manifestPub.graph, manifestPub, (e) => allIds.has(e.id));
  ok(prunedAll.ok === true && prunedAll.graph.nodes.length === 3 && prunedAll.graph.edges.length === 4 && prunedAll.graph.routes.length === 1, '全部缓存 → 整图 3 姿势/4 边/1 路线');
  ok(prunedAll.availableRoutes.includes('greet-wave'), '全缓存时路线 greet-wave 可选');
  const sitSet = new Set(['anchor-idle', 'loop-idle-loop', 'anchor-sit', 'loop-sit-loop', 'edge-idle-to-sit', 'edge-sit-to-idle']);
  const prunedSit = pruneMotionGraphForCache(manifestPub.graph, manifestPub, (e) => sitSet.has(e.id));
  ok(prunedSit.ok === true && prunedSit.graph.nodes.map((n) => n.id).sort().join(',') === 'idle,sit', '缓存 idle+sit → 本地图 2 个姿势');
  ok(prunedSit.graph.routes.length === 0 && prunedSit.graph.edges.length === 2, '缺 wave 素材 → 路线剪掉、剩 2 条边');
  // 本地引擎 auto：只走缓存子图
  let clock = 1000;
  const builtLocal = buildLocalMotionEngine({ manifest: manifestPub, hasEntry: (e) => sitSet.has(e.id), now: () => clock, auto: true, seed: 7 });
  ok(builtLocal.ok === true && builtLocal.graph.nodes.length === 2, 'buildLocalMotionEngine 用裁剪后缓存子图');
  ok(builtLocal.availableRoutes.length === 0, '缺 wave 时本地引擎不支持 greet-wave 路线');
  let snapLocal = builtLocal.engine.snapshot(clock);
  eq(snapLocal.poseId, 'idle', '本地引擎初始在安全姿势 idle');
  eq(snapLocal.auto, true, '本地引擎 auto 开');
  builtLocal.engine.tick(1200);
  snapLocal = builtLocal.engine.snapshot(1200);
  eq(snapLocal.mode, 'edge', '等待 autoAfterMs 后自动走一条可用边');
  eq(snapLocal.edgeId, 'idle-to-sit', 'auto 只在已缓存边里选（idle→sit）');
  clock = 2400; builtLocal.engine.tick(clock);
  snapLocal = builtLocal.engine.snapshot(clock);
  eq(snapLocal.poseId, 'sit', '过渡完成到 sit（缓存里有）');
  clock = 3600; builtLocal.engine.tick(clock);
  snapLocal = builtLocal.engine.snapshot(clock);
  eq(snapLocal.mode, 'edge', 'sit 停留后自动回 idle（sit-to-idle 也在缓存）');
  eq(snapLocal.edgeId, 'sit-to-idle', '自动回程边正确');
  ok([...builtLocal.engine.takeEvents()].every((evt) => evt.type !== 'fallback'), '本地 tick 没有因缺素材走 fallback');
  const builtNoSafety = buildLocalMotionEngine({ manifest: manifestPub, hasEntry: (e) => e.id === 'anchor-sit' || e.id === 'loop-sit-loop', now: () => clock, auto: true });
  ok(builtNoSafety.ok === false && builtNoSafety.code === 'PET_LOCAL_NO_SAFETY', '缺 idle 安全素材 → 本地引擎拒绝启动');
  const builtAll = buildLocalMotionEngine({ manifest: manifestPub, hasEntry: (e) => allIds.has(e.id), now: () => clock, auto: true, seed: 11 });
  ok(builtAll.ok === true && typeof builtAll.engine.startRoute === 'function', '全缓存本地引擎可用');
  const greetStart = builtAll.engine.startRoute('greet-wave', { now: clock, entry: 'cut', force: true, reason: 'phone-local' });
  ok(greetStart.ok === true && greetStart.routeId === 'greet-wave', '手机本地可起小剧场路线');
  const fields = builtAll.engine.statusFields();
  const descLocal = describeMotionState({ motion: fields, graph: builtAll.graph, local: true });
  has(descLocal.doing, '手机本地', '本地状态文案带「手机本地」');
  ok(descLocal.doing.includes('打个招呼') || descLocal.doing.includes('小剧场'), '本地路线文案不露内部 id');
  builtAll.engine.startRoute('greet-wave', { now: clock, ignoreCooldown: true, entry: 'cut', force: true });
  const greetingTap = localTapReaction(builtAll.engine, { now: clock });
  ok(greetingTap.ok === false && greetingTap.code === 'PET_LOCAL_NO_TOUCH', '没有 touch 路线/pat 姿势时本地点击诚实返回不可用');
  // 用替身引擎验证 localTapReaction 的优先级（不依赖真实图含 pat）
  const tapCalls = [];
  const fakeEngine = {
    availableRoutes: () => [{ id: 'greet-wave', label: '打个招呼', tags: ['greet'] }, { id: 'pat-thanks', label: '谢谢你', tags: ['touch'] }],
    startRoute: (id, opts) => { tapCalls.push([id, opts]); return { ok: true, routeId: id }; },
    requestPose: () => ({ ok: true }),
  };
  const tapPick = localTapReaction(fakeEngine, { now: 5 });
  ok(tapPick.ok === true && tapPick.kind === 'route' && tapPick.id === 'pat-thanks' && tapCalls[0][1].reason === 'touch' && tapCalls[0][1].entry === 'cut', '点击反应优先带 touch 标签的路线');
  const fakeEngine2 = { availableRoutes: () => [], startRoute: () => ({ ok: false }), requestPose: (id, opts) => { tapCalls.push([`pose:${id}`, opts]); return { ok: true }; } };
  const tapPick2 = localTapReaction(fakeEngine2, { now: 6 });
  ok(tapPick2.ok === true && tapPick2.kind === 'pose' && tapPick2.id === 'pat' && tapCalls[1][0] === 'pose:pat', '没有路线时点击反应退到 pose:pat');
  // 模式/在线离线
  eq(petSyncMode({ connection: 'online', snapshot: { online: true, responsive: true } }), 'pc', '已连+在跑+回神 → pc 权威');
  eq(petSyncMode({ connection: 'online', snapshot: { online: true, responsive: false } }), 'local', '没回神 → 手机本地');
  eq(petSyncMode({ connection: 'online', snapshot: { online: false, responsive: false } }), 'local', '她不在电脑前 → 手机本地');
  eq(petSyncMode({ connection: 'offline', snapshot: { online: true, responsive: true } }), 'local', '连接断 → 手机本地（旧快照不算实时）');
  eq(petSyncMode({ connection: 'connecting', snapshot: null }), 'local', '连接中 → 先手机本地');
  const presOnline = petPresence({ connection: 'online', snapshot: { online: true, responsive: true }, lastAt: T0 });
  ok(presOnline.mode === 'pc' && presOnline.canCommand === true && presOnline.label === '电脑在线' && presOnline.local === false, 'presence: 电脑在线');
  const presAway = petPresence({ connection: 'online', snapshot: { online: false, responsive: false }, lastAt: T0 });
  ok(presAway.mode === 'local' && presAway.local === true && presAway.label === '手机本地' && presAway.canCommand === false, 'presence: 她不在电脑前 → 手机本地，禁命令');
  const presStale = petPresence({ connection: 'online', snapshot: { online: true, responsive: false } });
  ok(presStale.kind === 'stale' && presStale.local === true && presStale.canCommand === false, 'presence: 没回神 → 手机本地，禁命令');
  const presOffline = petPresence({ connection: 'offline', snapshot: null });
  ok(presOffline.kind === 'offline' && presOffline.label === '手机本地' && presOffline.detail.includes('电脑没开'), 'presence: 离线 → 手机本地');
  // 描述（电脑在线）
  const pcMotionState = { ...snap.motion, poseId: 'idle', routeId: '', edgeId: '', mode: 'pose', catalog: snap.motion.catalog };
  const descPc = describeMotionState({ motion: pcMotionState, graph: manifestPub.graph, local: false });
  has(descPc.doing, '电脑上', '在线描述标「电脑上」');
  has(descPc.doing, '站立待机', '在线描述用中文姿势名（不是 id）');
  const descEdge = describeMotionState({ motion: { ...pcMotionState, mode: 'edge', edgeId: 'idle-to-wave', edgeTo: 'wave' }, graph: manifestPub.graph, local: false });
  has(descEdge.doing, '挥手', '过渡描述显示目标姿势中文名');
  // PC 命令：全缓存 / 无包 / 未缓存
  const cat = {
    graphId: 'demo-skin-graph', graphRev: 'r1', safetyPose: 'idle',
    poses: manifestPub.graph.nodes.map((n) => ({ id: n.id, label: n.label || n.id, role: n.role, direction: n.direction || 'front', tags: n.tags || [] })),
    edges: manifestPub.graph.edges.map((e) => ({ id: e.id, label: e.label || e.id, from: e.from, to: e.to })),
    routes: manifestPub.graph.routes.map((r) => ({ id: r.id, label: r.label || r.id, entryPose: r.steps[0].pose, endPose: r.endPose, repeat: r.repeat || 1, tags: r.tags || [] })),
    capabilities: { flash: { poses: ['idle', 'sit', 'wave'], edges: ['idle-to-sit', 'sit-to-idle', 'idle-to-wave', 'wave-to-idle'], routes: ['greet-wave'] }, pro: { poses: [], edges: [], routes: [] } },
  };
  const pcMotion = { ...report, catalog: cat };
  const choicesAll = pcMotionChoices(pcMotion, manifestPub, allIds);
  eq(choicesAll.form, 'flash', 'PC 当前形态 flash 能力');
  ok(choicesAll.poses.length === 3 && choicesAll.poses.every((p) => p.available && p.cached), 'PC 姿势清单 3 项全可用且已缓存');
  eq(choicesAll.routes.length, 1, 'PC 小剧场清单 1 条');
  eq(choicesAll.routes[0].motion, 'route:greet-wave', '小剧场命令写法 route:<id>');
  ok(choicesAll.routes[0].needs.includes('anchor-wave') && choicesAll.routes[0].needs.includes('loop-wave-loop') && choicesAll.routes[0].needs.includes('edge-idle-to-wave'), '路线 needs 覆盖锚点/循环/边');
  const choicesIdle = pcMotionChoices(pcMotion, manifestPub, idleOnly);
  const poseWave = choicesIdle.poses.find((p) => p.id === 'wave');
  ok(poseWave && poseWave.available === true && poseWave.cached === false, '素材在包内但未缓存 → 仍可点（联网先按需下载），cached:false');
  const choicesNoPack = pcMotionChoices(pcMotion, null, new Set());
  ok(choicesNoPack.poses.every((p) => p.available === false && p.reason.includes('动作图素材包')), '手机没有动作图素材包 → 姿势命令全部置灰并说明');
  const choicesNoGraph = pcMotionChoices({ ...report, available: false, catalog: cat }, manifestPub, allIds);
  ok(choicesNoGraph.poses.every((p) => !p.available), '电脑动作图未启用 → 命令置灰');
  const proFallback = pcMotionChoices({ ...report, form: 'pro', capability: 'none', catalog: cat }, manifestPub, allIds);
  eq(proFallback.form, 'flash', '当前形态无能力时清单退到 PC 的 flash 能力（S2 会自动换形）');
  // 旧动作清单
  const legacyChoices = legacyActionChoices({ form: 'pro', commands: { actions: ['idle', 'pat', 'wave', 'sleep', 'weird'] } }, publicPetAssetManifest(legacyManifest), new Set(['pro-idle']));
  ok(legacyChoices.length === 2 && legacyChoices[0].id === 'idle' && legacyChoices[1].id === 'pat' && legacyChoices[0].cached === true && legacyChoices[1].cached === false, '旧宿主动作清单按形态映射并标 cached（缺素材不列）');
  // 播放候选顺序
  const candEdge = motionPlaybackCandidates({ mode: 'edge', edgeId: 'idle-to-wave', edgeTo: 'wave', poseId: 'idle', form: 'flash' }, manifestPub, { reducedMotion: false, legacyManifest: pub.manifest, legacyForm: 'flash' });
  ok(candEdge[0].entryId === 'edge-idle-to-wave' && candEdge[0].loop === false && candEdge[1].entryId === 'anchor-wave', '边候选：边成片（不循环）→ 目标锚点');
  ok(candEdge[candEdge.length - 1].source === 'legacy', '边候选兜底旧帧包预览');
  const candPose = motionPlaybackCandidates({ mode: 'pose', poseId: 'idle', loopId: 'idle-loop', form: 'flash' }, manifestPub, { reducedMotion: false, legacyManifest: pub.manifest });
  ok(candPose[0].entryId === 'loop-idle-loop' && candPose[0].loop === true && candPose[1].entryId === 'anchor-idle', '姿势候选：循环（loop）→ 锚点');
  const candReduced = motionPlaybackCandidates({ mode: 'pose', poseId: 'idle', loopId: 'idle-loop', form: 'flash' }, manifestPub, { reducedMotion: true, legacyManifest: pub.manifest });
  ok(candReduced[0].entryId === 'anchor-idle' && candReduced[0].loop === false && candReduced.every((c) => !(c.source === 'motion' && manifestPub.entries.find((e) => e.id === c.entryId)?.mime === 'video/webm')), '减少动态：不播视频，锚点静态→预览图');
  const candNoMotion = motionPlaybackCandidates({ mode: 'pose', poseId: 'idle', form: 'flash' }, null, { reducedMotion: false, legacyManifest: pub.manifest, legacyForm: 'flash' });
  ok(candNoMotion.length === 1 && candNoMotion[0].source === 'legacy' && candNoMotion[0].entryId === 'flash-preview', '没有动作图素材包 → 退旧帧包预览');

  // ══════════════════════════════════════════════════════════════════════
  // 6. 统一 loader：缓存复核/坏缓存重下/离线诚实/校验失败不缓存
  const mem = createMemoryPetCacheBackend();
  const cache = createPetAssetCache({ backend: mem, now: () => T0 });
  const mkEntry = (id, text) => { const bytes = enc(text); return { id, mime: 'video/webm', bytes: bytes.length, sha256: sha(bytes) }; };
  const e1 = mkEntry('e1', 'ENTRY-ONE-BYTES');
  const m1 = { id: 'genzai-motion-assets', version: 'petm-v1-aaaaaaaaaaaa' };
  let fetchCount = 0;
  let fetchBytes = enc('ENTRY-ONE-BYTES');
  const loader = createPetAssetLoader({ cache, fetchEntry: async (entry) => { fetchCount += 1; return { bytes: fetchBytes, entry }; }, now: () => T0 });
  const firstLoad = await loader.load(e1, m1, { allowNetwork: true });
  ok(firstLoad.ok === true && firstLoad.fromCache === false && fetchCount === 1, '首次加载走下载');
  eq(firstLoad.key, 'genzai-motion-assets@petm-v1-aaaaaaaaaaaa/e1', '缓存键 packId@version/entryId');
  const secondLoad = await loader.load(e1, m1, { allowNetwork: true });
  ok(secondLoad.ok === true && secondLoad.fromCache === true && fetchCount === 1, '第二次命中缓存不再下载');
  ok((await cache.get(firstLoad.key)) && (await cache.get(firstLoad.key)).mime === 'video/webm', '缓存记录含 mime');
  // 坏缓存：改字节 → 命中时校验失败 → 删除并重下
  const rec = await cache.get(firstLoad.key);
  await cache.put({ ...rec, bytes: enc('CORRUPTED-BYTES'), mime: 'video/webm' });
  const thirdLoad = await loader.load(e1, m1, { allowNetwork: true });
  ok(thirdLoad.ok === true && thirdLoad.fromCache === false && fetchCount === 2, '坏缓存被识别并重下（fromCache:false）');
  // 离线：没缓存不假装
  const e2 = mkEntry('e2', 'ENTRY-TWO-BYTES');
  const offlineLoad = await loader.load(e2, m1, { allowNetwork: false });
  ok(offlineLoad.ok === false && offlineLoad.code === 'PET_ASSET_OFFLINE', '离线未缓存 → PET_ASSET_OFFLINE（不假装可播）');
  // 下载内容不符：拒绝、不缓存
  fetchBytes = enc('TAMPERED-BYTES-X');
  const e3 = mkEntry('e3', 'ENTRY-THREE-BYTES');
  const badLoad = await loader.load(e3, m1, { allowNetwork: true });
  ok(badLoad.ok === false && badLoad.code === 'PET_ASSET_CORRUPT', '下载字节 sha 不符 → PET_ASSET_CORRUPT');
  ok((await cache.get(petAssetCacheKey(m1.id, m1.version, 'e3'))) === null, '校验失败不写缓存');
  eq(loader.key(null, 'e1'), '', '无清单 → 空缓存键（不缓存）');
  ok(PET_ASSET_MAX_TOTAL_BYTES === 13 * 1024 * 1024, '旧帧包总量上限常量不变（动作图预算独立）');
  has(read('scripts/build-mobile-motion-assets.mjs'), 'planMotionAssetPack', '构建器导出计划函数');
  has(read('plugins/dsh-genzai-sim-agi/mobile/pet-motion.js'), "from './motion-graph.js'", '手机运行时复用 S1 ESM 内核（同源）');
  has(read('plugins/dsh-genzai-sim-agi/mobile/pet-player.js'), 'motionPlaybackCandidates', '播放器用统一候选顺序');
} catch (error) {
  failures += 1;
  console.error('✗ 测试异常：', error && error.stack ? error.stack : error);
} finally {
  for (const dir of tmpDirs) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
}

if (failures > 0) { console.error(`\ntest-pet-mobile-motion: ${failures} 项失败，${passed} 项通过`); process.exit(1); }
console.log(`✓ test-pet-mobile-motion（${passed} 断言）`);
