// QQ 桥接安全硬边界：只允许 QQ MCP 工具与少量无害模型侧工具。
//
// 本文件是 surfcore bundle 里的**唯一权威实现**，由 qq-chat / qq-chat-v2 两个
// agent preset 的 qq-tool-restrict 行共同引用（dsh/agent-presets/<preset>/qq-tool-restrict.mjs
// 只是个 re-export 壳，避免出现两份会漂移的实现）。
//
// 为什么引用方式是「包名/子路径」而不是 `./qq-tool-restrict.mjs`（DSH 0.1.7 的机制变化）：
//   0.1.5 的 preset 是 ~/.dsh/.agent-presets/<preset>/ 目录，相对名按 preset 目录解析；
//   0.1.7 的 preset 变成一条 loader 行，子行 name 按**声明它的 loader 上下文**
//   （= profile 目录 file:///…/.dsh/profiles/<profile>/）解析，因此 `./x.mjs` 会去找
//   profile 根目录下的文件（不存在）。bundle patch 文件只对 insert 行自己的 name 做
//   「相对 patch 文件锚定」（dsh-app-boot 的 anchorInsertedPluginNames），不会走进
//   preset 行的 config.plugins —— 所以守卫只能用**从 profile 目录可解析的裸说明符**。
//   该包以 link: 依赖注册在 profile package.json，node_modules junction 由
//   scripts/setup-dsh.mjs（或 dsh-super-injector 的 dev_heal_links）维护：
//   不写死任何绝对路径，仓库搬家后重建链接即可。
// 作用：
//  1) 用 tools.restrict 把本地执行/文件类工具与开发工具从**工具清单**里隐藏（注册期）；
//  2) 用 tools.guard 白名单兜底：任何不在允许范围内的工具，执行时一律拒绝。
//
// ⚠️ 第 1 条是铁律 L7 的落点，不是"附注"：仿真会话的 preset 永不包含本地工具。
//    `tools.guard` 只能拒绝**执行**，工具名仍会出现在模型的 schema 里——
//    那既不满足"仿真会话不得拥有本地执行能力"的注册期要求，也会诱导模型去调它。
//    所以本地工具必须同时出现在下面的 restrict 名单里。
import {
  MCP_PREFIX, QQ_EXTRA_HIDDEN, MODEL_SAFE_EXACT, QQ_SAFE_PREFIXES, DENY_MCP_TOOLS, DENY_HOME_TOOLS,
  VIDEO_TOOL_NAMES, CUA_TOOL_NAMES, qqAllowedToolFor,
} from './tool-surface.mjs'
// P77-S6：能力开关/退役工具与 deny 合并走同一求值模块（与 MCP 注册期/页面同源；执行期再判一次）。
// 配置必须读 bridge.json（socialV2.tools / sticker / voice / localText 都在这里），旧实现读 config.json 读不到。
import { runtimeAllowed, finalizeDenyList } from '../../src/tool-surface-runtime.js'
import { readQqConfig } from './lib/store.js'
function toolCapsNow() { try { return readQqConfig()?.config ?? {}; } catch { return {}; } }

export const name = 'qq-tool-restrict'

export const inject = ['tools']

/**
 * 本地执行 / 文件访问 / 进程控制类工具：仿真会话**不得**拥有。
 *
 * 名字**逐个核对过** DSH 0.1.7-rc.2 实际注册的工具名（来源包见每条注释），
 * 不是凭印象列举。教训：本名单初版把 `pwsh_persistent`/`bash_persistent`/
 * `cordis`/`goal_write`/`goal_read` 当成工具名，这五个**根本不存在**——
 * 而 `tools.restrict()` 对未知名字会抛错、被下面的 try/catch 逐个吞掉，
 * 于是坏名字**静默失效**。`test-preset-local-tools.mjs` 现在会把本数组与
 * DSH 真实工具名集合求差，专门防这类拼写假名。
 *
 * 2026-09-27 针对 0.1.7-rc.2 重新对账（不是逐个打补丁）：`dsh-tool-cordis` 仍在，
 * 但 `cordis_define`/`cordis_undefine`/`cordis_run`/`cordis_stop` 四个名字**已被删除**，
 * 现在只注册 `cordis_inspect_list`/`cordis_inspect_query`——旧名字留在名单里
 * 只会换来四条静默失效的 restrict（正是本名单最怕的失败模式），
 * 而新名字能读宿主运行期状态，属于必须隐藏的那一类，所以是**替换**不是删除。
 * 同一轮对账还补上了 0.1.7 新增的两个能力：
 *   - `load_workspace_dependencies`（自带 Python/Node/pnpm 的绝对路径 ⇒ 等于递上执行能力）
 *   - `list_subagent_models`（派生 agent 家族，暴露宿主模型路由配置）
 *
 * 来源包（0.1.7-rc.2）：
 *   dsh-tool-pwsh / -pwsh-persistent   → pwsh（persistent 变体注册的就是 "pwsh"）
 *   dsh-tool-bash / -bash-persistent   → bash（同上）
 *   dsh-tool-fs                        → read / read_image / write / edit
 *   dsh-tool-fs-search                 → glob / grep
 *   dsh-tool-str-replace-editor        → str_replace_editor
 *   dsh-tool-workspace-dependencies    → load_workspace_dependencies
 *                                        （返回内置 Python/Node/pnpm 的绝对路径）
 *   dsh-tool-subagent                  → subagent / subagent_fork / list_subagent_models
 *   dsh-tool-subagent-control          → send_message / interrupt_agent / list_agents
 *   dsh-tool-workflow / -ralph         → workflow / ralph
 *   dsh-tool-jobs                      → job_list / job_output / job_kill
 *   dsh-tool-todo / -skill / -present  → todo_write / skill / present
 *   dsh-tool-goal                      → get_goal / create_goal / update_goal
 *   dsh-tool-cordis                    → cordis_inspect_list / cordis_inspect_query
 *                                        （读宿主运行期状态；0.1.7 已无装载类工具名）
 *   dsh-plugin-guard（web profile bundle）→ dsh_snapshot / dsh_rollback / incident_resolved
 *                                        （读写 package.json/lockfile/patch 并 **spawn pnpm**）
 *   dsh-mode-boost（已装插件，当前未进 bundles）→ dev_mode_set / _status / _subagent
 *                                        （dev_mode_subagent 会派生 agent）
 *
 * ⚠️ 硬证据：2026-08-29 的一次 **qq-chat-v2 仿真会话**记录下来的工具清单里，
 * 除了 MCP 工具就只有 `ask_user_question`、`todo_write`、`dev_mode_*`、
 * `dsh_rollback`、`dsh_snapshot`、`incident_resolved`。也就是说
 * **`dsh_snapshot`/`dsh_rollback` 真的进过仿真会话的 schema**——本名单初版漏了它们。
 *
 * 2026-09-29 针对 DSH 0.2.0-rc.2 重新对账（同样不是逐个打补丁，而是拿安装包重扫）。
 * 对账工具：`node scripts/scan-dsh-tool-names.mjs`（可重复运行；它从已安装的
 * `@deepseek-ai/dsh-*` 里抽真实工具名，与本名单求双向差）。
 * 该轮结论：**旧名字全部还在**（0 个假名，0.1.7 那次替换后没有再次改名），
 * 但 0.2.0 的包里多出 13 个「危险语义」名字是名单没覆盖的，逐条判定如下：
 *
 *   ① 真的会进仿真会话、必须隐藏的（它们在**全局层**，所有 preset 都继承）：
 *      · `list_mcp_resources` / `list_mcp_resource_templates` / `read_mcp_resource`
 *        —— `dsh-base` 的 `mcp-resources` 行**默认启用**（cordis.patch.yml 里没有
 *        disabled），所以每个 QQ 会话都会继承这三个工具。`read_mcp_resource` 的
 *        `server` 参数可以指向**任意已配置的 MCP server**：用户一旦挂了
 *        filesystem 之类的能力型 MCP，QQ 群就通过它拿到了文件读取权。
 *        这正是 L7 要挡的那类越权路径，因此必须从 schema 里隐藏。
 *   ② 会派生 agent / 执行外部代码（当前只在 DSH 自带 preset 里挂载，QQ preset 不挂；
 *      列进来是**回归网**：别的 composition 一旦把它们推进全局层就被挡住）：
 *      · `subagent_codex` / `subagent_claude_code`（Codex / Claude Code 子智能体）
 *      · `spawn_teammate` / `team_task_create|get|list|update`（实验性 Team 模式）
 *   ③ 等于把插件装载权交出去 ⇒ 任意代码执行：
 *      · `plugin_manager`（安装/卸载/启停插件，内部会 spawn pnpm）
 *   ④ 无人值守的自我调度（`dsh-schedule`，0.2.0 起是可选 bundle）：
 *      · `schedule_create` / `schedule_edit` / `schedule_list` / `schedule_view`
 *        （P34-R2 对账：旧名单写的是 update/delete，这两个名字不存在，edit/view 反而漏了）
 *
 * 2026-12-15 针对 DSH 0.3.0-rc.2 重新对账（P71-S1，Electron asar 扫 380 个包 / 70 个工具名）：
 *   · 新增必须隐藏：`apply_patch`（dsh-tool-fs 现在默认提供）、`cordis_inspect`（读宿主运行期状态）、
 *     `plugin_market`、`session_search`/`session_trace`/`session_event_read`/`session_event_search`/
 *     `session_event_trace`/`session_send_message`、`terminal_open`/`terminal_list`/`terminal_read`/
 *     `terminal_send`/`terminal_close`/`terminal_signal`、`timeline_read`、`user_terminal_list`/`user_terminal_read`。
 *   · 本安装已不再出现、已从名单移除：`cordis_inspect_list`/`cordis_inspect_query`（由 `cordis_inspect` 取代）、
 *     `dsh_snapshot`/`dsh_rollback`/`incident_resolved`（plugin-guard 未装）、
 *     `subagent_codex`/`subagent_claude_code`/`spawn_teammate`（0.2.x 原生子 agent bundle 的工具名）。
 *     若以后装回这些可选插件，执行期白名单仍会 fail-closed 拒绝；先用 `scan-dsh-tool-names.mjs` 核对真名再补进隐藏名单。
 */
const LOCAL_EXECUTION_TOOLS = [
  // shell / 进程
  'pwsh', 'bash',
  // 文件读写
  'read', 'read_image', 'write', 'edit', 'apply_patch', 'str_replace_editor',
  // 文件检索
  'glob', 'grep',
  // 自带运行时（Python/Node/pnpm 的绝对路径）⇒ 等于把"跑代码"递给模型
  'load_workspace_dependencies',
  // 派生 agent 与编排（都能间接拿到 shell）
  'subagent', 'subagent_fork', 'list_subagent_models',
  'send_message', 'interrupt_agent', 'list_agents',
  'workflow', 'ralph',
  // 插件/cordis 运行期检查：能读宿主状态（0.1.7 起只有 list/query；0.3.0 合并为 cordis_inspect）
  'cordis_inspect',
  // 会话/交付/任务面
  // 注意：`todo_write` 与 `ask_user_question` **故意不在**此名单——它们是下面
  // SAFE_EXACT 允许的无害模型侧工具，两边不能自相矛盾。
  'job_list', 'job_output', 'job_kill', 'skill', 'present',
  'get_goal', 'create_goal', 'update_goal',
  // 0.2.0 新增对账（见上方长注释的 4 类判定）：
  //   ① 全局层默认启用 ⇒ 真的会进仿真会话
  'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
  //   ② 派生 agent / 执行外部代码
  'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
  //   ③ 插件装载权（= 任意代码执行）
  'plugin_manager', 'plugin_market',
  //   ④ 无人值守的自我调度
  'schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view',
  // 0.3.0 新增：跨会话读取/投递（可读用户历史、向别的会话发消息）
  'session_search', 'session_trace', 'session_event_read', 'session_event_search', 'session_event_trace',
  'session_send_message',
  // 0.3.0 新增：终端 / 时间线（读终端/会话时间线，可向终端发输入）
  'terminal_open', 'terminal_list', 'terminal_read', 'terminal_send', 'terminal_close', 'terminal_signal',
  'timeline_read', 'user_terminal_list', 'user_terminal_read',
  // 已装但当前未进 bundles 的插件（一旦加回就是新口子）
  'dev_mode_set', 'dev_mode_status', 'dev_mode_subagent',
]

const KNOWN_DANGEROUS_GLOBAL_TOOLS = [
  // 本地执行面（见上）
  ...LOCAL_EXECUTION_TOOLS,
  // dsh-super-injector / 开发注入器（0.1.7-rc.2 实测注册的全局工具）
  // 说明：这些名字是**运行时**才出现的（注入即注册、卸载即消失），所以只能尽力 restrict；
  // 真正的边界是下面的执行期白名单。
  'dev_build_plugin',
  'dev_clear_routes',
  'dev_fix_patch',
  'dev_heal_links',
  'dev_inject_plugin',
  'dev_injected_list',
  'dev_install_package',
  'dev_plugin_status',
  'dev_release_plugin',
  'dev_reload_package',
  'dev_scaffold_plugin',
  'dev_self_test',
  'dev_stage_add',
  'dev_stage_call',
  'dev_stage_demote',
  'dev_stage_list',
  'dev_stage_promote',
  'dev_uninject_plugin',
]

// QQ 的注册期隐藏名单 = 既有本地/危险全局工具 + P22 新增的 Office/宿主状态/工作文件工具。
// RESTRICTED_TOOL_NAMES 仍只导出既有名单，供 test-preset-local-tools 对账，避免测试漂移。
const QQ_HIDDEN = [...new Set([...KNOWN_DANGEROUS_GLOBAL_TOOLS, ...QQ_EXTRA_HIDDEN])]

// 供 test-preset-local-tools.mjs 导入并与 DSH 真实工具名对账，避免两份名单漂移。
export const RESTRICTED_TOOL_NAMES = Object.freeze([...KNOWN_DANGEROUS_GLOBAL_TOOLS])

// 执行期白名单：与 src/tool-scope.js 同源（QQ_SAFE_PREFIXES / MODEL_SAFE_EXACT / DENY_*）。
// 不要在别处再抄一份；给「插件兼容性体检」读的快照从这里导出。
export const SAFE_EXACT_TOOLS = Object.freeze([...MODEL_SAFE_EXACT])
export const SAFE_TOOL_PREFIXES = Object.freeze([...QQ_SAFE_PREFIXES])
export const DENIED_MCP_TOOLS = DENY_MCP_TOOLS
export const allowedToolFor = qqAllowedToolFor

export function apply(ctx) {
  // 1) 注册期隐藏：把已知危险全局工具、Office/宿主/工作文件工具、B站专用工具从 schema 隐藏。
  //
  // P34-R2（2026-11-27）：deny 标记会被“工具重新注册”冲掉。MCP 重连 / 工具表重建后 DSH 会
  // 重新登记工具，之前的 restrict 不再有效；旧实现用 Set 记过“已装”就跳过 tools/change 重试，
  // 于是隐藏永久失效（实测 QQ 会话一直带着 bili_cli / home_work_fs / host）。
  // 现在改成：每次 tools/change 全量重装（restrict 幂等），并对“restrict 自己触发的 tools/change”
  // 只跟一轮，避免自触发死循环。
  // P77-S6：每次全量重装都按当前已保存配置重新算（保存开关后 tools/change 补装即可跟上；guard 始终实时）。
  function hiddenNow() {
    return finalizeDenyList({ profile: 'qq', config: toolCapsNow(), baseHidden: [...QQ_HIDDEN, ...DENY_MCP_TOOLS] })
  }
  let installing = false
  let dirty = false
  let timer = null
  let lastFailure = ''
  // P36：restrict() 每次都会 append 一层限制（返回 disposer）；只加不卸会让层数随
  // tools/change 无限增长，DSH 每次 view() 遍历全部层 → 宿主单核 100%。现在装完新的就卸旧的。
  let activeDisposers = []

  function knownRestrictableNames() {
    try {
      const view = ctx.tools?.view?.()
      const names = view?.restrictableNames
      return names instanceof Set ? names : null
    } catch {
      return null
    }
  }

  function runPass(followUp = false) {
    if (installing) { dirty = true; return }
    installing = true
    dirty = false
    const hidden = hiddenNow()
    const failed = []
    // 批量一次装完：逐工具调用会把限制层数放大到工具数量级。
    const known = knownRestrictableNames()
    // P71-S8：CUA 工具由 CUA 提供方注册在 Agent scope，不一定在本插件的 restrictableNames 里；
    // DSH 0.3.0 的 deny 接受尚未注册的名字，所以 CUA 名字始终下发 deny（仿真会话永不显示）。
    const names = known
      ? hidden.filter((name) => known.has(name) || CUA_TOOL_NAMES.includes(name))
      : hidden.slice()
    if (known) for (const name of hidden) if (!known.has(name) && !CUA_TOOL_NAMES.includes(name)) failed.push(name)
    const next = []
    if (names.length) {
      try {
        const dispose = ctx.tools.restrict({ deny: names })
        if (typeof dispose === 'function') next.push(dispose)
      } catch {
        for (const name of names) {
          try {
            const dispose = ctx.tools.restrict({ deny: [name] })
            if (typeof dispose === 'function') next.push(dispose)
          } catch {
            // 当前 DSH 版本没有这个名字（还没注册 / 本 composition 不挂）→ 等下一次 tools/change。
            failed.push(name)
          }
        }
      }
    }
    // 先装新的，再卸旧的；卸旧层触发的 tools/change 只置 dirty（installing=true）。
    for (const dispose of activeDisposers) {
      try { dispose() } catch {}
    }
    activeDisposers = next
    installing = false
    const key = failed.length ? `${failed.length}:${failed.slice(0, 3).join(',')}` : ''
    if (failed.length && key !== lastFailure) {
      lastFailure = key
      console.error(`[qq-tool-restrict] 当前未注册 ${failed.length}/${hidden.length} 个工具名（示例：${failed.slice(0, 6).join(', ')}）；执行期白名单仍生效`)
    }
    if (!failed.length) lastFailure = ''
    if (followUp) return
    if (dirty && hidden.length) schedulePass(true, 300)
  }

  function schedulePass(followUp = false, delay = 200) {
    if (timer) return
    timer = setTimeout(() => {
      timer = null
      try { runPass(followUp) } catch (error) {
        console.error(`[qq-tool-restrict] tools/change 补装限制失败：${error?.message ?? error}`)
      }
    }, Math.max(0, Number(delay) || 0))
    timer.unref?.()
  }

  runPass(false)
  // 全局插件可能在 QQ preset 挂载之后才注册工具；每次工具表变化都重装，覆盖晚注册与重注册。
  ctx.on?.('tools/change', () => {
    // 连发先合并 200ms；自己触发的同步 change 只置 dirty。
    if (installing) { dirty = true; return }
    try { schedulePass(false, 200) } catch (error) {
      console.error(`[qq-tool-restrict] tools/change 排队失败：${error?.message ?? error}`)
    }
  })

  // 2) 执行期白名单：任何不在允许范围内的工具调用都会被拒绝。
  ctx.tools.guard((exec) => {
    const name = exec?.name
    if (typeof name !== 'string' || name.length === 0) return '工具名无效，已拒绝'
    if (DENY_MCP_TOOLS.includes(name)) return name === `${MCP_PREFIX}home_skill_admin`
      ? '技巧审核台只给主循环，QQ 不能调用'
      : VIDEO_TOOL_NAMES.includes(name)
        ? `工具 "${name}" 只给主循环/B站，QQ 不能调用`
        : `工具 "${name}" 是 B站 专用，QQ 不能调用`
    if (DENY_HOME_TOOLS.includes(name)) return `工具 "${name}" 只给指定子系统（主循环/工作），QQ 不能调用`
    if (runtimeAllowed('qq', name, toolCapsNow())) return
    return `工具 "${name}" 不在 QQ 桥接白名单内（或当前能力未开启/已移除），已拒绝（仅允许 QQ MCP 工具与无害模型侧工具）`
  })
}
