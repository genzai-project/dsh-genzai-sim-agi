#!/usr/bin/env node
// @domain bili,config-security
// @gate
// @fast
// P77-S8：B站名单闸门集成门禁（隔离临时数据根 + 假 fetch；不发任何真实请求、不写真实 data/config/~/.dsh）。
//   覆盖：配置归一/保存校验（store + /api/config handler）、入站（dm-await、pullFeed、scheduler dmTick/listenTick、
//   短时记忆 recordBiliDmEvents、memory-digest 渲染、likes、danmaku history、动态 check、debrief/video-content 作者）、
//   出站（dm、comment、dynamic、dynamic-image、edit-dynamic、danmaku、share-dynamic、fav、fish-guard 点赞）、
//   旧历史不删、总闸先于名单、黑名单账号正文/昵称不进入 prompt/记忆/唤醒输出。
// 用法：node scripts/test-p77-s8-bili-gates.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p77-s8-'));
const DATA = path.join(TMP, 'data');
const HOME = path.join(TMP, 'home');
const DSH = path.join(HOME, '.dsh');
const BILI_DIR = path.join(DATA, 'bili');
const CHAR_ID = 'test';
const CHAR_DIR = path.join(DATA, 'characters', CHAR_ID);
const CHAR_BILI_DIR = path.join(CHAR_DIR, 'bili');
for (const dir of [DATA, HOME, DSH, BILI_DIR, CHAR_DIR, CHAR_BILI_DIR]) fs.mkdirSync(dir, { recursive: true });

// ── 隔离环境变量：必须在任何动态 import 之前设置（state-paths / paths.js 在模块加载时解析）──
delete process.env.SURFCORE_BILI_CONFIG;
delete process.env.GENZAI_CHARACTER_ID;
delete process.env.BILI_ME_MID;
delete process.env.BILI_OWNER_MID;
process.env.GENZAI_DATA_HOME = DATA;
process.env.USERPROFILE = HOME;
process.env.HOME = HOME;
process.env.DSH_HOME = DSH;
process.env.NODE_ENV = 'test';

const OWNER = '10001';
const ADMIN = '10002';
const WL = '20002';
const STRANGER = '30003';
const BLACK = '40001';
const BLACK_WL = '40002';

const BILI_CONFIG_FILE = process.env.SURFCORE_BILI_CONFIG = path.join(DATA, 'bili.config.json');
const UNIFIED_FILE = path.join(DATA, 'config.json');
const CRED_FILE = path.join(BILI_DIR, 'credentials.json');

fs.writeFileSync(CRED_FILE, JSON.stringify({ sessdata: 'FAKE_SESSDATA', bili_jct: 'FAKE_JCT', buvid3: 'FAKE_BUVID3' }));
fs.writeFileSync(path.join(DATA, 'characters', 'current.json'), JSON.stringify({ id: CHAR_ID, name: '测试' }));
fs.writeFileSync(path.join(CHAR_DIR, 'character.json'), JSON.stringify({ id: CHAR_ID, name: '测试' }));
fs.writeFileSync(CHAR_BILI_DIR + path.sep + '.keep', '');

function writeUnified(adminMid = ADMIN) {
  fs.writeFileSync(UNIFIED_FILE, JSON.stringify({ admin: { qq: '123456', biliMid: adminMid, biliName: '管理员大人', displayName: '管理员大人', gentle: false } }, null, 2));
}
function writeConfig(patch = {}) {
  const base = {
    owner: { mid: OWNER, name: '主人阿语' },
    self: { mid: '90009', name: '小肥鱼' },
    persona: { name: '小语', ownerTitle: '主人', selfClaim: '我' },
    interact: { enabled: true, maxCommentAgeDays: 14 },
    listen: { dm: true, dmScope: 'all', comment: true, allDay: true, scope: 'both', commentIntervalSec: 60, oncePerPerson: false },
    fishGuard: { enabled: false },
    access: { dmWhitelist: [], blacklist: [] },
  };
  const merged = { ...base, ...patch };
  for (const key of ['owner', 'self', 'persona', 'interact', 'listen', 'fishGuard', 'access']) {
    if (patch[key]) merged[key] = { ...base[key], ...patch[key] };
  }
  fs.writeFileSync(BILI_CONFIG_FILE, JSON.stringify(merged, null, 2));
}
writeUnified();
writeConfig({ access: { dmWhitelist: [], blacklist: [BLACK] } });

// ── 假 fetch 预加载（写到临时目录，子进程用 --import 或 NODE_OPTIONS 加载）────────────────
const PRELOAD = [
  "import fs from 'node:fs';",
  "const routes = JSON.parse(fs.readFileSync(process.env.BILI_FAKE_ROUTES, 'utf8'));",
  "const logFile = process.env.BILI_FAKE_LOG;",
  "function log(entry) { try { fs.appendFileSync(logFile, JSON.stringify(entry) + '\\n'); } catch {} }",
  "globalThis.fetch = async (url, options = {}) => {",
  "  const u = String(url); const method = String(options.method || 'GET').toUpperCase();",
  "  let body = ''; try { body = typeof options.body === 'string' ? options.body : (options.body ? '[binary]' : ''); } catch {}",
  "  log({ method, url: u, body: String(body).slice(0, 400) });",
  "  const route = routes.find((r) => (r.method || 'GET').toUpperCase() === method && u.includes(r.url));",
  "  const payload = route ? route.json : { code: -404, message: 'fake: no route for ' + method + ' ' + u };",
  "  const status = route ? (route.status || 200) : 404;",
  "  const text = JSON.stringify(payload);",
  "  return { ok: status < 400, status, headers: new Map([['content-type', 'application/json']]), async json() { return JSON.parse(text); }, async text() { return text; }, async arrayBuffer() { const b = Buffer.from(text); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); } };",
  "};",
].join('\n');
const PRELOAD_FILE = path.join(TMP, 'fake-fetch-preload.mjs');
fs.writeFileSync(PRELOAD_FILE, PRELOAD);
const PRELOAD_URL = pathToFileURL(PRELOAD_FILE).href;

let runSeq = 0;
function runTool(script, args, { routes = [], env = {} } = {}) {
  runSeq += 1;
  const routesFile = path.join(TMP, `routes-${runSeq}.json`);
  const logFile = path.join(TMP, `req-${runSeq}.log`);
  fs.writeFileSync(routesFile, JSON.stringify(routes));
  fs.writeFileSync(logFile, '');
  const res = spawnSync(process.execPath, ['--import', PRELOAD_URL, script, ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 90_000,
    env: { ...process.env, BILI_FAKE_ROUTES: routesFile, BILI_FAKE_LOG: logFile, ...env },
  });
  let requests = [];
  try { requests = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch {}
  return { status: res.status, stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? ''), requests };
}
const CMD = (name) => path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'tools', 'commands', name);
const route = (method, url, json, status = 200) => ({ method, url, json, status });
const posts = (requests) => requests.filter((r) => r.method !== 'GET');
const OUT = (r) => `${r.stdout}\n${r.stderr}`;
const NAV = route('GET', 'https://api.bilibili.com/x/web-interface/nav', { code: 0, data: { isLogin: true, mid: 90009, uname: '小肥鱼', money: 1, mobile_verified: true, wbi_img: { img_url: 'https://i0.hdslb.com/bfs/wbi/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png', sub_url: 'https://i0.hdslb.com/bfs/wbi/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png' } } });
const BILI_NOOP = { code: 0, data: {} };

let passed = 0;
let failures = 0;
async function step(name, fn) {
  try { await fn(); passed += 1; console.log(`  ✓ ${name}`); }
  catch (error) { failures += 1; console.error(`  ✗ ${name}\n    ${String(error?.stack ?? error).split('\n').slice(0, 5).join('\n    ')}`); }
}
function scanTreeFor(needle) {
  const hits = [];
  const walk = (dir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) { walk(full); continue; }
      try { if (fs.readFileSync(full, 'utf8').includes(needle)) hits.push(full); } catch {}
    }
  };
  // 只扫真实持久化位置（临时数据根 + 临时 home/DSH）；不扫测试自己的假路由 JSON/请求日志夹具。
  walk(DATA);
  walk(HOME);
  return hits;
}

async function main() {
  console.log('test-p77-s8-bili-gates（B站名单集成门禁；隔离数据根）');
  const store = await import('../plugins/dsh-genzai-sim-agi/lib/store.js');
  const { adminFromSources, projectAdminSave, normalizeAllowlist } = await import('../src/admin-identity.js');
  const biliAccess = await import('../plugins/dsh-genzai-sim-agi/tools/lib/bili-access.mjs');

  // ───────────────────────── 1. 配置 / 保存校验 ─────────────────────────
  await step('旧 bili.config.json 无 access → 读取补默认空名单（不写用户文件）', () => {
    fs.writeFileSync(BILI_CONFIG_FILE, JSON.stringify({ owner: { mid: OWNER, name: '主人阿语' }, self: { mid: '90009', name: '小肥鱼' }, persona: { name: '小语' } }, null, 2));
    const before = fs.readFileSync(BILI_CONFIG_FILE, 'utf8');
    const r = store.readBiliConfig();
    assert.deepEqual(r.config.access, { dmWhitelist: [], blacklist: [] });
    assert.equal(fs.readFileSync(BILI_CONFIG_FILE, 'utf8'), before, '读取不得改写用户文件');
    assert.deepEqual(store.readDefaults().bili.access, { dmWhitelist: [], blacklist: [] });
    writeConfig({ access: { dmWhitelist: [], blacklist: [BLACK] } });
  });

  await step('normalizeBiliConfig：access 数字 MID 归一/去重保序（保存链路上的归一）', () => {
    const n = store.normalizeBiliConfig({ access: { dmWhitelist: '20002, 20002，bad', blacklist: ['40001', 40002, '40001', 'abc', '0123'] } });
    assert.deepEqual(n.access, { dmWhitelist: ['20002'], blacklist: ['40001', '40002'] });
  });

  await step('saveBiliConfig：黑名单含主人/管理员 → BILI_LIST_ADMIN_BLACKLISTED，文件字节不变、明确 error/hint', () => {
    const before = fs.readFileSync(BILI_CONFIG_FILE, 'utf8');
    for (const badMid of [OWNER, ADMIN]) {
      const r = store.saveBiliConfig({ access: { blacklist: [badMid, BLACK] } });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'BILI_LIST_ADMIN_BLACKLISTED');
      assert.equal(r.error, '不能把管理员/主人加入黑名单');
      assert.ok(typeof r.hint === 'string' && r.hint.length > 8);
      assert.deepEqual(r.conflicts, [badMid]);
      assert.equal(fs.readFileSync(BILI_CONFIG_FILE, 'utf8'), before, '拒绝保存不能写坏配置/不产生备份');
    }
    // 通过改 owner 把自己（新主人）留在黑名单 → 同样拒绝
    const r2 = store.saveBiliConfig({ owner: { mid: BLACK, name: '新主人' }, access: { blacklist: [BLACK] } });
    assert.equal(r2.ok, false);
    assert.equal(r2.code, 'BILI_LIST_ADMIN_BLACKLISTED');
    assert.equal(fs.readFileSync(BILI_CONFIG_FILE, 'utf8'), before);
  });

  await step('saveBiliConfig：合法保存走现有链（归一、去重、warning、备份），读回一致；保留既有字段', () => {
    const r = store.saveBiliConfig({ access: { dmWhitelist: '20002, 20002, bad-entry', blacklist: ['40001', 40002, '40001'] } });
    assert.equal(r.ok, true);
    assert.deepEqual(r.config.access, { dmWhitelist: [WL], blacklist: [BLACK, BLACK_WL] });
    assert.ok(Array.isArray(r.warnings) && r.warnings.some((w) => w.includes('bad-entry')), '非法项要回报 warning，不静默');
    const onDisk = JSON.parse(fs.readFileSync(BILI_CONFIG_FILE, 'utf8'));
    assert.deepEqual(onDisk.access, { dmWhitelist: [WL], blacklist: [BLACK, BLACK_WL] });
    assert.equal(onDisk.owner.mid, OWNER);
    assert.equal(typeof r.backup, 'string');
    assert.equal(fs.existsSync(r.backup), true, '现有链路的自动备份仍在');
    assert.equal(JSON.stringify(r).includes('FAKE_SESSDATA'), false, '返回值不含凭据');
  });

  await step('/api/config handler：把主人/管理员写进黑名单 → 400 code/error/hint 且不落盘；同时改管理员为新黑名单成员也拒绝', async () => {
    const { createConfigHandler } = await import('../plugins/dsh-genzai-sim-agi/lib/routes/config.js');
    const { QQ_CONFIG, BILI_CONFIG, STATE_DIR, QQBOT_ROOT } = await import('../plugins/dsh-genzai-sim-agi/lib/paths.js');
    const handler = createConfigHandler({
      json: (res, status, data) => { res.status = status; res.body = data; },
      readBody: async (req) => req.raw,
      readAll: () => store.readAll(), pathSummary: () => ({}), listBackups: () => [], fileStamp: (f) => { try { return `${fs.statSync(f).mtimeMs}:${fs.statSync(f).size}`; } catch { return 'none'; } },
      isStale: () => false,
      QQ_CONFIG, BILI_CONFIG, STATE_DIR, QQBOT_ROOT,
      readQqConfig: store.readQqConfig, readBiliConfig: store.readBiliConfig, readUnified: store.readUnified,
      adminFromSources, projectAdminSave, normalizeAllowlist,
      saveQqConfig: store.saveQqConfig, saveBiliConfig: store.saveBiliConfig, saveUnified: store.saveUnified,
      readPackCharacters: () => ({ characters: [] }), validateCharacter: () => ({ ok: true }), portOpen: async () => true,
      writeAlignmentBriefs: () => {}, runMemoryCardMaintenance: async () => ({ status: 'ok', changed: false }), syncQqToBili: () => ({}),
      startSyncTimer: () => {}, platformStartState: () => ({ qq: false, bili: false, voice: false, pet: false }),
      bridgeStatus: async () => ({ running: false }), stopAllBridgeSessions: async () => {}, resetBiliSchedulerSession: async () => ({}),
      restartBridge: async () => ({}), currentDshUrl: () => '', getScheduler: () => null, getLegacyMemoryEngine: () => null,
      statusCache: { invalidate() {} },
    });
    const before = fs.readFileSync(BILI_CONFIG_FILE, 'utf8');
    const call = async (body) => { const res = {}; await handler({ method: 'POST', raw: JSON.stringify(body) }, res); return res; };
    // 当前管理员/主人 = 10001：把 10001 写进黑名单 → 400（不落盘）
    writeUnified(OWNER);
    const resOwner = await call({ bili: { access: { dmWhitelist: [WL], blacklist: [OWNER, BLACK] } } });
    assert.equal(resOwner.status, 400);
    assert.equal(resOwner.body.ok, false);
    assert.equal(resOwner.body.code, 'BILI_LIST_ADMIN_BLACKLISTED');
    assert.equal(resOwner.body.error, '不能把管理员/主人加入黑名单');
    assert.ok(resOwner.body.hint.length > 8);
    assert.deepEqual(resOwner.body.conflicts, [OWNER]);
    assert.equal(fs.readFileSync(BILI_CONFIG_FILE, 'utf8'), before, '400 时不得落盘');
    // 管理员为另一个人 10002：把 10002 写进黑名单 → 400
    writeUnified(ADMIN);
    const resAdmin = await call({ bili: { access: { dmWhitelist: [WL], blacklist: [ADMIN, BLACK] } } });
    assert.equal(resAdmin.status, 400);
    assert.equal(resAdmin.body.code, 'BILI_LIST_ADMIN_BLACKLISTED');
    assert.deepEqual(resAdmin.body.conflicts, [ADMIN]);
    assert.equal(fs.readFileSync(BILI_CONFIG_FILE, 'utf8'), before, '400 时不得落盘');
    // 保存管理员卡片：把当前黑名单里的账号改设成管理员 → 也必须拒绝（不能让新管理员留在黑名单）
    assert.equal(JSON.parse(before).access.blacklist.includes(BLACK), true);
    writeUnified(OWNER);
    const res2 = await call({ unified: { admin: { biliMid: BLACK, biliName: '新管理员', displayName: '新管理员', gentle: false } }, bili: { access: { dmWhitelist: [WL], blacklist: [BLACK] } } });
    assert.equal(res2.status, 400);
    assert.equal(res2.body.code, 'BILI_LIST_ADMIN_BLACKLISTED');
    assert.deepEqual(res2.body.conflicts, [BLACK]);
    assert.equal(fs.readFileSync(BILI_CONFIG_FILE, 'utf8'), before);
    // 合法保存 → 200，保存并归一
    writeUnified(ADMIN);
    const res3 = await call({ bili: { access: { dmWhitelist: '20002, 20004, 20002', blacklist: ['40001', 'oops'] } } });
    assert.equal(res3.status, 200);
    assert.equal(res3.body.ok, true);
    assert.deepEqual(res3.body.bili.access, { dmWhitelist: [WL, '20004'], blacklist: [BLACK] });
    assert.ok(res3.body.warnings.some((w) => w.includes('oops')));
    // 复原后续测试用的配置
    writeUnified(ADMIN);
    writeConfig({ owner: { mid: OWNER, name: '主人阿语' }, access: { dmWhitelist: [WL], blacklist: [BLACK] } });
  });

  await step('工具层适配 bili-access：读同一份 data/bili.config.json + 合体层 admin.biliMid（不另起存储）', () => {
    writeUnified(ADMIN);
    writeConfig({ access: { dmWhitelist: [WL], blacklist: [BLACK, ADMIN] } });
    assert.equal(biliAccess.guardBiliTarget(OWNER, 'dm').ok, true);
    assert.equal(biliAccess.guardBiliTarget(ADMIN, 'dm').ok, true, '管理员运行时豁免黑名单');
    assert.equal(biliAccess.guardBiliTarget(WL, 'dm').ok, true);
    assert.equal(biliAccess.guardBiliTarget(STRANGER, 'dm').code, 'BILI_DM_NOT_ALLOWED');
    assert.equal(biliAccess.guardBiliTarget(BLACK, 'like').code, 'BILI_BLACKLISTED_TARGET');
    assert.equal(biliAccess.guardBiliTarget('abc', 'like').code, 'BILI_TARGET_UNKNOWN');
    writeConfig({ access: { dmWhitelist: [WL, BLACK_WL], blacklist: [BLACK, BLACK_WL] } });
    assert.equal(biliAccess.guardBiliTarget(BLACK_WL, 'dm').code, 'BILI_BLACKLISTED_TARGET', '黑名单优先于白名单');
  });

  // ───────────────────────── 2. 入站：msgfeed / 记忆 ─────────────────────────
  await step('真实 msgfeed.pullFeed / resolveLatestReply：黑名单作者的回复/@/楼中楼在返回前被剔除（不靠上层）', async () => {
    const msgfeed = await import('../plugins/dsh-genzai-sim-agi/tools/lib/msgfeed.mjs');
    writeConfig({ access: { dmWhitelist: [WL], blacklist: [BLACK] } });
    const now = Math.floor(Date.now() / 1000);
    const mkItem = (id, mid, who, source) => ({ id, reply_time: now, user: { mid, nickname: who }, item: { uri: `https://t.bilibili.com/123456789012345678#reply${id}`, title: 't', source_content: source, target_reply_content: '', business_id: 1, subject_id: 42, root_id: 0, source_id: 1000 + id, target_id: 0 } });
    const origFetch = globalThis.fetch;
    const seen = [];
    globalThis.fetch = async (url, options = {}) => {
      const u = String(url);
      seen.push(u);
      if (u.includes('/x/msgfeed/reply')) return { json: async () => ({ code: 0, data: { last_view_at: 5, cursor: '', items: [mkItem(1, BLACK, '黑名单鱼', '黑名单回复正文'), mkItem(2, STRANGER, '正常路人', '正常回复正文'), mkItem(3, WL, '白名单朋友', '白名单回复正文')] } }) };
      if (u.includes('/x/msgfeed/at')) return { json: async () => ({ code: 0, data: { last_view_at: 5, cursor: '', items: [mkItem(4, BLACK, '黑名单鱼', '黑名单@正文'), mkItem(5, OWNER, '主人阿语', '主人@正文')] } }) };
      if (u.includes('/x/v2/reply/reply')) return { json: async () => ({ code: 0, data: { replies: [{ rpid: 7001, mid: BLACK, content: { message: '黑名单楼中楼' }, ctime: now }, { rpid: 7002, mid: STRANGER, content: { message: '正常楼中楼' }, ctime: now }] } }) };
      throw new Error(`unexpected fetch ${u}`);
    };
    try {
      const reply = await msgfeed.pullFeed('reply', { headers: {} });
      assert.deepEqual(reply.items.map((x) => x.id), ['2', '3']);
      assert.equal(JSON.stringify(reply).includes('黑名单'), false);
      assert.equal(JSON.stringify(reply).includes('黑名单回复正文'), false);
      const at = await msgfeed.pullFeed('at', { headers: {} });
      assert.deepEqual(at.items.map((x) => x.id), ['5']);
      assert.equal(JSON.stringify(at).includes('黑名单@正文'), false);
      // 楼中楼：只返回目标 mid 且该楼里黑名单作者的评论被过滤
      const hit = await msgfeed.resolveLatestReply({ business: 1, oid: 42, root: 500, mid: STRANGER, rpid: '7002', headers: {} });
      assert.equal(hit.rpid, '7002');
      assert.equal(hit.text, '正常楼中楼');
      const countBefore = seen.length;
      const blocked = await msgfeed.resolveLatestReply({ business: 1, oid: 42, root: 500, mid: BLACK, rpid: '7001', headers: {} });
      assert.equal(blocked, null);
      assert.equal(seen.length, countBefore, '黑名单 mid 直接返回 null，不再发请求');
    } finally { globalThis.fetch = origFetch; }
  });

  await step('comment-digest（子进程，假 fetch）：回复/@ 收件箱里的黑名单昵称与正文不输出；正常条目在', () => {
    writeConfig({ access: { dmWhitelist: [WL], blacklist: [BLACK] } });
    const now = Math.floor(Date.now() / 1000);
    const mkItem = (id, mid, who, source) => ({ id, reply_time: now, user: { mid, nickname: who }, item: { uri: `https://t.bilibili.com/123456789012345678#reply${id}`, title: 't', source_content: source, target_reply_content: '', business_id: 1, subject_id: 42, root_id: 0, source_id: 1000 + id, target_id: 0 } });
    const r = runTool(CMD('comment-digest.mjs'), ['--hours', '24', '--raw'], { routes: [
      route('GET', '/x/msgfeed/reply', { code: 0, data: { last_view_at: 0, cursor: '', items: [mkItem(1, BLACK, '黑名单鱼', '黑名单回复正文秘密'), mkItem(2, STRANGER, '正常路人', '正常回复正文')] } }),
      route('GET', '/x/msgfeed/at', { code: 0, data: { last_view_at: 0, cursor: '', items: [mkItem(3, BLACK, '黑名单鱼', '黑名单@正文秘密'), mkItem(4, WL, '白名单朋友', '白名单@正文')] } }),
    ] });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.includes('黑名单鱼'), false, '黑名单昵称不进输出');
    assert.equal(r.stdout.includes('黑名单回复正文秘密'), false);
    assert.equal(r.stdout.includes('黑名单@正文秘密'), false);
    assert.equal(r.stdout.includes('正常路人'), true);
    assert.equal(r.stdout.includes('白名单朋友'), true);
    assert.equal(r.stdout.includes('共 2 条'), true, '被滤掉的不计入条数');
  });

  await step('recordBiliDmEvents 函数内守卫：黑名单/白名单外/非数字 MID 不落盘；旧记忆文件不被改写', async () => {
    writeConfig({ access: { dmWhitelist: [WL], blacklist: [BLACK] } });
    const { recordBiliDmEvents } = await import('../src/bili-dm-memory.js');
    const dir = path.join(DATA, 'dm-memory-unit');
    fs.mkdirSync(dir, { recursive: true });
    const r = recordBiliDmEvents(dir, [
      { mid: OWNER, name: '主人阿语', text: '主人短时正文', ts: Math.floor(Date.now() / 1000) - 10 },
      { mid: WL, name: '白名单朋友', text: '白名单短时正文', ts: Math.floor(Date.now() / 1000) - 9 },
      { mid: STRANGER, name: '陌生人', text: '陌生人短时正文', ts: Math.floor(Date.now() / 1000) - 8 },
      { mid: BLACK, name: '黑名单鱼', text: '黑名单短时正文', ts: Math.floor(Date.now() / 1000) - 7 },
      { mid: 'not-numeric', name: '非数字', text: '非数字短时正文', ts: Math.floor(Date.now() / 1000) - 6 },
    ], { ownerMid: OWNER, access: { dmWhitelist: [WL], blacklist: [BLACK] }, adminMids: [] });
    assert.equal(r.ok, true);
    assert.equal(r.recorded, 2);
    assert.equal(r.blocked, 3);
    assert.equal(scanTreeFor('黑名单短时正文').length, 0);
    assert.equal(scanTreeFor('陌生人短时正文').length, 0);
    assert.equal(scanTreeFor('非数字短时正文').length, 0);
    assert.ok(scanTreeFor('主人短时正文').length >= 1);
    // 函数不传 access → 自己读当前数据根配置（黑名单/白名单同一份）
    const r2 = recordBiliDmEvents(dir, [
      { mid: BLACK, name: '黑名单鱼', text: '绕过尝试黑名单正文ZZZ', ts: Math.floor(Date.now() / 1000) - 5 },
      { mid: WL, name: '白名单朋友', text: '白名单第二条', ts: Math.floor(Date.now() / 1000) - 4 },
    ], { ownerMid: OWNER });
    assert.equal(r2.recorded, 1);
    assert.equal(scanTreeFor('绕过尝试黑名单正文ZZZ').length, 0);
    // 空白名单（只改内存对象）：连白名单成员也进不去
    const r3 = recordBiliDmEvents(dir, [{ mid: WL, name: '白名单朋友', text: '空白名单时不该进', ts: Date.now() - 1 }], { ownerMid: OWNER, access: { dmWhitelist: [], blacklist: [] } });
    assert.equal(r3.recorded, 0);
    assert.equal(scanTreeFor('空白名单时不该进').length, 0);
  });

  await step('记忆渲染前再过滤：黑名单加入前的旧 bili-dm 短时记录（带 speakerId）不进 checklist/recent 渲染，旧文件仍在', async () => {
    writeConfig({ access: { dmWhitelist: [WL], blacklist: [BLACK] } });
    const { appendShortMemory } = await import('../src/memory-write-service.js');
    const { readShortTerm } = await import('../src/memory-v2.js');
    const { renderMemoryChecklist, renderRecentMemorySections } = await import('../src/memory-digest.js');
    const dir = path.join(TMP, 'memory-render');
    fs.mkdirSync(dir, { recursive: true });
    const now = Date.now();
    appendShortMemory(dir, { key: 'bili-dm', kind: 'bili', source: 'inbound', speaker: '黑名单老友', speakerId: BLACK, isOwner: false, isSelf: false, text: '旧历史黑名单正文XYZ', at: new Date(now - 60000).toISOString() }, { source: 'bili', idempotencyKey: 'old-black-1', now });
    appendShortMemory(dir, { key: 'bili-dm', kind: 'bili', source: 'inbound', speaker: '正常老友', speakerId: STRANGER, isOwner: false, isSelf: false, text: '旧历史正常正文ABC', at: new Date(now - 30000).toISOString() }, { source: 'bili', idempotencyKey: 'old-normal-1', now });
    const budgets = { short: 6000, long: 2500, longCatalog: 2000, longRecall: 1000, critical: 2000, total: 12000 };
    const checklist = renderMemoryChecklist(dir, { mode: 'bili', key: 'bili', platform: 'bili', now, budgets });
    const recent = renderRecentMemorySections(dir, { mode: 'bili', key: 'bili', platform: 'bili', now });
    assert.equal(checklist.includes('黑名单老友'), false, 'checklist 不含黑名单昵称');
    assert.equal(checklist.includes('旧历史黑名单正文XYZ'), false, 'checklist 不含黑名单正文');
    assert.equal(recent.text.includes('黑名单老友'), false, 'recent 不含黑名单昵称');
    assert.equal(recent.text.includes('旧历史黑名单正文XYZ'), false, 'recent 不含黑名单正文');
    // 旧记录磁盘上还在（不删历史）；只是渲染前过滤
    const records = readShortTerm(dir, { key: 'bili-dm', hours: 24 * 365, maxEvents: 100, now });
    assert.equal(records.length, 2, '旧短时记录文件不删');
    assert.ok(records.some((x) => x.speakerId === BLACK && x.text === '旧历史黑名单正文XYZ'));
    // 正常账号的记录仍可渲染（旧历史正常正文/昵称出现；不因名单把所有人都滤掉）
    assert.ok(checklist.includes('正常老友') || recent.text.includes('正常老友') || `${checklist}${recent.text}`.includes('旧历史正常正文ABC'));
  });

  // ───────────────────────── 3. 入站工具（子进程）─────────────────────────
  const pngFile = path.join(TMP, 'tiny.png');
  fs.writeFileSync(pngFile, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));

  await step('likes（子进程）：黑名单点赞者的通知整条不展示/不进 JSON；正常点赞者仍在', () => {
    writeConfig({ access: { dmWhitelist: [WL], blacklist: [BLACK] } });
    const now = Math.floor(Date.now() / 1000);
    const r = runTool(CMD('likes.mjs'), ['--hours', '24', '--json'], { routes: [route('GET', 'https://api.bilibili.com/x/msgfeed/like', { code: 0, data: { latest: { items: [{ id: 1, users: [{ mid: 40001, nickname: '黑名单赞友' }], like_time: now, counts: 1, item: { title: '黑名单视频标题' } }] }, total: { items: [{ id: 2, users: [{ mid: 30003, nickname: '正常赞友' }], like_time: now, counts: 1, item: { title: '正常视频标题' } }] } } })] });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.includes('黑名单赞友'), false);
    assert.equal(r.stdout.includes('黑名单视频标题'), false);
    assert.equal(r.stdout.includes('正常赞友'), true);
    const j = JSON.parse(r.stdout);
    assert.equal(j.total, 1);
    assert.equal(j.items[0].id, 2);
    // 文本模式同样不出现
    const r2 = runTool(CMD('likes.mjs'), ['--hours', '24'], { routes: [route('GET', 'https://api.bilibili.com/x/msgfeed/like', { code: 0, data: { items: [{ id: 1, users: [{ mid: 40001, nickname: '黑名单赞友' }], like_time: now, counts: 1, item: { title: '黑名单视频标题' } }, { id: 2, users: [{ mid: 30003, nickname: '正常赞友' }], like_time: now, counts: 1, item: { title: '正常视频标题' } }] } })] });
    assert.equal(r2.status, 0, r2.stderr);
    assert.equal(r2.stdout.includes('黑名单赞友'), false);
    assert.equal(r2.stdout.includes('黑名单视频标题'), false);
    assert.equal(r2.stdout.includes('正常赞友'), true);
  });

  await step('danmaku history（子进程）：按 gethistory 行里的 uid 过滤黑名单弹幕（昵称/正文/uid 都不输出）', () => {
    writeConfig({ access: { dmWhitelist: [WL], blacklist: [BLACK] } });
    const r = runTool(CMD('danmaku.mjs'), ['history', '--room', '12345'], { routes: [
      route('GET', 'Room/get_info', { code: 0, data: { room_id: 12345, short_id: 0, uid: 999, title: '测试房间', live_status: 1 } }),
      route('GET', 'dM/gethistory', { code: 0, data: { room: [{ timeline: '2026-12-20 10:00:00', uid: 40001, nickname: '黑名单弹幕君', text: '黑名单弹幕正文' }, { timeline: '2026-12-20 10:00:01', uid: 30003, nickname: '正常弹幕君', text: '正常弹幕正文' }] } }),
    ] });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.includes('黑名单弹幕君'), false);
    assert.equal(r.stdout.includes('黑名单弹幕正文'), false);
    assert.equal(r.stdout.includes('40001'), false);
    assert.equal(r.stdout.includes('正常弹幕正文'), true);
    assert.equal(r.stdout.includes('名单过滤后 1 条'), true);
    assert.deepEqual(posts(r.requests), []);
  });

  await step('dynamic check（子进程）：动态作者在黑名单 → 不展示标题/正文；正常作者仍展示', () => {
    writeConfig({ access: { dmWhitelist: [WL], blacklist: [BLACK] } });
    const detail = (authorMid, authorName, text) => ({ code: 0, data: { item: { id_str: '123456789', modules: { module_author: { mid: authorMid, name: authorName, pub_time: '2026-12-20' }, module_dynamic: { desc: { text } } } } } });
    const r = runTool(CMD('dynamic.mjs'), ['check', '--id', '123456789'], { routes: [NAV, route('GET', 'polymer/web-dynamic/v1/detail', detail(40001, '黑名单作者', '黑名单动态正文秘密'))] });
    assert.equal(r.status, 3, r.stdout + r.stderr);
    assert.equal(OUT(r).includes('BILI_BLACKLISTED_TARGET'), true);
    assert.equal(OUT(r).includes('黑名单动态正文秘密'), false);
    assert.equal(OUT(r).includes('黑名单作者'), false);
    const r2 = runTool(CMD('dynamic.mjs'), ['check', '--id', '123456789'], { routes: [NAV, route('GET', 'polymer/web-dynamic/v1/detail', detail(30003, '正常作者', '正常动态正文'))] });
    assert.equal(r2.status, 0, r2.stderr);
    assert.equal(r2.stdout.includes('正常动态正文'), true);
  });

  await step('debrief / subtitles（子进程）：黑名单 UP 主的视频 → 不读取不输出（标题/简介/UP 名都不出现）', () => {
    writeConfig({ access: { dmWhitelist: [WL], blacklist: [BLACK] } });
    const view = (ownerMid, ownerName, title) => ({ code: 0, data: { aid: 100, cid: 200, duration: 60, title, desc: '黑名单简介秘密', tname: '测试', pubdate: 1700000000, owner: { mid: ownerMid, name: ownerName }, stat: { view: 1, like: 1, favorite: 1, coin: 1, danmaku: 1, reply: 1 }, pages: [{ cid: 200 }] } });
    const r = runTool(CMD('debrief.mjs'), ['BV1xx411c7mD', '--no-frames'], { routes: [route('GET', '/x/web-interface/view?bvid=', view(40001, '黑名单UP主', '黑名单视频标题'))] });
    assert.equal(r.status, 3, r.stdout + r.stderr);
    assert.equal(OUT(r).includes('BILI_BLACKLISTED_TARGET'), true);
    assert.equal(OUT(r).includes('黑名单UP主'), false);
    assert.equal(OUT(r).includes('黑名单视频标题'), false);
    assert.equal(OUT(r).includes('黑名单简介秘密'), false);
    const r2 = runTool(CMD('video-content.mjs'), ['BV1xx411c7mD'], { routes: [NAV, route('GET', '/x/web-interface/view?bvid=', view(40001, '黑名单UP主', '黑名单视频标题'))] });
    assert.equal(r2.status, 3, r2.stdout + r2.stderr);
    assert.equal(OUT(r2).includes('BILI_BLACKLISTED_TARGET'), true);
    assert.equal(OUT(r2).includes('黑名单UP主'), false);
    assert.equal(OUT(r2).includes('黑名单视频标题'), false);
    const r3 = runTool(CMD('subtitles.mjs'), ['BV1xx411c7mD'], { routes: [NAV, route('GET', '/x/web-interface/view?bvid=', view(40001, '黑名单UP主', '黑名单视频标题'))] });
    assert.equal(r3.status, 3, r3.stdout + r3.stderr);
    assert.equal(OUT(r3).includes('BILI_BLACKLISTED_TARGET'), true);
    assert.equal(OUT(r3).includes('黑名单视频标题'), false);
    assert.deepEqual(posts(r.requests).concat(posts(r2.requests), posts(r3.requests)), []);
  });

  await step('debrief 热评：黑名单作者的评论不输出（昵称/正文/点赞数不进文案）；正常热评保留', () => {
    writeConfig({ access: { dmWhitelist: [WL], blacklist: [BLACK] } });
    const view = { code: 0, data: { aid: 100, cid: 200, duration: 60, title: '正常视频标题', desc: '正常简介', tname: '测试', pubdate: 1700000000, owner: { mid: 30003, name: '正常UP' }, stat: { view: 1, like: 1, favorite: 1, coin: 1, danmaku: 0, reply: 2 }, pages: [{ cid: 200 }] } };
    const r = runTool(CMD('debrief.mjs'), ['BV1xx411c7mD', '--no-frames', '--no-strip'], { routes: [
      route('GET', '/x/web-interface/view?bvid=', view),
      route('GET', '/x/v2/reply?type=1', { code: 0, data: { replies: [{ rpid: 1, mid: 40001, like: 999, rcount: 0, member: { uname: '黑名单热评君', mid: 40001 }, content: { message: '黑名单热评正文秘密' }, ctime: 1700000000 }, { rpid: 2, mid: 30003, like: 12, rcount: 0, member: { uname: '正常热评君', mid: 30003 }, content: { message: '正常热评正文' }, ctime: 1700000000 }] } }),
      route('GET', 'comment.bilibili.com', { code: 0 }),
      route('GET', '/x/web-interface/nav', { code: 0, data: { wbi_img: { img_url: 'https://i0.hdslb.com/bfs/wbi/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png', sub_url: 'https://i0.hdslb.com/bfs/wbi/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png' } } }),
    ] });
    // 走不到抽帧/封面之外的真实请求都由假路由兜底；只断言热评输出
    assert.equal(r.stdout.includes('黑名单热评君'), false, r.stdout.slice(0, 500));
    assert.equal(r.stdout.includes('黑名单热评正文秘密'), false);
    assert.equal(r.stdout.includes('正常热评君'), true);
    assert.equal(r.stdout.includes('正常热评正文'), true);
  });

  // ───────────────────────── 4. 出站：私信 ─────────────────────────
  await step('dm.mjs：黑名单 --to → BILI_BLACKLISTED_TARGET（--dry/--go 都先拒，零请求）；非白名单陌生人 → BILI_DM_NOT_ALLOWED，零请求', () => {
    writeConfig({ access: { dmWhitelist: [], blacklist: [BLACK] } });
    for (const args of [['--to', BLACK, '--msg', '你好', '--dry'], ['--to', BLACK, '--msg', '你好', '--go'], ['--to', STRANGER, '--msg', '你好', '--dry'], ['--to', STRANGER, '--msg', '你好', '--go'], ['--to', 'abc', '--msg', '你好', '--dry']]) {
      const r = runTool(CMD('dm.mjs'), args, { routes: [] });
      assert.equal(r.status, 3, `${args.join(' ')} → ${r.status} ${OUT(r).slice(0, 200)}`);
      assert.equal(r.requests.length, 0, `${args.join(' ')} 不得发任何请求`);
      const expectCode = args[1] === 'abc' ? 'BILI_TARGET_UNKNOWN' : args[1] === BLACK ? 'BILI_BLACKLISTED_TARGET' : 'BILI_DM_NOT_ALLOWED';
      assert.ok(OUT(r).includes(expectCode), `${args.join(' ')} 缺少 ${expectCode}: ${OUT(r)}`);
      assert.ok(OUT(r).includes('建议：'));
    }
  });

  await step('dm.mjs：空白名单默认只回主人；管理员运行时豁免黑名单；填白名单后白名单成员可回；总闸 interact=false 先拦', () => {
    // 空白名单：陌生人拒；主人 --dry 放行到网络；管理员（被手改进黑名单）仍可走
    writeConfig({ access: { dmWhitelist: [], blacklist: [BLACK, ADMIN] } });
    const sessions = (talker, sender, text, ts) => ({ code: 0, data: { session_list: [{ talker_id: talker, account_info: { name: '对方' }, last_msg: { sender_uid: sender, timestamp: ts, content: JSON.stringify({ content: text }) } }] } });
    const now = Math.floor(Date.now() / 1000);
    // 默认主人（--msg 不带 --to）
    const ownerDry = runTool(CMD('dm.mjs'), ['--msg', '主人好', '--dry'], { routes: [NAV, route('GET', 'api.bilibili.com/x/relation', { code: 0, data: { attribute: 6 } })] });
    assert.equal(ownerDry.status, 0, ownerDry.stderr + ownerDry.stdout);
    assert.ok(requests_of(ownerDry).some((r) => r.url.includes('/x/relation')), '过闸后照旧查互关');
    // 管理员（被手改进黑名单）— 陌生人通道 --dry 过闸到 get_sessions
    const adminDry = runTool(CMD('dm.mjs'), ['--to', ADMIN, '--msg', '管理员好', '--dry'], { routes: [NAV, route('GET', 'get_sessions', sessions(ADMIN, ADMIN, '在吗', now - 10))] });
    assert.equal(adminDry.status, 0, adminDry.stderr + adminDry.stdout);
    assert.ok(requests_of(adminDry).some((r) => r.url.includes('get_sessions') && r.url.includes('dm-await') === false));
    // 白名单成员：填白名单后放行；空白名单下同一人拒绝
    writeConfig({ access: { dmWhitelist: [WL], blacklist: [BLACK] } });
    const wlDry = runTool(CMD('dm.mjs'), ['--to', WL, '--msg', '白名单朋友好', '--dry'], { routes: [NAV, route('GET', 'get_sessions', sessions(WL, WL, '在吗', now - 10))] });
    assert.equal(wlDry.status, 0, wlDry.stderr + wlDry.stdout);
    writeConfig({ access: { dmWhitelist: [], blacklist: [BLACK] } });
    const wlDenied = runTool(CMD('dm.mjs'), ['--to', WL, '--msg', '白名单朋友好', '--dry'], { routes: [] });
    assert.equal(wlDenied.status, 3);
    assert.ok(OUT(wlDenied).includes('BILI_DM_NOT_ALLOWED'));
    assert.equal(wlDenied.requests.length, 0);
    // 总闸优先：interact=false + 黑名单目标 → 先报沉默逛，零请求
    writeConfig({ interact: { enabled: false }, access: { dmWhitelist: [], blacklist: [BLACK] } });
    const gated = runTool(CMD('dm.mjs'), ['--to', BLACK, '--msg', '你好', '--go'], { routes: [] });
    assert.equal(gated.status, 3);
    assert.ok(OUT(gated).includes('BILI_INTERACT_DISABLED') || OUT(gated).includes('沉默逛'), OUT(gated));
    assert.equal(gated.requests.length, 0);
    writeConfig({ access: { dmWhitelist: [], blacklist: [BLACK] } });
  });

  function requests_of(run) { return run.requests; }

  // ───────────────────────── 5. 出站：评论 / 动态 / 弹幕 ─────────────────────────
  const BV = 'BV1xx411c7mD';
  const threadReply = (mid, name, rpid = 500) => ({ code: 0, data: { replies: [{ rpid, mid, member: { uname: name, mid }, content: { message: '原评论' }, ctime: Math.floor(Date.now() / 1000) }] } });

  await step('comment.mjs：楼中楼目标作者黑名单 → 拒绝，只发生过读楼 GET、没有任何 POST；未知作者 → fail-closed', () => {
    writeConfig({ access: { dmWhitelist: [], blacklist: [BLACK] } });
    const r = runTool(CMD('comment.mjs'), ['--oid', '123', '--bvid', BV, '--root', '500', '--parent', '500', '--message', '你好', '--dry'], { routes: [route('GET', '/x/v2/reply/reply', threadReply(40001, '黑名单鱼', 500)), NAV, route('GET', '/x/v2/reply/add', BILI_NOOP)] });
    assert.equal(r.status, 3, r.stdout + r.stderr);
    assert.ok(OUT(r).includes('BILI_BLACKLISTED_TARGET'), OUT(r));
    assert.deepEqual(posts(r.requests), [], '拒绝时不得发任何写请求');
    assert.equal(r.requests.some((q) => q.url.includes('reply/add')), false);
    assert.equal(r.requests.some((q) => q.url.includes('web-interface/nav')), false, '在读楼之后、登录态请求之前就拒绝');
    const unknown = runTool(CMD('comment.mjs'), ['--oid', '123', '--bvid', BV, '--root', '500', '--parent', '500', '--message', '你好', '--dry'], { routes: [route('GET', '/x/v2/reply/reply', { code: 0, data: { replies: [] } }), NAV, route('GET', '/x/v2/reply/add', BILI_NOOP)] });
    assert.equal(unknown.status, 3, unknown.stdout + unknown.stderr);
    assert.ok(OUT(unknown).includes('BILI_TARGET_UNKNOWN'), OUT(unknown));
    assert.equal(unknown.requests.some((q) => q.url.includes('reply/add')), false);
    assert.equal(unknown.requests.some((q) => q.url.includes('web-interface/nav')), false);
  });

  await step('comment.mjs：正文 @ 无法解析 → BILI_MENTION_UNRESOLVED（顶层零请求；楼中楼在目标作者校验后、登录请求前拒绝）', () => {
    writeConfig({ access: { dmWhitelist: [], blacklist: [BLACK] } });
    const top = runTool(CMD('comment.mjs'), ['--oid', '123', '--bvid', BV, '--message', '@陌生人 你好', '--dry'], { routes: [NAV, route('GET', '/x/v2/reply/add', BILI_NOOP)] });
    assert.equal(top.status, 3, top.stdout + top.stderr);
    assert.ok(OUT(top).includes('BILI_MENTION_UNRESOLVED'), OUT(top));
    assert.equal(top.requests.length, 0, '顶层评论的不可解析 @ 在任何请求之前拒绝');
    assert.ok(OUT(top).includes('建议：'));
    const reply = runTool(CMD('comment.mjs'), ['--oid', '123', '--bvid', BV, '--root', '500', '--parent', '500', '--message', '@陌生人 你好', '--dry'], { routes: [route('GET', '/x/v2/reply/reply', threadReply(30003, '正常路人', 500)), NAV, route('GET', '/x/v2/reply/add', BILI_NOOP)] });
    assert.equal(reply.status, 3, reply.stdout + reply.stderr);
    assert.ok(OUT(reply).includes('BILI_MENTION_UNRESOLVED'), OUT(reply));
    assert.equal(reply.requests.some((q) => q.url.includes('reply/add')), false);
    assert.equal(reply.requests.some((q) => q.url.includes('web-interface/nav')), false);
  });

  await step('comment.mjs 正向：@ 管理员登记昵称放行；@ 已解析的被回复作者昵称放行（走 dry 到登录态/预览，不发 POST）', () => {
    writeConfig({ access: { dmWhitelist: [], blacklist: [BLACK] } });
    const top = runTool(CMD('comment.mjs'), ['--oid', '123', '--bvid', BV, '--message', '@管理员大人 你好', '--dry'], { routes: [NAV, route('GET', '/x/v2/reply/add', BILI_NOOP), route('GET', 'api.bilibili.com/x/web-interface/nav', NAV.json)] });
    assert.equal(top.status, 0, top.stderr + top.stdout);
    assert.equal(top.requests.some((q) => q.url.includes('reply/add')), false, 'dry 不得 POST reply/add');
    const reply = runTool(CMD('comment.mjs'), ['--oid', '123', '--bvid', BV, '--root', '500', '--parent', '500', '--message', '@正常路人 你好', '--dry'], { routes: [route('GET', '/x/v2/reply/reply', threadReply(30003, '正常路人', 500)), NAV, route('GET', '/x/v2/reply/add', BILI_NOOP)] });
    assert.equal(reply.status, 0, reply.stderr + reply.stdout);
    assert.equal(reply.requests.some((q) => q.url.includes('reply/add')), false);
  });

  await step('comment.mjs：总闸 interact=false 先拦（黑名单目标 + 不可解析 @ 也先报沉默逛，零请求）', () => {
    writeConfig({ interact: { enabled: false }, access: { dmWhitelist: [], blacklist: [BLACK] } });
    const r = runTool(CMD('comment.mjs'), ['--oid', '123', '--bvid', BV, '--root', '500', '--parent', '500', '--message', '@陌生人 你好', '--go'], { routes: [route('GET', '/x/v2/reply/reply', threadReply(40001, '黑名单鱼', 500))] });
    assert.equal(r.status, 3);
    assert.ok(OUT(r).includes('BILI_INTERACT_DISABLED') || OUT(r).includes('沉默逛'), OUT(r));
    assert.equal(r.requests.length, 0, '总闸最先，读楼/任何请求都不发');
    writeConfig({ access: { dmWhitelist: [], blacklist: [BLACK] } });
  });

  await step('dynamic.mjs post：正文 @ 不可解析 → BILI_MENTION_UNRESOLVED 零请求；@管理员放行到 dry 预览（无 POST）；total gate 先拦', () => {
    writeConfig({ access: { dmWhitelist: [], blacklist: [BLACK] } });
    const bad = runTool(CMD('dynamic.mjs'), ['post', '--text', '@陌生人 今天好', '--dry'], { routes: [NAV] });
    assert.equal(bad.status, 3, bad.stdout + bad.stderr);
    assert.ok(OUT(bad).includes('BILI_MENTION_UNRESOLVED'));
    assert.equal(bad.requests.length, 0);
    const ok = runTool(CMD('dynamic.mjs'), ['post', '--text', '@管理员大人 今天好', '--dry'], { routes: [NAV, route('GET', 'create/dyn', BILI_NOOP)] });
    assert.equal(ok.status, 0, ok.stderr + ok.stdout);
    assert.equal(ok.requests.some((q) => q.url.includes('create/dyn')), false);
    assert.ok(ok.requests.some((q) => q.url.includes('web-interface/nav')));
    writeConfig({ interact: { enabled: false }, access: { dmWhitelist: [], blacklist: [BLACK] } });
    const gated = runTool(CMD('dynamic.mjs'), ['post', '--text', '@陌生人 今天好', '--go'], { routes: [NAV] });
    assert.equal(gated.status, 3);
    assert.ok(OUT(gated).includes('BILI_INTERACT_DISABLED') || OUT(gated).includes('沉默逛'));
    assert.equal(gated.requests.length, 0);
    writeConfig({ access: { dmWhitelist: [], blacklist: [BLACK] } });
  });

  await step('dynamic-image.mjs：--at 黑名单 / 非法 MID / 正文不可解析 @ → 零请求拒绝；--at 正常 + @其昵称 放行到 dry（只有 nav GET）', () => {
    writeConfig({ access: { dmWhitelist: [], blacklist: [BLACK] } });
    const black = runTool(CMD('dynamic-image.mjs'), ['--image', pngFile, '--text', 'hi', '--at', BLACK, '--at-name', '黑名单鱼', '--dry'], { routes: [NAV] });
    assert.equal(black.status, 3, black.stdout + black.stderr);
    assert.ok(OUT(black).includes('BILI_BLACKLISTED_TARGET'));
    assert.equal(black.requests.length, 0);
    const invalid = runTool(CMD('dynamic-image.mjs'), ['--image', pngFile, '--text', 'hi', '--at', 'abc', '--dry'], { routes: [NAV] });
    assert.equal(invalid.status, 3);
    assert.ok(OUT(invalid).includes('BILI_TARGET_UNKNOWN'));
    assert.equal(invalid.requests.length, 0);
    const mention = runTool(CMD('dynamic-image.mjs'), ['--image', pngFile, '--text', '@陌生人 hi', '--dry'], { routes: [NAV] });
    assert.equal(mention.status, 3);
    assert.ok(OUT(mention).includes('BILI_MENTION_UNRESOLVED'));
    assert.equal(mention.requests.length, 0);
    const ok = runTool(CMD('dynamic-image.mjs'), ['--image', pngFile, '--text', '@小鱼 你好', '--at', '30003', '--at-name', '小鱼', '--dry'], { routes: [NAV, route('POST', 'upload_bfs', { code: 0, data: {} }), route('POST', 'create/dyn', { code: 0, data: { dyn_id_str: '1' } })] });
    assert.equal(ok.status, 0, ok.stderr + ok.stdout);
    assert.deepEqual(posts(ok.requests), [], 'dry 不得上传/发布');
    // 总闸
    writeConfig({ interact: { enabled: false }, access: { dmWhitelist: [], blacklist: [BLACK] } });
    const gated = runTool(CMD('dynamic-image.mjs'), ['--image', pngFile, '--text', '@陌生人 hi', '--at', BLACK, '--go'], { routes: [NAV] });
    assert.equal(gated.status, 3);
    assert.ok(OUT(gated).includes('BILI_INTERACT_DISABLED') || OUT(gated).includes('沉默逛'));
    assert.equal(gated.requests.length, 0);
    writeConfig({ access: { dmWhitelist: [], blacklist: [BLACK] } });
  });

  await step('edit-dynamic.mjs：正文不可解析 @ → 拒绝零请求；总闸先拦', () => {
    writeConfig({ access: { dmWhitelist: [], blacklist: [BLACK] } });
    const file = path.join(TMP, 'dyn.txt');
    fs.writeFileSync(file, '改好了 @陌生人 看这里');
    const bad = runTool(CMD('edit-dynamic.mjs'), ['123456789', file, '--go'], { routes: [NAV] });
    assert.equal(bad.status, 3, bad.stdout + bad.stderr);
    assert.ok(OUT(bad).includes('BILI_MENTION_UNRESOLVED'));
    assert.equal(bad.requests.length, 0);
    writeConfig({ interact: { enabled: false }, access: { dmWhitelist: [], blacklist: [BLACK] } });
    const gated = runTool(CMD('edit-dynamic.mjs'), ['123456789', file, '--go'], { routes: [NAV] });
    assert.equal(gated.status, 3);
    assert.ok(OUT(gated).includes('BILI_INTERACT_DISABLED') || OUT(gated).includes('沉默逛'));
    assert.equal(gated.requests.length, 0);
    writeConfig({ access: { dmWhitelist: [], blacklist: [BLACK] } });
  });

  await step('danmaku send：--reply-mid 黑名单/非法、正文不可解析 @、只给 --reply-dmid → 拒绝零请求；正常结构化 @ 放行到 dry', () => {
    writeConfig({ access: { dmWhitelist: [], blacklist: [BLACK] } });
    const cases = [
      { args: ['--room', '123', '--msg', '你好', '--reply-mid', BLACK, '--dry'], code: 'BILI_BLACKLISTED_TARGET' },
      { args: ['--room', '123', '--msg', '你好', '--reply-mid', 'abc', '--dry'], code: 'BILI_TARGET_UNKNOWN' },
      { args: ['--room', '123', '--msg', '@陌生人 你好', '--dry'], code: 'BILI_MENTION_UNRESOLVED' },
      { args: ['--room', '123', '--msg', '你好', '--reply-dmid', '999', '--dry'], code: 'BILI_TARGET_UNKNOWN' },
    ];
    for (const c of cases) {
      const r = runTool(CMD('danmaku.mjs'), ['send', ...c.args], { routes: [NAV] });
      assert.equal(r.status, 3, `${c.code}: ${r.stdout}${r.stderr}`);
      assert.ok(OUT(r).includes(c.code), `${c.code} not in ${OUT(r)}`);
      assert.equal(r.requests.length, 0, `${c.code} 不得发请求`);
    }
    const ok = runTool(CMD('danmaku.mjs'), ['send', '--room', '123', '--msg', '@小鱼 你好', '--reply-mid', '30003', '--reply-name', '小鱼', '--dry'], { routes: [route('GET', 'Room/get_info', { code: 0, data: { room_id: 123, short_id: 0, uid: 999, title: '测试', live_status: 1 } }), route('POST', 'msg/send', BILI_NOOP)] });
    assert.equal(ok.status, 0, ok.stderr + ok.stdout);
    assert.deepEqual(posts(ok.requests), [], 'dry 不得 POST msg/send');
    // 总闸
    writeConfig({ interact: { enabled: false }, access: { dmWhitelist: [], blacklist: [BLACK] } });
    const gated = runTool(CMD('danmaku.mjs'), ['send', '--room', '123', '--msg', '@陌生人 你好', '--reply-mid', BLACK, '--go'], { routes: [] });
    assert.equal(gated.status, 3);
    assert.ok(OUT(gated).includes('BILI_INTERACT_DISABLED') || OUT(gated).includes('沉默逛'));
    assert.equal(gated.requests.length, 0);
    writeConfig({ access: { dmWhitelist: [], blacklist: [BLACK] } });
  });

  await step('fish-guard：采样先滤黑名单（不计鱼数/不当聚拢/点赞目标）；likeFishComments 出口二次守卫跳过黑名单/无 mid 目标，不发 POST', async () => {
    writeConfig({ access: { dmWhitelist: [], blacklist: [BLACK] } });
    const fg = await import('../plugins/dsh-genzai-sim-agi/tools/lib/fish-guard.mjs');
    // 伪造评论：黑名单 3 只“鱼” + 1 条正常评论 → 若黑名单计入会 flooded（3≥maxFishTopLevel）
    const mk = (rpid, mid, uname, message, rcount = 0) => ({ rpid, root: 0, mid, member: { mid, uname }, uname, content: { message }, message, like: 0, rcount, ctime: Math.floor(Date.now() / 1000) });
    const topLevel = [mk(1, BLACK, '黑名单鱼1', '我是鱼'), mk(2, BLACK, '黑名单鱼2', '我是鱼'), mk(3, BLACK, '黑名单鱼3', '我是鱼'), mk(4, 30003, '正常路人', '正常评论')];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => ({ json: async () => ({ code: 0, data: { replies: topLevel } }) });
    try {
      const plan = await fg.planFishGuard({ oid: '123', type: '1', bvid: BV, selfMid: '90009', ownerMid: OWNER, config: { ...fg.DEFAULT_BILI_FISH_GUARD, enabled: true, forceGather: true, likeEnabled: true, maxFishTopLevel: 3, maxFishMids: 3, maxFishRatio: 0.4, minSample: 2 }, state: { liked: {}, gathered: {}, daily: {} }, cred: { sessdata: 'x', bili_jct: 'x' } });
      assert.equal(plan.ok, true);
      assert.equal(plan.flooded, false, '黑名单账号不计入鱼群阈值');
      assert.equal(plan.gatherTarget, null);
      assert.deepEqual(plan.likeTargets, [], '黑名单账号不当点赞目标');
      assert.equal(plan.stats.totalSample, 1, '样本只剩正常评论');
      assert.equal(plan.stats.fishTopLevel, 0);
      assert.equal(JSON.stringify(plan).includes('黑名单鱼'), false);
    } finally { globalThis.fetch = origFetch; }
    // 出口：直接喂 targets（含黑名单 / 无 mid / 正常）→ 只允许 normal 被 POST
    const state = { version: 1, liked: {}, gathered: {}, daily: {}, likeFailed: {} };
    const stateFile = path.join(TMP, 'fish-state.json');
    const calls = [];
    const res = await fg.likeFishComments({
      targets: [{ rpid: '11', mid: BLACK, uname: '黑名单鱼', kind: 'root', message: '黑名单鱼评论文本' }, { rpid: '12', uname: '没有mid', kind: 'root' }, { rpid: '13', mid: 30003, uname: '正常路人', kind: 'root', message: '正常评论' }],
      oid: '123', type: '1', cred: { sessdata: 'x', bili_jct: 'x', buvid3: 'x' }, state, stateFile,
      config: fg.normalizeBiliFishGuard({ ...fg.DEFAULT_BILI_FISH_GUARD, likeGapMinMs: 0, likeGapMaxMs: 0 }),
      fetchImpl: async (url, opts) => { calls.push({ url: String(url), body: String(opts?.body ?? '') }); return { json: async () => ({ code: 0 }) }; },
    });
    assert.equal(calls.length, 1, '只有正常目标产生一次点赞 POST');
    assert.ok(calls[0].body.includes('rpid=13'));
    assert.equal(calls.some((c) => c.body.includes('rpid=11') || c.body.includes('rpid=12')), false);
    assert.deepEqual(res.liked.map((x) => x.rpid), ['13']);
    assert.equal(res.skipped.some((s) => s.includes('BILI_BLACKLISTED_TARGET')), true);
    assert.equal(res.skipped.some((s) => s.includes('BILI_TARGET_UNKNOWN')), true);
    assert.equal(JSON.stringify(state).includes('黑名单鱼'), false, '黑名单账号昵称/正文不写入点赞状态');
  });

  await step('share-dynamic / daily / fav / forward：视频作者黑名单 → 拒绝（不转发/不发布/不收藏）；作者无法确认 → fail-closed', async () => {
    writeConfig({ access: { dmWhitelist: [], blacklist: [BLACK] } });
    const view = (ownerMid, ownerName, title) => ({ code: 0, data: { aid: 100, cid: 200, duration: 60, title, desc: 'd', pubdate: 1700000000, owner: { mid: ownerMid, name: ownerName }, stat: { view: 1, like: 1, favorite: 1, coin: 1, danmaku: 0, reply: 0 }, pages: [{ cid: 200 }] } });
    // share-dynamic
    const shareArgs = ['--bvid', BV, '--text', '推荐一个视频', '--score', '18', '--reason', '值得分享的好视频理由', '--dry'];
    const sd = runTool(CMD('share-dynamic.mjs'), shareArgs, { routes: [route('GET', '/x/web-interface/view?bvid=', view(BLACK, '黑名单UP', '黑名单视频'))] });
    assert.equal(sd.status, 3, sd.stdout + sd.stderr);
    assert.ok(OUT(sd).includes('BILI_BLACKLISTED_TARGET'));
    assert.deepEqual(posts(sd.requests), []);
    assert.equal(sd.requests.some((q) => q.url.includes('feed/space')), false, '拒绝发生在找卡片之前');
    // 作者无法确认（view 返回 code!=0 → ownerOf 返回 ''）→ fail-closed
    const sdUnknown = runTool(CMD('share-dynamic.mjs'), shareArgs, { routes: [route('GET', '/x/web-interface/view?bvid=', { code: -404, message: 'nope' })] });
    assert.equal(sdUnknown.status, 3);
    assert.ok(OUT(sdUnknown).includes('BILI_TARGET_UNKNOWN'));
    // daily（用 --dry 走完参数/正文检查后到作者解析）——通过动态守卫函数的直接调用补充覆盖：
    const forward = await import('../plugins/dsh-genzai-sim-agi/tools/lib/forward.mjs');
    const f = await forward.createForward('123456', '转一下', { authorMid: BLACK });
    assert.equal(f.ok, false);
    assert.equal(f.code, 'BILI_BLACKLISTED_TARGET');
    const f2 = await forward.createForward('123456', '转一下', {});
    assert.equal(f2.ok, false);
    assert.equal(f2.code, 'BILI_TARGET_UNKNOWN');
    // fav：黑名单作者 → 拒绝收藏（不写本地账）
    const favLog = path.join(CHAR_BILI_DIR, 'favorites.json');
    fs.writeFileSync(favLog, JSON.stringify({ items: [] }));
    const fav = runTool(CMD('fav.mjs'), [BV, '--reason', '这个视频值得收藏', '--dry'], { routes: [route('GET', '/x/web-interface/view?bvid=', view(BLACK, '黑名单UP', '黑名单视频'))] });
    assert.equal(fav.status, 3, fav.stdout + fav.stderr);
    assert.ok(OUT(fav).includes('BILI_BLACKLISTED_TARGET'));
    assert.equal(fav.requests.some((q) => q.url.includes('fav/resource/deal') || q.url.includes('fav/folder')), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(favLog, 'utf8')).items, []);
  });

  await step('待审队列 attacks / reply-draft：黑名单 mid 不入队、读列表不展示；旧条目文件不删；无 mid 旧草稿留给出口兜底', async () => {
    writeConfig({ access: { dmWhitelist: [], blacklist: [BLACK] } });
    const attacksFile = path.join(CHAR_BILI_DIR, 'attacks.json');
    const today = new Date().toLocaleDateString('sv-SE');
    fs.writeFileSync(attacksFile, JSON.stringify({ [today]: { seq: 2, items: [
      { seq: 1, at: new Date().toISOString(), status: 'pending', who: '黑名单旧审', mid: BLACK, oid: '123', root: '1', parent: '1', text: '黑名单旧待审正文' },
      { seq: 2, at: new Date().toISOString(), status: 'pending', who: '正常旧审', mid: 30003, oid: '123', root: '2', parent: '2', text: '正常旧待审正文' },
    ] } }, null, 2));
    const beforeAttacks = fs.readFileSync(attacksFile, 'utf8');
    const add = runTool(CMD('attack.mjs'), ['add', '--oid', '123', '--root', '9', '--parent', '9', '--who', '黑名单新审', '--text', '黑名单新待审正文', '--mid', BLACK], { routes: [] });
    assert.equal(add.status, 3, add.stdout + add.stderr);
    assert.ok(OUT(add).includes('BILI_BLACKLISTED_TARGET'));
    assert.equal(fs.readFileSync(attacksFile, 'utf8'), beforeAttacks, '黑名单不入队、不报备、不改文件');
    const list = runTool(CMD('attack.mjs'), ['list'], { routes: [] });
    assert.equal(list.status, 0, list.stderr);
    assert.equal(list.stdout.includes('黑名单旧审'), false);
    assert.equal(list.stdout.includes('黑名单旧待审正文'), false);
    assert.equal(list.stdout.includes('正常旧审'), true);
    assert.equal(fs.readFileSync(attacksFile, 'utf8').includes('黑名单旧待审正文'), true, '旧队列文件不删');
    const show = runTool(CMD('attack.mjs'), ['show', '1'], { routes: [] });
    assert.ok(OUT(show).includes('没有') || show.status !== 0, '黑名单旧条目不展示');
    assert.equal(OUT(show).includes('黑名单旧待审正文'), false);

    // reply-draft
    const draftFile = path.join(CHAR_BILI_DIR, 'pending-replies.json');
    fs.writeFileSync(draftFile, JSON.stringify({ items: [
      { id: 'oldblack', at: new Date().toISOString(), oid: '123', bvid: BV, root: '1', parent: '1', mid: BLACK, who: '黑名单草稿对象', src: '黑名单原话', message: '黑名单草稿回复' },
      { id: 'oldnomid', at: new Date().toISOString(), oid: '123', bvid: BV, root: '2', parent: '2', who: '旧草稿无mid', src: '旧原话', message: '旧草稿回复' },
    ] }, null, 2));
    const addDraft = runTool(CMD('reply-draft.mjs'), ['add', '--oid', '123', '--bvid', BV, '--root', '9', '--parent', '9', '--who', '黑名单新草稿', '--message', '回你一句', '--mid', BLACK], { routes: [] });
    assert.equal(addDraft.status, 3, addDraft.stdout + addDraft.stderr);
    assert.ok(OUT(addDraft).includes('BILI_BLACKLISTED_TARGET'));
    const listJson = runTool(CMD('reply-draft.mjs'), ['list', '--json'], { routes: [] });
    assert.equal(listJson.status, 0, listJson.stderr);
    const listed = JSON.parse(listJson.stdout);
    assert.deepEqual(listed.items.map((x) => x.id), ['oldnomid'], '黑名单草稿不展示；无 mid 旧草稿仍保留可读');
    assert.equal(listJson.stdout.includes('黑名单草稿回复'), false);
    const showDraft = runTool(CMD('reply-draft.mjs'), ['show', 'oldblack'], { routes: [] });
    assert.equal(showDraft.status, 3, showDraft.stdout + showDraft.stderr);
    assert.ok(OUT(showDraft).includes('BILI_BLACKLISTED_TARGET'));
    assert.equal(OUT(showDraft).includes('黑名单原话'), false);
    const take = runTool(CMD('reply-draft.mjs'), ['take', 'oldblack'], { routes: [] });
    assert.equal(take.status, 3, take.stdout + take.stderr);
    assert.equal(fs.readFileSync(draftFile, 'utf8').includes('oldblack'), true, 'take 被拒时不删除旧条目');
    // /api/bili/pending 路由读列表过滤（真实 createBiliHandler + store）
    const { createBiliHandler } = await import('../plugins/dsh-genzai-sim-agi/lib/routes/bili.js');
    const { BILI_DIR: PATHS_BILI_DIR, BILI_CRED, BILI_TOOLS_DIR, BACKUP_DIR, ALIGN_FILE } = await import('../plugins/dsh-genzai-sim-agi/lib/paths.js');
    const biliHandler = createBiliHandler({
      json: (res, status, data) => { res.status = status; res.body = data; }, readBody: async () => ({}), ctx: {}, pluginLog: () => {}, applySessionPermission: () => ({}), runBili: async () => ({ ok: false, out: '', err: '' }),
      automationSnapshot: () => ({}), callBridge: async () => ({}), readFishAccount: () => ({}), readOwnerAccount: () => ({}), pollQrLogin: async () => ({}), startQrLogin: async () => ({}), cancelQrLogin: () => {}, verifyStoredCredentials: async () => ({}), fishGuardStateSummary: () => ({}),
      readJson: (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } }, activePlatformStateDir: (d) => d,
      readBiliConfig: store.readBiliConfig, saveBiliConfig: store.saveBiliConfig, readCurrentCharacter: () => null, findNodeExe: () => process.execPath, maskPath: (p) => p, writeJsonAtomic: () => {},
      BILI_DIR: PATHS_BILI_DIR, BILI_CRED, BILI_AI_DIR: CHAR_BILI_DIR, BILI_TOOLS_DIR, BACKUP_DIR, ALIGN_FILE,
    });
    const res = { status: 0, body: null };
    await biliHandler({ method: 'GET', url: 'http://x/api/bili/pending' }, res, new URL('http://x/api/bili/pending'));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.items.map((x) => x.id), ['oldnomid']);
    assert.equal(JSON.stringify(res.body).includes('黑名单草稿'), false);
    assert.equal(fs.readFileSync(draftFile, 'utf8').includes('oldblack'), true, '读列表不删旧记录');
  });

  // ───────────────────────── 6. 真实 scheduler（in-process，假 fetch/假时钟捕获 tick）─────────────────────────
  await step('scheduler.listenTick / dmTick（真实 startScheduler）：黑名单与白名单外内容不进 prompt/唤醒/持久化；主人/管理员/白名单正常', async () => {
    writeConfig({ access: { dmWhitelist: [WL], blacklist: [BLACK, BLACK_WL] } });
    writeUnified(ADMIN);
    // 预置监听/私信游标（since>0 才会判定 fresh；seen 存在才不是 FIRST_ANY 基线）
    fs.writeFileSync(path.join(CHAR_BILI_DIR, 'whale-listen.json'), JSON.stringify({ lastSeen: 1 }));
    fs.writeFileSync(path.join(CHAR_BILI_DIR, 'dm-await-state.json'), JSON.stringify({ seen: {}, at: '2026-12-01T00:00:00.000Z' }));
    // 清理之前的私信短时记忆，保证本次扫描只反映本轮
    for (const f of fs.readdirSync(CHAR_DIR)) { if (f.includes('short') || f.includes('memory')) { try { fs.rmSync(path.join(CHAR_DIR, f), { recursive: true, force: true }); } catch {} } }

    const nowS = Math.floor(Date.now() / 1000);
    const mkFeed = (id, mid, who, source, kind = 'reply') => ({ id, reply_time: nowS, at_time: nowS, user: { mid, nickname: who }, item: { uri: `https://t.bilibili.com/123456789012345678#reply${id}`, title: 't', source_content: source, target_reply_content: '', business_id: kind === 'at' ? 11 : 1, subject_id: 42, root_id: 0, source_id: 2000 + id, target_id: 0 } });
    const sessions = { code: 0, data: { session_list: [
      { talker_id: 10001, account_info: { name: '主人阿语' }, last_msg: { sender_uid: 10001, timestamp: nowS + 10, content: JSON.stringify({ content: '主人在私信里说的话' }) } },
      { talker_id: 10002, account_info: { name: '管理员大人' }, last_msg: { sender_uid: 10002, timestamp: nowS + 20, content: JSON.stringify({ content: '管理员在私信里说的话' }) } },
      { talker_id: 20002, account_info: { name: '白名单朋友' }, last_msg: { sender_uid: 20002, timestamp: nowS + 30, content: JSON.stringify({ content: '白名单私信正常正文' }) } },
      { talker_id: 30003, account_info: { name: '陌生路人' }, last_msg: { sender_uid: 30003, timestamp: nowS + 40, content: JSON.stringify({ content: '陌生路人私信秘密正文' }) } },
      { talker_id: 40001, account_info: { name: '黑名单鱼' }, last_msg: { sender_uid: 40001, timestamp: nowS + 50, content: JSON.stringify({ content: '黑名单私信秘密正文' }) } },
    ] } };
    const routes = [
      route('GET', '/x/msgfeed/reply', { code: 0, data: { last_view_at: 0, cursor: '', items: [mkFeed(1, BLACK, '黑名单鱼', '黑名单回复秘密正文'), mkFeed(2, STRANGER, '正常路人', '正常回复正文'), mkFeed(3, WL, '白名单朋友', '白名单回复正文')] } }),
      route('GET', '/x/msgfeed/at', { code: 0, data: { last_view_at: 0, cursor: '', items: [mkFeed(4, BLACK, '黑名单鱼', '黑名单@秘密正文', 'at')] } }),
      route('GET', 'get_sessions', sessions),
    ];
    const routesFile = path.join(TMP, 'sched-routes.json');
    const logFile = path.join(TMP, 'sched-req.log');
    fs.writeFileSync(routesFile, JSON.stringify(routes)); fs.writeFileSync(logFile, '');
    const origFetch = globalThis.fetch;
    const origEnv = { NODE_OPTIONS: process.env.NODE_OPTIONS, BILI_FAKE_ROUTES: process.env.BILI_FAKE_ROUTES, BILI_FAKE_LOG: process.env.BILI_FAKE_LOG };
    globalThis.fetch = async (url) => {
      fs.appendFileSync(logFile, JSON.stringify({ method: 'GET', url: String(url) }) + '\n');
      const rt = routes.find((r) => String(url).includes(r.url));
      return { json: async () => (rt ? rt.json : { code: -404 }) };
    };
    process.env.NODE_OPTIONS = `--import ${PRELOAD_URL}`;
    process.env.BILI_FAKE_ROUTES = routesFile;
    process.env.BILI_FAKE_LOG = logFile;
    const prompts = [];
    const ctx = {
      sessionController: {
        inspect: async () => ({ events: [{ type: 'message' }], meta: { createdAt: 1, turnCount: 1, messageCount: 2 } }),
        prompt: async (args) => { prompts.push(args); return { ok: true }; },
        cancel: async () => {},
      },
      get: () => undefined,
    };
    const realSetTimeout = globalThis.setTimeout;
    const realSetInterval = globalThis.setInterval;
    const captured = [];
    globalThis.setTimeout = (fn, ms) => { const h = { fn, ms }; if ([25000, 15000].includes(ms)) captured.push(h); return h; };
    globalThis.setInterval = (fn, ms) => ({ fn, ms });
    let sched = null;
    let schedMod = null;
    try {
      schedMod = await import('../plugins/dsh-genzai-sim-agi/lib/scheduler.js');
      sched = schedMod.startScheduler(ctx, {
        dshHome: DSH, biliMjs: path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'tools', 'bili.mjs'),
        cwd: TMP, workspacePath: path.join(TMP, 'ws'), stateDir: path.join(TMP, 'state'), sessionId: 'bili-test-session',
        log: () => {}, wakeTimeoutMs: 5000, tokenBudget: null,
      });
    } finally {
      globalThis.setTimeout = realSetTimeout;
      globalThis.setInterval = realSetInterval;
    }
    try {
      // listenTick：收件箱里黑名单的回复/@被 pullFeed 过滤 + listenTick 再过滤 → fresh 只有正常/白名单
      await sched.listenTick();
      const listenPrompts = prompts.splice(0);
      assert.equal(listenPrompts.length, 1, 'listenTick 应唤醒一次');
      const listenText = listenPrompts[0].content.map((p) => p.text).join('\n');
      assert.ok(listenText.includes('正常路人'), '正常回复的昵称进入唤醒');
      assert.equal(listenText.includes('黑名单鱼'), false, '黑名单昵称不进唤醒文案');
      assert.equal(listenText.includes('黑名单回复秘密正文'), false);
      assert.equal(listenText.includes('黑名单@秘密正文'), false);
      // dmTick：通过启动定时器里 25s 的 dmTick 回调触发（真实 dm-await 子进程 + 假 fetch）
      const dmTimer = captured.find((h) => h.ms === 25000);
      assert.ok(dmTimer, '应捕获到 25s 的 dmTick 启动定时器');
      dmTimer.fn();
      // 轮询等待 dmTick 完成（子进程 + 假 fetch）
      let dmText = '';
      for (let i = 0; i < 200; i += 1) {
        await new Promise((resolve) => realSetTimeout(resolve, 100));
        if (prompts.length) { const t = prompts.map((p) => p.content.map((c) => c.text).join('\n')).join('\n'); if (t.includes('白名单私信正常正文')) { dmText = t; break; } }
      }
      assert.ok(dmText.includes('主人在私信里说的话'), '主人私信正常进入唤醒');
      assert.ok(dmText.includes('管理员在私信里说的话'), '管理员私信正常进入唤醒');
      assert.ok(dmText.includes('白名单私信正常正文'), '白名单成员私信正常进入唤醒');
      assert.equal(dmText.includes('陌生路人私信秘密正文'), false, '空白名单外陌生人不进唤醒');
      assert.equal(dmText.includes('陌生路人'), false);
      assert.equal(dmText.includes('黑名单私信秘密正文'), false, '黑名单私信不进唤醒');
      assert.equal(dmText.includes('黑名单鱼'), false);
      // 持久化/内存扫描：整个临时数据根里不出现黑名单/陌生人正文（短时记忆、日志、提示词落盘都没有）
      assert.equal(scanTreeFor('黑名单私信秘密正文').length, 0, '黑名单私信不落盘');
      assert.equal(scanTreeFor('陌生路人私信秘密正文').length, 0, '非白名单陌生人私信不落盘');
      assert.equal(scanTreeFor('黑名单回复秘密正文').length, 0, '黑名单回复不落盘');
      assert.ok(scanTreeFor('白名单私信正常正文').length >= 1, '白名单私信进入短时记忆（bili-dm）落盘');
      assert.ok(scanTreeFor('主人在私信里说的话').length >= 1, '主人私信进入短时记忆落盘');
      // 请求日志：只有收件箱/会话的 GET，没有任何站内设置/写请求
      const reqs = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
      assert.ok(reqs.every((q) => q.method === 'GET'));
      assert.equal(reqs.some((q) => /set_|blacklist|privacy|reply\/add|send_msg|msg\/send/.test(q.url)), false, '本地闸门不调用任何站内设置接口');
    } finally {
      globalThis.fetch = origFetch;
      for (const [k, v] of Object.entries(origEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      try { sched?.stop?.(); } catch {}
    }
  });

  console.log(`\n${failures ? '❌' : '✅'} test-p77-s8-bili-gates：${passed} 步通过，${failures} 步失败（临时根 ${TMP}）`);
  if (failures) process.exitCode = 1;
}

main().catch((error) => {
  console.error('❌ test-p77-s8-bili-gates 未捕获异常：', error);
  process.exitCode = 1;
}).finally(() => {
  // 清理隔离临时根（断言是 genzai-* 且位于系统临时目录下）
  try {
    const resolved = path.resolve(TMP);
    if (resolved.startsWith(path.resolve(os.tmpdir())) && path.basename(resolved).startsWith('genzai-')) {
      fs.rmSync(resolved, { recursive: true, force: true });
    } else {
      console.error(`拒绝清理越界临时目录：${resolved}`);
    }
  } catch {}
});
