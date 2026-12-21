#!/usr/bin/env node
/**
 * P52-R15-F4：清理僵尸命令（running 超过 24h 且一次心跳都没有）。
 *
 * 用法：
 *   node scripts/legacy/cleanup-stale-commands.mjs                  # 只读预演（默认）；不写盘
 *   node scripts/legacy/cleanup-stale-commands.mjs --apply          # 先备份 commands.json，再取消
 *   node scripts/legacy/cleanup-stale-commands.mjs --hours=24       # 门槛（默认 24）
 *   node scripts/legacy/cleanup-stale-commands.mjs --character char-mw0l2w0q [--json]
 *
 * 规则（与 src/subsystems/commands.js 的 reapStaleCommands 完全一致）：
 *   · 只处理 state==='running'、lastHeartbeatAt 为空、updatedAt 早于 cutoff 的命令；
 *   · state → cancelled，transition 记 `stale cleanup (>24h, no heartbeat)`（by:'system'），
 *     goal/result/审批等字段原样保留；重复跑幂等；
 *   · 有 lastHeartbeatAt 或 <24h 的 running 不动（例如重启后要重派的 0163）；
 *   · --apply 前把整份 commands.json 备份到 `data/backups/commands-p52-<stamp>/commands.json`；
 *   · 不自动同步 kernel.tasks：宿主下次 reconcile/kernelPump 会按命令表重建（mergedKernelTasks）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { dataPaths, resolveDataHome } from '../../src/data-home.js';
import { commandsPath, readCommands, reapStaleCommands } from '../../src/subsystems/commands.js';

const argv = process.argv.slice(2);
const APPLY = argv.includes('--apply');
const JSON_OUT = argv.includes('--json');
const argValue = (name, fallback = '') => {
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
};
const hoursArg = Number(argValue('--hours', '24'));
const HOURS = Number.isFinite(hoursArg) && hoursArg > 0 ? hoursArg : 24;
const requestedCharacter = String(argValue('--character', '')).trim();
const data = dataPaths(resolveDataHome());
const CHARS = data.characters;

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

const character = (() => {
  if (requestedCharacter) {
    const dir = path.join(CHARS, requestedCharacter);
    if (!fs.existsSync(path.join(dir, 'character.json'))) return { error: `找不到角色：${requestedCharacter}` };
    return { id: requestedCharacter, dir };
  }
  const current = readJson(path.join(CHARS, 'current.json'), null);
  const id = String(current?.id ?? '').trim();
  if (!id) return { error: '没有 current.json 指定的当前角色；用 --character <id> 指定' };
  const dir = path.join(CHARS, id);
  if (!fs.existsSync(path.join(dir, 'character.json'))) return { error: `当前角色目录不完整：${id}` };
  return { id, dir };
})();

if (character.error) {
  console.error(character.error);
  process.exit(2);
}

const file = commandsPath(character.dir);
if (!fs.existsSync(file)) {
  console.error(`没有命令表：${file}`);
  process.exit(2);
}

const now = Date.now();
const cutoff = now - HOURS * 3600_000;
const preview = reapStaleCommands(character.dir, { olderThanHours: HOURS, now, dryRun: true });
const previewSet = new Set(preview.ids);
const running = readCommands(character.dir).items.filter((item) => item.state === 'running');

const rows = running.map((item) => {
  const updatedAt = Date.parse(String(item.updatedAt ?? ''));
  const ageHours = Number.isFinite(updatedAt) ? Math.max(0, (now - updatedAt) / 3600_000) : null;
  const heartbeat = String(item.lastHeartbeatAt ?? '').trim();
  return {
    id: item.id,
    target: item.target,
    goal: String(item.goal ?? '').slice(0, 60),
    updatedAt: item.updatedAt,
    ageHours: ageHours === null ? null : Math.round(ageHours * 10) / 10,
    lastHeartbeatAt: heartbeat,
    willCancel: previewSet.has(item.id),
    reason: previewSet.has(item.id)
      ? `running ${Math.round((ageHours ?? 0) * 10) / 10}h，无心跳`
      : heartbeat
        ? '有 lastHeartbeatAt，不动'
        : ageHours !== null && ageHours < HOURS
          ? `只有 ${Math.round(ageHours * 10) / 10}h，未到 ${HOURS}h`
          : '跳过（时间不可解析或未达门槛）',
  };
});

const report = {
  character: character.id,
  mode: APPLY ? 'apply' : 'dry-run',
  commandsFile: file,
  hours: HOURS,
  running: running.length,
  willCancel: preview.cancelled,
  scanned: preview.scanned,
  skipped: preview.skipped,
  ids: preview.ids,
  rows,
  backup: '',
  applied: 0,
};

let applied = null;
if (APPLY && preview.cancelled > 0) {
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(data.backups, `commands-p52-${stamp}`);
  const backupFile = path.join(backupDir, 'commands.json');
  try {
    fs.mkdirSync(backupDir, { recursive: true });
    fs.copyFileSync(file, backupFile);
    report.backup = backupFile;
  } catch (error) {
    console.error(`备份失败（未改动命令表）：${String(error?.message ?? error)}`);
    process.exit(1);
  }
  applied = reapStaleCommands(character.dir, { olderThanHours: HOURS, now, dryRun: false });
  if (!applied.ok) {
    console.error(`清理失败（备份在 ${backupFile}）：${applied.error || applied.code}`);
    process.exit(1);
  }
  report.applied = applied.cancelled;
  report.afterRunning = readCommands(character.dir).items.filter((item) => item.state === 'running').length;
}

if (JSON_OUT) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`僵尸命令清理（${report.mode}）· 角色 ${report.character}`);
  console.log(`  门槛 ${HOURS}h；命令表 running ${report.running} 条；扫描 ${report.scanned} / 将取消 ${report.willCancel} / 保留 ${report.skipped}`);
  if (rows.length) {
    console.log('  明细：');
    for (const row of rows) {
      console.log(`    ${row.willCancel ? '✂' : '·'} ${row.id} [${row.target}] ${row.ageHours ?? '?'}h ${row.willCancel ? '将取消' : '保留'} — ${row.reason}`);
      console.log(`        ${row.goal}`);
    }
  }
  if (APPLY) {
    if (preview.cancelled === 0) console.log('  没有可清理的命令，未写盘。');
    else {
      console.log(`  ✅ 已取消 ${report.applied} 条；备份：${report.backup}`);
      console.log(`  现在 running ${report.afterRunning} 条。kernel.tasks 由宿主下次 reconcile 重建。`);
    }
  } else {
    console.log('  （dry-run）没有写盘。确认后加 --apply；应用前会备份到 data/backups/commands-p52-<stamp>/。');
  }
}
