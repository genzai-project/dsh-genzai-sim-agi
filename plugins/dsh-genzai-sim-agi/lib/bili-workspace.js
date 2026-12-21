/**
 * @file lib/bili-workspace.js
 * @role B站 工作区路径与标题常量
 * @exports BILI_WORKSPACE_TITLE, biliWorkspacePath, biliSessionCreateParams
 * @depends (仅 node:*)
 * @note 纯常量，改标题会影响已有工作区归组。
 * @ai 改这个文件前：① 先看上面的 @role 判断该不该改在这里；② 改完跑 `npm test`（插件目录）；
 *     ③ 行为变化要同步 docs/ 与对应 test-*.mjs；④ 不许把密钥写进日志/错误信息。
 */
import path from 'node:path';

export const BILI_WORKSPACE_TITLE = 'GENZAI-B站';

/** B站专用工作区：项目内 state/bili-agents，不落用户主目录/C 盘。 */
export function biliWorkspacePath(projectRoot) {
  return path.join(String(projectRoot ?? ''), 'state', 'bili-agents');
}

/**
 * DSH 的 session.create 里 workspaceId 与 cwd 互斥：
 * - 有 workspaceId：会话归属工作区，侧边栏正常分组；
 * - 没有工作区服务时：退回专用 cwd，至少不落回用户主目录。
 */
export function biliSessionCreateParams({ workspaceId, cwd, agentPreset } = {}) {
  const preset = String(agentPreset ?? '').trim();
  if (workspaceId) return { workspaceId, ...(preset ? { agentPreset: preset } : {}) };
  return { cwd, ...(preset ? { agentPreset: preset } : {}) };
}
