// @domain qq
// P22-R1 / P34-R2：子系统工具面（schema 隐藏 + 执行期白名单）契约。
//
// 为什么要有这条测试：tools.restrict 对未知名字会抛错，而 apply 会逐个 try/catch；
// 只要名单里混进一个拼错的名字、或者 MCP 新工具没进名单，限制就会“静默少一项”，
// 模型仍然看得到工具、调的时候被 guard 拒绝，然后反复重试——上下文就是这么涨起来的。
//
// P34-R2 新增：deny 标记会被“工具重新注册”冲掉（MCP 重连），所以 tools/change 必须全量重装；
// 本测试用假 ctx 模拟“重注册把 deny 清空”，验证下一轮 change 能把隐藏补回来。
//
// 本测试不依赖 DSH 运行时：
//   1) 用假 ctx.tools.restrict 捕获每个 profile 实际下发的 deny 名单；
//   2) 拿 src/mcp-snowluma-safe.js 的 server.tool('name') 与名单对账；
//   3) 模拟未知名字 + tools/change，确认补装逻辑真的会重试；
//   4) 确认 GENZAI_TOOL_SURFACE=off 只关隐藏、不关 guard；
//   5) 模拟重注册冲掉 deny，确认会全量补装；
//   6) 六个 profile 的能力矩阵对账（含 working_directory）。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi')

const {
  QQ_TOOL_NAMES, WX_TOOL_NAMES, BILI_TOOL_NAMES, VIDEO_TOOL_NAMES, HOME_TOOL_NAMES, OFFICE_TOOL_NAMES, DOCUMENT_TOOL_NAMES,
  GATEWAY_TOOL_NAMES, WEB_TOOL_NAMES, LOCAL_TOOL_NAMES, CUA_TOOL_NAMES, QQ_EXTRA_HIDDEN,
  GAME_TOOL_NAMES, GAME_ALLOWED_HOME_TOOL_NAMES, HIDE_BY_PROFILE, hiddenToolsFor, allowedToolFor, gameAllowedToolFor, PROFILES,
} = await import(pathToFileURL(path.join(PLUGIN, 'tool-surface.mjs')).href)
const { apply: applyMain } = await import(pathToFileURL(path.join(PLUGIN, 'genzai-tool-restrict.mjs')).href)
const { apply: applyQQ, RESTRICTED_TOOL_NAMES, allowedToolFor: qqAllowedToolFor } = await import(pathToFileURL(path.join(PLUGIN, 'qq-tool-restrict.mjs')).href)

// 环境里可能带着 GENZAI_TOOL_SURFACE=off（排查空白页时设过）；测试必须自己隔离，
// 否则前半段全部“没下发限制”，看起来像代码坏了。
const INITIAL_SURFACE = process.env.GENZAI_TOOL_SURFACE
delete process.env.GENZAI_TOOL_SURFACE

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let failures = 0
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`)
  else { failures += 1; console.error(`❌ ${label} ${extra}`) }
}

function makeCtx({ known = null, throwUnknown = false, syncChange = false } = {}) {
  const denied = new Set()
  const stats = { calls: 0 }
  let changeHandler = null
  const ctx = {
    tools: {
      restrict({ deny = [] } = {}) {
        stats.calls += 1
        try {
          for (const name of deny) {
            if (throwUnknown && known && !known.has(name)) throw new Error(`unknown tool: ${name}`)
            denied.add(name)
          }
        } finally {
          // 模拟 DSH：tools.restrict 同步触发 tools/change。
          // 不防重入的实现会在这里递归，直到爆栈/宿主卡死。
          if (syncChange) changeHandler?.()
        }
      },
      guard(fn) { ctx._guard = fn },
    },
    on(event, fn) {
      if (event === 'tools/change') changeHandler = fn
      return () => {}
    },
    _fireChange() { changeHandler?.() },
    _wipeDenies() { denied.clear() }, // 模拟 MCP 重连：工具重新注册，deny 标记丢失
    denied,
    stats,
  }
  return ctx
}

function silence(fn) {
  const original = console.error
  console.error = () => {}
  try { return fn() } finally { console.error = original }
}

// 1) 每个 profile 都隐藏自己的额外项；执行期 guard 仍在。
for (const profile of PROFILES) {
  const ctx = makeCtx()
  silence(() => applyMain(ctx, { profile }))
  const contradictory = hiddenToolsFor(profile).filter((name) => allowedToolFor(profile, name))
  ok(contradictory.length === 0, `${profile}: 隐藏名单不含本 profile 允许的工具`, contradictory.join(', '))
  const intended = [...new Set([...RESTRICTED_TOOL_NAMES, ...hiddenToolsFor(profile)])]
  const expected = intended.filter((name) => !allowedToolFor(profile, name))
  const missing = expected.filter((name) => !ctx.denied.has(name))
  ok(missing.length === 0, `${profile}: 应隐藏项全部下发`, missing.slice(0, 6).join(', '))
  ok(typeof ctx._guard === 'function', `${profile}: 执行期 guard 仍注册`)
}

// 2) guard 的口径：主循环拿不到 qq/office；B站 拿不到 qq；工作保留 office。
{
  const main = makeCtx()
  silence(() => applyMain(main, { profile: 'main' }))
  ok(main._guard({ name: 'mcp__genzai__home_inner_state' }) === undefined, '主循环放行 home_inner_state')
  ok(main._guard({ name: 'mcp__genzai__home_memory_access' }) === undefined, '主循环放行 home_memory_access')
  ok(main._guard({ name: 'mcp__genzai__home_console_say' }) === undefined, '主循环放行 home_console_say')
  ok(main._guard({ name: 'mcp__genzai__home_pet' }) === undefined, '主循环放行 home_pet')
  ok(main._guard({ name: 'mcp__genzai__home_eye' }) === undefined, '主循环放行 home_eye')
  ok(main._guard({ name: 'mcp__genzai__home_qq_note' }) === undefined, '主循环放行 home_qq_note')
  ok(main._guard({ name: 'mcp__genzai__video_cli' }) === undefined, '主循环放行 video_cli')
  ok(typeof main._guard({ name: 'mcp__genzai__qq_send_message' }) === 'string', '主循环拒绝 qq_send_message')
  ok(typeof main._guard({ name: 'office_open' }) === 'string', '主循环拒绝 office_open')
  ok(typeof main._guard({ name: 'pwsh' }) === 'string', '主循环拒绝 pwsh')

  const bili = makeCtx()
  silence(() => applyMain(bili, { profile: 'bili' }))
  ok(bili._guard({ name: 'mcp__genzai__bili_cli' }) === undefined, 'B站 放行 bili_cli')
  ok(bili._guard({ name: 'mcp__genzai__video_cli' }) === undefined, 'B站 放行 video_cli')
  ok(typeof bili._guard({ name: 'mcp__genzai__qq_read' }) === 'string', 'B站 拒绝 qq_read')
  ok(typeof bili._guard({ name: 'working_directory' }) === 'string', 'B站 拒绝 working_directory')

  const work = makeCtx()
  silence(() => applyMain(work, { profile: 'work' }))
  ok(work._guard({ name: 'office_open' }) === undefined, '工作保留 office_open')
  ok(typeof work._guard({ name: 'mcp__genzai__qq_read' }) === 'string', '工作拒绝 qq_read')

  const safe = makeCtx()
  silence(() => applyMain(safe, { profile: 'work-safe' }))
  ok(typeof safe._guard({ name: 'read' }) === 'string', '工作 2 级拒绝 read')
  ok(typeof safe._guard({ name: 'office_open' }) === 'string', '工作 2 级拒绝 office_open')
  ok(safe._guard({ name: 'mcp__genzai__home_inner_state' }) === undefined, '工作 2 级仍可读内心')
}

// 3) QQ 侧：Office/宿主/工作文件工具从 schema 隐藏；语言模式与 qq_* 保留。
{
  const ctx = makeCtx()
  applyQQ(ctx)
  const mustHide = [...OFFICE_TOOL_NAMES, ...GATEWAY_TOOL_NAMES, 'mcp__genzai__home_work_fs', 'mcp__genzai__home_console_say', 'working_directory']
  const missing = mustHide.filter((name) => !ctx.denied.has(name))
  ok(missing.length === 0, 'QQ: Office/宿主/工作文件工具加入隐藏', missing.join(', '))
  ok(ctx.denied.has('mcp__genzai__video_cli'), 'QQ: video_cli 加入隐藏')
  ok(ctx.denied.has('mcp__genzai__home_language_mode'), 'P74-R22：QQ 隐藏语言模式（只给 B站）')
  ok(!ctx.denied.has('mcp__genzai__home_qq_note'), 'QQ: home_qq_note 不隐藏')
  ok(ctx._guard({ name: 'mcp__genzai__home_qq_note' }) === undefined, 'QQ: guard 放行 home_qq_note')
  ok(!ctx.denied.has('mcp__genzai__qq_read'), 'QQ: qq_read 不隐藏')
  ok(ctx._guard({ name: 'mcp__genzai__qq_read' }) === undefined, 'QQ: guard 放行 qq_read')
  ok(typeof ctx._guard({ name: 'pwsh' }) === 'string', 'QQ: guard 仍拒绝 pwsh')
  ok(typeof ctx._guard({ name: 'mcp__genzai__home_work_fs' }) === 'string', 'QQ: guard 拒绝 home_work_fs')
  ok(ctx._guard({ name: 'mcp__genzai__home_memory_access' }) === undefined, 'P74-R4：QQ guard 放行 home_memory_access（普通会话只能 submit/list 自己的）')
  ok(typeof ctx._guard({ name: 'mcp__genzai__home_console_say' }) === 'string', 'QQ: guard 拒绝 home_console_say')
  ok(typeof ctx._guard({ name: 'mcp__genzai__video_cli' }) === 'string', 'QQ: guard 拒绝 video_cli')
  ok(QQ_EXTRA_HIDDEN.includes('mcp__genzai__home_work_fs'), 'QQ 额外名单含 home_work_fs')
  ok(!QQ_EXTRA_HIDDEN.includes('mcp__genzai__home_memory_access'), 'P74-R4：QQ 额外隐藏名单不再含 home_memory_access')
}

// 3b) P80-S6 游戏面：game_* 只给 game profile；home_game 只给主循环。
{
  const game = makeCtx()
  silence(() => applyMain(game, { profile: 'game' }))
  ok(GAME_TOOL_NAMES.every((name) => gameAllowedToolFor(name)), 'game profile 放行 10 个 game_* 工具')
  ok(GAME_TOOL_NAMES.every((name) => game._guard({ name }) === undefined), 'game: guard 放行 game_*')
  ok(GAME_ALLOWED_HOME_TOOL_NAMES.every((name) => game._guard({ name }) === undefined), 'game: guard 放行受限 home_*')
  ok(typeof game._guard({ name: 'mcp__genzai__home_game' }) === 'string', 'game: 拒绝 home_game（主循环控制面）')
  ok(typeof game._guard({ name: 'mcp__genzai__qq_read' }) === 'string', 'game: 拒绝 qq_read')
  ok(typeof game._guard({ name: 'mcp__genzai__bili_cli' }) === 'string', 'game: 拒绝 bili_cli')
  ok(typeof game._guard({ name: 'mcp__paint__paint_image' }) === 'string', 'game: 拒绝 paint_*')
  ok(typeof game._guard({ name: 'read' }) === 'string', 'game: 拒绝本地文件工具')
  ok(typeof game._guard({ name: 'pwsh' }) === 'string', 'game: 拒绝 pwsh')
  ok(!hiddenToolsFor('game').some((name) => gameAllowedToolFor(name)), 'game: 隐藏名单不含本 profile 允许的工具')

  const others = PROFILES.filter((profile) => profile !== 'game')
  ok(others.every((profile) => !GAME_TOOL_NAMES.some((name) => allowedToolFor(profile, name))), '其它 profile 一律看不到 game_*')
  ok(others.every((profile) => !hiddenToolsFor(profile).includes('mcp__genzai__home_game') || !allowedToolFor(profile, 'mcp__genzai__home_game')), '其它 profile 的 home_game 隐藏与放行不矛盾')

  const main = makeCtx()
  silence(() => applyMain(main, { profile: 'main' }))
  ok(main._guard({ name: 'mcp__genzai__home_game' }) === undefined, '主循环放行 home_game')
  ok(GAME_TOOL_NAMES.every((name) => typeof main._guard({ name }) === 'string'), '主循环拒绝 game_*（走 home_game 控制面）')
}

// 4) 与 MCP 源文件对账：新增 qq_/home_ 工具不能漏网；名单里不能有假名。
{
  const source = fs.readFileSync(path.join(ROOT, 'src', 'mcp-snowluma-safe.js'), 'utf8')
  const names = [...source.matchAll(/server\.tool\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1])
  ok(names.length >= 40, `从 MCP 源解析到工具名（${names.length}）`)

  const MCP = 'mcp__genzai__'
  // P40：qq_gateway_status 故意不在 QQ 名单（只给 B站），单独断言，不计入“qq_* 全在 QQ 名单”。
  const missingQQ = names.filter((name) => name.startsWith('qq_') && name !== 'qq_gateway_status').filter((name) => !QQ_TOOL_NAMES.includes(`${MCP}${name}`))
  ok(missingQQ.length === 0, '所有 qq_* 都在 QQ 名单里（网关探活除外）', missingQQ.join(', '))
  ok(GATEWAY_TOOL_NAMES.includes(`${MCP}qq_gateway_status`) && !QQ_TOOL_NAMES.includes(`${MCP}qq_gateway_status`), '网关探活只登记在 B站 名单')
  ok(BILI_TOOL_NAMES.includes('mcp__genzai__bili_cli'), 'bili_cli 在 B站 名单里')
  ok(VIDEO_TOOL_NAMES.includes('mcp__genzai__video_cli'), 'video_cli 在视频名单里')
  const missingHome = names.filter((name) => name.startsWith('home_')).filter((name) => !HOME_TOOL_NAMES.includes(`${MCP}${name}`))
  ok(missingHome.length === 0, '所有 home_* 都在角色之家名单里', missingHome.join(', '))

  const known = new Set([
    ...QQ_TOOL_NAMES, ...WX_TOOL_NAMES, ...BILI_TOOL_NAMES, ...VIDEO_TOOL_NAMES, ...HOME_TOOL_NAMES, ...OFFICE_TOOL_NAMES, ...DOCUMENT_TOOL_NAMES,
    ...GATEWAY_TOOL_NAMES, ...WEB_TOOL_NAMES, ...LOCAL_TOOL_NAMES,
    // P71-S8：DSH 0.3.0 原生 CUA 工具（仅主循环租约有效时可见；其它 profile 永远隐藏）。
    ...CUA_TOOL_NAMES,
    // P80-S6：游戏面工具（mcp__game__*，只给 game profile）。
    ...GAME_TOOL_NAMES,
    ...RESTRICTED_TOOL_NAMES,
  ])
  const fabricated = [...new Set(Object.values(HIDE_BY_PROFILE).flat())].filter((name) => !known.has(name))
  ok(fabricated.length === 0, '隐藏名单没有拼错的假名', fabricated.join(', '))
  ok(OFFICE_TOOL_NAMES.length === 8, 'Office 名单 8 个')
  ok(GATEWAY_TOOL_NAMES.length === 1, '网关探活名单 1 个')
}

// 5) 晚注册：未知名字先跳过，tools/change 后补装。
{
  const known = new Set(['mcp__genzai__home_inner_state'])
  const ctx = makeCtx({ known, throwUnknown: true })
  silence(() => applyMain(ctx, { profile: 'main' }))
  ok(!ctx.denied.has('mcp__genzai__qq_read'), '晚注册：qq_read 第一次被跳过')
  known.add('mcp__genzai__qq_read')
  ctx._fireChange()
  await sleep(450)
  ok(ctx.denied.has('mcp__genzai__qq_read'), '晚注册：tools/change 后补装 qq_read')
}

// 6) restrict 同步触发 tools/change 时不能递归（P22-R1 重启空白页的根因回归）。
{
  const known = new Set(['office_open'])
  const ctx = makeCtx({ known, throwUnknown: true, syncChange: true })
  silence(() => applyMain(ctx, { profile: 'main' }))
  ok(ctx.denied.has('office_open'), '同步 tools/change：已注册的名字仍被隐藏')
  let threw = null
  try { silence(() => ctx._fireChange()) } catch (error) { threw = error }
  ok(threw === null, '同步 tools/change：补装不递归/不抛栈溢出', String(threw?.message ?? threw))
  await sleep(450)
  ok(ctx.denied.has('office_open'), '同步 tools/change：跟进一轮后仍被隐藏')
}

// 7) 环境开关：只关 schema 隐藏，guard 仍在。
{
  const old = process.env.GENZAI_TOOL_SURFACE
  process.env.GENZAI_TOOL_SURFACE = 'off'
  try {
    const ctx = makeCtx()
    silence(() => applyMain(ctx, { profile: 'main' }))
    ok(ctx.denied.size === 0, 'GENZAI_TOOL_SURFACE=off：不隐藏任何工具')
    ok(typeof ctx._guard === 'function', 'GENZAI_TOOL_SURFACE=off：guard 仍注册')
    ok(typeof ctx._guard({ name: 'mcp__genzai__qq_send_message' }) === 'string', 'GENZAI_TOOL_SURFACE=off：guard 仍拒绝 qq')
  } finally {
    if (old === undefined) delete process.env.GENZAI_TOOL_SURFACE
    else process.env.GENZAI_TOOL_SURFACE = old
  }
}

// 8) P34-R2 回归：MCP 重连把 deny 冲掉后，tools/change 必须全量补装（主循环 + QQ）。
{
  const main = makeCtx()
  silence(() => applyMain(main, { profile: 'main' }))
  const wanted = [...new Set([...RESTRICTED_TOOL_NAMES, ...hiddenToolsFor('main')])]
    .filter((name) => !allowedToolFor('main', name))
  main._wipeDenies()
  main._fireChange()
  await sleep(500)
  const missing = wanted.filter((name) => !main.denied.has(name))
  ok(missing.length === 0, '重注册后主循环隐藏全部补回', missing.slice(0, 6).join(', '))

  const qq = makeCtx()
  applyQQ(qq)
  qq._wipeDenies()
  qq._fireChange()
  await sleep(500)
  ok(qq.denied.has('mcp__genzai__bili_cli') && qq.denied.has('working_directory'),
    '重注册后 QQ 隐藏（bili_cli/working_directory）补回')

  // 自触发的 change 不能每 100ms 无限重装（每轮隐藏名单最多跑两遍：首轮 + 跟进一轮）。
  const noisy = makeCtx({ syncChange: true })
  silence(() => applyMain(noisy, { profile: 'main' }))
  const wantedCount = new Set([...RESTRICTED_TOOL_NAMES, ...hiddenToolsFor('main')]).size
  await sleep(400)
  ok(noisy.stats.calls <= wantedCount * 2, `自触发 tools/change 不无限重装（restrict ${noisy.stats.calls} 次 ≤ ${wantedCount * 2}）`)
}

// 9) 六个 profile 的能力矩阵对账（schema 名单与 guard 同源）。
{
  const matrix = {
    main: { allow: ['mcp__genzai__home_inner_state', 'mcp__genzai__home_memory_access', 'mcp__genzai__home_console_say', 'mcp__genzai__home_qq_note', 'mcp__genzai__home_wechat_note', 'mcp__genzai__video_cli', 'mcp__genzai__web_search', 'ask_user_question'], deny: ['mcp__genzai__qq_read', 'mcp__genzai__bili_cli', 'mcp__genzai__home_work_fs', 'mcp__genzai__home_language_mode', 'office_open', 'pwsh', 'working_directory', 'mcp__genzai__wx_reply'] },
    // P73-S2：微信面（wx_* + 受限 home_* + 只读 web + 无害模型侧；无本地/QQ/B站/画画/CUA）。
    wechat: { allow: ['mcp__genzai__wx_status', 'mcp__genzai__wx_reply', 'mcp__genzai__home_character_card', 'mcp__genzai__home_inner_state', 'mcp__genzai__home_skill', 'mcp__genzai__home_command', 'mcp__genzai__home_subsystem', 'mcp__genzai__home_token', 'mcp__genzai__home_mailbox', 'mcp__genzai__home_prompt', 'mcp__genzai__home_memory_deep', 'mcp__genzai__home_memory_access', 'mcp__genzai__home_local_text', 'mcp__genzai__home_wechat_note', 'mcp__genzai__web_search', 'mcp__genzai__web_fetch'], deny: ['mcp__genzai__qq_read', 'mcp__genzai__qq_send_message', 'mcp__genzai__bili_cli', 'mcp__genzai__video_cli', 'mcp__genzai__qq_gateway_status', 'mcp__genzai__home_qq_note', 'mcp__genzai__home_language_mode', 'mcp__genzai__home_work_fs', 'mcp__genzai__home_skill_admin', 'mcp__genzai__home_console_say', 'mcp__genzai__home_music', 'mcp__genzai__home_mobile_send', 'mcp__genzai__home_pet', 'mcp__genzai__home_eye', 'office_open', 'read', 'pwsh', 'working_directory', 'cua_run_code', 'mcp__paint__paint_image'] },
    bili: { allow: ['mcp__genzai__bili_cli', 'mcp__genzai__video_cli', 'mcp__genzai__qq_gateway_status', 'mcp__genzai__home_language_mode', 'mcp__genzai__web_fetch'], deny: ['mcp__genzai__qq_read', 'mcp__genzai__home_work_fs', 'mcp__genzai__home_memory_access', 'mcp__genzai__home_console_say', 'mcp__genzai__home_qq_note', 'mcp__genzai__home_skill_admin', 'office_open', 'pwsh', 'working_directory', 'mcp__genzai__wx_reply', 'mcp__genzai__home_wechat_note'] },
    paint: { allow: ['mcp__paint__paint_image', 'mcp__genzai__home_command', 'mcp__genzai__home_mailbox', 'mcp__genzai__web_search'], deny: ['mcp__genzai__qq_read', 'mcp__genzai__bili_cli', 'mcp__genzai__video_cli', 'mcp__genzai__home_work_fs', 'mcp__genzai__home_memory_access', 'mcp__genzai__home_console_say', 'mcp__genzai__home_qq_note', 'mcp__genzai__home_skill_admin', 'office_open', 'pwsh', 'working_directory', 'list_mcp_resources', 'read_mcp_resource', 'mcp__genzai__wx_reply', 'mcp__genzai__home_wechat_note'] },
    work: { allow: ['read', 'pwsh', 'office_open', 'mcp__genzai__home_command', 'mcp__genzai__home_work_fs'], deny: ['mcp__genzai__qq_read', 'mcp__genzai__video_cli', 'mcp__genzai__home_memory_access', 'mcp__genzai__home_console_say', 'mcp__genzai__home_qq_note', 'mcp__genzai__web_search', 'mcp__genzai__wx_reply', 'mcp__genzai__home_wechat_note'] },
    'work-safe': { allow: ['mcp__genzai__home_work_fs'], deny: ['read', 'pwsh', 'office_open', 'mcp__genzai__video_cli', 'mcp__genzai__home_console_say', 'mcp__genzai__home_qq_note', 'mcp__genzai__web_search', 'mcp__genzai__wx_reply', 'mcp__genzai__home_wechat_note'] },
    'work-danger': { allow: ['read', 'pwsh', 'office_open'], deny: ['mcp__genzai__qq_read', 'mcp__genzai__video_cli', 'mcp__genzai__home_console_say', 'mcp__genzai__home_qq_note', 'mcp__genzai__web_search', 'mcp__genzai__wx_reply', 'mcp__genzai__home_wechat_note'] },
    // P80-S6：游戏面（mcp__game__* + 受限 home_*；无本地/QQ/B站/画画/CUA/联网，没有 home_game）。
    game: {
      allow: ['mcp__game__game_status', 'mcp__game__game_brief', 'mcp__game__game_action',
        'mcp__genzai__home_inner_state', 'mcp__genzai__home_memory_deep', 'mcp__genzai__home_skill',
        'mcp__genzai__home_command', 'mcp__genzai__home_mailbox', 'mcp__genzai__home_prompt'],
      deny: ['mcp__genzai__home_game', 'mcp__genzai__qq_read', 'mcp__genzai__bili_cli', 'mcp__genzai__video_cli',
        'mcp__genzai__home_console_say', 'mcp__genzai__web_search', 'mcp__genzai__wx_reply',
        'office_open', 'read', 'pwsh', 'working_directory', 'cua_run_code', 'mcp__paint__paint_image'],
    },
    dev: { allow: ['read', 'pwsh', 'office_open', 'working_directory', 'subagent', 'mcp__genzai__web_search'], deny: ['mcp__genzai__qq_read', 'mcp__genzai__bili_cli', 'mcp__genzai__video_cli', 'mcp__genzai__home_inner_state', 'mcp__genzai__home_console_say', 'mcp__genzai__home_qq_note', 'schedule_create', 'workflow', 'plugin_manager', 'mcp__genzai__wx_reply', 'mcp__genzai__home_wechat_note'] },
  }
  for (const profile of PROFILES) {
    const ctx = makeCtx()
    silence(() => applyMain(ctx, { profile }))
    const spec = matrix[profile]
    for (const name of spec.allow) {
      ok(allowedToolFor(profile, name) === true && ctx._guard({ name }) === undefined, `${profile}: 放行 ${name}`)
      ok(!ctx.denied.has(name), `${profile}: schema 不隐藏 ${name}`)
    }
    for (const name of spec.deny) {
      ok(allowedToolFor(profile, name) === false, `${profile}: 白名单拒绝 ${name}`)
      ok(typeof ctx._guard({ name }) === 'string', `${profile}: guard 拒绝 ${name}`)
    }
  }
}

// 9.1) P67-S3：home_eye 与 home_pet 同口径——只给 main，其它 profile/QQ 都看不到。
{
  ok(allowedToolFor('main', 'mcp__genzai__home_eye') === true, 'main: 放行 home_eye')
  ok(!hiddenToolsFor('main').includes('mcp__genzai__home_eye'), 'main: schema 不隐藏 home_eye')
  for (const profile of ['wechat', 'bili', 'paint', 'work', 'work-safe', 'work-danger', 'dev']) {
    ok(allowedToolFor(profile, 'mcp__genzai__home_eye') === false, `${profile}: 白名单拒绝 home_eye`)
    ok(hiddenToolsFor(profile).includes('mcp__genzai__home_eye'), `${profile}: schema 隐藏 home_eye`)
  }
  ok(qqAllowedToolFor('mcp__genzai__home_eye') === false, 'QQ: 白名单拒绝 home_eye')
  const qq = makeCtx()
  applyQQ(qq)
  ok(qq.denied.has('mcp__genzai__home_eye'), 'QQ: schema 隐藏 home_eye')
}

// 9.2) P67-S4：home_pet 加动作不加新工具名/工具代际，权限面仍只给 main。
{
  ok(allowedToolFor('main', 'mcp__genzai__home_pet') === true, 'main: 放行 home_pet（新动作）')
  ok(!hiddenToolsFor('main').includes('mcp__genzai__home_pet'), 'main: schema 不隐藏 home_pet')
  for (const profile of ['wechat', 'bili', 'paint', 'work', 'work-safe', 'work-danger', 'dev']) {
    ok(allowedToolFor(profile, 'mcp__genzai__home_pet') === false, `${profile}: 白名单拒绝 home_pet（不因加动作放开）`)
    ok(hiddenToolsFor(profile).includes('mcp__genzai__home_pet'), `${profile}: schema 隐藏 home_pet`)
  }
  ok(qqAllowedToolFor('mcp__genzai__home_pet') === false, 'QQ: 白名单拒绝 home_pet')
  const source = fs.readFileSync(path.join(ROOT, 'src', 'mcp-snowluma-safe.js'), 'utf8')
  ok(!/server\.tool\(\s*['"]home_pet_(?:move|pose|selfie|status)['"]/.test(source), '不为 home_pet 新动作注册新工具名')
}

// 10) working_directory：工作 1/3 级与开发会话可见/可调；主循环/B站/工作 2 级隐藏。
{
  for (const profile of ['main', 'bili', 'work-safe']) {
    ok(hiddenToolsFor(profile).includes('working_directory'), `${profile}: schema 隐藏 working_directory`)
  }
  ok(!hiddenToolsFor('work').includes('working_directory'), 'work: 保留 working_directory')
  ok(!hiddenToolsFor('work-danger').includes('working_directory'), 'work-danger: 保留 working_directory')
  ok(!hiddenToolsFor('dev').includes('working_directory'), 'dev: 保留 working_directory')
  ok(allowedToolFor('work', 'working_directory') === true, 'work: 允许 working_directory')
  ok(allowedToolFor('dev', 'working_directory') === true, 'dev: 允许 working_directory')
  ok(allowedToolFor('work-safe', 'working_directory') === false, 'work-safe: 拒绝 working_directory')
}

// 11) QQ 的 allowedToolFor 与 genzai 的不同源，但各自与 guard 一致。
{
  ok(qqAllowedToolFor('mcp__genzai__qq_read') === true, 'QQ 白名单放行 qq_read')
  ok(qqAllowedToolFor('mcp__genzai__bili_cli') === false, 'QQ 白名单拒绝 bili_cli')
  ok(qqAllowedToolFor('mcp__genzai__video_cli') === false, 'QQ 白名单拒绝 video_cli')
  ok(qqAllowedToolFor('mcp__genzai__qq_gateway_status') === false, 'QQ 白名单拒绝网关探活（只给 B站）')
  ok(qqAllowedToolFor('working_directory') === false, 'QQ 白名单拒绝 working_directory')
  ok(qqAllowedToolFor('ask_user_question') === false && qqAllowedToolFor('todo_write') === false, 'P74-R22：QQ 拒绝弹窗提问/待办')
  ok(qqAllowedToolFor('mcp__genzai__home_language_mode') === false && qqAllowedToolFor('mcp__genzai__qq_set_wake_config') === true, 'P74-R22/R24：QQ 拒绝语言模式；旧设唤醒仅兼容保留（默认手册不要求）')
}

// 12) P71-S1 DSH 0.3.0-rc.2：office_* 三件改名为 document_*；dsh-tool-fs 默认多出 apply_patch。
//     新旧名字都要和各自 profile 的放行/隐藏规则一致，不能出现“schema 看得见、guard 拒绝”。
{
  for (const name of DOCUMENT_TOOL_NAMES) {
    ok(allowedToolFor('work', name) === true, `work: 放行 ${name}（DSH 0.3.0 改名）`)
    ok(allowedToolFor('work-danger', name) === true, `work-danger: 放行 ${name}`)
    ok(allowedToolFor('dev', name) === true, `dev: 放行 ${name}`)
    for (const profile of ['main', 'bili', 'paint', 'work-safe']) {
      ok(allowedToolFor(profile, name) === false, `${profile}: 拒绝 ${name}`)
    }
    for (const profile of ['main', 'bili', 'paint']) {
      ok(hiddenToolsFor(profile).includes(name), `${profile}: schema 隐藏 ${name}`)
    }
  }
  ok(DOCUMENT_TOOL_NAMES.length === 3, 'Document 名单 3 个')
  ok(QQ_EXTRA_HIDDEN.includes('document_render'), 'QQ 额外隐藏名单含 document_render')
  ok(OFFICE_TOOL_NAMES.length === 8, 'Office 应用工具名单仍 8 个（copylee office_*）')

  ok(RESTRICTED_TOOL_NAMES.includes('apply_patch'), 'apply_patch 加入通用隐藏名单')
  for (const profile of ['work', 'work-danger', 'dev']) {
    ok(allowedToolFor(profile, 'apply_patch') === true, `${profile}: 放行 apply_patch`)
  }
  for (const profile of ['main', 'bili', 'paint', 'work-safe']) {
    ok(allowedToolFor(profile, 'apply_patch') === false, `${profile}: 拒绝 apply_patch`)
  }
  ok(QQ_EXTRA_HIDDEN.includes('document_convert'), 'QQ 额外隐藏名单含 document_convert')

  const main = makeCtx()
  silence(() => applyMain(main, { profile: 'main' }))
  for (const name of ['apply_patch', 'document_render', 'cordis_inspect', 'plugin_market', 'session_search', 'session_send_message', 'terminal_open', 'timeline_read']) {
    ok(main.denied.has(name), `main: schema 隐藏 ${name}（0.3.0 工具面）`)
    ok(typeof main._guard({ name }) === 'string', `main: guard 拒绝 ${name}`)
  }
  const qq = makeCtx()
  applyQQ(qq)
  for (const name of ['apply_patch', 'cordis_inspect', 'plugin_market', 'session_search', 'session_send_message', 'terminal_open', 'timeline_read', 'document_render']) {
    ok(qq.denied.has(name), `QQ: schema 隐藏 ${name}（0.3.0 工具面）`)
    ok(typeof qq._guard({ name }) === 'string', `QQ: guard 拒绝 ${name}`)
  }
}

if (INITIAL_SURFACE === undefined) delete process.env.GENZAI_TOOL_SURFACE
else process.env.GENZAI_TOOL_SURFACE = INITIAL_SURFACE

if (failures) {
  console.error(`\n❌ test-genzai-tool-surface 失败 ${failures} 项`)
  process.exit(1)
}
console.log('\n✅ test-genzai-tool-surface 通过')
