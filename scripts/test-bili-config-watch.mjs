// P49-R5：`watch.*` 配置（默认/归一/模板/CLI 读取顺序 flag > watch.* > 档位）。
// 不写真实 data/；纯函数 + 模板 JSON。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULTS, normalizeWatchConfig } from '../plugins/dsh-genzai-sim-agi/tools/lib/config.mjs';
import { applyWatchDefaults } from '../plugins/dsh-genzai-sim-agi/tools/lib/frame-plan.mjs';
import { normalizeBiliConfig } from '../plugins/dsh-genzai-sim-agi/lib/store.js';

const ROOT = path.resolve('.');

// ── 默认 ──
assert.deepEqual(DEFAULTS.watch, { hd: false, budget: 0, maxCells: 0 }, 'config.mjs 默认 watch = false/0/0');
assert.deepEqual(normalizeWatchConfig(undefined), { hd: false, budget: 0, maxCells: 0 }, '缺省归一');
assert.deepEqual(normalizeWatchConfig({ hd: true, budget: 300000, maxCells: 9 }), { hd: true, budget: 300000, maxCells: 9 }, '合法值保留');
assert.deepEqual(normalizeWatchConfig({ hd: 'yes', budget: -5, maxCells: 'x' }), { hd: false, budget: 0, maxCells: 0 }, '非法值收敛');
assert.deepEqual(normalizeWatchConfig({ budget: 9_999_999, maxCells: 99 }), { hd: false, budget: 1_400_000, maxCells: 24 }, '上限收敛（1.4M / 24）');
assert.deepEqual(normalizeWatchConfig({ hd: 1, budget: '123.6', maxCells: '5.4' }), { hd: false, budget: 124, maxCells: 5 }, '数字字符串取整；hd 只认 true');

// ── store.normalizeBiliConfig 也归一（保存/UI 读取同一口径）──
{
  const cfg = normalizeBiliConfig({ watch: { hd: true, budget: 1, maxCells: 3 } });
  assert.deepEqual(cfg.watch, { hd: true, budget: 1, maxCells: 3 }, 'normalizeBiliConfig 保留合法 watch');
  const bad = normalizeBiliConfig({ watch: { hd: 'yes', budget: -1, maxCells: 999 } });
  assert.deepEqual(bad.watch, { hd: false, budget: 0, maxCells: 24 }, 'normalizeBiliConfig 收敛非法 watch');
  const missing = normalizeBiliConfig({});
  assert.deepEqual(missing.watch, { hd: false, budget: 0, maxCells: 0 }, 'normalizeBiliConfig 补默认 watch');
}

// ── bili 配置模板同步 ──
{
  const template = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugins/dsh-genzai-sim-agi/tools/templates/config.example.json'), 'utf8'));
  assert.deepEqual(template.watch, { hd: false, budget: 0, maxCells: 0 }, 'bili 模板含 watch 默认');
  assert.equal(typeof template._watch_readme, 'string', 'bili 模板有 watch 说明');
}

// ── CLI 读取顺序：flag > watch.* > 档位（null）──
assert.deepEqual(applyWatchDefaults({}, {}), { hd: false, budget: null, maxCells: null }, '都没有 = 交给档位');
assert.deepEqual(
  applyWatchDefaults({}, { hd: true, budget: 300000, maxCells: 9 }),
  { hd: true, budget: 300000, maxCells: 9 },
  'watch.* 生效',
);
assert.deepEqual(
  applyWatchDefaults({ hd: false, budget: 500000, maxCells: 3 }, { hd: true, budget: 300000, maxCells: 9 }),
  { hd: true, budget: 500000, maxCells: 3 },
  'flag 的 budget/maxCells 覆盖 watch.*；hd 是或（--hd 只开不关）',
);
assert.deepEqual(applyWatchDefaults({ budget: 0, maxCells: 0 }, { budget: 300000, maxCells: 9 }), { hd: false, budget: 300000, maxCells: 9 }, '0/null 视为未给，回 watch.*');
assert.deepEqual(applyWatchDefaults({ hd: true }, {}), { hd: true, budget: null, maxCells: null }, '--hd 单独可开');

// ── 静态接线（P53-R3 拆层后：薄壳 watch-cli + pipeline）──
{
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const shell = read('plugins/dsh-genzai-sim-agi/tools/lib/video/watch-cli.mjs');
  const pipeline = read('plugins/dsh-genzai-sim-agi/tools/lib/video/pipeline.mjs');
  assert.ok(shell.includes('normalizeWatchConfig(config().watch)'), 'watch-cli 读 config().watch');
  assert.ok(shell.includes('applyWatchDefaults({ hd: args.hd, budget: args.budget, maxCells: args.maxCells }'), 'watch-cli 接 applyWatchDefaults');
  assert.ok(pipeline.includes('const hd = watchOpts.hd') && pipeline.includes('watchOpts.maxCells') && pipeline.includes('watchOpts.budget'), 'pipeline 档位用 watchOpts');
  assert.ok(shell.includes('Boolean(watchOpts.hd || args.at || args.cell)'), 'watch.hd=true 时也走高源码');
}

console.log('✅ test-bili-config-watch: watch.* 默认/归一/模板/读取顺序通过');
