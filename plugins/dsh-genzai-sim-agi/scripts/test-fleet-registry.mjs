// P58-R10：角色名册/启用（fleet）注册表与 API。
//
// 覆盖：默认 3 且只启用当前角色、上限/越界、前台约束、未知角色、原子写与写前备份、
// 坏文件回落、并发式连续启用到上限、禁用后前台不合法、心跳分账、API 形状。
// 全部用 os.tmpdir() 下的 genzai-* 夹具，不写 data/。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFleetService, FLEET_DEFAULT_MAX, FLEET_DEFAULT_HEARTBEAT_MS } from '../lib/services/fleet.js';
import { createFleetHandler } from '../lib/routes/fleet.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-fleet-'));
const stateDir = path.join(tmpRoot, 'state');
const characters = [
  { id: 'char-a', name: '角色甲' },
  { id: 'char-b', name: '角色乙' },
  { id: 'char-c', name: '角色丙' },
  { id: 'char-d', name: '角色丁' },
];
let currentId = 'char-a';
const fleet = createFleetService({
  stateDir,
  readCurrentCharacter: () => (currentId ? { id: currentId, name: characters.find((c) => c.id === currentId)?.name ?? currentId } : null),
  listCharacters: () => characters,
  pluginLog: () => {},
});

function byId(snapshot, id) {
  return snapshot.characters.find((item) => item.id === id);
}
function enabledIds(snapshot) {
  return snapshot.characters.filter((item) => item.enabled).map((item) => item.id).sort();
}

try {
  // ── 默认：3 / 只启用当前角色 / 首次落盘 ──────────────────────────────────
  {
    const ensured = fleet.ensure();
    ok(ensured.ok === true && ensured.created === true, '首次 ensure 落盘 fleet.json');
    ok(fs.existsSync(path.join(stateDir, 'fleet.json')), 'fleet.json 在 <数据根>/state 下');
    const snap = fleet.snapshot();
    ok(snap.maxConcurrent === FLEET_DEFAULT_MAX && snap.maxConcurrent === 3, '默认最多 3 个');
    ok(snap.foregroundId === 'char-a', '默认前台 = 当前角色');
    ok(JSON.stringify(enabledIds(snap)) === JSON.stringify(['char-a']), '默认只启用当前角色', enabledIds(snap).join(','));
    ok(snap.characters.length === 4, '名册列出全部已存在角色');
    const a = byId(snap, 'char-a');
    ok(a.enabled === true && a.heartbeatMs === FLEET_DEFAULT_HEARTBEAT_MS && a.lastTickAt === 0, '当前角色默认启用 + 默认心跳');
    ok(a.cost && a.cost.cny === 0 && a.cost.tokens === 0, '默认分账为 0');
    ok(byId(snap, 'char-a').name === '角色甲' && byId(snap, 'char-d').name === '角色丁', '名册带角色名');
    ok(fleet.isForeground('char-a') === true && fleet.isForeground('char-b') === false, 'isForeground 判定');
  }

  // ── 启用到上限 / 越界 ────────────────────────────────────────────────────
  {
    ok(fleet.enable('char-b').ok === true, '启用 B');
    ok(fleet.enable('char-c').ok === true, '启用 C（到 3 个）');
    const full = fleet.enable('char-d');
    ok(full.ok === false && full.code === 'FLEET_LIMIT', '第 4 个启用被拒（FLEET_LIMIT）', JSON.stringify(full));
    ok(full.hint.includes('上限') || full.hint.includes('停'), '上限错误带可操作提示', full.hint);
  }

  // ── 前台约束 ────────────────────────────────────────────────────────────
  {
    const notEnabled = fleet.setForeground('char-d');
    ok(notEnabled.ok === false && notEnabled.code === 'FLEET_FOREGROUND', 'set-foreground 必须已启用', JSON.stringify(notEnabled));
    const disableForeground = fleet.disable('char-a');
    ok(disableForeground.ok === false && disableForeground.code === 'FLEET_FOREGROUND', '禁用前台角色被拒', JSON.stringify(disableForeground));
    ok(fleet.snapshot().foregroundId === 'char-a', '被拒后前台不变');
  }

  // ── set-max 约束 ────────────────────────────────────────────────────────
  {
    ok(fleet.setMax(0).code === 'FLEET_MAX_RANGE' && fleet.setMax(10).code === 'FLEET_MAX_RANGE', '上限 1–9 之外被拒');
    ok(fleet.setMax('x').code === 'FLEET_MAX_RANGE', '非数字上限被拒');
    const lower = fleet.setMax(1);
    ok(lower.ok === false && lower.code === 'FLEET_LIMIT', '上限不能低于已启用数', JSON.stringify(lower));
    const raised = fleet.setMax(5);
    ok(raised.ok === true && raised.snapshot.maxConcurrent === 5, '上限可调高到 5');
    ok(fleet.enable('char-d').ok === true, '调高后可启用第 4 个');
  }

  // ── 禁用后前台不合法 + 切前台 ───────────────────────────────────────────
  {
    ok(fleet.setForeground('char-b').ok === true, '切前台到已启用的 B');
    ok(fleet.disable('char-a').ok === true, '停用原来的 A');
    const backToA = fleet.setForeground('char-a');
    ok(backToA.ok === false && backToA.code === 'FLEET_FOREGROUND', '已停用的角色不能切前台', JSON.stringify(backToA));
    ok(fleet.setForeground('char-d').ok === true, '切前台到已启用的 D');
    ok(fleet.disable('char-d').ok === false && fleet.disable('char-d').code === 'FLEET_FOREGROUND', '前台角色仍不能停用');
    const snap = fleet.snapshot();
    ok(snap.foregroundId === 'char-d', '前台 = D');
    ok(JSON.stringify(enabledIds(snap)) === JSON.stringify(['char-b', 'char-c', 'char-d']), '启用集合正确', enabledIds(snap).join(','));
  }

  // ── 未知角色 ────────────────────────────────────────────────────────────
  {
    ok(fleet.enable('nope').code === 'FLEET_CHARACTER_NOT_FOUND', '启用未知角色被拒');
    ok(fleet.disable('nope').code === 'FLEET_CHARACTER_NOT_FOUND', '停用未知角色被拒');
    ok(fleet.setForeground('nope').code === 'FLEET_CHARACTER_NOT_FOUND', '未知角色不能切前台');
  }

  // ── 心跳/分账 ───────────────────────────────────────────────────────────
  {
    const tick = fleet.noteTick('char-b', { at: 1700000000000, cost: { cny: 0.25, tokens: 1234 } });
    ok(tick.ok === true, 'noteTick 记账成功');
    const b = byId(fleet.snapshot(), 'char-b');
    ok(b.lastTickAt === 1700000000000 && b.cost.cny === 0.25 && b.cost.tokens === 1234, '心跳时间与花费落盘', JSON.stringify(b));
    ok(fleet.noteTick('nope', {}).ok === false, '未知角色 noteTick 不入账');
    ok(fleet.noteTick('char-b', { error: '投递失败' }).snapshot !== undefined, 'noteTick 记错误');
    ok(byId(fleet.snapshot(), 'char-b').lastError === '投递失败', 'lastError 落盘');
  }

  // ── 原子写 + 写前备份 ───────────────────────────────────────────────────
  {
    const leftovers = fs.readdirSync(stateDir).filter((name) => name.endsWith('.tmp'));
    ok(leftovers.length === 0, '原子写没有残留 .tmp', leftovers.join(','));
    const backupDir = path.resolve(stateDir, '..', 'backups');
    const backups = fs.existsSync(backupDir) ? fs.readdirSync(backupDir).filter((name) => /^fleet-.*\.json$/.test(name)) : [];
    ok(backups.length >= 1, '写前备份到 <数据根>/backups/fleet-*.json', backups.slice(0, 3).join(','));
    const raw = JSON.parse(fs.readFileSync(path.join(stateDir, 'fleet.json'), 'utf8'));
    ok(raw.version === 1 && typeof raw.updatedAt === 'string', '落盘带 version/updatedAt');
    ok(raw.characters['char-b'] && raw.characters['char-b'].cost, '落盘包含分账字段');
  }

  // ── 坏文件回落（不崩）────────────────────────────────────────────────────
  {
    fs.writeFileSync(path.join(stateDir, 'fleet.json'), '{这不是 JSON');
    let snap = null;
    try { snap = fleet.snapshot(); } catch (error) { snap = { crash: String(error?.message ?? error) }; }
    ok(!snap.crash, '坏文件不抛异常', snap.crash || '');
    ok(snap.maxConcurrent === 3 && snap.foregroundId === 'char-a', '坏文件回落默认（3 / 当前角色）');
    ok(JSON.stringify(enabledIds(snap)) === JSON.stringify(['char-a']), '坏文件回落只启用当前角色');
    // 坏文件也能被下一次显式写修复。
    ok(fleet.enable('char-b').ok === true, '坏文件后仍能写（自动修复）');
  }

  // ── API handler ─────────────────────────────────────────────────────────
  {
    const sent = [];
    const json = (res, status, body) => sent.push({ status, body });
    const readBody = async (req) => req.body ?? '';
    const handler = createFleetHandler({
      json, readBody, fleet,
      pluginLog: () => {},
      onChange: async ({ action }) => { sent.push({ status: 0, body: { changed: action } }); },
    });
    const last = () => sent.at(-1);

    await handler({ method: 'GET' }, {});
    ok(last().status === 200 && last().body.ok === true, 'GET /fleet 200');
    for (const field of ['foregroundId', 'maxConcurrent', 'characters']) {
      ok(Object.prototype.hasOwnProperty.call(last().body, field), `GET 返回 ${field}`);
    }
    const row = last().body.characters.find((item) => item.id === 'char-a');
    for (const field of ['id', 'name', 'enabled', 'heartbeatMs', 'lastTickAt', 'lastError', 'cost']) {
      ok(Object.prototype.hasOwnProperty.call(row, field), `名册行带 ${field}`);
    }

    await handler({ method: 'POST', body: JSON.stringify({ action: 'set-max', max: 3 }) }, {});
    ok(last().status === 200 && last().body.ok === true && last().body.maxConcurrent === 3, 'POST set-max 生效');
    ok(sent.some((item) => item.body?.changed === 'set-max'), '写成功后触发 onChange（异步 reconcile）');

    await handler({ method: 'POST', body: JSON.stringify({ action: 'disable', id: last().body.foregroundId }) }, {});
    ok(last().status === 400 && last().body.code === 'FLEET_FOREGROUND', 'POST 禁用前台被拒（带 code/hint）');

    await handler({ method: 'POST', body: JSON.stringify({ action: 'enable', id: 'char-z' }) }, {});
    ok(last().status === 404 && last().body.code === 'FLEET_CHARACTER_NOT_FOUND', 'POST 未知角色 404');

    await handler({ method: 'POST', body: JSON.stringify({ action: 'dance' }) }, {});
    ok(last().status === 400 && last().body.code === 'FLEET_ACTION', 'POST 未知 action 400');

    await handler({ method: 'POST', body: '{bad json' }, {});
    ok(last().status === 400 && last().body.code === 'INVALID_JSON', 'POST 非法 JSON 400');

    await handler({ method: 'DELETE' }, {});
    ok(last().status === 405 && last().body.code === 'FLEET_METHOD', '其它方法 405');
  }
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-fleet-registry 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-fleet-registry 通过');
