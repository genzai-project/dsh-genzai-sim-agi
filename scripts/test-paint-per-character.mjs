// P59-R14：画画分作品/分会话 + 工作归属核对（画画部分）。
//
// 覆盖：
// 1. 画画会话纯规则（每角色一份 sessionId；禁用角色不建；无名册/单角色放行）；
// 2. 幂等 key 带 characterId（跨角色同 commandId 不串）；
// 3. 新作品 sidecar + 作品库都写 characterId；paint_status 只回调用者角色的队列/成片；
// 4. 作品库筛选（自己 / 未归属 / 全部）与 facets；
// 5. 旧作品回填纯逻辑（唯一名才填 / 重名或没有留未归属 / 已有 id 不动 / 幂等）；
// 6. backfill 脚本（默认 dry-run 不写；--apply 先备份；第二次 0 改动；sidecar 同步）；
// 7. 页面/接口静态契约（看谁的作品、默认自己、未归属）。
//
// 全部在 os.tmpdir() 的 genzai-* 夹具里；假网关，不发真请求、不写用户 data/。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { paintSessionId, paintOwnerAllowed, PAINT_RETIRED_GENERATIONS } from '../src/subsystems/paint-session.js';
import { paintJobKey } from '../src/paint-jobs.js';
import { createPaintService } from '../plugins/dsh-genzai-sim-agi/lib/paint-service.js';
import { createPaintLibraryService } from '../plugins/dsh-genzai-sim-agi/lib/paint-library-service.js';
import { planPaintOwnerBackfill, characterNameIndex } from '../src/paint-owner-backfill.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
let pass = 0;
let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) { pass += 1; console.log(`✅ ${label}`); }
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-paint-owner-'));
if (!tmpRoot.toLowerCase().startsWith(os.tmpdir().toLowerCase())) throw new Error('临时目录越界');
const outDir = path.join(tmpRoot, 'out');
const stateDir = path.join(tmpRoot, 'state');
const inboxDir = path.join(tmpRoot, 'inbox');

function baseConfig(extra = {}) {
  return {
    subsystems: {
      paint: {
        gatewayUrl: 'http://127.0.0.1:8190',
        outputDir: outDir,
        inboxDir,
        launcherDir: path.join(tmpRoot, 'launcher'),
        autoStart: false,
        timeoutMs: 5000,
        queueWaitMs: 2000,
        maxQueue: 3,
        autoRetry: false,
        maxImageSide: 1024,
        defaultModels: { image: 'image-moss-image', edit: 'image-qwen21', upscale: 'image-esrgan-upscale' },
        ...extra,
      },
    },
  };
}

function mockGateway() {
  const calls = { generate: 0 };
  return {
    calls,
    gateway: {
      health: async () => ({ ok: true, comfy: { ok: true } }),
      workflows: async () => [{ id: 'image-moss-image', type: 'image', category: '', available: true, variants: [] }],
      generate: async () => { calls.generate += 1; return { files: [{ b64: PNG.toString('base64'), mime: 'image/png' }], seed: 7 }; },
      edit: async () => ({ files: [{ b64: PNG.toString('base64'), mime: 'image/png' }], seed: 7 }),
      upscale: async () => ({ files: [{ b64: PNG.toString('base64'), mime: 'image/png' }], seed: 7 }),
      free: async () => ({ ok: true }),
      download: async () => ({ buffer: PNG, mime: 'image/png' }),
    },
  };
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

try {
  // ── 1. 会话纯规则 ───────────────────────────────────────────────────────
  const idA = paintSessionId('char-a');
  const idB = paintSessionId('char-b');
  ok(idA === 'genzai-paint-char-a-g3', 'A 的画画会话 id 带角色 id + g3');
  ok(idB === 'genzai-paint-char-b-g3', 'B 的画画会话 id 不同（各自上下文）');
  ok(idA !== idB, '两个角色会话 id 不冲突');
  ok(paintSessionId('char-a', 'h123') === 'genzai-paint-char-a-g3-hh123', '交接 epoch 叠在 id 后面');
  ok(!paintSessionId('char/a..b').includes('/') && !paintSessionId('char/a..b').includes('..'), '角色 id 特殊字符被清洗（不拼路径）');
  ok(PAINT_RETIRED_GENERATIONS.includes('g2'), '旧 g2 代际仍会归档');
  const fleetBoth = { characters: [{ id: 'char-a', enabled: true }, { id: 'char-b', enabled: false }] };
  ok(paintOwnerAllowed({ characterId: 'char-a', fleet: fleetBoth }) === true, '启用角色允许建会话');
  ok(paintOwnerAllowed({ characterId: 'char-b', fleet: fleetBoth }) === false, '禁用角色不建会话');
  ok(paintOwnerAllowed({ characterId: 'char-a', fleet: { characters: [] } }) === true, '无名册（单角色）放行（P58 行为）');
  ok(paintOwnerAllowed({ characterId: 'char-a', fleet: null }) === true, 'fleet 缺失放行');
  ok(paintOwnerAllowed({ characterId: '', fleet: fleetBoth }) === false, '空角色不放行');
  ok(paintOwnerAllowed({ characterId: 'char-x', fleet: fleetBoth }) === false, '名册里没有的角色不放行');

  // ── 2. 幂等 key 带 characterId ─────────────────────────────────────────
  const keyA = paintJobKey({ commandId: 'cmd-1', kind: 'image', prompt: '同一句', characterId: 'char-a' });
  const keyB = paintJobKey({ commandId: 'cmd-1', kind: 'image', prompt: '同一句', characterId: 'char-b' });
  ok(keyA && keyB && keyA !== keyB, '同 commandId 不同角色 → 不同 key（不会回用别人的成品）');
  ok(keyA === paintJobKey({ commandId: 'cmd-1', kind: 'image', prompt: '同一句', characterId: 'char-a' }), '同角色同参数 key 稳定（幂等）');
  ok(paintJobKey({ commandId: 'cmd-1', kind: 'image', prompt: '同一句' }) === paintJobKey({ commandId: 'cmd-1', kind: 'image', prompt: '同一句', characterId: '' }), '旧任务不带角色时 key 不变');
  ok(paintJobKey({ commandId: '', kind: 'image', prompt: 'x', characterId: 'char-a' }) === '', '没有 commandId 不生成幂等 key（页面手点不合单）');

  // ── 3. 服务：新作品归属 + 按角色状态 ───────────────────────────────────
  const config = baseConfig();
  const { gateway, calls } = mockGateway();
  const paint = createPaintService({
    stateDir,
    getConfig: () => config,
    currentCharacter: () => ({ id: 'char-a', name: '角色甲' }),
    gateway,
    pluginLog: () => {},
    sleep: async () => {},
  });
  const resultA = await paint.generate({
    kind: 'image', prompt: '同一句', characterId: 'char-a', characterName: '角色甲',
    commandId: 'cmd-1', autoUpscale: false, count: 1,
  });
  const resultB = await paint.generate({
    kind: 'image', prompt: '同一句', characterId: 'char-b', characterName: '角色乙',
    commandId: 'cmd-1', autoUpscale: false, count: 1,
  });
  ok(calls.generate === 2, '同 commandId/同参数的两个角色各真的出了一张（没有命中 A 的缓存）');
  ok(resultA.files[0].path !== resultB.files[0].path, 'A/B 成片路径不同');
  const sidecarA = readJson(`${resultA.files[0].path}.json`);
  const sidecarB = readJson(`${resultB.files[0].path}.json`);
  ok(sidecarA?.characterId === 'char-a' && sidecarA?.characterName === '角色甲', 'A 的 sidecar 写 characterId/characterName');
  ok(sidecarB?.characterId === 'char-b' && sidecarB?.characterName === '角色乙', 'B 的 sidecar 写 characterId/characterName');
  ok(sidecarA?.ownerUnassigned === undefined && sidecarB?.ownerUnassigned === undefined, '新作品有归属时不标未归属');
  const statusA = await paint.status({ force: true, characterId: 'char-a' });
  const statusB = await paint.status({ force: true, characterId: 'char-b' });
  const statusAll = await paint.status({ force: true });
  ok(statusA.jobs.length === 1 && statusA.jobs[0].characterId === 'char-a', 'paint_status(A) 只回 A 自己的任务');
  ok(statusB.jobs.length === 1 && statusB.jobs[0].characterId === 'char-b', 'paint_status(B) 只回 B 自己的任务');
  ok(statusAll.jobs.length === 2, '不带角色状态回全部（页面/排障）');
  ok(statusA.outputs.every((item) => resultA.files.some((file) => file.path === item.path)), 'paint_status(A) 的成片只来自 A');
  ok(statusB.outputs.every((item) => resultB.files.some((file) => file.path === item.path)), 'paint_status(B) 的成片只来自 B');
  ok(statusA.queue.running === null && statusA.queue.pending === 0, 'A 的队列快照为空（B 的单不算 A 的）');
  ok(statusA.owner?.characterId === 'char-a', '按角色状态回执带 owner.characterId');
  ok(statusAll.jobs.every((item) => item.characterId), '任务记录都带 characterId');

  // ── 4. 作品库：characterId + 未归属 + 筛选 ─────────────────────────────
  // 旧作品：sidecar 没有 characterId（模拟升级前的成片）。
  const legacyFile = path.join(outDir, '2026-01-01', '旧角色_001.png');
  fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
  fs.writeFileSync(legacyFile, PNG);
  fs.writeFileSync(`${legacyFile}.json`, `${JSON.stringify({ version: 2, mediaType: 'image', kind: 'image', character: '旧角色', at: '2026-01-01T00:00:00.000Z' })}\n`);
  const library = createPaintLibraryService({
    stateDir,
    getConfig: () => config,
    pluginLog: () => {},
  });
  library.refresh({ force: true });
  const allWall = library.query({ pageSize: 100 });
  const libA = allWall.items.find((item) => item.path === resultA.files[0].path);
  const libB = allWall.items.find((item) => item.path === resultB.files[0].path);
  const libLegacy = allWall.items.find((item) => item.path === legacyFile);
  ok(libA?.characterId === 'char-a' && libB?.characterId === 'char-b', 'library.json 条目带 characterId（两处都写）');
  ok(libLegacy && !libLegacy.characterId && libLegacy.ownerUnassigned === true, '旧作品没有 characterId → 未归属');
  ok(Array.isArray(allWall.facets.characterIds) && allWall.facets.characterIds.length === 2, 'facets.characterIds 有两个角色');
  ok(allWall.facets.unassigned === 1, 'facets.unassigned 统计未归属 1 条');
  const wallA = library.query({ characterId: 'char-a', pageSize: 100 });
  ok(wallA.total === 1 && wallA.items[0].characterId === 'char-a', '作品库按 characterId 只看 A');
  const wallUnassigned = library.query({ unassigned: true, pageSize: 100 });
  ok(wallUnassigned.total === 1 && wallUnassigned.items[0].path === legacyFile, '作品库「未归属」只出旧作品');
  ok(library.query({ characterId: '*', pageSize: 100 }).total === 3, 'characterId=* 看全部');
  ok(library.query({ characterId: 'char-b', pageSize: 100 }).total === 1, 'B 单独筛选 1 条');

  // ── 5. 回填纯逻辑 ───────────────────────────────────────────────────────
  const pickChars = [
    { id: 'char-a', name: '角色甲' },
    { id: 'char-b', name: '角色乙' },
    { id: 'char-x1', name: '同名' },
    { id: 'char-x2', name: '同名' },
  ];
  ok(characterNameIndex(pickChars).get('角色甲')?.length === 1, '角色名索引：唯一名');
  ok(characterNameIndex(pickChars).get('同名')?.length === 2, '角色名索引：重名保留两个');
  const plan1 = planPaintOwnerBackfill({
    characters: pickChars,
    items: [
      { id: 'o1', path: '/x/角色甲_001.png', character: '角色甲' },
      { id: 'o2', path: '/x/角色乙_001.png', character: '角色乙', characterId: 'char-b' },
      { id: 'o3', path: '/x/没有这个角色_001.png', character: '没有这个角色' },
      { id: 'o4', path: '/x/同名_001.png', character: '同名' },
      { id: 'o5', path: '/x/_001.png', character: '' },
    ],
  });
  const byId = Object.fromEntries(plan1.items.map((item) => [item.id, item]));
  ok(byId.o1.characterId === 'char-a' && byId.o1.ownerUnassigned === false, '唯一名 → 填 characterId');
  ok(byId.o2.characterId === 'char-b', '已有 characterId 不动');
  ok(!byId.o3.characterId && byId.o3.ownerUnassigned === true, '名字找不到 → 留空 + 未归属');
  ok(!byId.o4.characterId && byId.o4.ownerUnassigned === true, '重名 → 留空 + 未归属（不猜）');
  ok(!byId.o5.characterId && byId.o5.ownerUnassigned === true, '没有角色名 → 未归属');
  ok(plan1.stats.assigned === 1 && plan1.stats.ambiguous === 1 && plan1.stats.unchanged === 1, '统计：分配 1 / 重名 1 / 不动 1');
  const plan2 = planPaintOwnerBackfill({ characters: pickChars, items: plan1.items });
  ok(plan2.changes.length === 0 && plan2.stats.assigned === 0 && plan2.stats.unassigned === 0, '回填幂等：第二次 0 改动');
  ok(plan2.stats.unchanged === plan1.items.length, '第二次全部算「不动」');

  // ── 6. backfill 脚本（dry-run / apply / 备份 / 幂等 / sidecar） ─────────
  const dataHome = path.join(tmpRoot, 'data');
  const libFile = path.join(dataHome, 'paint', 'library.json');
  fs.mkdirSync(path.dirname(libFile), { recursive: true });
  fs.mkdirSync(path.join(dataHome, 'characters', 'char-a'), { recursive: true });
  fs.mkdirSync(path.join(dataHome, 'characters', 'char-b'), { recursive: true });
  fs.writeFileSync(path.join(dataHome, 'characters', 'char-a', 'character.json'), `${JSON.stringify({ id: 'char-a', name: '角色甲' })}\n`);
  fs.writeFileSync(path.join(dataHome, 'characters', 'char-b', 'character.json'), `${JSON.stringify({ id: 'char-b', name: '角色乙' })}\n`);
  const s1 = path.join(dataHome, 'paint', 'out', '角色甲_001.png');
  const s2 = path.join(dataHome, 'paint', 'out', '角色乙_001.png');
  const s3 = path.join(dataHome, 'paint', 'out', '已删角色_001.png');
  fs.mkdirSync(path.dirname(s1), { recursive: true });
  for (const file of [s1, s2, s3]) { fs.writeFileSync(file, PNG); fs.writeFileSync(`${file}.json`, `${JSON.stringify({ version: 2, kind: 'image', mediaType: 'image' })}\n`); }
  fs.writeFileSync(libFile, `${JSON.stringify({ version: 1, updatedAt: 'old', items: [
    { id: 'out_1', path: s1, name: path.basename(s1), character: '角色甲', ownerUnassigned: true },
    { id: 'out_2', path: s2, name: path.basename(s2), character: '角色乙', characterId: 'char-b' },
    { id: 'out_3', path: s3, name: path.basename(s3), character: '已删角色' },
    { id: 'out_4', path: path.join(dataHome, 'paint', 'out', '无sidecar_001.png'), name: '无sidecar_001.png', character: '角色乙' },
  ] })}\n`);
  const beforeLibrary = fs.readFileSync(libFile, 'utf8');
  const script = path.join(ROOT, 'scripts', 'backfill-paint-owner.mjs');
  const runScript = (args) => spawnSync(process.execPath, [script, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
  const dry = runScript(['--data', dataHome, '--json']);
  ok(dry.status === 0, 'backfill dry-run exit 0', dry.stderr);
  const dryJson = JSON.parse(dry.stdout.trim() || '{}');
  ok(dryJson.mode === 'dry-run' && dryJson.changes === 3, 'dry-run 只报告会改 3 条（角色甲 + 已删角色 + 无 sidecar）', JSON.stringify(dryJson));
  ok(fs.readFileSync(libFile, 'utf8') === beforeLibrary, 'dry-run 不写 library.json');
  const applied = runScript(['--data', dataHome, '--apply', '--json']);
  ok(applied.status === 0, 'backfill --apply exit 0', applied.stderr);
  const appliedJson = JSON.parse(applied.stdout.trim() || '{}');
  ok(appliedJson.mode === 'apply' && appliedJson.assigned === 2, 'apply 分配 2 条（角色甲 + 无 sidecar 的角色乙）');
  const afterLib = readJson(libFile);
  const item1 = afterLib.items.find((item) => item.id === 'out_1');
  const item3 = afterLib.items.find((item) => item.id === 'out_3');
  ok(item1.characterId === 'char-a' && item1.ownerUnassigned === false, 'apply 后 library.json 有 characterId');
  ok(!item3.characterId && item3.ownerUnassigned === true, 'apply 后匹配不到留空 + 未归属');
  ok(afterLib.items.find((item) => item.id === 'out_2')?.characterId === 'char-b', '已有 characterId 的旧条目仍不动');
  const sidecar1 = readJson(`${s1}.json`);
  ok(sidecar1?.characterId === 'char-a', 'apply 同步写已有 sidecar 的 characterId');
  ok(readJson(`${s3}.json`)?.ownerUnassigned === true, 'apply 给匹配不到的 sidecar 标未归属');
  const backups = fs.readdirSync(path.join(dataHome, 'backups')).filter((name) => name.startsWith('paint-owner-'));
  ok(backups.length === 1, 'apply 前备份到 backups/paint-owner-*');
  ok(fs.existsSync(path.join(dataHome, 'backups', backups[0], 'library.json')), '备份里有 library.json');
  const second = runScript(['--data', dataHome, '--apply', '--json']);
  const secondJson = JSON.parse(second.stdout.trim() || '{}');
  ok(second.status === 0 && secondJson.changes === 0 && secondJson.unchanged === 4, '第二次 apply 0 改动（幂等）');
  ok(fs.readdirSync(path.join(dataHome, 'backups')).filter((name) => name.startsWith('paint-owner-')).length === 1, '幂等时不再产生备份');

  // ── 7. 页面/接口静态契约 ───────────────────────────────────────────────
  const read = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
  const paintUi = read('plugins/dsh-genzai-sim-agi/src-ui/16g-paint.js');
  ok(paintUi.includes('PaintOwnerFilter') && paintUi.includes('看自己') && paintUi.includes('未归属'), '画画页有「看谁的作品」+ 自己 + 未归属');
  ok(paintUi.includes('characterIds'), '画画页用 characterId facet（不按名字硬塞）');
  ok(paintUi.includes('characterId: "", unassigned: false'), '画画页默认自己（空 characterId 交给服务端取当前角色）');
  // P64-R9：CONFIG_STALE 的下一步是真按钮；收件箱回退不再自拼半路径；撤回改动先确认。
  ok(paintUi.includes('const reread = async () =>') && paintUi.includes('重新读取'),
    '画画设置有真实「重新读取」按钮（复用 load(true)）');
  ok(paintUi.includes('CONFIG_STALE') && paintUi.includes('「重新读取」载入最新配置'),
    'CONFIG_STALE 报错指向真实入口');
  ok(paintUi.includes('|| "未设置"') && !paintUi.includes('zichang\\QQ'),
    '参考图收件箱不再回退 zichang\\QQ（读不到写「未设置」）');
  ok(/askConfirm\(\{[\s\S]{0,200}撤回改动/.test(paintUi), '「撤回改动」在脏草稿时先确认');
  const paintRoute = read('plugins/dsh-genzai-sim-agi/lib/routes/paint.js');
  ok(paintRoute.includes('next.characterId = currentId'), '作品库接口默认自己（当前角色）');
  ok(paintRoute.includes('next.unassigned = true'), '作品库接口支持「未归属」');
  const clientArtifact = read('plugins/dsh-genzai-sim-agi/lib/client.js');
  ok(clientArtifact.includes('paint-owner-filter') && clientArtifact.includes('看自己'), '构建产物含「看谁的作品」筛选（先跑 build-client）');
  const apiSrc = read('plugins/dsh-genzai-sim-agi/lib/paint-api.js');
  ok(apiSrc.includes('resolveStatusOwner') && apiSrc.includes('characterId: ownerId'), 'paint-api 按当前画画会话角色取 status');
  const serviceSrc = read('plugins/dsh-genzai-sim-agi/lib/paint-service.js');
  ok(serviceSrc.includes('characterId: job.characterId') && serviceSrc.includes('ownerUnassigned: true'), 'paint-service 新作品写归属/未归属');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-paint-per-character 失败 ${failures} 项（通过 ${pass}）`);
  process.exit(1);
}
console.log(`\n✅ test-paint-per-character 通过（${pass} 项）`);
