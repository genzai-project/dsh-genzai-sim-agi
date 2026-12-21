#!/usr/bin/env node
/**
 * test-bridge-status-fields.mjs —— P60-R16：把 `/api/status` 的字段路径/类型固化成门禁快照。
 *
 * 为什么需要：R7 把「通道健康/重连」整块搬出 `src/bridge.js` 时，用临时脚本
 * `_work/P60/_tools/status-schema.mjs` 前后各跑一次 diff，证明 72 个字段一字未变。
 * 临时脚本会丢；这里把它固化成门禁——以后谁再拆/改 `/api/status`，字段少一个、
 * 类型变一个、或悄悄加一个，都会红。
 *
 * 做法：用 `scripts/audit-bridge-harness.mjs` 起夹具桥接（临时目录 + 假网关，
 * 不连真 QQ/DSH），按控制台令牌请求真实 `/api/status`，把响应归一成
 * `"$.path = type1|type2"`（数组元素记 `[]`、对象键排序），与
 * `scripts/fixtures/bridge-status-schema.json` 逐项比对。
 *
 * 只有评审确认字段变化后，维护者才跑 `--update` 重写快照（正常门禁只读）：
 *   node scripts/test-bridge-status-fields.mjs            # 门禁
 *   node scripts/test-bridge-status-fields.mjs --update   # 重写快照（写文件，需说明理由）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = path.join(ROOT, 'scripts', 'fixtures', 'bridge-status-schema.json');
const EXPECTED_COUNT = 72;
const UPDATE = process.argv.includes('--update');

/** `/api/status` JSON → 排序后的 "路径 = 类型" 列表。 */
export function normalizeStatusSchema(body) {
  const out = new Map();
  const add = (route, type) => {
    const types = out.get(route) ?? new Set();
    types.add(type);
    out.set(route, types);
  };
  const walk = (value, route) => {
    const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
    add(route, type);
    if (Array.isArray(value)) {
      for (const item of value) walk(item, `${route}[]`);
    } else if (type === 'object') {
      for (const key of Object.keys(value).sort()) walk(value[key], `${route}.${key}`);
    }
  };
  walk(body, '$');
  return [...out.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([route, types]) => `${route} = ${[...types].sort().join('|')}`);
}

const h = await bridgeHarness();
try {
  const server = h.startConsoleServer();
  await new Promise((resolve, reject) => {
    if (server.listening) return resolve();
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const port = server.address().port;
  const res = await fetch(`http://127.0.0.1:${port}/api/status`, {
    headers: { host: `127.0.0.1:${port}`, 'x-console-token': 'fixture-console-token' },
  });
  assert.equal(res.status, 200, `/api/status 应 200，实际 ${res.status}`);
  const body = await res.json();
  assert.ok(body && typeof body === 'object' && !Array.isArray(body), '/api/status 应返回对象');

  const schema = normalizeStatusSchema(body);
  const paths = schema.map((line) => line.slice(0, line.indexOf(' = ')));
  assert.equal(new Set(paths).size, paths.length, '归一化后的字段路径不允许重复');

  if (UPDATE) {
    fs.mkdirSync(path.dirname(FIXTURE), { recursive: true });
    fs.writeFileSync(FIXTURE, `${JSON.stringify({ count: schema.length, source: 'GET /api/status（夹具桥接）', fields: schema }, null, 2)}\n`, 'utf8');
    console.log(`✏️ 已重写字段快照：${schema.length} 个字段 → ${path.relative(ROOT, FIXTURE)}`);
  }

  const expected = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
  const baseline = Array.isArray(expected.fields) ? expected.fields : [];
  assert.equal(expected.count, baseline.length, `快照 count=${expected.count} 与条目数 ${baseline.length} 不一致`);
  assert.equal(baseline.length, EXPECTED_COUNT, `快照基线应为 ${EXPECTED_COUNT} 个字段，实际 ${baseline.length}（评审后 --update）`);
  assert.equal(schema.length, EXPECTED_COUNT, `/api/status 字段数应为 ${EXPECTED_COUNT}，实际 ${schema.length}`);
  const missing = baseline.filter((line) => !schema.includes(line));
  const extra = schema.filter((line) => !baseline.includes(line));
  assert.deepEqual(missing, [], `字段/类型丢失：\n${missing.join('\n')}`);
  assert.deepEqual(extra, [], `字段/类型新增或改变（评审后跑 --update）：\n${extra.join('\n')}`);

  console.log(`✅ /api/status 字段快照：${schema.length}/${baseline.length} 个路径 + 类型逐项一致`);
  console.log('   断言：状态码 200 / 响应是对象 / 路径唯一 / 基线 72 / 实际 72 / 丢失 0 / 新增 0');
} finally {
  await h.close();
}
