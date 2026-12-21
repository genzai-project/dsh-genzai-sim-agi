/**
 * @file src/subsystems/workspace.js
 * @role 四个子系统共用的 DSH 工作区登记：canonical 路径、旧 junction 登记迁移、标题唯一。
 * @exports workspaceStorePath, readWorkspaceStore, listWorkspaceEntries, findWorkspaceBySession,
 *          findWorkspaceByPath, findWorkspaceByCanonicalPath, ensureWorkspace,
 *          ensureSubsystemWorkspace, migrateWorkspaceSet, renameWorkspace, deleteWorkspace,
 *          backupWorkspaceStore
 * @depends node:fs, node:path
 * @note DSH 把 workspace 路径按 realpath 存；旧记录可能还是 junction 拼写
 *       `...\state\qq-agents`。`attachSession` 会拿 realpath cwd 与 record.path 比字符串，
 *       旧记录永远对不上。这里统一迁移到 canonical 并删掉旧登记（只删登记，不删会话/目录）。
 */
import fs from 'node:fs';
import path from 'node:path';

export function workspaceStorePath(dshHome) {
  return path.join(String(dshHome || ''), 'storages', 'workspace.json');
}

export function readWorkspaceStore(dshHome) {
  try {
    const raw = JSON.parse(fs.readFileSync(workspaceStorePath(dshHome), 'utf8'));
    return raw && typeof raw === 'object' ? raw : null;
  } catch {
    return null;
  }
}

export function listWorkspaceEntries(store) {
  const table = store?.tables?.workspaces;
  if (!table || typeof table !== 'object') return [];
  return Object.entries(table)
    .filter(([, value]) => value && typeof value === 'object')
    .map(([workspaceId, value]) => ({
      workspaceId,
      path: String(value.path ?? ''),
      title: String(value.title ?? ''),
      sessionIds: Array.isArray(value.sessionIds) ? value.sessionIds.map(String) : [],
      updatedAt: String(value.updatedAt ?? ''),
    }));
}

function normalizePath(value) {
  return String(value ?? '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

function realPathOf(value) {
  try {
    return normalizePath(fs.realpathSync.native ? fs.realpathSync.native(value) : fs.realpathSync(value));
  } catch {
    return normalizePath(value);
  }
}

export function findWorkspaceBySession(store, sessionId) {
  const id = String(sessionId ?? '').trim();
  if (!id) return null;
  return listWorkspaceEntries(store).find((item) => item.sessionIds.includes(id)) || null;
}

/** 只找路径字符串已经就是 realpath 的 canonical 登记，不退回旧拼写。 */
export function findWorkspaceByCanonicalPath(store, workspacePath) {
  const target = String(workspacePath ?? '').trim();
  if (!target) return null;
  const canonical = realPathOf(target);
  return listWorkspaceEntries(store).find((item) => normalizePath(item.path) === canonical) || null;
}

export function findWorkspaceByPath(store, workspacePath) {
  const target = String(workspacePath ?? '').trim();
  if (!target) return null;
  const exact = normalizePath(target);
  const real = realPathOf(target);
  const entries = listWorkspaceEntries(store);
  // 先认 canonical（realpath）路径：`state` 是 junction 时，旧条目存的是
  // `...\state\qq-agents`，新条目存的是 `...\data\state\qq-agents`。
  // 旧条目会让 DSH 在 attachSession 时因 record.path 未归一化而拒绝会话。
  return entries.find((item) => normalizePath(item.path) === real)
    || entries.find((item) => normalizePath(item.path) === exact)
    || entries.find((item) => realPathOf(item.path) === real)
    || null;
}

const RENAME_CALLS = [
  (controller, workspaceId, title) => controller.rename(workspaceId, title),
  (controller, workspaceId, title) => controller.rename({ workspaceId, title }),
  (controller, workspaceId, title) => controller.rename({ id: workspaceId, title }),
  (controller, workspaceId, title) => controller.rename({ workspaceId, name: title }),
  (controller, workspaceId, title) => controller.rename({ id: workspaceId, name: title }),
];

/** 兼容 GUI 位置参数与宿主对象参数；成功一次就停。 */
export async function renameWorkspace(controller, workspaceId, title, { log = () => {} } = {}) {
  const id = String(workspaceId ?? '').trim();
  const name = String(title ?? '').trim();
  if (!id || !name || typeof controller?.rename !== 'function') return false;
  let lastError = null;
  for (const call of RENAME_CALLS) {
    try {
      const result = await call(controller, id, name);
      if (result?.ok === false) { lastError = result; continue; }
      return true;
    } catch (error) {
      lastError = error;
    }
  }
  log(`[workspace] 工作区改名失败 ${id} → ${name}：${String(lastError?.message ?? lastError ?? '未知')}`);
  return false;
}

/** 只删工作区登记，不删目录/会话文件；兼容 GUI 位置参数与宿主对象参数。 */
export async function deleteWorkspace(controller, workspaceId, { log = () => {} } = {}) {
  const id = String(workspaceId ?? '').trim();
  if (!id || typeof controller?.delete !== 'function') return false;
  const calls = [
    () => controller.delete(id),
    () => controller.delete({ workspaceId: id }),
    () => controller.delete({ id }),
  ];
  let lastError = null;
  for (const call of calls) {
    try {
      const result = await call();
      if (result?.ok === false) { lastError = result; continue; }
      return true;
    } catch (error) {
      lastError = error;
    }
  }
  log(`[workspace] 旧工作区登记删除失败 ${id}：${String(lastError?.message ?? lastError ?? '未知')}`);
  return false;
}

/** 只在真正要动登记前留一份，便于主人回看/回滚。 */
export function backupWorkspaceStore(dshHome) {
  const file = workspaceStorePath(dshHome);
  try {
    if (!fs.existsSync(file)) return false;
    fs.copyFileSync(file, `${file}.genzai-bak`);
    return true;
  } catch {
    return false;
  }
}

function uniqueRetiredTitle(base, entries) {
  const taken = new Set(entries.map((item) => item.title));
  const safeBase = String(base ?? '').trim() || '旧工作区';
  let candidate = `${safeBase}（旧）`;
  let index = 2;
  while (taken.has(candidate)) {
    candidate = `${safeBase}（旧${index}）`;
    index += 1;
  }
  return candidate;
}

/**
 * 删掉同一物理目录下的所有旧登记（canonical 之外）。
 * 删除失败时退化为改名「（旧）」，至少把标题让出来；绝不删目录/会话文件。
 */
async function retireLegacyWorkspaces({ controller, dshHome, canonicalId, targetReal, log }) {
  const entries = listWorkspaceEntries(readWorkspaceStore(dshHome));
  const legacy = entries.filter((item) => (
    item.workspaceId !== canonicalId && realPathOf(item.path) === targetReal
  ));
  if (!legacy.length) return true;
  backupWorkspaceStore(dshHome);
  for (const item of legacy) {
    const deleted = await deleteWorkspace(controller, item.workspaceId, { log });
    if (deleted) continue;
    const current = listWorkspaceEntries(readWorkspaceStore(dshHome));
    const retired = uniqueRetiredTitle(item.title, current);
    const renamed = await renameWorkspace(controller, item.workspaceId, retired, { log });
    if (!renamed) return false;
  }
  return true;
}

/**
 * 保证某目录有一条 canonical 工作区登记，并让它的标题正确。
 * - 已有会话挂在旧登记：迁移到 canonical；
 * - 只有旧 junction 登记：建 canonical 新登记，旧登记让名后删除；
 * - 已有 canonical：只清理同物理目录的旧登记，再修标题；
 * - 没有登记：创建 canonical。
 * @returns {Promise<string>} workspaceId
 */
export async function ensureWorkspace({
  controller, dshHome, workspacePath, title = '', sessionId = '', log = () => {},
} = {}) {
  const target = String(workspacePath ?? '').trim();
  if (!controller?.create || !target) return null;
  fs.mkdirSync(target, { recursive: true });
  const targetReal = realPathOf(target);
  const store = readWorkspaceStore(dshHome);
  const bySession = findWorkspaceBySession(store, sessionId);
  const canonicalEntry = findWorkspaceByCanonicalPath(store, target);
  const existing = bySession || canonicalEntry || findWorkspaceByPath(store, target);

  let canonicalId = '';
  if (existing && normalizePath(existing.path) === targetReal) canonicalId = existing.workspaceId;
  if (!canonicalId && canonicalEntry) canonicalId = canonicalEntry.workspaceId;
  if (!canonicalId) {
    const value = await controller.create({ path: target });
    const workspace = value?.workspace ?? value?.data?.workspace ?? value;
    canonicalId = String(workspace?.workspaceId ?? workspace?.id ?? '').trim();
    if (!canonicalId) throw new Error('workspace.create 没有返回 workspaceId');
  }

  // 先清理同物理目录的旧登记，解决：
  // ① 旧路径 attachSession 永远失败；② 旧标题占着 GENZAI-* 导致新登记改名冲突。
  await retireLegacyWorkspaces({
    controller, dshHome, canonicalId, targetReal, log,
  });

  const wantedTitle = String(title ?? '').trim();
  if (wantedTitle) {
    // P64-R15：标题已经是目标值就不再调 rename。宿主每次启动都改名会在 GUI 里留下
    // “重命名”记录，并跟仍在运行的旧进程抢 store 写（真实现场表现为重复冒出旧工作区）。
    const current = listWorkspaceEntries(readWorkspaceStore(dshHome))
      .find((item) => item.workspaceId === canonicalId);
    if (!current || current.title !== wantedTitle) {
      await renameWorkspace(controller, canonicalId, wantedTitle, { log });
    }
  }
  return canonicalId;
}

/** 兼容旧名；四个子系统都走这一个入口。 */
export const ensureSubsystemWorkspace = ensureWorkspace;

/**
 * 启动时一次性修所有已知子系统目录，避免“哪个系统先跑才修哪个”。
 * items: [{ path, title }]；失败只记日志，不阻断启动。
 */
export async function migrateWorkspaceSet({ controller, dshHome, items = [], log = () => {} } = {}) {
  if (!controller?.create || !Array.isArray(items)) return { ok: false, migrated: [] };
  backupWorkspaceStore(dshHome);
  const migrated = [];
  for (const item of items) {
    const workspacePath = String(item?.path ?? '').trim();
    if (!workspacePath) continue;
    try {
      await ensureWorkspace({
        controller,
        dshHome,
        workspacePath,
        title: String(item?.title ?? '').trim(),
        log,
      });
      migrated.push({ path: workspacePath, ok: true });
    } catch (error) {
      const message = String(error?.message ?? error);
      log(`[workspace] 工作区迁移失败 ${workspacePath}：${message}`);
      migrated.push({ path: workspacePath, ok: false, error: message });
    }
  }
  return { ok: migrated.every((item) => item.ok), migrated };
}
