#!/usr/bin/env node
/**
 * measure-gate-timings.mjs —— 门禁耗时实测（P61-R7）。
 *
 * 为什么：`docs/PROJECT-STATE.md` 是「会变的数字」唯一写处，门禁耗时也是会变的数字。
 * 本脚本实测两种日常档位（全量 8 路、快层），写 `scripts/gate-timings.json`；状态页读它。
 * 只在**换机器 / 大改门禁结构**后手工跑；不要放进全量门禁（自己跑自己 3 分钟）。
 *
 * 用法：
 *   node scripts/measure-gate-timings.mjs --write   # 实测并写 scripts/gate-timings.json
 *   node scripts/measure-gate-timings.mjs           # 只打印
 *
 * 注意：数字跟机器/负载有关（本机 18 核，8 路）。换机器重跑，别手改 JSON。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'scripts', 'gate-timings.json');
const WRITE = process.argv.includes('--write');

function run(args) {
  const startedAt = Date.now();
  const result = spawnSync(process.execPath, ['scripts/test-audit.mjs', ...args], {
    cwd: ROOT,
    stdio: 'ignore',
    timeout: 30 * 60_000,
    windowsHide: true,
  });
  return { seconds: Number(((Date.now() - startedAt) / 1000).toFixed(1)), exit: result.status };
}

console.log('实测全量（--concurrency auto --quiet）…');
const full = run(['--concurrency', 'auto', '--quiet']);
console.log(`  全量 ${full.seconds}s，exit ${full.exit}`);
console.log('实测快层（--fast --concurrency auto --quiet）…');
const fast = run(['--fast', '--concurrency', 'auto', '--quiet']);
console.log(`  快层 ${fast.seconds}s，exit ${fast.exit}`);

const now = new Date();
const pad = (n) => String(n).padStart(2, '0');
const data = {
  $comment: '门禁耗时实测（P61-R7）。换机器/大改门禁后跑 node scripts/measure-gate-timings.mjs --write；不要手改。',
  measuredAt: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
  cores: os.availableParallelism(),
  concurrency: Math.max(1, Math.min(8, os.availableParallelism() - 2)),
  fullSeconds: full.seconds,
  fastSeconds: fast.seconds,
  fullExit: full.exit,
  fastExit: fast.exit,
};

if (WRITE) {
  fs.writeFileSync(OUT, `${JSON.stringify(data, null, 2)}\n`);
  console.log(`✅ 已写 ${path.relative(ROOT, OUT)}`);
} else {
  console.log(JSON.stringify(data, null, 2));
}
