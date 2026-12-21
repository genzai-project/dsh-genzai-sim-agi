#!/usr/bin/env node
/**
 * P60-R8：运行身份合并（fleet.foregroundId 真源 + current.json 镜像）门禁。
 *
 * 钉住：
 * 1. 三态：一致（不写）/ 不一致且前台有效（以前台写回镜像 + 留备份 + 1 条 L1 事件）/
 *    fleet 缺失或坏 JSON（回退 current，不写盘）。附加：前台被删/停用 → 不写 current，
 *    只出 L1 事件，并用 fleet 既有归一化把名册收回 current。
 * 2. 两条写路收敛：角色卡切换（character-runtime → identity-switch）与运行身份切换
 *    （foreground-switch + identity-switch）之后，`/api/status.role`、`readCurrentCharacter()`、
 *    fleet 快照（以及 current.json 原文）四处一致。
 * 3. 单角色 40 字段逐字一致：同一个临时 data home，与 git 基线（R8 之前的
 *    `src/character-persona.js` 及其依赖）的投影 deepStrictEqual。
 * 4. 回滚脚本：默认 dry-run 不写盘；--apply 把两个指针一起指回备份里的角色，并留写前备份。
 *
 * 全部用 %TEMP%/genzai-identity-* 夹具；不碰真实 data/、不启桥接/QQ/B站、不发消息。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0;
let assertions = 0;
function ok(condition, label, extra = '') {
  assertions += 1;
  if (condition) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
}

// ── 临时 data home（必须在 import 数据层之前设置：character-persona 在加载时解析一次）──
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-identity-'));
const HOME = path.join(tmpRoot, 'data');
const DSH = path.join(tmpRoot, 'dsh');
fs.mkdirSync(path.join(HOME, 'state'), { recursive: true });
fs.mkdirSync(path.join(HOME, 'characters'), { recursive: true });
fs.mkdirSync(DSH, { recursive: true });
process.env.GENZAI_DATA_HOME = HOME;
process.env.DSH_HOME = DSH;
process.env.USERPROFILE = process.env.USERPROFILE || DSH;

const FIXED_AT = '2026-12-09T00:00:00.000Z';

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}
function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function mkCharacter(id, name) {
  const dir = path.join(HOME, 'characters', id);
  for (const sub of ['memory', 'bili', 'snapshots', 'skills', 'memory-v2']) fs.mkdirSync(path.join(dir, sub), { recursive: true });
  writeJson(path.join(dir, 'character.json'), {
    version: 1, id, name: `${name}`, createdAt: FIXED_AT, updatedAt: FIXED_AT,
    source: 'manual', persona: 'persona.md', card: 'character-card.json',
    innerState: 'inner-state.json', skills: 'skills', memory: 'memory',
    memoryV2: 'memory-v2', bili: 'bili', personaMeta: { name },
  });
  fs.writeFileSync(path.join(dir, 'persona.md'), `# 角色卡：${name}\n\n${name} 的人格卡。\n`, 'utf8');
  fs.writeFileSync(path.join(dir, 'memory', 'memory-card.md'), `# ${name} 的记忆卡\n`, 'utf8');
  return { id, name, dir };
}

const CHAR_A = mkCharacter('char-a', '角色甲');
const CHAR_B = mkCharacter('char-b', '角色乙');
const CHAR_ONE = mkCharacter('char-one', '单角色');
const ALL_CHARACTERS = [CHAR_ONE, CHAR_A, CHAR_B];

function writeIndex(currentId, epoch) {
  writeJson(path.join(HOME, 'characters', 'index.json'), {
    version: 1,
    currentId,
    epoch,
    characters: ALL_CHARACTERS.map((item) => ({
      version: 1, id: item.id, name: item.name, createdAt: FIXED_AT, updatedAt: FIXED_AT,
    })),
  });
}
function writeCurrent(id, epoch) {
  const item = ALL_CHARACTERS.find((entry) => entry.id === id);
  writeJson(path.join(HOME, 'characters', 'current.json'), {
    version: 1, id, name: item.name, epoch, dir: item.dir, switchedAt: FIXED_AT,
  });
}
function writeFleet(foregroundId, { enabled = {}, characters = null, maxConcurrent = 3 } = {}) {
  const map = {};
  const ids = Array.isArray(characters) ? characters : ALL_CHARACTERS.map((item) => item.id);
  for (const id of ids) {
    map[id] = { enabled: enabled[id] !== false, heartbeatMs: 300000, lastTickAt: 0, lastError: '', cost: { cny: 0, tokens: 0, day: '' } };
  }
  writeJson(path.join(HOME, 'state', 'fleet.json'), {
    version: 1, updatedAt: FIXED_AT, foregroundId, maxConcurrent, characters: map,
  });
}
function removeFile(file) { try { fs.rmSync(file, { force: true }); } catch {} }
function backupFiles(prefix = 'current-') {
  try {
    return fs.readdirSync(path.join(HOME, 'backups')).filter((name) => prefix === '-' ? true : name.startsWith(prefix));
  } catch { return []; }
}
function gateEvents() {
  try {
    return fs.readFileSync(path.join(HOME, 'state', 'gate-events.jsonl'), 'utf8')
      .split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  } catch { return []; }
}
function resetRecords() {
  removeFile(path.join(HOME, 'state', 'gate-events.jsonl'));
  removeFile(path.join(HOME, 'state', 'gate-events-ack.json'));
  try { fs.rmSync(path.join(HOME, 'backups'), { recursive: true, force: true }); } catch {}
}

// ── 数据层 / 服务（全部指向临时 data home）────────────────────────────────
const store = await import('../src/character-persona.js');
const { createFleetService } = await import('../plugins/dsh-genzai-sim-agi/lib/services/fleet.js');
const { createIdentitySwitch } = await import('../plugins/dsh-genzai-sim-agi/lib/services/identity-switch.js');
const { createIdentityMigration } = await import('../plugins/dsh-genzai-sim-agi/lib/services/identity-migrate.js');
const { createCharacterRuntime } = await import('../plugins/dsh-genzai-sim-agi/lib/services/character-runtime.js');
const { createForegroundSwitch } = await import('../plugins/dsh-genzai-sim-agi/lib/services/foreground-switch.js');
const { switchToCharacter } = await import('../plugins/dsh-genzai-sim-agi/lib/characters.js');
const { createGateEventStore } = await import('../src/gate-events.js');

const STATE_DIR = path.join(HOME, 'state');
const BACKUP_DIR = path.join(HOME, 'backups');
const fleet = createFleetService({
  stateDir: STATE_DIR,
  readCurrentCharacter: () => store.readCurrentCharacter(),
  listCharacters: () => store.listCharacters(),
  pluginLog: () => {},
});
const events = createGateEventStore({ dir: STATE_DIR, log: () => {} });
const migration = createIdentityMigration({
  fleet,
  readStoredCurrent: () => store.readStoredCurrentCharacter(),
  writeCurrentMirror: (id, opts) => store.writeCurrentMirror(id, opts),
  currentFile: store.CURRENT_FILE,
  backupDir: BACKUP_DIR,
  gateEvents: events,
  pluginLog: () => {},
});
const identitySwitch = createIdentitySwitch({
  fleet,
  switchToCharacter,
  pluginLog: () => {},
});

/**
 * 单角色 40 字段投影。旧代码（git 基线）与工作区新代码都跑同一份清单。
 * 字段来源 = `plugins/.../scripts/test-character-api.mjs` 覆盖的角色契约
 * （readCurrentCharacter / listCharacters / readIndex / readManifest / characterPaths / activeMemoryPaths）。
 */
function projection(s) {
  const current = s.readCurrentCharacter();
  const list = s.listCharacters();
  const index = s.readIndex();
  const manifest = s.readManifest('char-one');
  const paths = s.characterPaths('char-one');
  const memory = s.activeMemoryPaths();
  const out = {
    'current.version': current?.version ?? null,
    'current.id': current?.id ?? null,
    'current.name': current?.name ?? null,
    'current.epoch': current?.epoch ?? null,
    'current.dir': current?.dir ?? null,
    'current.switchedAt': current?.switchedAt ?? null,
    'list.length': list.length,
    'list[0].id': list[0]?.id ?? null,
    'list[0].name': list[0]?.name ?? null,
    'list[0].createdAt': list[0]?.createdAt ?? null,
    'list[0].updatedAt': list[0]?.updatedAt ?? null,
    'list[0].lastLoadedAt': list[0]?.lastLoadedAt ?? null,
    'list[0].current': list[0]?.current ?? null,
    'list[0].fullMemoryBytes': list[0]?.fullMemoryBytes ?? null,
    'list[0].dir': list[0]?.dir ?? null,
    'list[0].personaChars': list[0]?.personaChars ?? null,
    'list[0].card.filled': list[0]?.card?.filled ?? null,
    'list[0].card.total': list[0]?.card?.total ?? null,
    'list[0].card.percent': list[0]?.card?.percent ?? null,
    'list[0].snapshots': list[0]?.snapshots ?? null,
    'index.version': index?.version ?? null,
    'index.currentId': index?.currentId ?? null,
    'index.epoch': index?.epoch ?? null,
    'index.characters.length': index?.characters?.length ?? null,
    'index.characters[0].id': index?.characters?.[0]?.id ?? null,
    'manifest.id': manifest?.id ?? null,
    'manifest.name': manifest?.name ?? null,
    'manifest.source': manifest?.source ?? null,
    'manifest.createdAt': manifest?.createdAt ?? null,
    'manifest.updatedAt': manifest?.updatedAt ?? null,
    'manifest.persona': manifest?.persona ?? null,
    'manifest.memory': manifest?.memory ?? null,
    'manifest.bili': manifest?.bili ?? null,
    'manifest.personaMeta.name': manifest?.personaMeta?.name ?? null,
    'paths.dir': paths?.dir ?? null,
    'paths.persona': paths?.persona ?? null,
    'paths.memoryDir': paths?.memoryDir ?? null,
    'paths.biliDir': paths?.biliDir ?? null,
    'paths.snapshotsDir': paths?.snapshotsDir ?? null,
    'activeMemoryDir': memory?.dir ?? null,
  };
  return out;
}

// ── 临时 HTTP 请求 / `/api/status` 夹具 ───────────────────────────────────
function httpGetJson(port, pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET', headers }, (response) => {
      let data = '';
      response.on('data', (chunk) => { data += chunk; });
      response.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch {}
        resolve({ status: response.statusCode, json, body: data });
      });
    });
    request.on('error', reject);
    request.setTimeout(15000, () => request.destroy(new Error('request hung')));
    request.end();
  });
}
async function statusRole(port) {
  const res = await httpGetJson(port, '/api/status', { host: `127.0.0.1:${port}`, 'x-console-token': 'fixture-console-token' });
  if (res.status !== 200 || !res.json) throw new Error(`/api/status 返回 ${res.status}`);
  // 桥接 /api/status 只承诺 role/roleMode；characterId/epoch 由 readCurrentCharacter() 与 fleet 快照覆盖。
  return { role: res.json.role ?? null };
}

// ── 旧代码基线（R8 之前）：从 git 取 5 个文件，单独进程跑同一投影 ─────────
function git(args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
}
function buildOldProjection(tempDir) {
  const marker = (() => {
    try { return git(['log', '--diff-filter=A', '--format=%H', '-1', '--', 'src/subsystems/identity.js']); } catch { return ''; }
  })();
  const base = marker ? `${marker}^` : 'HEAD';
  const files = [
    'src/character-persona.js',
    'src/character-card.js',
    'src/character-card-store.js',
    'src/character-card-schema.js',
    'src/data-home.js',
  ];
  const oldRoot = path.join(tempDir, 'old');
  fs.mkdirSync(path.join(oldRoot, 'src'), { recursive: true });
  for (const file of files) {
    const text = git(['show', `${base}:${file}`]);
    fs.writeFileSync(path.join(oldRoot, file), text, 'utf8');
  }
  fs.writeFileSync(path.join(oldRoot, 'package.json'), '{"type":"module"}\n', 'utf8');
  const script = path.join(oldRoot, 'project.mjs');
  fs.writeFileSync(script, `
import * as s from './src/character-persona.js';
const out = { ...PROJECTION };
process.stdout.write(JSON.stringify(out));
`.replace('{ ...PROJECTION }', `(${projection.toString()})(s)`), 'utf8');
  const stdout = execFileSync(process.execPath, [script], {
    cwd: oldRoot,
    encoding: 'utf8',
    env: { ...process.env, GENZAI_DATA_HOME: HOME, DSH_HOME: DSH, USERPROFILE: process.env.USERPROFILE || DSH },
  });
  return { base, oldRoot, value: JSON.parse(stdout) };
}

// ════════════════════════════════════════════════════════════════════════
async function main() {
  // ── 1. 三态：一致 ──────────────────────────────────────────────────────
  resetRecords();
  writeIndex('char-a', 1);
  writeCurrent('char-a', 1);
  writeFleet('char-a');
  {
    const before = fs.readFileSync(store.CURRENT_FILE, 'utf8');
    const result = migration.runOnce();
    ok(result.ok === true && result.action === 'none' && result.reason === 'consistent', '一致：runOnce 不动作（consistent）', JSON.stringify(result));
    ok(fs.readFileSync(store.CURRENT_FILE, 'utf8') === before, '一致：current.json 一字节不变');
    ok(backupFiles().length === 0, '一致：不留备份');
    ok(gateEvents().length === 0, '一致：不写事件');
    ok(store.readCurrentCharacter()?.id === 'char-a' && store.readCurrentCharacter()?.name === '角色甲', '一致：readCurrentCharacter = 甲');
    ok(fleet.snapshot().foregroundId === 'char-a', '一致：fleet 快照 = 甲');
  }

  // ── 2. 三态：不一致且前台有效 → 以前台写回镜像 + 备份 + 1 条 L1 ────────
  resetRecords();
  writeIndex('char-a', 4);
  writeCurrent('char-a', 4);
  writeFleet('char-b');
  {
    const result = migration.runOnce();
    ok(result.ok === true && result.action === 'migrated' && result.from === 'char-a' && result.to === 'char-b', '不一致：按前台写回（char-a → char-b）', JSON.stringify(result));
    const backups = backupFiles('current-');
    ok(backups.length === 1, '不一致：留 1 份 current-<ts>.json 备份', backups.join(','));
    const backup = backups[0] ? readJson(path.join(BACKUP_DIR, backups[0])) : null;
    ok(backup?.id === 'char-a' && backup?.epoch === 4, '不一致：备份内容 = 迁移前的 current.json（甲 / epoch 4）', JSON.stringify(backup));
    const mirrored = readJson(store.CURRENT_FILE);
    ok(mirrored?.id === 'char-b' && mirrored?.name === '角色乙' && mirrored?.epoch === 4, '不一致：镜像写成乙且 epoch 沿用 4', JSON.stringify(mirrored));
    const list = gateEvents();
    ok(list.length === 1, '不一致：恰好 1 条事件', String(list.length));
    const event = list[0] || {};
    ok(event.gate === 'identity' && event.kind === 'compat' && event.event === 'identity-migrated' && event.level === 'L1', '不一致：事件 = gate:identity / kind:compat / identity-migrated / L1', JSON.stringify(event));
    ok(event.evidence?.from === 'char-a' && event.evidence?.to === 'char-b', '不一致：事件 evidence = {from:甲, to:乙}', JSON.stringify(event.evidence));
    ok(store.readCurrentCharacter()?.id === 'char-b' && store.readCurrentCharacter()?.name === '角色乙', '不一致：readCurrentCharacter = 乙');
    ok(fleet.snapshot().foregroundId === 'char-b', '不一致：fleet 快照 = 乙');
    const again = migration.runOnce();
    ok(again.action === 'none' && again.reason === 'consistent', '不一致：第二次 runOnce 幂等（consistent）', JSON.stringify(again));
    ok(backupFiles('current-').length === 1, '不一致：第二次不新增备份');
    ok(gateEvents().length === 1, '不一致：第二次不新增事件');
  }

  // ── 3. 三态：fleet 缺失 / 坏 JSON → 回退 current，不写盘 ────────────────
  resetRecords();
  writeIndex('char-a', 2);
  writeCurrent('char-a', 2);
  removeFile(path.join(STATE_DIR, 'fleet.json'));
  {
    const before = fs.readFileSync(store.CURRENT_FILE, 'utf8');
    const result = migration.runOnce();
    ok(result.ok === true && result.action === 'none' && result.reason === 'fleet-missing', 'fleet 缺失：runOnce 不动作（fleet-missing）', JSON.stringify(result));
    ok(fs.readFileSync(store.CURRENT_FILE, 'utf8') === before, 'fleet 缺失：current.json 不变');
    ok(backupFiles().length === 0 && gateEvents().length === 0, 'fleet 缺失：不备份、不写事件');
    ok(store.readCurrentCharacter()?.id === 'char-a', 'fleet 缺失：readCurrentCharacter 回退 current（甲）');
  }
  {
    fs.writeFileSync(path.join(STATE_DIR, 'fleet.json'), '{这不是 JSON', 'utf8');
    const before = fs.readFileSync(store.CURRENT_FILE, 'utf8');
    const result = migration.runOnce();
    ok(result.ok === true && result.action === 'none' && result.reason === 'fleet-corrupt', 'fleet 坏 JSON：runOnce 不动作（fleet-corrupt）', JSON.stringify(result));
    ok(fs.readFileSync(store.CURRENT_FILE, 'utf8') === before, 'fleet 坏 JSON：current.json 不变');
    ok(backupFiles().length === 0 && gateEvents().length === 0, 'fleet 坏 JSON：不备份、不写事件');
    ok(store.readCurrentCharacter()?.id === 'char-a', 'fleet 坏 JSON：readCurrentCharacter 回退 current（甲）');
  }

  // ── 3.1 附加态：不一致但前台被停用 / 被删 → 不写 current，只出 L1，收回 current ──
  resetRecords();
  writeIndex('char-a', 3);
  writeCurrent('char-a', 3);
  writeFleet('char-b', { enabled: { 'char-b': false }, maxConcurrent: 2 });
  {
    const before = fs.readFileSync(store.CURRENT_FILE, 'utf8');
    const result = migration.runOnce();
    ok(result.action === 'skipped' && result.reason === 'foreground-disabled', '前台停用：不迁移（foreground-disabled）', JSON.stringify(result));
    ok(fs.readFileSync(store.CURRENT_FILE, 'utf8') === before, '前台停用：current.json 不变');
    ok(store.readCurrentCharacter()?.id === 'char-a', '前台停用：readCurrentCharacter 回退甲（enabled 校验）');
    const list = gateEvents();
    ok(list.length === 1 && list[0].event === 'identity-migrate-skipped' && list[0].level === 'L1', '前台停用：1 条 L1 identity-migrate-skipped', JSON.stringify(list));
    ok(readJson(path.join(STATE_DIR, 'fleet.json'))?.foregroundId === 'char-a', '前台停用：fleet 已按既有归一化收回当前角色（甲）');
  }
  resetRecords();
  writeIndex('char-a', 3);
  writeCurrent('char-a', 3);
  writeFleet('char-ghost');
  {
    const before = fs.readFileSync(store.CURRENT_FILE, 'utf8');
    const result = migration.runOnce();
    ok(result.action === 'skipped' && result.reason === 'foreground-missing', '前台被删：不迁移（foreground-missing）', JSON.stringify(result));
    ok(fs.readFileSync(store.CURRENT_FILE, 'utf8') === before, '前台被删：current.json 不变');
    ok(readJson(path.join(STATE_DIR, 'fleet.json'))?.foregroundId === 'char-a', '前台被删：fleet 收回当前角色（甲）');
    const list = gateEvents();
    ok(list.length === 1 && list[0].evidence?.to === 'char-ghost', '前台被删：事件 evidence.to 保留原前台 id', JSON.stringify(list));
  }

  // ── 4. 两条写路收敛 ────────────────────────────────────────────────────
  // 前提：解析副本已删干净（bridge/host 不再各自“把前台叠到当前”）。
  {
    const bridgeSrc = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');
    ok(!/function\s+readCurrentCharacter\s*\(/.test(bridgeSrc), 'bridge.js 不再自己定义 readCurrentCharacter（唯一解析在 identity.js）');
    ok(!/readFleetForeground|resolveForegroundCharacter/.test(bridgeSrc), 'bridge.js 不再引用前台叠加副本');
    const indexSrc = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'index.js'), 'utf8');
    ok(!/function\s+readForegroundCharacter\s*\(/.test(indexSrc), '宿主 index 不再自己定义 readForegroundCharacter');
    ok(/createIdentitySwitch\s*\(/.test(indexSrc) && /createIdentityMigration\s*\(/.test(indexSrc), '宿主装配了身份写入口与一次性迁移');
  }
  resetRecords();
  writeIndex('char-a', 4);
  writeCurrent('char-a', 4);
  writeFleet('char-a');
  const { bridgeHarness } = await import('./audit-bridge-harness.mjs');
  const harness = await bridgeHarness({
    globals: { readCurrentCharacter: () => store.readCurrentCharacter() },
  });
  let server = null;
  try {
    server = harness.startConsoleServer();
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const port = server.address().port;

    const initialStatus = await statusRole(port);
    ok(initialStatus.role === '角色甲', '写路前 /api/status.role = 甲', JSON.stringify(initialStatus));

    // 写路①：角色卡切当前角色（/api/characters/load → character-runtime → identity-switch）
    const savedSkip = process.env.SURFCORE_DISABLE_PLATFORM_RESTART;
    process.env.SURFCORE_DISABLE_PLATFORM_RESTART = '1';
    let pathOne;
    try {
      const runtimeControl = {
        getScheduler: () => null,
        setScheduler: () => {},
        getSchedulerStatus: () => ({ running: false }),
        setSchedulerStatus: () => {},
        startSchedulerNow: () => ({ running: false }),
      };
      const runtime = createCharacterRuntime({
        readQqConfig: () => ({}),
        readUnified: () => ({}),
        readBiliConfig: () => ({}),
        saveQqConfig: () => {},
        adminFromSources: () => ({ qq: '', biliMid: '' }),
        normalizeAdmin: (value) => value,
        projectAdminSave: () => ({}),
        bridgeStatus: async () => ({ running: false }),
        restartBridge: async () => ({ ok: true }),
        stopBridge: async () => ({ ok: true }),
        startBridge: async () => ({ ok: true }),
        callBridge: async () => ({ ok: true, data: { sessions: [] } }),
        currentDshUrl: () => 'http://127.0.0.1:1',
        runtimeControl,
        readCurrentCharacter: () => store.readCurrentCharacter(),
        characterDetail: (id) => ({ character: { id, name: ALL_CHARACTERS.find((item) => item.id === id)?.name ?? id } }),
        beforeSwitchSnapshot: () => ({ ok: true }),
        identitySwitch,
        migrateIfNeeded: () => ({ ok: true, skipped: true }),
        resolvePersonaFile: () => path.join(HOME, 'persona.md'),
        memoryCardIdle: async () => {},
        runMemoryCardMaintenance: async () => {},
        getLegacyMemoryEngine: () => false,
        maskPath: (value) => value,
        readJson,
        writeJsonAtomic: writeJson,
        QQ_STATE_DIR: () => STATE_DIR,
        MEMORY_DIR: path.join(HOME, 'memory'),
        BILI_DIR: path.join(HOME, 'bili'),
        BACKUP_DIR,
        pluginLog: () => {},
        fs,
        path,
      });
      pathOne = await runtime.switchCharacterEverywhere('char-b');
    } finally {
      if (savedSkip === undefined) delete process.env.SURFCORE_DISABLE_PLATFORM_RESTART;
      else process.env.SURFCORE_DISABLE_PLATFORM_RESTART = savedSkip;
    }
    const oneStatus = await statusRole(port);
    const oneCurrent = readJson(store.CURRENT_FILE);
    const oneSnapshot = fleet.snapshot();
    ok(pathOne?.ok === true && pathOne?.current?.id === 'char-b', '写路①（角色卡切换）返回当前=乙', JSON.stringify(pathOne));
    ok(store.readCurrentCharacter()?.id === 'char-b' && store.readCurrentCharacter()?.epoch === 5, '写路①：readCurrentCharacter=乙 且 epoch 4→5', JSON.stringify(store.readCurrentCharacter()));
    ok(oneCurrent?.id === 'char-b', '写路①：current.json 镜像=乙', JSON.stringify(oneCurrent));
    ok(oneSnapshot.foregroundId === 'char-b', '写路①：fleet 快照=乙', JSON.stringify(oneSnapshot.foregroundId));
    ok(oneStatus.role === '角色乙', '写路①：/api/status 也是乙', JSON.stringify(oneStatus));

    // 写路②：运行身份切换（/api/fleet set-foreground → foreground-switch → identity-switch）
    writeIndex('char-a', 4);
    writeCurrent('char-a', 4);
    writeFleet('char-a');
    const bridge = createForegroundSwitch({
      fleet,
      setIdentity: (id) => identitySwitch.apply(id),
      bridgeStatus: async () => ({ running: false }),
      stopBridge: async () => ({ ok: true }),
      startBridge: async () => ({ ok: true }),
      stopAllBridgeSessions: async () => {},
      archiveBridgeRuntimeState: () => ({ dir: '', moved: [] }),
      getSchedulerStatus: () => ({ running: false }),
      setScheduler: () => {},
      setSchedulerStatus: () => {},
      currentDshUrl: () => 'http://127.0.0.1:1',
      pluginLog: () => {},
    });
    const pathTwo = await bridge.apply('char-b');
    const twoStatus = await statusRole(port);
    const twoCurrent = readJson(store.CURRENT_FILE);
    const twoSnapshot = fleet.snapshot();
    ok(pathTwo?.ok === true && pathTwo?.foregroundId === 'char-b', '写路②（运行身份切换）返回 foregroundId=乙', JSON.stringify(pathTwo));
    ok(store.readCurrentCharacter()?.id === 'char-b' && store.readCurrentCharacter()?.epoch === 5, '写路②：readCurrentCharacter=乙 且 epoch 4→5', JSON.stringify(store.readCurrentCharacter()));
    ok(twoCurrent?.id === 'char-b', '写路②：current.json 镜像=乙', JSON.stringify(twoCurrent));
    ok(twoSnapshot.foregroundId === 'char-b', '写路②：fleet 快照=乙', JSON.stringify(twoSnapshot.foregroundId));
    ok(twoStatus.role === '角色乙', '写路②：/api/status 也是乙', JSON.stringify(twoStatus));

    const key = (x) => JSON.stringify({ current: x.current, status: x.status, fleet: x.fleet });
    ok(key({ current: oneCurrent?.id, status: oneStatus.role, fleet: oneSnapshot.foregroundId })
      === key({ current: twoCurrent?.id, status: twoStatus.role, fleet: twoSnapshot.foregroundId }),
      '两条写路的最终三元组完全一致（current / status / fleet）');
  } finally {
    try { await harness.close(); } catch {}
  }

  // ── 5. 单角色 40 字段逐字一致（对 git 基线）─────────────────────────────
  resetRecords();
  writeIndex('char-one', 3);
  writeCurrent('char-one', 3);
  writeFleet('char-one', { characters: ['char-one'] });
  {
    const newValue = projection(store);
    ok(Object.keys(newValue).length === 40, '新代码投影 = 40 字段', String(Object.keys(newValue).length));
    const baseline = buildOldProjection(tmpRoot);
    ok(Object.keys(baseline.value).length === 40, `旧代码投影也是 40 字段（基线 ${baseline.base.slice(0, 8)}）`, String(Object.keys(baseline.value).length));
    try {
      assert.deepEqual(newValue, baseline.value);
      ok(true, '单角色 40 字段与改动前逐字一致（deepStrictEqual）');
    } catch (error) {
      ok(false, '单角色 40 字段与改动前逐字一致（deepStrictEqual）', String(error?.message ?? error).slice(0, 800));
    }
  }

  // ── 6. 回滚演练：dry-run 不写盘 → --apply 两个指针一起回 ────────────────
  resetRecords();
  writeIndex('char-a', 9);
  writeCurrent('char-a', 9);
  writeFleet('char-b');
  {
    const migrated = migration.runOnce();
    ok(migrated.action === 'migrated' && readJson(store.CURRENT_FILE)?.id === 'char-b', '回滚夹具：先迁移到乙', JSON.stringify(migrated));
    const script = path.join(ROOT, 'scripts', 'identity-rollback.mjs');
    const runRollback = (extra) => {
      const stdout = execFileSync(process.execPath, [script, '--data-home', HOME, '--json', ...extra], {
        cwd: ROOT,
        encoding: 'utf8',
      });
      return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
    };
    const beforeDry = fs.readFileSync(store.CURRENT_FILE, 'utf8');
    const dry = runRollback([]);
    ok(dry.mode === 'dry-run' && dry.targetId === 'char-a', '回滚 dry-run：目标=迁移前的甲', JSON.stringify(dry).slice(0, 400));
    ok(dry.current?.id === 'char-a' && dry.fleet?.foregroundId === 'char-a', '回滚 dry-run：打印将写回的 current/fleet 值');
    ok(fs.readFileSync(store.CURRENT_FILE, 'utf8') === beforeDry, '回滚 dry-run：current.json 没被写');
    ok(readJson(path.join(STATE_DIR, 'fleet.json'))?.foregroundId === 'char-b', '回滚 dry-run：fleet.json 没被写');
    const applied = runRollback(['--apply']);
    ok(applied.applied === true, '回滚 --apply：已写盘', JSON.stringify(applied).slice(0, 300));
    ok(readJson(store.CURRENT_FILE)?.id === 'char-a', '回滚 --apply：current.json 回到甲');
    const fleetAfter = readJson(path.join(STATE_DIR, 'fleet.json'));
    ok(fleetAfter?.foregroundId === 'char-a' && fleetAfter?.characters?.['char-a']?.enabled === true, '回滚 --apply：fleet.foregroundId 回到甲且启用');
    ok(applied.backups?.some((file) => /current-rollback-/.test(file)) && applied.backups?.some((file) => /fleet-rollback-/.test(file)), '回滚 --apply：写前备份了 current/fleet', JSON.stringify(applied.backups));
    ok(store.readCurrentCharacter()?.id === 'char-a', '回滚后：readCurrentCharacter=甲');
    ok(migration.runOnce().reason === 'consistent', '回滚后：再次迁移判定为一致');
  }
}

try {
  await main();
} catch (error) {
  failures += 1;
  console.error(`❌ test-identity-merge 异常：${String(error?.stack ?? error)}`);
} finally {
  console.log(`将删除临时目录：${tmpRoot}`);
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
}

if (failures) {
  console.error(`\n❌ test-identity-merge 失败 ${failures} 项（共 ${assertions} 条断言）`);
  process.exit(1);
}
console.log(`\n✅ test-identity-merge 通过（${assertions} 条断言）`);
