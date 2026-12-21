/**
 * @file src/tool-host-catalog.js
 * @role P77-S6：DSH 宿主内置工具目录（名称 + 一句话用途 + 分组）与“当前安装/预设下是否挂载”的合理推算。
 * @exports HOST_TOOL_CATALOG, HOST_GROUP_LABELS, PRESET_HOST_TOOLS, GLOBAL_HOST_TOOLS, PRESET_PROFILE, hostToolsForProfile
 * @depends ./tool-scope.js（哪些名字属于宿主工具面的静态名单）、./tool-registry.generated.js（从真实 preset 文件读出的挂载）
 * @note 宿主工具不是本插件注册的：名字/用途按 DSH 0.3.0 已知工具面与本仓库 tool-scope 长期对账的清单整理；
 *       是否挂载按 dsh/agent-presets/<preset>/agent.cordis.yml 推出（ask/todo/本地 fs/pwsh），再叠加本机全局包
 *       （@copylee/dsh-office 的 office_ 与 document_ 系列、ui-cua 的 cua_*）。DSH 升级/装新全局插件后可能变化，
 *       页面注明“宿主内置工具按当前预设与已知目录推算”，测试可注入 hostTools fixture。
 */

import {
  OFFICE_TOOL_NAMES, DOCUMENT_TOOL_NAMES, CUA_TOOL_NAMES, LOCAL_TOOL_NAMES, DEV_ALLOWED_EXACT,
} from './tool-scope.js';
import { PRESET_TOOL_META } from './tool-registry.generated.js';

export const HOST_GROUP_LABELS = Object.freeze({
  'host-chat': '宿主 · 提问与待办',
  'host-context': '宿主 · 第三方上下文（已退役）',
  'host-local': '宿主 · 本地执行与文件',
  'host-office': '宿主 · Office 与文档',
  'host-cua': '宿主 · 电脑操作（CUA）',
  'host-dev': '宿主 · 开发与编排',
});

const P = (name, purpose, group) => Object.freeze({ name, purpose, group });

export const HOST_TOOL_CATALOG = Object.freeze([
  // 模型侧无害工具（QQ/微信另由 capability 层移除）
  P('ask_user_question', '向主人弹出提问并等待回答。', 'host-chat'),
  P('todo_write', '维护当前会话的待办清单。', 'host-chat'),
  // 第三方上下文压缩（billion-context 等注入；本插件一律退役/拒绝）
  P('compress', '压缩对话上下文（第三方上下文插件，已退役）。', 'host-context'),
  P('decompress', '还原被压缩的上下文（第三方上下文插件，已退役）。', 'host-context'),
  P('search_context', '在被压缩的上下文里检索（第三方上下文插件，已退役）。', 'host-context'),
  P('acp_status', '查看第三方上下文压缩插件状态（已退役）。', 'host-context'),
  P('acp_cache', '管理第三方上下文压缩缓存（已退役）。', 'host-context'),
  // 本地执行/文件（DSH tool-fs / tool-pwsh …；只在工作 1/3 级与开发规则可用）
  P('read', '读取工作区里的文本文件。', 'host-local'),
  P('read_image', '读取并查看图片文件。', 'host-local'),
  P('write', '新建或整文件写入。', 'host-local'),
  P('edit', '对文件做精确替换编辑。', 'host-local'),
  P('apply_patch', '按补丁批量修改文件。', 'host-local'),
  P('str_replace_editor', '结构化文本替换编辑器。', 'host-local'),
  P('glob', '按通配符查找文件。', 'host-local'),
  P('grep', '按内容搜索文件。', 'host-local'),
  P('pwsh', '执行 PowerShell 命令。', 'host-local'),
  P('bash', '执行 shell 命令。', 'host-local'),
  P('load_workspace_dependencies', '加载内置 Python / Node / pnpm 的绝对路径。', 'host-local'),
  P('working_directory', '查看或切换当前工作目录。', 'host-local'),
  // Office 应用工具（@copylee/dsh-office 全局包；tool-scope 只放行 work / work-danger / dev）
  P('office_open', '在真实 Office 应用里打开文档。', 'host-office'),
  P('office_read', '读取已打开 Office 文档的文字/表格/幻灯片。', 'host-office'),
  P('office_edit', '在 Office 应用里编辑文档（文字、公式、表格、图片等）。', 'host-office'),
  P('office_render', '把 Office 文档页面渲染成图片预览。', 'host-office'),
  P('office_save', '保存当前 Office 文档。', 'host-office'),
  P('office_close', '关闭由工具打开的 Office 文档。', 'host-office'),
  P('office_status', '查看 Office 工具/应用的当前状态。', 'host-office'),
  P('office_help', '查看 Office 工具支持的操作与字段说明。', 'host-office'),
  P('document_render', '渲染/导出文档（DSH 自带文档工具）。', 'host-office'),
  P('document_convert', '转换文档格式（DSH 自带文档工具）。', 'host-office'),
  P('document_recalculate', '重算表格公式（DSH 自带文档工具）。', 'host-office'),
  // CUA（DSH 原生 ui-cua；main 仅电脑权限租约有效时可用，其它 profile 拒绝）
  P('cua_run_code', '执行一段 DSH 原生电脑操作代码（主循环需电脑权限租约）。', 'host-cua'),
  P('cua', 'DSH 原生电脑操作工具（ptc preset 的变体名）。', 'host-cua'),
  // 开发/编排（DSH 自带 bundle；只有规则 profile dev 的静态白名单放行 DEV_ALLOWED_EXACT）
  P('skill', '加载一份技能说明。', 'host-dev'),
  P('present', '把文件作为交付物呈现给用户。', 'host-dev'),
  P('job_list', '列出后台任务。', 'host-dev'),
  P('job_output', '读取后台任务的输出。', 'host-dev'),
  P('job_kill', '终止一个后台任务。', 'host-dev'),
  P('subagent', '派生一个子智能体。', 'host-dev'),
  P('subagent_fork', '派生一个继承当前上下文的子智能体。', 'host-dev'),
  P('list_subagent_models', '列出可用的子智能体模型路由。', 'host-dev'),
  P('send_message', '给其它智能体发送消息。', 'host-dev'),
  P('interrupt_agent', '中断一个正在运行的子智能体。', 'host-dev'),
  P('list_agents', '列出当前智能体树。', 'host-dev'),
  P('workflow', '编排多个子智能体的工作流。', 'host-dev'),
  P('ralph', '按循环策略反复执行任务。', 'host-dev'),
  P('schedule_create', '创建一个定时任务。', 'host-dev'),
  P('schedule_edit', '修改一个定时任务。', 'host-dev'),
  P('schedule_list', '列出定时任务。', 'host-dev'),
  P('schedule_view', '查看一个定时任务。', 'host-dev'),
  P('create_goal', '创建一个持久目标。', 'host-dev'),
  P('get_goal', '读取当前持久目标。', 'host-dev'),
  P('update_goal', '更新当前持久目标的状态。', 'host-dev'),
  P('plugin_manager', '列出、启停、安装或移除插件。', 'host-dev'),
  P('cordis_inspect', '只读查看宿主运行时的服务/接口目录。', 'host-dev'),
]);

const CATALOG_NAMES = new Set(HOST_TOOL_CATALOG.map((item) => item.name));

/** 从真实 preset 文件生成：profile → { preset, hostTools }。 */
export const PRESET_PROFILE = Object.freeze(Object.fromEntries(PRESET_TOOL_META.map((p) => [p.profile, p.preset])));
export const PRESET_HOST_TOOLS = Object.freeze(Object.fromEntries(PRESET_TOOL_META.map((p) => [
  p.profile, Object.freeze(p.hostTools.filter((name) => CATALOG_NAMES.has(name))),
])));

/**
 * 本机全局包（不写进每个 preset 的 agent.cordis.yml，但 DSH profile 的 bundles 会全局挂载）：
 *   · @copylee/dsh-office：office_* + document_*（tool-scope 只在 work / work-danger / dev 放行，其余 profile 隐藏）；
 *   · ui-cua（已由主人开启）：cua_run_code / cua（只有 main 在租约有效时可见可用，其它 profile 隐藏）。
 * 只列与 GENZAI 工具面相关的这两组；其它第三方全局插件不在 GENZAI 白名单里，不冒充“会拿到”。
 */
export const GLOBAL_HOST_TOOLS = Object.freeze([
  ...OFFICE_TOOL_NAMES, ...DOCUMENT_TOOL_NAMES, ...CUA_TOOL_NAMES,
]);

/** dev 是规则 profile（没有 genzai preset）：本地文件/Office/文档 + 开发编排工具。 */
const DEV_HOST_TOOLS = Object.freeze([...new Set([
  ...LOCAL_TOOL_NAMES, ...OFFICE_TOOL_NAMES, ...DOCUMENT_TOOL_NAMES, ...CUA_TOOL_NAMES, ...DEV_ALLOWED_EXACT,
])].filter((name) => CATALOG_NAMES.has(name)));

/** 某个 profile 下宿主“提供了”的 host 工具集合（供 evaluateFinalTools 默认 hostTools 用）。 */
export function hostToolsForProfile(profile) {
  const p = String(profile ?? '').trim().toLowerCase();
  const mounted = p === 'dev' ? DEV_HOST_TOOLS : (PRESET_HOST_TOOLS[p] ?? []);
  return [...new Set([...mounted, ...GLOBAL_HOST_TOOLS])];
}

/** 页面/调用方要展示的“已知宿主工具目录”候选 + 该 profile 是否挂载。 */
export function hostCatalogForProfile(profile) {
  const provided = new Set(hostToolsForProfile(profile));
  return HOST_TOOL_CATALOG.map((item) => ({ ...item, provided: provided.has(item.name) }));
}
