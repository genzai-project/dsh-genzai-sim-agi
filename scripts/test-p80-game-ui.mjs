#!/usr/bin/env node
// @domain ui
// @fast
// P80-S9：游戏页（第七子系统）+ 七卡/八桶/七胶囊（全离线，不启动任何游戏、不连 8765/17800）。
// 真实 lib/client.js + 极小 React 运行时渲染；夹具只读，不写 data/config、不发外部请求。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi')
const readUi = (name) => fs.readFileSync(path.join(PLUGIN, 'src-ui', name), 'utf8')
const source = fs.readFileSync(path.join(PLUGIN, 'lib', 'client.js'), 'utf8')
const gameSrc = readUi('16n-game.js')
const appSrc = readUi('17-app.js')
const overviewSrc = readUi('07-overview.js')
const tokenSrc = readUi('14-token.js')
const diagSrc = readUi('12-tabs-memory.js')
const schemaSrc = readUi('05-schema.js')
const paramsSrc = readUi('16e-params.js')
const css = readUi('console.css')
const manifest = JSON.parse(readUi('build.manifest.json'))

let passed = 0
const failures = []
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`) }
  else { failures.push(label); console.error(`❌ ${label} ${extra}`) }
}
const includes = (text, needle, label) => ok(String(text).includes(needle), label)
const notIncludes = (text, needle, label) => ok(!String(text).includes(needle), label)

// ── 极小 React（同步渲染 + 保留 vnode 树，便于拿 onClick/onChange 做真交互）─────────────
const Fragment = Symbol('Fragment')
const hookStore = new Map()
const mountedKeys = new Set()
let effectQueue = []
let currentCtx = null
let dirty = false
const React = {
  Fragment,
  Component: class Component { constructor(props) { this.props = props ?? {}; this.state = {} } setState(next) { const v = typeof next === 'function' ? next(this.state) : next; this.state = { ...this.state, ...(v ?? {}) } } },
  createElement(type, props, ...children) { return { type, props: props ?? {}, children: children.flat(Infinity) } },
  useState(init) { const ctx = currentCtx; const i = ctx.i++; if (!(i in ctx.hooks)) ctx.hooks[i] = typeof init === 'function' ? init() : init; return [ctx.hooks[i], (next) => { const v = typeof next === 'function' ? next(ctx.hooks[i]) : next; if (v !== ctx.hooks[i]) { ctx.hooks[i] = v; dirty = true } }] },
  useRef(init) { const ctx = currentCtx; const i = ctx.i++; if (!(i in ctx.hooks)) ctx.hooks[i] = { current: init }; return ctx.hooks[i] },
  useMemo(fn, deps) { const ctx = currentCtx; const i = ctx.i++; const prev = ctx.hooks[i]; const list = Array.isArray(deps) ? deps : null; const same = prev && list && prev.deps && list.length === prev.deps.length && list.every((v, j) => Object.is(v, prev.deps[j])); if (!prev || !same) ctx.hooks[i] = { value: fn(), deps: list ? [...list] : null }; return ctx.hooks[i].value },
  useCallback(fn) { const ctx = currentCtx; const i = ctx.i++; if (!(i in ctx.hooks)) ctx.hooks[i] = fn; return ctx.hooks[i] },
  useEffect(fn) { currentCtx.effects.push(fn) },
  useLayoutEffect(fn) { currentCtx.effects.push(fn) },
}
React.Component.prototype.isReactComponent = true
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
async function settle(times = 3) { for (let i = 0; i < times; i += 1) await tick() }

function expand(node, key) {
  if (node == null || node === false || node === true) return null
  if (typeof node === 'string' || typeof node === 'number') return { text: String(node) }
  if (Array.isArray(node)) return node.map((child, i) => expand(child, `${key}.${i}`)).filter(Boolean)
  if (!node || typeof node !== 'object') return null
  const { type, props, children } = node
  if (typeof type === 'function' && type.prototype?.isReactComponent) return expand(new type({ ...props, children }).render(), `${key}/class`)
  if (typeof type === 'function') {
    const hooks = hookStore.get(key) ?? []
    hookStore.set(key, hooks)
    const prev = currentCtx
    currentCtx = { key, hooks, i: 0, effects: [] }
    let out
    try { out = type({ ...props, children }) } finally {
      const effects = currentCtx.effects
      currentCtx = prev
      if (!mountedKeys.has(key)) { mountedKeys.add(key); effectQueue.push(...effects) }
    }
    return expand(out, `${key}/c`)
  }
  if (type === Fragment) return children.map((child, i) => expand(child, `${key}.${i}`)).filter(Boolean)
  const kids = children.length ? children.flatMap((child, i) => [expand(child, `${key}.${i}`)]).filter(Boolean) : []
  return { tag: String(type), props: props ?? {}, children: kids }
}
async function renderTree(vnode, { fresh = true } = {}) {
  if (fresh) { hookStore.clear(); mountedKeys.clear() }
  let tree = null
  for (let pass = 0; pass < 10; pass += 1) {
    effectQueue = []; dirty = false
    tree = expand(vnode, 'root')
    for (const effect of effectQueue) { try { effect() } catch {} }
    await settle()
    if (!dirty) break
  }
  return tree
}
function walk(node, fn) {
  if (!node) return
  fn(node)
  for (const child of node.children ?? []) walk(child, fn)
}
function find(tree, pred) {
  let hit = null
  walk(tree, (node) => { if (!hit && pred(node)) hit = node })
  return hit
}
function findAll(tree, pred) {
  const out = []
  walk(tree, (node) => { if (pred(node)) out.push(node) })
  return out
}
function textOf(node) {
  if (!node) return ''
  if (node.text != null) return node.text
  return (node.children ?? []).map(textOf).join(' ')
}
const norm = (text) => String(text ?? '').replace(/\s+/g, ' ').trim()
const attr = (node, name) => (node?.props ? node.props[name] : undefined)
const byAction = (tree, action) => find(tree, (n) => attr(n, 'data-game-action') === action)

// ── 环境替身：window 事件（确认框）+ fetch 记录 ───────────────────────────────
const storage = new Map()
const localStorageStub = {
  getItem: (k) => (storage.has(k) ? storage.get(k) : null),
  setItem: (k, v) => { storage.set(k, String(v)) },
  removeItem: (k) => { storage.delete(k) },
}
const documentStub = {
  hidden: false, getElementById: () => null,
  createElement: () => ({ set textContent(v) { this._t = v }, get textContent() { return this._t } }),
  head: { appendChild: () => {} }, querySelector: () => null, querySelectorAll: () => [],
  addEventListener: () => {}, removeEventListener: () => {},
}
const toasts = []
const confirmLog = []
let confirmAnswer = true
const winListeners = new Map()
const windowStub = {
  __ModuleLoader__: { load({ factory }) { windowStub.__factory = factory } },
  addEventListener: (type, fn) => { const list = winListeners.get(type) ?? []; list.push(fn); winListeners.set(type, list) },
  removeEventListener: (type, fn) => { const list = winListeners.get(type) ?? []; winListeners.set(type, list.filter((row) => row !== fn)) },
  open: () => {},
  location: { href: 'http://127.0.0.1:3158/' }, localStorage: localStorageStub,
  dispatchEvent: (event) => {
    for (const fn of winListeners.get(event?.type) ?? []) { try { fn(event) } catch {} }
    return true
  },
  setTimeout: (fn) => setTimeout(fn, 0), clearTimeout: () => {},
}
// 站内确认框：记下参数并当场按 confirmAnswer 答，模拟主人点「启动 / 停止 / 切换」。
windowStub.addEventListener('genzai:confirm-request', (event) => {
  const detail = event?.detail
  if (!detail || typeof detail.resolve !== 'function') return
  confirmLog.push(detail.options || {})
  void Promise.resolve().then(() => detail.resolve(confirmAnswer))
})

// ── GET/POST /game 夹具（与 lib/routes/game.js 的返回形状一致）─────────────────
const defaultGames = () => ([
  { id: 'mc', listening: false, detected: false, reason: '', port: 8765, sessionId: '', startedAt: 0 },
  { id: 'mindustry', listening: false, detected: false, reason: '', port: 17800, sessionId: '', startedAt: 0 },
])
function statusOf(o = {}) {
  const base = {
    available: true,
    enabled: o.enabled === true,
    fake: false,
    activeGame: o.activeGame || '',
    sessionId: o.sessionId || '',
    sessionKey: 'subsystem:game',
    mode: o.mode || 'teammate',
    character: { id: 'c1', name: '小鲸鱼' },
    startedAt: o.startedAt || 0,
    uptimeMs: o.uptimeMs || 0,
    idleMs: o.idleMs || 0,
    limits: { maxSessionMinutes: 180, idleStopMinutes: 10, autoStartOnDetect: true, recapOnClose: true },
    allowedGames: ['mc', 'mindustry'],
    activePriority: ['mc', 'mindustry'],
    games: o.games || defaultGames(),
    adapter: o.adapter || null,
    session: o.session || null,
    lastBrief: o.lastBrief || null,
    lastDetectAt: o.lastDetectAt || 0,
    lastRecapAt: o.lastRecapAt || 0,
    error: o.error || '',
  }
  if (o.available === false) return { available: false, code: 'GAME_NOT_WIRED', error: '游戏运行时还没接到宿主' }
  return base
}
function settingsOf(o = {}) {
  return {
    enabled: o.enabled === true,
    autoStartOnDetect: o.autoStartOnDetect !== false,
    activePriority: o.activePriority || ['mc', 'mindustry'],
    allowedGames: o.allowedGames || ['mc', 'mindustry'],
    maxSessionMinutes: o.maxSessionMinutes ?? 180,
    idleStopMinutes: o.idleStopMinutes ?? 10,
    recapOnClose: o.recapOnClose !== false,
    preset: 'genzai-game-mc',
    presetByGame: { mc: 'genzai-game-mc', mindustry: 'genzai-game-mindustry' },
    model: '', effort: '',
  }
}
function payloadOf(o = {}) {
  const status = statusOf(o.status)
  return {
    ok: true, ...status, status,
    settings: settingsOf({ enabled: status.enabled === true, ...(o.settings || {}) }),
    defaults: { allowedGames: ['mc', 'mindustry'] },
    actions: ['detect', 'start', 'stop', 'switch', 'settings', 'recap'],
    phone: { entry: false },
  }
}
let gamePayload = payloadOf()
const replies = {}
let bootstrapReply = null
const requestLog = []
const okJson = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data })
const errJson = (status, data) => ({ ok: false, status, json: async () => data })
const fetchStub = async (url, init = {}) => {
  const u = String(url)
  const method = String(init.method || 'GET').toUpperCase()
  const body = init.body ? JSON.parse(String(init.body)) : null
  requestLog.push({ url: u, method, body })
  if (u.includes('/bootstrap')) return bootstrapReply || okJson({ ok: true })
  if (!u.includes('/game')) return okJson({ ok: true })
  if (method === 'GET') {
    if (replies.get) { const reply = replies.get; delete replies.get; return reply }
    return okJson(gamePayload)
  }
  const action = String(body?.action || '')
  if (replies[action]) { const reply = replies[action]; delete replies[action]; return reply }
  if (action === 'detect') {
    const games = defaultGames().map((row) => ({ ...row, listening: row.id === 'mc', detected: row.id === 'mc', reason: row.id === 'mc' ? '' : 'port closed' }))
    gamePayload = { ...gamePayload, games, lastDetectAt: Date.now() }
    gamePayload.status = { ...gamePayload.status, games, lastDetectAt: gamePayload.lastDetectAt }
    return okJson({ ok: true, fake: false, at: gamePayload.lastDetectAt, games, status: gamePayload.status })
  }
  if (action === 'start' || action === 'switch') {
    const gameId = String(body?.game || '')
    const status = statusOf({ enabled: true, activeGame: gameId, sessionId: `genzai-game-小鲸鱼-${gameId}`, uptimeMs: 0, startedAt: Date.now() })
    gamePayload = { ...payloadOf({ settings: { enabled: true } }), ...status, status, settings: gamePayload.settings }
    gamePayload.settings = { ...gamePayload.settings, enabled: true }
    return okJson({ ok: true, game: gameId, sessionId: status.sessionId, status: gamePayload.status })
  }
  if (action === 'stop') {
    const status = statusOf({ enabled: true })
    gamePayload = { ...gamePayload, ...status, status }
    return okJson({ ok: true, game: '', sessionId: '', cancelled: true, archived: true, recap: { ok: false, code: 'GAME_RECAP_NOT_IMPLEMENTED' }, status })
  }
  if (action === 'settings') {
    const next = { ...gamePayload.settings, ...(body?.settings || {}) }
    const status = statusOf({ enabled: next.enabled === true })
    gamePayload = { ...payloadOf({ settings: next }), ...status, status, settings: next }
    return okJson({ ok: true, settings: next, status })
  }
  if (action === 'recap') {
    return errJson(501, { ok: false, code: 'GAME_RECAP_NOT_IMPLEMENTED', error: '复盘还没接（P80-S6 只落骨架，P80-S7 接真实复盘/记忆）', hint: '现在可以在游戏页看事件流；复盘落盘等 S7' })
  }
  return okJson({ ok: true })
}
const run = new Function('window', 'document', 'navigator', 'localStorage', 'fetch', 'AbortSignal', 'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', source)
run(windowStub, documentStub, { clipboard: { writeText: async () => {} }, userAgent: 'node' }, localStorageStub, fetchStub,
  { timeout: () => ({}) }, { log() {}, warn() {}, error() {} }, () => 0, () => {}, () => 0, () => {})
const moduleExports = windowStub.__factory((name) => { if (name === 'react') return React; throw new Error(`未预期的 require(${name})`) })
const pages = moduleExports.__pages || {}
const GameTab = pages.GameTab
const noop = () => {}
const gameProps = { toast: (text) => toasts.push(String(text)), goTab: noop }
const renderGame = (fresh = true) => renderTree(React.createElement(GameTab, gameProps), { fresh })
const resetFixture = () => { gamePayload = payloadOf(); for (const key of Object.keys(replies)) delete replies[key]; requestLog.length = 0; toasts.length = 0; confirmLog.length = 0; confirmAnswer = true }

// ── 0. 文件与注册表（静态契约）────────────────────────────────────────────────
console.log('## 0. 文件 / 注册 / 设计 token')
ok(typeof GameTab === 'function', 'lib/client.js 能取到 GameTab（页面已打进产物）')
ok(manifest.files.some((row) => row.name === '16n-game.js'), 'build.manifest.json 已登记 16n-game.js')
ok(fs.existsSync(path.join(PLUGIN, 'src-ui', '16n-game.js')), '页面文件名就是 16n-game.js（role-runtime 的 page 指向它）')
ok(!fs.existsSync(path.join(PLUGIN, 'src-ui', '16m-game.js')), '没有误用 16m 前缀（16m-identity-pill.js 已被占用）')
includes(appSrc, '["game", "游戏", "♘"]', '导航「平台」组加了「游戏」')
includes(appSrc, 'game: { title: "游戏"', 'PAGES 加了 game 标题')
includes(appSrc, 'if (tab === "game") return h(GameTab, {', 'renderTab 接了游戏页')
includes(appSrc, '{ id: "game", name: "游戏", go: "game", page: "游戏" }', '顶栏第七个胶囊 = 游戏（catalog 顺序末尾）')
const pillIds = [...appSrc.matchAll(/\{ id: "(main|qq|wechat|bili|work|paint|game)", name: "/g)].map((m) => m[1])
ok(pillIds.join(',') === 'main,qq,wechat,bili,work,paint,game', `顶栏七胶囊顺序（实得 ${pillIds.join(',')}）`)
includes(appSrc, '      GameTab,', '__pages 导出了 GameTab')
ok(JSON.stringify(manifest.files.map((row) => row.name)) === JSON.stringify([...manifest.files.map((row) => row.name)].sort()), 'manifest 文件顺序仍是按名排序（16n 在 16m 之后、16p 之前）')
const p90 = css.slice(css.indexOf('P80-S9：游戏页'))
ok(p90.length > 400, 'console.css 有 P80-S9 块')
ok(!/#[0-9a-fA-F]{3,8}\b/.test(p90) && !/rgba?\(/.test(p90), 'P80-S9 块无写死 hex/rgba')
// 与 scripts/test-ui-tokens.mjs 的 lintBlock 同口径：媒体查询断点不算写死 px。
const p90Rules = p90.split('\n').filter((line) => !/^\s*@(media|container|supports)/.test(line)).join('\n')
ok(!/(?:margin|padding|gap|font-size|line-height|border-radius|width|height)\s*:[^;}]*\b\d+(?:\.\d+)?px\b/.test(p90Rules), 'P80-S9 块的间距/字号/圆角没有写死 px')
includes(p90, '/* P80-S9 */', 'P80-S9 块尾有标记')
includes(css, '[data-grid-id="game-cards"]', '1100/760 单列：游戏两张卡有单列覆盖')
ok(!/\.qbw-(?:card|collapsible|status-card)[^{]*\{[^}]*height\s*:\s*100%/.test(p90), '游戏块没有卡片 height:100%')
notIncludes(gameSrc, 'height: "100%"', '页面源码不写 height:100%')
for (const marker of ['data-game-page', 'data-game-state', 'data-game-action', 'data-game-card', 'data-game-detected', 'data-game-settings', 'data-game-recap', 'data-game-boundary']) {
  includes(gameSrc, marker, `页面有 ${marker} 定位标记`)
}
ok([...gameSrc.matchAll(/askConfirm\(/g)].length >= 3 && [...gameSrc.matchAll(/confirmText: "(启动|停止|切换)"/g)].length >= 3, '启动/停止/切换都走站内确认并带动作词')

// ── 1. 默认关：不自动连接、不自动起游戏 ─────────────────────────────────────
console.log('## 1. disabled（默认关）')
resetFixture()
let tree = await renderGame()
let html = norm(textOf(tree))
ok(attr(find(tree, (n) => attr(n, 'data-game-page')), 'data-game-state') === 'disabled', 'data-game-state=disabled（默认关）')
includes(html, '已关闭（默认）', '顶部写「已关闭（默认）」')
includes(html, '实验', '标了「实验」口径')
includes(html, '关着就不会检测、不会启动任何游戏', '说明关着不检测、不起游戏')
includes(html, 'Minecraft', 'MC 卡在')
includes(html, 'Mindustry', 'Mindustry 卡在')
includes(html, '8765', 'MC 端口 8765 写出来了')
includes(html, '17800', 'Mindustry 端口 17800 写出来了')
includes(html, '没测过', '没探活过就写「没测过」，不冒充离线/在线')
includes(html, '不代打', '边界文案：不代打')
includes(html, '不操控玩家本体', '边界文案：不操控玩家本体')
includes(html, '不 PvP', '边界文案：不 PvP')
includes(html, '用新测试存档', '「用新测试存档，不碰现有存档」提示')
includes(html, '不会自动起', '写明不会自动起游戏')
const getCalls = requestLog.filter((row) => row.method === 'GET' && row.url.includes('/game'))
ok(getCalls.length === 1, `挂载只读一次 GET /game（实得 ${getCalls.length}）`)
ok(!requestLog.some((row) => row.method === 'POST'), '挂载时不发任何写请求（不自动检测/不自动启动）')
ok(requestLog.every((row) => row.url.startsWith('/dsh-genzai-sim-agi/api/')), '所有请求都走插件同源 API（无外部地址）')

// ── 2. 未接线 503 GAME_NOT_WIRED ─────────────────────────────────────────────
console.log('## 2. 未接线（503 GAME_NOT_WIRED）')
resetFixture()
gamePayload = payloadOf({ status: { available: false } })
tree = await renderGame()
html = norm(textOf(tree))
ok(attr(find(tree, (n) => attr(n, 'data-game-page')), 'data-game-state') === 'unwired', 'status.available=false → 未接线')
includes(html, 'GAME_NOT_WIRED', '原样显示 503 的 code')
includes(html, '游戏运行时还没接到宿主', '原样显示 503 的人话')
ok(Boolean(find(tree, (n) => attr(n, 'data-game-action') === 'detect' && attr(n, 'disabled') === true)), '未接线时「检测」不可点')

// 3. GET 直接失败（后端异常）
resetFixture()
replies.get = errJson(500, { ok: false, code: 'GAME_FAILED', error: '宿主内部错误（测试夹具）' })
tree = await renderGame()
html = norm(textOf(tree))
ok(attr(find(tree, (n) => attr(n, 'data-game-page')), 'data-game-state') === 'error', 'GET 失败 → 读不到状态（error）')
includes(html, 'GAME_FAILED', '失败原样显示 code')
includes(html, '宿主内部错误', '失败原样显示 error 正文')
ok(Boolean(find(tree, (n) => n.tag === 'button' && norm(textOf(n)).includes('重试'))), '错误条带「重试」')

// ── 4. 已开启未运行（idle）：检测 → 在线/离线 ────────────────────────────────
console.log('## 4. idle + 探活')
resetFixture()
gamePayload = payloadOf({ status: { enabled: true }, settings: { enabled: true } })
tree = await renderGame()
ok(attr(find(tree, (n) => attr(n, 'data-game-page')), 'data-game-state') === 'idle', '开着但没会话 → idle')
includes(norm(textOf(tree)), '已开启，没在玩', 'idle 文案')
includes(norm(textOf(tree)), '没有会话', '卡上写「没有会话」')
requestLog.length = 0
const detectBtn = byAction(tree, 'detect')
ok(Boolean(detectBtn?.props?.onClick), '「检测一下」可点')
await detectBtn.props.onClick({ preventDefault() {}, stopPropagation() {} })
await settle(6)
const detectCall = requestLog.find((row) => row.method === 'POST' && row.body?.action === 'detect')
ok(Boolean(detectCall), '点检测 → POST /game {action:"detect"}')
ok(!requestLog.some((row) => row.method === 'POST' && row.body?.action !== 'detect'), '检测只发 detect，不发 start')
tree = await renderGame(false)
html = norm(textOf(tree))
ok(attr(find(tree, (n) => attr(n, 'data-game-card') === 'mc'), 'data-game-detected') === 'online', 'MC 探到在线（data-game-detected=online）')
ok(attr(find(tree, (n) => attr(n, 'data-game-card') === 'mindustry'), 'data-game-detected') === 'offline', 'Mindustry 探到离线（data-game-detected=offline）')
includes(html, '在线（8765 端口在听）', '在线文案带端口')
includes(html, '离线（17800 端口没开', '离线文案带端口与原因')
ok(toasts.some((t) => t.includes('探测完成')), '探测完成有 toast')

// ── 5. 启动：确认 → POST start；会话/时长上屏幕 ──────────────────────────────
console.log('## 5. 启动 / 停止 / 切换')
requestLog.length = 0
const startMc = byAction(tree, 'start:mc')
ok(Boolean(startMc?.props?.onClick), 'MC 卡「启动」可点')
await startMc.props.onClick({ preventDefault() {}, stopPropagation() {} })
await settle(8)
ok(confirmLog.some((row) => String(row.confirmText) === '启动'), '启动前弹站内确认（动作词「启动」）')
ok(confirmLog.some((row) => String(row.message || '').includes('新建测试存档')), '确认文案写明用新建测试存档')
const startCall = requestLog.find((row) => row.method === 'POST' && row.body?.action === 'start')
ok(startCall?.body?.game === 'mc', 'POST start 带 game=mc')
tree = await renderGame(false)
html = norm(textOf(tree))
ok(attr(find(tree, (n) => attr(n, 'data-game-page')), 'data-game-state') === 'running', '起会话后 → running')
includes(html, '运行中 · MC', '顶部写「运行中 · MC」')
includes(html, 'genzai-game-小鲸鱼-mc', '会话 id 上屏幕')
ok(Boolean(find(tree, (n) => attr(n, 'data-game-action') === 'start:mc' && attr(n, 'disabled') === true)), '已在玩 MC 时 MC 的「启动」不可点')

// 切换：先停旧再起新（确认词「切换」）
requestLog.length = 0
const switchBtn = byAction(tree, 'switch:mindustry')
ok(Boolean(switchBtn?.props?.onClick) && attr(switchBtn, 'disabled') !== true, '可切到 Mindustry')
await switchBtn.props.onClick({ preventDefault() {}, stopPropagation() {} })
await settle(8)
ok(confirmLog.some((row) => String(row.confirmText) === '切换'), '切换前弹确认（动作词「切换」）')
ok(requestLog.some((row) => row.body?.action === 'switch' && row.body?.game === 'mindustry'), 'POST switch 带 game=mindustry')
tree = await renderGame(false)
includes(norm(textOf(tree)), '运行中 · Mindustry', '切到 Mindustry 后顶部跟着变')

// 停止
requestLog.length = 0
const stopBtn = byAction(tree, 'stop')
ok(Boolean(stopBtn?.props?.onClick), '顶部「停止」可点')
await stopBtn.props.onClick({ preventDefault() {}, stopPropagation() {} })
await settle(8)
ok(confirmLog.filter((row) => String(row.confirmText) === '停止').length >= 1, '停止前弹确认（动作词「停止」、危险色）')
const stopCall = requestLog.find((row) => row.method === 'POST' && row.body?.action === 'stop')
ok(stopCall?.body?.game === 'mindustry', 'POST stop 带当前游戏')
tree = await renderGame(false)
ok(attr(find(tree, (n) => attr(n, 'data-game-page')), 'data-game-state') === 'idle', '停完回 idle')

// ── 6. 角色令牌只读：403 GAME_OWNER_ONLY 原样显示 ────────────────────────────
console.log('## 6. 403 GAME_OWNER_ONLY（角色令牌只读）')
resetFixture()
gamePayload = payloadOf({ status: { enabled: true }, settings: { enabled: true } })
replies.start = errJson(403, { ok: false, code: 'GAME_OWNER_ONLY', error: '只有主人控制台能做 start（角色/渠道令牌只读）', hint: '游戏起停/切换/改设置请在电脑端游戏页操作；角色只能读状态与探活' })
tree = await renderGame()
await byAction(tree, 'start:mc').props.onClick({ preventDefault() {}, stopPropagation() {} })
await settle(8)
tree = await renderGame(false)
html = norm(textOf(tree))
includes(html, 'GAME_OWNER_ONLY', '403 的 code 原样显示')
includes(html, '只有主人控制台能做 start', '403 的 error 原样显示')
includes(html, '角色只能读状态与探活', '403 的 hint 原样显示')
ok(toasts.some((t) => t.includes('GAME_OWNER_ONLY')), '403 同时有 toast（不静默）')

// 关着时点启动 → 403 GAME_DISABLED 也是原样
resetFixture()
replies.start = errJson(403, { ok: false, code: 'GAME_DISABLED', error: '游戏子系统还关着', hint: '先在设置卡里打开总开关；默认关，关闭时不会启动任何游戏' })
tree = await renderGame()
await byAction(tree, 'start:mc').props.onClick({ preventDefault() {}, stopPropagation() {} })
await settle(8)
html = norm(textOf(await renderGame(false)))
includes(html, 'GAME_DISABLED', 'GAME_DISABLED 原样显示')

// ── 7. 设置：保存成功 / 失败不回滚（不静默）─────────────────────────────────
console.log('## 7. 设置保存')
resetFixture()
gamePayload = payloadOf({ status: { enabled: true }, settings: { enabled: true } })
tree = await renderGame()
const enabledBox = find(tree, (n) => attr(n, 'data-game-setting') === 'enabled')
ok(Boolean(enabledBox?.props?.onChange), '设置卡有 enabled 开关')
// 关掉 autoStartOnDetect、把单局上限改成 90
const autoBox = find(tree, (n) => attr(n, 'data-game-setting') === 'autoStartOnDetect')
await autoBox.props.onChange({ target: { checked: false } })
await settle(2)
tree = await renderGame(false)
const maxBox = find(tree, (n) => attr(n, 'data-game-setting') === 'maxSessionMinutes')
await maxBox.props.onChange({ target: { value: '90' } })
await settle(2)
tree = await renderGame(false)
requestLog.length = 0
const saveBtn = byAction(tree, 'save-settings')
ok(Boolean(saveBtn?.props?.onClick) && attr(saveBtn, 'disabled') !== true, '有改动时「保存设置」可点')
await saveBtn.props.onClick({ preventDefault() {}, stopPropagation() {} })
await settle(8)
const settingsCall = requestLog.find((row) => row.body?.action === 'settings')
ok(Boolean(settingsCall), '保存走 POST /game {action:"settings"}')
const sent = settingsCall?.body?.settings || {}
ok(sent.enabled === true && sent.autoStartOnDetect === false && sent.maxSessionMinutes === 90, '保存体带页面上改的三项（enabled/autoStartOnDetect/maxSessionMinutes）')
ok(Array.isArray(sent.allowedGames) && Array.isArray(sent.activePriority) && sent.idleStopMinutes != null && sent.recapOnClose != null, '保存体带齐 7 个设置键（allowedGames/activePriority/idleStopMinutes/recapOnClose）')
ok(toasts.some((t) => t.includes('游戏设置已保存')), '保存成功有 toast')
tree = await renderGame(false)
ok(attr(find(tree, (n) => attr(n, 'data-game-setting') === 'autoStartOnDetect'), 'checked') !== true, '保存后 autoStartOnDetect 仍是关（服务端已接受）')

// 保存失败：409 CONFIG_STALE —— 原样报错，且界面不回滚
resetFixture()
gamePayload = payloadOf({ status: { enabled: true }, settings: { enabled: true } })
replies.settings = errJson(409, { ok: false, code: 'CONFIG_STALE', error: '配置已被别处修改', hint: '点「重新读取」后再改' })
tree = await renderGame()
await find(tree, (n) => attr(n, 'data-game-setting') === 'maxSessionMinutes').props.onChange({ target: { value: '120' } })
await settle(2)
tree = await renderGame(false)
await byAction(tree, 'save-settings').props.onClick({ preventDefault() {}, stopPropagation() {} })
await settle(8)
tree = await renderGame(false)
html = norm(textOf(tree))
includes(html, 'CONFIG_STALE', '保存失败的 code 原样显示')
includes(html, '配置已被别处修改', '保存失败的 error 原样显示')
includes(html, '没有回滚', '明说「没有回滚，界面仍然是你改的值」')
ok(String(attr(find(tree, (n) => attr(n, 'data-game-setting') === 'maxSessionMinutes'), 'value')) === '120', '失败后输入框仍是 120（不静默改回去）')

// 两个游戏都不勾：前端先拦，不发请求
resetFixture()
gamePayload = payloadOf({ status: { enabled: true }, settings: { enabled: true } })
tree = await renderGame()
for (const id of ['mc', 'mindustry']) {
  const box = find(tree, (n) => attr(n, 'data-game-allowed') === id)
  await box.props.onChange({ target: { checked: false } })
  await settle(2)
  tree = await renderGame(false)
}
requestLog.length = 0
await byAction(tree, 'save-settings').props.onClick({ preventDefault() {}, stopPropagation() {} })
await settle(4)
ok(!requestLog.some((row) => row.body?.action === 'settings'), '两个游戏都不勾时不发保存请求（前端先拦）')
includes(norm(textOf(await renderGame(false))), '至少留一个允许的游戏', '给出「至少留一个」的下一步')

// ── 8. 复盘 501：人话，不写「已完成」─────────────────────────────────────────
console.log('## 8. 复盘 501 GAME_RECAP_NOT_IMPLEMENTED')
resetFixture()
gamePayload = payloadOf({ status: { enabled: true }, settings: { enabled: true } })
tree = await renderGame()
await byAction(tree, 'recap').props.onClick({ preventDefault() {}, stopPropagation() {} })
await settle(8)
tree = await renderGame(false)
html = norm(textOf(tree))
ok(attr(find(tree, (n) => attr(n, 'data-game-recap')), 'data-game-recap') === 'not-implemented', 'data-game-recap=not-implemented')
includes(html, '501 GAME_RECAP_NOT_IMPLEMENTED', '原样写 501 + code')
includes(html, '复盘还没实现', '人话：复盘还没实现')
includes(html, '不是「已写完」', '明说刚才那句不是「已写完」')
ok(!html.includes('复盘完成'), '没把 501 显示成「复盘完成」')

// 会话面板：没有事件接口就如实「接口未接」
includes(html, '接口未接', '没有事件流时如实写「接口未接」')
ok(attr(find(tree, (n) => attr(n, 'data-game-events')), 'data-game-events') === 'unwired', 'data-game-events=unwired（不造假事件）')
includes(html, '队友', '三档身份：队友')
includes(html, '参谋', '三档身份：参谋')
includes(html, '观赏', '三档身份：观赏')
ok(attr(find(tree, (n) => attr(n, 'data-game-mode')), 'data-game-mode') === 'teammate', '默认档位 = 队友')

// 有简报时显示简报（不是编的）
resetFixture()
gamePayload = payloadOf({ status: { enabled: true, activeGame: 'mc', sessionId: 'genzai-game-小鲸鱼-mc', lastBrief: { summary: '世界有 3 名同伴，主人在挖矿。' } }, settings: { enabled: true } })
tree = await renderGame()
ok(attr(find(tree, (n) => attr(n, 'data-game-events')), 'data-game-events') === 'brief', '有简报 → data-game-events=brief')
includes(norm(textOf(tree)), '世界有 3 名同伴', '简报内容上屏幕')

// ── 9. 七卡 / 八桶 / 七胶囊 / 诊断只读块 ────────────────────────────────────
console.log('## 9. 七子系统：开关七格 / 额度八桶 / 诊断只读')
includes(overviewSrc, 'const SUBSYS_ORDER = ["main", "qq", "wechat", "bili", "work", "paint", "game"]', '开关页七子系统顺序（game 在末尾）')
includes(overviewSrc, '"总控 · 七个子系统"', '总控卡标题改「七个子系统」')
includes(overviewSrc, 'id: "game", icon: "♘", name: "游戏"', '总控加「游戏」一格')
includes(overviewSrc, '{ id: "game", label: "游戏", icon: "♘" }', '上下文表加「游戏」一行')
includes(tokenSrc, 'id: "game", title: "游戏", icon: "♘"', '额度页加「游戏」桶')
ok(tokenSrc.indexOf('id: "paint"') < tokenSrc.indexOf('id: "game"') && tokenSrc.indexOf('id: "game"') < tokenSrc.indexOf('id: "other"'), 'game 桶在 paint 之后、other 之前（与 src/token-budget.js 同序）')
includes(tokenSrc, 'h("th", null, "游戏")', '历史表加「游戏」列')
includes(tokenSrc, '主循环 / QQ / 微信 / B站 / 工作 / 画画 / 游戏 / 后台其他', '总额说明改「八类」口径')
includes(diagSrc, 'h(GameDiagCard, { toast })', '诊断页挂了游戏只读块')
includes(gameSrc, 'function GameDiagCard(', '诊断块的实现在 16n-game.js（只读）')
includes(gameSrc, 'data-game-diag-readonly', '诊断块带只读标记')
includes(schemaSrc, 'const GAME_FIELDS = [', '参数元数据加了 GAME_FIELDS')
includes(schemaSrc, 'F("subsystems.game.enabled", "打开游戏面"', 'GAME_FIELDS 有 enabled（默认关）')
ok([...schemaSrc.matchAll(/F\("subsystems\.game\./g)].length === 7, `subsystems.game.* 一共 7 个字段（实得 ${[...schemaSrc.matchAll(/F\("subsystems\.game\./g)].length}）`)
includes(paramsSrc, '...GAME_FIELDS,', '参数中心接了 GAME_FIELDS')
ok(!/enabled:\s*false/.test(schemaSrc.slice(schemaSrc.indexOf('const GAME_FIELDS'), schemaSrc.indexOf('const GAME_FIELDS') + 1600)), 'GAME_FIELDS 不复制默认值（默认值只来自 config.js / readDefaults）')

// 真实渲染开关页：七个 tile
const overviewFixture = {
  version: 'test', bridge: { running: false, ok: true }, scheduler: {}, snowluma: {}, launch: {}, mode: {}, memoryV2: {},
  subsystems: { main: {}, qq: {}, wechat: {}, bili: {}, work: {}, paint: {}, game: { running: false } },
  context: { categories: {} }, handoffBoard: { rows: [] },
}
const qqFixture = { subsystems: { main: { enabled: false }, qq: { enabled: false }, wechat: { enabled: false }, bili: { enabled: false }, work: { enabled: false }, paint: { enabled: false }, game: { enabled: false } }, characterHome: {} }
try {
  const overviewTree = await renderTree(React.createElement(pages.OverviewTab, {
    overview: overviewFixture, processes: null, reload: async () => {}, reloadLight: async () => {},
    busy: '', setBusy: noop, toast: noop, unified: {}, goTab: noop, qq: qqFixture, setQq: noop,
  }))
  const tiles = findAll(overviewTree, (n) => attr(n, 'data-subsys-tile'))
  ok(tiles.length === 7, `开关页总控有 7 格（实得 ${tiles.length}）`)
  ok(tiles.some((n) => attr(n, 'data-subsys-tile') === 'game'), '第 7 格是 game')
  const gameTile = find(overviewTree, (n) => attr(n, 'data-subsys-tile') === 'game')
  includes(norm(textOf(gameTile)), '游戏', 'game 格写「游戏」')
  ok(attr(gameTile, 'data-tone') === 'neutral' || attr(gameTile, 'data-tone') === '', '默认关的 game 格是中性（不报黄/红）')
} catch (error) {
  ok(false, `开关页渲染失败：${String(error.message).slice(0, 120)}`)
}

// 真实渲染额度页：八张卡
try {
  const budget = {
    ok: true, day: '2026-12-22', limits: {}, usage: {}, ratios: {}, blocked: {}, alertedToday: null, priceTable: { version: 'test' },
  }
  for (const id of ['main', 'qq', 'wechat', 'bili', 'work', 'paint', 'game', 'other', 'total']) {
    budget.limits[id] = { cny: null, tokens: null }
    budget.usage[id] = { cost: 0, tokens: 0 }
    budget.ratios[id] = {}
  }
  const tokenTree = await renderTree(React.createElement(pages.TokenTab, {
    budget, limits: budget.limits,
    onChange: noop, onSaveScope: noop, disabled: false, savingScope: '', alertedToday: null,
    history: { ok: true, days: [], retentionDays: 90 }, historyDays: 7, onHistoryDays: noop, historyLoading: false,
    reportHistory: { ok: true, reports: null }, keys: { ok: true, supported: true, systems: {}, routes: {} },
    keyBusy: '', onKeyAction: noop, toast: noop,
  }))
  const budgetCards = findAll(tokenTree, (n) => String(attr(n, 'className') || '').split(/\s+/).includes('qbw-budget-card'))
  ok(budgetCards.length === 8, `额度页 8 张分系统卡（实得 ${budgetCards.length}）`)
  includes(norm(textOf(tokenTree)), '游戏', '额度页有「游戏」卡标题')
} catch (error) {
  ok(false, `额度页渲染失败：${String(error.message).slice(0, 120)}`)
}

// Shell：七胶囊（顶栏按 SUBSYS_PILLS 渲染；壳首屏读 /bootstrap，这里给最小夹具）
try {
  resetFixture()
  replies.get = null
  const bootBudget = { ok: true, day: '2026-12-22', limits: {}, usage: {}, ratios: {}, blocked: {}, priceTable: { version: 'test' } }
  for (const id of ['main', 'qq', 'wechat', 'bili', 'work', 'paint', 'game', 'other', 'total']) {
    bootBudget.limits[id] = { cny: null, tokens: null }
    bootBudget.usage[id] = { cost: 0, tokens: 0 }
    bootBudget.ratios[id] = {}
  }
  bootstrapReply = okJson({
    ok: true,
    config: { qq: qqFixture, bili: {}, unified: {}, stamps: { qq: 's1', bili: 's1', unified: 's1' } },
    overview: overviewFixture,
    processes: { ok: true, items: [], qq: {} },
    budget: bootBudget,
  })
  const shellTree = await renderTree(React.createElement(pages.Shell))
  const pills = findAll(shellTree, (n) => attr(n, 'data-subsys-pill'))
  ok(pills.length === 7, `顶栏 7 个胶囊（实得 ${pills.length}）`)
  ok(pills.some((n) => attr(n, 'data-subsys-pill') === 'game'), '胶囊里有 game')
  bootstrapReply = null
} catch (error) {
  ok(false, `Shell 渲染失败：${String(error.message).slice(0, 120)}`)
}

// 诊断块：真渲染（夹具 status.available=false → 如实未接线，不假 ready）
try {
  resetFixture()
  gamePayload = payloadOf({ status: { available: false } })
  const diagTree = await renderTree(React.createElement(moduleExports.__test ? pages.DiagnosticsTab : pages.DiagnosticsTab, { busy: '', setBusy: noop, toast: noop, reload: async () => {}, goTab: noop }))
  const diagBlock = find(diagTree, (n) => attr(n, 'data-game-diag'))
  ok(Boolean(diagBlock), '诊断页渲染出游戏块')
  includes(norm(textOf(diagBlock)), '未接线', '未接线时诊断块如实写「未接线」')
  includes(norm(textOf(diagBlock)), '8765', '诊断块列出 8765')
  includes(norm(textOf(diagBlock)), '17800', '诊断块列出 17800')
  ok(!findAll(diagBlock, (n) => attr(n, 'data-game-action')).length, '诊断块没有任何起停按钮（只读）')
} catch (error) {
  ok(false, `诊断页渲染失败：${String(error.message).slice(0, 140)}`)
}

// ── 10. 不泄漏路径/密钥 ─────────────────────────────────────────────────────
console.log('## 10. 脱敏')
resetFixture()
gamePayload = payloadOf({
  status: { enabled: true, activeGame: 'mc', sessionId: 'genzai-game-x-mc', error: '对端断开：C:\\Users\\test\\AppData\\Roaming\\numen\\mcp_server.json' },
  settings: { enabled: true },
})
tree = await renderGame()
html = norm(textOf(tree))
ok(!/[A-Za-z]:\\Users/i.test(html), '整页不出现 C:\\Users 本机路径')
ok(!/\bsk-[A-Za-z0-9]{6,}/.test(html), '整页不出现 sk- 密钥')
ok(!/Bearer\s+[A-Za-z0-9]/i.test(html), '整页不出现 Bearer 令牌')
ok(!/numen|BRAIN/i.test(html), '页面不出现 Numen/BRAIN token 字样')
includes(html, '<本机路径>', '原因里的绝对路径替换成占位符')

if (failures.length) {
  console.error(`\n❌ test-p80-game-ui 失败 ${failures.length} 项 / 共 ${passed + failures.length} 项`)
  process.exit(1)
}
console.log(`\n✅ test-p80-game-ui 通过（${passed} 项断言）`)
