/**
 * @file lib/routes/tools.js
 * @role 控制台“工具”页的只读路由：GET /api/genzai/tools（P77-S6：同源求值视图）
 * @exports createToolsHandler
 * @note 只读；开关仍走配置（socialV2.tools.* / socialV2.toolProfile / localText.roles / 能力开关），
 *       由底部保存条写回同一份已保存配置。失败带 code/error/hint。不写任何文件。
 *       config 每次请求从 readQqConfig().config（bridge.json + 出厂默认，MCP 与守卫读的同一份）取；
 *       租约从 computer-gate 只读查询（只影响主循环 CUA 那一行）。
 */
import { buildToolSurfaceView } from '../../../../src/tool-surface-view.js';
import { readQqConfig } from '../store.js';

export function createToolsHandler(deps = {}) {
  const { json, readConfig, leaseValid } = deps;
  if (!json) throw new Error('createToolsHandler: 缺少依赖 json');

  async function resolveLease() {
    if (typeof leaseValid === 'function') return leaseValid() === true;
    if (typeof leaseValid === 'boolean') return leaseValid;
    try {
      const gate = await import('../../../../src/computer-gate.js');
      const res = gate.computerLeaseAllowsMain?.({});
      return res?.allowed === true;
    } catch {
      return false;
    }
  }

  return async function handleTools(req, res) {
    if (req.method !== 'GET') {
      json(res, 405, {
        ok: false,
        code: 'TOOLS_METHOD',
        error: '工具面只读，只支持 GET',
        hint: '要改开关请用「工具」页的开关并点底部保存（写 socialV2.tools.* 等配置）。',
      });
      return;
    }
    try {
      const config = typeof readConfig === 'function' ? readConfig() : readQqConfig().config;
      const lease = await resolveLease();
      const view = buildToolSurfaceView({ config, leaseValid: lease });
      json(res, 200, { ...view, ok: true });
    } catch (error) {
      json(res, 500, {
        ok: false,
        code: 'TOOLS_VIEW_FAILED',
        error: String(error?.message ?? error).slice(0, 200),
        hint: '多半是插件版本与 src/tool-surface-*.js 不同步；完全重启 DSH 或重新安装后再试。',
      });
    }
  };
}
