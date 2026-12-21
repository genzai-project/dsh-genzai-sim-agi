// 微信桥接安全硬边界（P73-S2）：只允许 wx_* / 受限 home_* / 只读联网 / 无害模型侧工具。
//
// 本文件是 surfcore bundle 里的**唯一权威实现**，由 genzai-wechat preset 的 wechat-tool-restrict 行
// 引用（dsh/agent-presets/genzai-wechat/wechat-tool-restrict.mjs 只是 re-export 壳，避免两份漂移）。
// 规则真源是 src/tool-scope.js（wechatAllowedToolFor / hiddenToolsFor('wechat') / WECHAT_EXTRA_HIDDEN）：
//   · 注册期：tools.restrict 把本地执行/文件工具、QQ 工具、B站/画画/工作工具、CUA/Office、被拒的 home_*
//     从 schema 隐藏；
//   · 执行期：tools.guard 白名单兜底，任何不在 allow 名单里的工具一律拒绝。
// 微信面：没有本地工具、没有 qq_*、没有电脑操作；自己是 wx_* + home_wechat_note 等受限 home_*。
// 晚注册/重注册的处理与 genzai-tool-restrict 同款：每次 tools/change 全量重装 deny（restrict 幂等），
// 装新层后卸旧层（层数恒定），未知名字先跳过等下一次 tools/change 再补。
import { RESTRICTED_TOOL_NAMES } from './qq-tool-restrict.mjs'
import { wechatAllowedToolFor, hiddenToolsFor } from './tool-surface.mjs'
// P77-S6：能力开关/退役工具与 deny 合并走同一求值模块；配置读 bridge.json（socialV2/wechat 都在这里）。
import { runtimeAllowed, finalizeDenyList } from '../../src/tool-surface-runtime.js'
import { readQqConfig } from './lib/store.js'
function toolCapsNow() { try { return readQqConfig()?.config ?? {}; } catch { return {}; } }

export const name = 'wechat-tool-restrict'

export const inject = ['tools']

// 给测试/兼容体检用的导出（不另写名单）。
export const allowedToolFor = wechatAllowedToolFor
export { RESTRICTED_TOOL_NAMES }

function surfaceDisabled() {
  return String(process.env.GENZAI_TOOL_SURFACE ?? '').trim().toLowerCase() === 'off'
}

export function apply(ctx) {
  // 1) 注册期隐藏：RESTRICTED（本地执行/危险全局兜底）+ wechat profile 的额外隐藏名单，
  //    再减掉白名单放行的（保证隐藏名单与 guard 不矛盾）。
  // P77-S6：每次全量重装都按当前已保存配置重新算（不再只在 apply 时算一次）。
  function hiddenNow() {
    return finalizeDenyList({ profile: 'wechat', config: toolCapsNow(), baseHidden: RESTRICTED_TOOL_NAMES })
  }
  let installing = false
  let dirty = false
  let timer = null
  let lastFailure = ''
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
    const known = knownRestrictableNames()
    const names = known ? hidden.filter((tool) => known.has(tool)) : hidden.slice()
    if (known) for (const tool of hidden) if (!known.has(tool)) failed.push(tool)
    const next = []
    if (names.length) {
      try {
        const dispose = ctx.tools.restrict({ deny: names })
        if (typeof dispose === 'function') next.push(dispose)
      } catch {
        for (const tool of names) {
          try {
            const dispose = ctx.tools.restrict({ deny: [tool] })
            if (typeof dispose === 'function') next.push(dispose)
          } catch {
            failed.push(tool)
          }
        }
      }
    }
    // 先装新的，再卸旧的：限制不断档，层数不涨。卸旧层触发的 tools/change 只置 dirty。
    for (const dispose of activeDisposers) {
      try { dispose() } catch {}
    }
    activeDisposers = next
    installing = false
    const key = failed.length ? `${failed.length}:${failed.slice(0, 3).join(',')}` : ''
    if (failed.length && key !== lastFailure) {
      lastFailure = key
      console.error(
        `[wechat-tool-restrict] ${failed.length}/${hidden.length} 个工具当前未注册，`
        + `等 tools/change 补装（示例：${failed.slice(0, 6).join(', ')}）；执行期 guard 仍生效`,
      )
    }
    if (!failed.length) lastFailure = ''
    if (followUp) return
    if (dirty && hidden.length) schedulePass(true, 300)
  }

  function schedulePass(followUp = false, delay = 200) {
    if (timer) return
    timer = setTimeout(() => {
      timer = null
      try { runPass(followUp) }
      catch (error) { console.error(`[wechat-tool-restrict] 补装限制失败：${String(error?.message ?? error)}`) }
    }, Math.max(0, Number(delay) || 0))
    timer.unref?.()
  }

  if (surfaceDisabled()) {
    console.error('[wechat-tool-restrict] GENZAI_TOOL_SURFACE=off：跳过 schema 隐藏（guard 仍生效）')
  } else {
    runPass(false)
    if (typeof ctx.on === 'function') {
      try {
        ctx.on('tools/change', () => {
          if (installing) { dirty = true; return }
          try { schedulePass(false, 200) }
          catch (error) { console.error(`[wechat-tool-restrict] tools/change 排队失败：${String(error?.message ?? error)}`) }
        })
      } catch {}
    }
  }

  // 2) 执行期白名单：不在微信面允许范围内的工具一律拒绝。
  ctx.tools.guard((exec) => {
    const toolName = exec?.name
    if (typeof toolName !== 'string' || toolName.length === 0) return '工具名无效，已拒绝'
    if (runtimeAllowed('wechat', toolName, toolCapsNow())) return
    if (toolName.startsWith('mcp__genzai__qq_')) return `工具 "${toolName}" 是 QQ 工具，微信面不能调用`
    return `工具 "${toolName}" 不在微信桥接白名单内，已拒绝（只允许 wx_*、受限 home_*、只读联网、ask_user_question/todo_write；微信面没有本地工具、QQ 工具或电脑操作）`
  })
}
