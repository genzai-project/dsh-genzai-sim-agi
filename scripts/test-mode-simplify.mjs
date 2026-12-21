#!/usr/bin/env node
// @domain main
// P55-R3：退役模式（chat / reserved / closed-agent）下线 + 一次性迁移。
//
// 钉住四件事：
//   ① 运行模式固定 reserved2（没有可改模式的口子）；
//   ② 旧值只在启动时迁一次：备份 → 写回 reserved2 + 标记 → 审计，重复调用不再写盘；
//   ③ 缺省 / 坏值 fail-closed（不写盘、不改现场、照常按 reserved2 跑）；
//   ④ 控制台 POST /api/mode 只读：旧值 409、未知 400、reserved2/simulation 200 但不落盘。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const bridgeSource = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');
const inboundSource = fs.readFileSync(path.join(ROOT, 'src', 'bridge', 'inbound.js'), 'utf8');

let passed = 0;
function ok(cond, label) {
  assert.ok(cond, label);
  passed += 1;
}

const nsStub = (mode, extra = {}) => async () => ({
  result: { ok: true, value: { namespaces: [{ ns: 'qq-mode', value: { ...extra, ...(mode === undefined ? {} : { mode }) } }] } },
});

async function withMode(fileMode, run) {
  const files = fileMode === undefined ? {} : { 'state/mode.json': fileMode };
  const h = await bridgeHarness({ files });
  try { await run(h); } finally { await h.close(); }
}

function backupDirs(root) {
  try { return fs.readdirSync(root).filter((name) => fs.statSync(path.join(root, name)).isDirectory()); } catch { return []; }
}

function lastAudit(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch { return []; }
}

// ── 1. 静态：旧的模式机器不再存在 ───────────────────────────────────────────
for (const name of ['MODE_INPUT_ALIASES', 'normalizeModeInput', 'normalizeSelectableMode', 'isRetiredModeInput', 'backupRetiredMode', 'function refreshMode']) {
  ok(!bridgeSource.includes(name), `bridge.js 不应再有 ${name}`);
}
ok(/const BRIDGE_MODE = 'reserved2'/.test(bridgeSource), 'bridge.js 有唯一模式常量');
ok(/function modeBackupRoot\(/.test(bridgeSource), '迁移有明确备份根');
ok(/MODE_MIGRATED_AT/.test(bridgeSource), '迁移有「已迁移」标记字段');
for (const name of ['lastMode', 'strictPreset', 'closedAgentPreset', 'refreshMode']) {
  ok(!bridgeSource.includes(name), `bridge.js 不应再引用 ${name}`);
}
ok(/migrateLegacyMode\(\)/.test(bridgeSource), 'checkDsh 仍然调用一次性迁移');
// 入站：chat/reserved/closed-agent 分支与旧社交状态机入口已删。
ok(!/currentMode === 'chat'|currentMode === 'reserved'|currentMode === 'closed-agent'/.test(inboundSource), 'inbound 不再按旧模式分支');
ok(!/isSocialEnabled\(|socialState\(|buildRecentChatBlock\(|presenceState\(/.test(inboundSource), 'inbound 不再调用旧社交状态机');
ok(!/closed-agent/.test(inboundSource), 'inbound 不再有 closed-agent 分支');

// ── 2. 固定模式 ─────────────────────────────────────────────────────────────
await withMode(undefined, async (h) => {
  ok(h.getMode() === 'reserved2', '运行时模式固定 reserved2');
  ok(typeof h.setMode === 'undefined', '不再暴露 setMode（没有改模式的口子）');
  // 缺省：没有任何旧值 → 不迁移、不建备份
  const r = await h.migrateLegacyMode({ force: true });
  ok(r.migrated === false, '缺省时不做迁移');
  ok(r.mode === 'reserved2', '缺省时仍按 reserved2 运行');
  ok(!fs.existsSync(path.join(h.temp, 'state', 'r3-backup')), '缺省时不建备份目录');
});

// ── 3. 旧值迁移（DSH 设置 user 层 / 本地状态文件）──────────────────────────
for (const legacy of ['chat', 'reserved', 'closed-agent']) {
  const h = await bridgeHarness();
  try {
    h.api.settings.describe = nsStub(legacy);
    const r = await h.migrateLegacyMode({ force: true, backupRoot: path.join(h.temp, 'bk') });
    ok(r.migrated === true, `DSH 里的 ${legacy} 必须迁移`);
    ok(r.from.includes(`dsh-settings:${legacy}`), `迁移记录来源 dsh-settings:${legacy}`);
    ok(h.getMode() === 'reserved2', `${legacy} 迁移后按 reserved2 运行`);
    const saved = JSON.parse(fs.readFileSync(path.join(h.temp, 'state', 'mode.json'), 'utf8'));
    ok(saved.mode === 'reserved2' && Boolean(saved.modeMigratedAt), `${legacy} 迁移写回 mode.json + 标记`);
    const dir = path.join(h.temp, 'bk', r.at.replace(/[:.]/g, '-'));
    ok(fs.existsSync(path.join(dir, 'legacy-mode.json')), `${legacy} 迁移留 legacy-mode.json 备份`);
    const audit = lastAudit(path.join(h.temp, 'state', 'owner-audit.jsonl'));
    ok(audit.some((line) => line.event === 'mode.migrate'), `${legacy} 迁移写审计 mode.migrate`);
  } finally { await h.close(); }
}

// simulation 是 reserved2 的历史拼写：也要迁一次并写回内部拼写
await withMode({ mode: 'simulation' }, async (h) => {
  const r = await h.migrateLegacyMode({ force: true, backupRoot: path.join(h.temp, 'bk') });
  ok(r.migrated === true, '本地 simulation 拼写也要迁移');
  ok(r.from.includes('state/mode.json:simulation'), '来源记录为 state/mode.json:simulation');
  const saved = JSON.parse(fs.readFileSync(path.join(h.temp, 'state', 'mode.json'), 'utf8'));
  ok(saved.mode === 'reserved2', 'simulation 写回内部拼写 reserved2');
});

// 本地旧值（DSH 读不到命名空间时回退本地）
await withMode({ mode: 'closed-agent', role: 'silent' }, async (h) => {
  const r = await h.migrateLegacyMode({ force: true, backupRoot: path.join(h.temp, 'bk') });
  ok(r.migrated === true, '本地 closed-agent 也要迁移');
  const saved = JSON.parse(fs.readFileSync(path.join(h.temp, 'state', 'mode.json'), 'utf8'));
  ok(saved.role === 'silent', '迁移保留 role 等其它键');
  const backupMode = JSON.parse(fs.readFileSync(path.join(h.temp, 'bk', r.at.replace(/[:.]/g, '-'), 'mode.json'), 'utf8'));
  ok(backupMode.mode === 'closed-agent', '备份里保留迁移前原文件');
});

// ── 4. 只迁一次 ─────────────────────────────────────────────────────────────
await withMode({ mode: 'chat' }, async (h) => {
  const root = path.join(h.temp, 'bk');
  const first = await h.migrateLegacyMode({ force: true, backupRoot: root });
  ok(first.migrated === true, '第一次迁移成功');
  const modeFile = path.join(h.temp, 'state', 'mode.json');
  const stamp = fs.statSync(modeFile).mtimeMs;
  const dirs = backupDirs(root).length;
  const second = await h.migrateLegacyMode({ force: true, backupRoot: root });
  ok(second.already === true, '重复启动只迁移一次（返回 already）');
  ok(fs.statSync(modeFile).mtimeMs === stamp, '第二次不再写 mode.json');
  ok(backupDirs(root).length === dirs, '第二次不再产生新备份目录');
});

// ── 5. 坏值 fail-closed ─────────────────────────────────────────────────────
await withMode({ mode: 'garbage' }, async (h) => {
  const modeFile = path.join(h.temp, 'state', 'mode.json');
  const before = fs.readFileSync(modeFile, 'utf8');
  const r = await h.migrateLegacyMode({ force: true, backupRoot: path.join(h.temp, 'bk') });
  ok(r.migrated === false, '未知值不迁移');
  ok(Array.isArray(r.unknown) && r.unknown.includes('garbage'), '未知值被报告出来');
  ok(fs.readFileSync(modeFile, 'utf8') === before, '未知值不写盘、保留现场');
  ok(!fs.existsSync(path.join(h.temp, 'bk')), '未知值不建备份');
  ok(h.getMode() === 'reserved2', '未知值下照常按 reserved2 运行');
});

// ── 6. ownerQQ：DSH 设置 user 层优先，空串不覆盖 config ─────────────────────
await withMode(undefined, async (h) => {
  h.cfg.ownerQQ = 20002;
  h.api.settings.describe = async () => ({
    result: { ok: true, value: { namespaces: [{ ns: 'qq-mode', value: { mode: 'reserved2', ownerQQ: 30003 }, user: { ownerQQ: '' } }] } },
  });
  await h.migrateLegacyMode({ force: true, backupRoot: path.join(h.temp, 'bk') });
  ok(h.cfg.ownerQQ === 20002, 'user 层空串不覆盖 config.json 的 ownerQQ');
  h.api.settings.describe = async () => ({
    result: { ok: true, value: { namespaces: [{ ns: 'qq-mode', value: { mode: 'reserved2' }, user: { ownerQQ: '40004' } }] } },
  });
  await h.migrateLegacyMode({ force: true, backupRoot: path.join(h.temp, 'bk') });
  ok(h.cfg.ownerQQ === 40004, 'user 层显式 ownerQQ 生效');
});

// ── 7. 控制台 POST /api/mode：只读 ──────────────────────────────────────────
async function postMode(h, body) {
  const server = h.startConsoleServer();
  // P60-R18 修：夹具里的 console server 在 harness 装配时就已 listen（并 unref），
  // 于是 "listening" 事件可能早于这里发出；原来无条件 `once('listening')` 会永远悬空
  // （Node 报 unsettled top-level await，exit 13）。改成：已监听直接用；没监听就等一个
  // 有界的 ref'd 计时器并兜底自己 listen 一次，端口用随机口。断言一条不改。
  if (!server.listening) {
    await Promise.race([
      new Promise((resolve) => server.once('listening', resolve)),
      new Promise((resolve) => setTimeout(resolve, 1500)),
    ]);
  }
  if (!server.listening) {
    server.listen(0, '127.0.0.1');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  try {
    return await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1', port: server.address().port, path: '/api/mode', method: 'POST',
        headers: { 'x-console-token': 'fixture-console-token', 'content-type': 'application/json' },
      }, (res) => {
        let raw = '';
        res.on('data', (chunk) => { raw += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : null }));
      });
      req.on('error', reject);
      req.setTimeout(5000, () => req.destroy(new Error('fixture timeout')));
      req.end(JSON.stringify(body));
    });
  } finally { await new Promise((resolve) => server.close(resolve)); }
}

await withMode(undefined, async (h) => {
  const modeFile = path.join(h.temp, 'state', 'mode.json');
  const ok200 = await postMode(h, { mode: 'reserved2' });
  ok(ok200.status === 200 && ok200.body?.readonly === true, 'reserved2 → 200 只读');
  ok(!fs.existsSync(modeFile), '只读端点不写 state/mode.json');
  const sim = await postMode(h, { mode: 'simulation' });
  ok(sim.status === 200 && sim.body?.mode === 'reserved2', 'simulation 视为 reserved2（只读）');
  for (const legacy of ['chat', 'reserved', 'closed-agent']) {
    const res = await postMode(h, { mode: legacy });
    ok(res.status === 409 && res.body?.code === 'MODE_RETIRED', `${legacy} → 409 MODE_RETIRED`);
  }
  for (const bad of ['nope', '']) {
    const res = await postMode(h, { mode: bad });
    ok(res.status === 400 && res.body?.code === 'MODE_INVALID', `非法值 ${JSON.stringify(bad)} → 400 MODE_INVALID`);
  }
  ok(!fs.existsSync(modeFile), '任何控制台提交都不写盘');
});

console.log(`\n✅ test-mode-simplify 通过（${passed} 项断言）`);
