// @domain docs
// 清理测试残留：假会话/假额度/占位 key/临时 routeFile（临时 data home，不碰真实数据）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanDataHome, FIXTURE_SESSION_IDS } from './clean-test-artifacts.mjs';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-clean-artifacts-'));
const write = (name, value) => fs.writeFileSync(path.join(home, name), `${JSON.stringify(value, null, 2)}\n`, 'utf8');

try {
  const now = Date.now();
  write('token-usage-state.json', {
    version: 1,
    day: '2026-11-22',
    updatedAt: now,
    categories: {
      main: { cost: 0.28, tokens: 220000 },
      qq: { cost: 1.4, tokens: 1100000 },
      bili: { cost: 3.22, tokens: 2530000 },
      work: { cost: 0.14, tokens: 110000 },
      other: { cost: 0.7, tokens: 550000 },
    },
    sessions: {
      ...Object.fromEntries(FIXTURE_SESSION_IDS.map((id, i) => [id, {
        category: ['main', 'qq', 'bili', 'work', 'other'][i % 5],
        dayTokens: 110000, dayCost: 0.14,
      }])),
      'real-main-1': { category: 'main', dayTokens: 500, dayCost: 0.001, seen: {} },
      'real-qq-1': { category: 'qq', dayTokens: 0, dayCost: 0, seen: {} },
    },
  });
  write('token-usage-daily.json', {
    day: '2026-11-22', at: now, source: 'surfcore-plugin',
    qq: { cost: 1.4, tokens: 1100000 }, bili: { cost: 3.22, tokens: 2530000 },
    total: { cost: 5.74, tokens: 4510000 },
    sessions: { 'qq-1': 'qq', 'bili-whale-char-1': 'bili', 'real-qq-1': 'qq' },
  });
  write('token-budget.json', {
    version: 1, updatedAt: now,
    limits: {
      main: { cny: null, tokens: null }, qq: { cny: 2, tokens: null },
      bili: { cny: null, tokens: 4000000 }, work: { cny: null, tokens: null },
      other: { cny: null, tokens: null }, total: { cny: 6, tokens: null },
    },
  });
  write('token-alert.json', {
    day: '2026-11-22',
    limits: {
      main: { cny: 7, tokens: null }, qq: { cny: 4, tokens: null },
      bili: { cny: 2, tokens: null }, work: { cny: 10, tokens: null },
      other: { cny: 1, tokens: null }, total: { cny: 15, tokens: null },
    },
  });
  write('model-keys.json', { version: 1, bySystem: { work: { key: 'sk-system-work' } } });
  write('token-keys.json', {
    version: 1, routeAppliedAt: now, routeFile: 'C:\\Temp\\genzai-token-keys-x\\profiles\\demo\\cordis.patch.yml',
    systems: {
      main: { mode: 'route', previousModel: '', lastTest: null },
      qq: { mode: 'default', previousModel: '', lastTest: null },
      bili: { mode: 'route', previousModel: '', lastTest: null },
      work: { mode: 'route', previousModel: '', lastTest: null },
    },
  });
  write('bridge.json', {
    subsystems: Object.fromEntries(['main', 'qq', 'bili', 'work'].map((id) => [id, { model: `genzai-${id}/deepseek-flash` }])),
  });

  const preview = cleanDataHome({ dataHome: home, dshHome: path.join(home, 'dsh') });
  assert.equal(preview.changed, true, '有残留时必须报告');
  assert.deepEqual(preview.removed.sort(), [...FIXTURE_SESSION_IDS].sort(), '只移除六个夹具');

  const applied = cleanDataHome({ dataHome: home, dshHome: path.join(home, 'dsh'), apply: true });
  assert.equal(applied.ok, true);
  assert.ok(applied.backup && fs.existsSync(applied.backup), '写前必须备份');

  const state = JSON.parse(fs.readFileSync(path.join(home, 'token-usage-state.json'), 'utf8'));
  assert.equal(Object.keys(state.sessions).some((id) => FIXTURE_SESSION_IDS.includes(id)), false, '夹具会话已移除');
  assert.equal(state.sessions['real-main-1'].dayTokens, 500, '真实会话保留');
  assert.equal(state.categories.main.tokens, 500, '分类按剩余会话重算');
  assert.equal(state.categories.qq.tokens, 0);

  const daily = JSON.parse(fs.readFileSync(path.join(home, 'token-usage-daily.json'), 'utf8'));
  assert.equal(daily.sessions['qq-1'], undefined, 'daily 会话表去掉夹具');
  assert.equal(daily.main.tokens, 500, 'daily 与 state 一致');
  assert.equal(daily.total.tokens, 500);

  const budget = JSON.parse(fs.readFileSync(path.join(home, 'token-budget.json'), 'utf8'));
  assert.equal(budget.limits.total.cny, 15, '额度用测试前的快照恢复');
  assert.equal(budget.limits.bili.cny, 2);

  const keys = JSON.parse(fs.readFileSync(path.join(home, 'model-keys.json'), 'utf8'));
  assert.deepEqual(keys.bySystem, {}, '占位 key 清掉');

  const meta = JSON.parse(fs.readFileSync(path.join(home, 'token-keys.json'), 'utf8'));
  assert.equal(String(meta.routeFile).includes('Temp'), false, '临时 routeFile 修掉');
  assert.equal(meta.routeAppliedAt, 0);
  assert.equal(meta.systems.qq.mode, 'route', '模式与真实 config 对齐');
  assert.equal(fs.existsSync(path.join(home, 'token-alert.json')), false, '旧提醒删掉');

  assert.equal(cleanDataHome({ dataHome: home, dshHome: path.join(home, 'dsh'), apply: true }).changed, false, '幂等');
  console.log('🎉 测试残留清理通过');
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
