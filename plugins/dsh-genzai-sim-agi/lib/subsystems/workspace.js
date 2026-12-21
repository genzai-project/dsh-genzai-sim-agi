/**
 * @file lib/subsystems/workspace.js
 * @role 兼容入口：工作区登记/迁移逻辑已挪到 `src/subsystems/workspace.js`，宿主与桥接共用。
 * @exports workspaceStorePath, readWorkspaceStore, listWorkspaceEntries, findWorkspaceBySession,
 *          findWorkspaceByPath, findWorkspaceByCanonicalPath, ensureWorkspace,
 *          ensureSubsystemWorkspace, migrateWorkspaceSet, renameWorkspace, deleteWorkspace,
 *          backupWorkspaceStore
 * @depends ../../../../src/subsystems/workspace.js
 * @note 不要再在这里复制迁移逻辑；改一处即可同时修主循环/QQ/B站/工作。
 */
export * from '../../../../src/subsystems/workspace.js';
