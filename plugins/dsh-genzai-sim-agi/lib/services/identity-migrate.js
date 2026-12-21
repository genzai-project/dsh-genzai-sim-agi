/**
 * @file plugins/dsh-genzai-sim-agi/lib/services/identity-migrate.js
 * @role P60-R8：插件 activate 时**一次性**运行身份迁移（以前台为准把 `current.json` 写成镜像）
 * @exports createIdentityMigration
 * @depends node:fs, node:path（备份/写盘由注入的 writeCurrentMirror 做）
 *
 * 三态（判定顺序）：
 *   1) fleet.json 缺失/坏 JSON → 不动作（旧行为：读 current.json，与 R7 之前逐字相同）；
 *   2) `foregroundId` 为空或等于镜像 id → 一致，不动作；
 *   3) 不一致且前台角色存在且 `enabled === true` → 备份 `data/backups/current-<ts>.json`
 *      → 以前台为准写回 `current.json`（epoch 沿用镜像）→ 记一条 L1 `identity-migrated`；
 *   4) 不一致但前台角色被删/停用 → **不写 current.json**，只记一条 L1 `identity-migrate-skipped`，
 *      再用 fleet.js 自己的 `reconcile()`（既有归一化）把名册收回 current（不写第二套规则）。
 *
 * @ai 改这个文件前：① 这是 activate 的一次性动作，不要在每次读身份时跑；
 *     ② “前台是否有效”只认 fleet.snapshot()（= fleet.js 的归一化结果），别在这里重写 enabled/上限判断；
 *     ③ 备份失败就不写（宁可不迁移，也不能没有回退点）；④ 事件 evidence 不带路径/令牌。
 */
import fs from 'node:fs';
import path from 'node:path';

function stamp(at) {
  return new Date(at).toISOString().replace(/[:.]/g, '-');
}

/** 备份只保留最近 N 份 `current-*.json`（按 mtime）。 */
function pruneBackups(dir, keep) {
  try {
    const items = fs.readdirSync(dir)
      .filter((name) => /^current-.*\.json$/.test(name))
      .map((name) => ({ name, at: (() => { try { return fs.statSync(path.join(dir, name)).mtimeMs; } catch { return 0; } })() }))
      .sort((a, b) => b.at - a.at);
    for (const item of items.slice(Math.max(1, Number(keep) || 50))) {
      try { fs.unlinkSync(path.join(dir, item.name)); } catch {}
    }
  } catch {}
}

export function createIdentityMigration({
  fleet = null,
  readStoredCurrent = null,
  writeCurrentMirror = null,
  currentFile = '',
  backupDir = '',
  gateEvents = null,
  now = () => Date.now(),
  pluginLog = () => {},
  backupKeep = 50,
} = {}) {
  if (!fleet || typeof fleet.snapshot !== 'function' || typeof fleet.raw !== 'function') {
    throw new TypeError('createIdentityMigration: 缺少 fleet（需要 snapshot/raw）');
  }
  if (typeof readStoredCurrent !== 'function') throw new TypeError('createIdentityMigration: 缺少 readStoredCurrent');
  if (typeof writeCurrentMirror !== 'function') throw new TypeError('createIdentityMigration: 缺少 writeCurrentMirror');

  function record(event, evidence, level = 'L1') {
    if (!gateEvents || typeof gateEvents.record !== 'function') return null;
    try {
      const stored = gateEvents.record({
        gate: 'identity',
        kind: 'compat',
        event,
        level,
        evidence: evidence && typeof evidence === 'object' ? evidence : {},
      });
      return stored?.id ?? stored ?? null;
    } catch (error) {
      pluginLog(`[identity] 写迁移事件失败：${String(error?.message ?? error).slice(0, 160)}`);
      return null;
    }
  }

  function backupCurrent(at) {
    if (!currentFile || !fs.existsSync(currentFile)) return { ok: true, skipped: true, path: '' };
    try {
      fs.mkdirSync(backupDir, { recursive: true });
      let target = path.join(backupDir, `current-${stamp(at)}.json`);
      if (fs.existsSync(target)) target = path.join(backupDir, `current-${stamp(at)}-${process.pid}.json`);
      fs.copyFileSync(currentFile, target);
      pruneBackups(backupDir, backupKeep);
      return { ok: true, path: target };
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
  }

  /**
   * 名册收回 current：只用 fleet.js 既有 API。
   * - `reconcile()` 只把既有 `read()` 归一化结果落盘（删掉已不存在的角色、修前台约束）；
   * - 若归一化按“前台必须启用”把旧前台重新启用了，再用 `setForeground(current)` 显式收回。
   */
  function normalizeFleetToCurrent(currentId) {
    const out = { reconciled: null, foregroundId: '' };
    try {
      if (typeof fleet.reconcile === 'function') out.reconciled = fleet.reconcile();
      else pluginLog('[identity] fleet.reconcile 未接；跳过名册归一化');
    } catch (error) {
      pluginLog(`[identity] 名册归一化失败：${String(error?.message ?? error).slice(0, 160)}`);
    }
    try {
      const snap = fleet.snapshot();
      out.foregroundId = String(snap?.foregroundId ?? '');
      if (!currentId || out.foregroundId === currentId) return out;
      const row = Array.isArray(snap?.characters) ? snap.characters.find((item) => item?.id === currentId) : null;
      if (row?.enabled === true && typeof fleet.setForeground === 'function') {
        const back = fleet.setForeground(currentId);
        if (back?.ok) out.foregroundId = currentId;
      }
    } catch (error) {
      pluginLog(`[identity] 名册收回当前角色失败：${String(error?.message ?? error).slice(0, 160)}`);
    }
    return out;
  }

  /** 跑一次；幂等：一致/缺失时什么都不写。 */
  function runOnce() {
    const at = now();
    let raw;
    try { raw = fleet.raw(); } catch (error) {
      return { ok: false, action: 'none', reason: 'fleet-read', error: String(error?.message ?? error) };
    }
    if (!raw || raw.ok !== true) {
      // fleet 缺失/坏 JSON：解析回退 current.json，行为与旧版逐字相同；不写盘。
      return { ok: true, action: 'none', reason: raw?.missing ? 'fleet-missing' : 'fleet-corrupt' };
    }

    const stored = readStoredCurrent();
    const foregroundId = String(raw.doc?.foregroundId ?? '').trim();
    if (!stored || !foregroundId) {
      return { ok: true, action: 'none', reason: stored ? 'no-foreground' : 'no-current', currentId: stored?.id ?? '', foregroundId };
    }
    if (foregroundId === stored.id) {
      return { ok: true, action: 'none', reason: 'consistent', currentId: stored.id, foregroundId };
    }

    // 前台是否有效只看 fleet.js 的归一化结果（已排除已删角色、已停用/超上限的前台）。
    let snapshot;
    try { snapshot = fleet.snapshot(); } catch { snapshot = { foregroundId: '', characters: [] }; }
    const row = Array.isArray(snapshot?.characters)
      ? snapshot.characters.find((item) => String(item?.id ?? '') === foregroundId)
      : null;
    if (!row || row.enabled !== true) {
      const reason = row ? 'foreground-disabled' : 'foreground-missing';
      const normalized = normalizeFleetToCurrent(stored.id);
      const event = record('identity-migrate-skipped', {
        from: stored.id, to: foregroundId, reason, fleetForegroundId: normalized.foregroundId,
      });
      return {
        ok: true, action: 'skipped', reason, from: stored.id, to: foregroundId,
        fleetForegroundId: normalized.foregroundId, event,
      };
    }

    const backup = backupCurrent(at);
    if (backup.ok !== true) {
      const event = record('identity-migrate-failed', { from: stored.id, to: foregroundId, reason: 'backup-failed' }, 'L2');
      return {
        ok: false, action: 'none', reason: 'backup-failed', error: backup.error,
        from: stored.id, to: foregroundId, event,
      };
    }

    // 以前台为准写回镜像；epoch 沿用 current.json，保证 QQ 会话失效判定与迁移前一致。
    let written;
    try {
      written = writeCurrentMirror(foregroundId, { now: at, epoch: stored.epoch });
    } catch (error) {
      const event = record('identity-migrate-failed', { from: stored.id, to: foregroundId, reason: 'write-failed' }, 'L2');
      return {
        ok: false, action: 'none', reason: 'write-failed',
        error: String(error?.message ?? error), from: stored.id, to: foregroundId, event,
      };
    }

    const event = record('identity-migrated', {
      from: stored.id, to: foregroundId, epoch: written?.current?.epoch ?? stored.epoch,
    });
    return {
      ok: true,
      action: 'migrated',
      from: stored.id,
      to: foregroundId,
      backup: backup.path || '',
      epoch: written?.current?.epoch ?? stored.epoch,
      event,
    };
  }

  return { runOnce, backupCurrent };
}
