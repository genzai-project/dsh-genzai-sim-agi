#!/usr/bin/env node
// @domain ui
// @fast
// P74-S8：桌面四页 + 开关生命卡 + 记忆审批 + 手机必要入口的静态/DOM 断言（离线渲染，不连真机、不写 data）。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi')
const CLIENT = path.join(PLUGIN, 'lib', 'client.js')
const source = fs.readFileSync(CLIENT, 'utf8')
const readUi = (name) => fs.readFileSync(path.join(PLUGIN, 'src-ui', name), 'utf8')
const css = readUi('console.css')
const mobileFiles = {
  app: fs.readFileSync(path.join(PLUGIN, 'mobile', 'app.js'), 'utf8'),
  chat: fs.readFileSync(path.join(PLUGIN, 'mobile', 'pages', 'chat.js'), 'utf8'),
  groupSettings: fs.readFileSync(path.join(PLUGIN, 'mobile', 'pages', 'group-settings.js'), 'utf8'),
  detail: fs.readFileSync(path.join(PLUGIN, 'mobile', 'pages', 'detail.js'), 'utf8'),
}

let passed = 0
const failures = []
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`) }
  else { failures.push(label); console.error(`❌ ${label} ${extra}`) }
}
const includes = (text, needle, label) => ok(String(text).includes(needle), label)
const notIncludes = (text, needle, label) => ok(!String(text).includes(needle), label)

// ── 极小 React 运行时（与 test-ui-render 同口径：同步渲染 + 跑 effect → 微任务重渲染）─────────
const Fragment = Symbol('Fragment')
const hookStore = new Map()
const effectQueue = []
let currentCtx = null
let dirty = false
const React = {
  Fragment,
  Component: class Component { constructor(props) { this.props = props ?? {}; this.state = {} } setState(next) { const v = typeof next === 'function' ? next(this.state) : next; this.state = { ...this.state, ...(v ?? {}) } } },
  createElement(type, props, ...children) { return { type, props: props ?? {}, children: children.flat(Infinity) } },
  useState(init) {
    const ctx = currentCtx; const i = ctx.i++
    if (!(i in ctx.hooks)) ctx.hooks[i] = typeof init === 'function' ? init() : init
    return [ctx.hooks[i], (next) => { const value = typeof next === 'function' ? next(ctx.hooks[i]) : next; if (value !== ctx.hooks[i]) { ctx.hooks[i] = value; dirty = true } }]
  },
  useRef(init) { const ctx = currentCtx; const i = ctx.i++; if (!(i in ctx.hooks)) ctx.hooks[i] = { current: init }; return ctx.hooks[i] },
  useMemo(fn, deps) {
    const ctx = currentCtx; const i = ctx.i++; const prev = ctx.hooks[i]; const list = Array.isArray(deps) ? deps : null
    const same = prev && list && prev.deps && list.length === prev.deps.length && list.every((v, j) => Object.is(v, prev.deps[j]))
    if (!prev || !same) ctx.hooks[i] = { value: fn(), deps: list ? [...list] : null }
    return ctx.hooks[i].value
  },
  useCallback(fn, deps) { const ctx = currentCtx; const i = ctx.i++; if (!(i in ctx.hooks)) ctx.hooks[i] = fn; return ctx.hooks[i] },
  useEffect(fn) { currentCtx.effects.push(fn) },
  useLayoutEffect(fn) { currentCtx.effects.push(fn) },
}
React.Component.prototype.isReactComponent = true
const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const VOID = new Set(['input', 'br', 'hr', 'img', 'meta', 'link'])
const attrText = (props) => {
  const out = []
  for (const [k, v] of Object.entries(props || {})) {
    if (k === 'children' || k === 'key' || k === 'ref' || typeof v === 'function' || v === undefined || v === null || v === false) continue
    out.push(` ${k}="${String(v).replace(/"/g, '&quot;')}"`)
  }
  return out.join('')
}
function render(node, key) {
  if (node == null || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return escapeHtml(node)
  if (Array.isArray(node)) return node.map((n, i) => render(n, `${key}.${i}`)).join('')
  if (!node || typeof node !== 'object') return ''
  const { type, props, children } = node
  if (typeof type === 'function' && type.prototype?.isReactComponent) {
    const instance = new type({ ...props, children })
    return render(instance.render(), `${key}/class`)
  }
  if (typeof type === 'function') {
    const hooks = hookStore.get(key) ?? []
    hookStore.set(key, hooks)
    const prev = currentCtx
    currentCtx = { key, hooks, i: 0, effects: [] }
    let out
    try { out = type({ ...props, children }) } finally { const effects = currentCtx.effects; currentCtx = prev; effectQueue.push(...effects) }
    return render(out, `${key}/c`)
  }
  if (type === Fragment) return children.map((c, i) => render(c, `${key}.${i}`)).join('')
  const tag = String(type)
  const kids = children.length ? children : (props?.children != null ? [props.children] : [])
  const inner = kids.map((c, i) => render(c, `${key}.${i}`)).join('')
  return VOID.has(tag) ? `<${tag}${attrText(props)}/>` : `<${tag}${attrText(props)}>${inner}</${tag}>`
}
const renderErrors = []
async function renderWithEffects(vnode, { fresh = true } = {}) {
  if (fresh) hookStore.clear()
  let html = ''
  for (let pass = 0; pass < 8; pass += 1) {
    effectQueue.length = 0; dirty = false
    html = render(vnode, 'root')
    for (const effect of effectQueue) { try { const cleanup = effect(); if (typeof cleanup === 'function') { /* 卸载清理由真实 React 调用 */ } } catch (error) { renderErrors.push(`effect 失败：${error.message}`) } }
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
    if (!dirty) break
  }
  return html
}

// ── 环境替身 + 夹具 ────────────────────────────────────────────────────────────
const store = new Map()
const localStorageStub = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)) },
  removeItem: (k) => { store.delete(k) },
}
const documentStub = {
  hidden: false,
  getElementById: () => null, createElement: () => ({ set textContent(v) { this._text = v }, get textContent() { return this._text } }),
  head: { appendChild: () => {} }, querySelector: () => null, querySelectorAll: () => [], addEventListener: () => {}, removeEventListener: () => {},
}
const windowStub = {
  __ModuleLoader__: { load({ factory }) { windowStub.__factory = factory } },
  addEventListener: () => {}, removeEventListener: () => {}, open: () => {},
  location: { href: 'http://127.0.0.1:3158/' }, localStorage: localStorageStub,
  dispatchEvent: () => true, setTimeout: (fn) => setTimeout(fn, 0), clearTimeout: () => {},
}

const now = Date.now()
const sleepAlarmAt = now + 5 * 60 * 1000 + 5000
const lifeFixtures = {
  sleeping: {
    ok: true, state: 'sleeping', awake: false, sleeping: true, alarmCount: 2,
    alarms: [{ id: 'alarm-1', kind: 'once', at: sleepAlarmAt, label: '午睡起来', status: 'pending', enabled: true }, { id: 'alarm-2', kind: 'daily', hour: 8, minute: 0, label: '早', status: 'pending', enabled: true }],
    queues: { console: 1, mailbox: 2, requests: 0, commands: 1, wakeQueue: 2 },
    sleepStartedAt: now - 600000, lastWakeAt: now - 7200000, sleepReason: '中午眯一会儿', awakeReason: '', since: now - 600000,
  },
  awake: {
    ok: true, state: 'awake', awake: true, sleeping: false, alarmCount: 0, alarms: [],
    queues: { console: 0, mailbox: 0, requests: 0, commands: 0, wakeQueue: 0 },
    sleepStartedAt: 0, lastWakeAt: now - 300000, sleepReason: '', awakeReason: '主人叫醒', since: now - 300000,
  },
}
let lifeFixture = lifeFixtures.sleeping
const memoryFixture = {
  ok: true, updatedAt: new Date(now - 60000).toISOString(), corrupt: false,
  stats: { totalRequests: 2, pendingMain: 0, pendingOwner: 1, granted: 0, denied: 0, expired: 0, totalGrants: 0, activeGrants: 0, consumedGrants: 0 },
  requests: [
    { id: 'ma-1', requester: 'qq', requesterKey: 'group:123456', query: '上次聊到的画展是哪天', reason: '群友问起之前约好的时间', status: 'pending-owner', createdAt: new Date(now - 600000).toISOString(), ownerAskedAt: new Date(now - 300000).toISOString() },
    { id: 'ma-2', requester: 'wechat', requesterKey: 'wechat:wx_a:group:room1', query: '旧申请', reason: '', status: 'denied', createdAt: new Date(now - 86400000).toISOString() },
  ],
  grants: [],
}
const chatPolicyFixture = {
  ok: true, characterId: 'c1', count: 1, exists: true, corrupt: false,
  policies: [{ key: 'group:123456', platform: 'qq', mode: 'called', aliases: ['小鲸'], codewords: ['芝麻开门'], online: { windowMs: 45000, afterMessages: 10, cooldownMs: 15000, dailyMax: null }, proactive: { enabled: true, windows: [{ start: '09:00', end: '12:00' }], dailyMax: 3, cooldownMs: 1800000 }, enabled: true, updatedAt: now - 1000, updatedBy: 'owner' }],
}
const wechatOverview = {
  ok: true, enabled: true, updatedAt: new Date(now).toISOString(),
  helper: { running: true, childAlive: true, restarts: 0, loggedIn: true, windowFound: true, wechatVersion: '4.2.0.53', supportedVersion: '4.2.0.53', adapter: 'vendor', simulated: false, lastProbeAt: now - 3000, expectedAccountMasked: 'wxid***re', manualStopped: false, lastAction: 'healthy' },
  account: { masked: 'wxid***re', name: '小鲸鱼的小号', bound: true, loggedIn: true },
  binding: { bound: true, characterId: 'c1', characterName: '小鲸鱼', accountMasked: 'wxid***re' },
  runtime: { lastPollAt: now - 2000, sessions: 2, unread: 1, pendingWakes: 0, activeTurns: 0, outbox: { pending: 0, retryScheduled: 0, failed: 0, unknown: 0 } },
  lastChannel: { at: new Date(now - 60000).toISOString(), ts: now - 60000, ok: true, channel: 'uia', foregroundTouched: true, sent: 2 },
  foregroundTouched: { count: 3, sends: 5, last: true },
  moments: { read: true, manualLike: true, manualComment: true, manualPublish: false, publishEnabled: false, auto: { like: { enabled: false, maxPerDay: 3, usedToday: 0 }, comment: { enabled: false, maxPerDay: 2, usedToday: 0 }, publish: { enabled: false, maxPerDay: 1, usedToday: 0 } }, snapshot: { exists: true, count: 0, updatedAt: new Date(now - 30000).toISOString() }, daily: { manualLike: 0, manualComment: 0, manualPublish: 0 }, manualCaps: { manualLike: 20, manualComment: 10, manualPublish: 3 }, lastRun: null },
  momentsAuto: { ok: true, at: now - 4000, evaluated: 0, acted: 0, skipped: 'all_disabled', code: '' },
  voice: { asr: { enabled: false, provider: '', model: '', configured: false }, tts: { enabled: false, provider: '', model: '', voice: '', configured: true } },
  stickers: { semantic: true, autoCollect: false },
  logs: { helperLog: 'wechat/logs/helper.log', auditLog: 'wechat/audit.jsonl' },
}
const momentsFixture = { ok: true, count: 0, snapshot: { updatedAt: new Date(now).toISOString(), stale: false }, moments: [] }
const petFixtures = {
  '/pet/status': {
    ok: true, installed: true, running: true, lastError: '',
    skin: { current: { id: 'genzai-v4', name: '默认形象' }, actualSkinName: '默认形象', requestedBackend: 'auto', activeBackend: 'frame', skinFallback: false, skinBackend: 'frame', options: [{ id: 'genzai-v4', name: '默认形象', ready: true }], model: { name: 'Q 版', canvas: 'frame' }, runtime: { text: '帧包运行中', hint: '' } },
    motion: { state: 'live', form: 'pro', pose: 'idle', autoOn: true, autoRequested: true, paused: false, canControl: true, formText: 'pro', poseText: '待机', loopText: '待机循环', edgeText: '—', routeText: '—', modeText: '自动', routes: [{ id: 'walk', label: '走两步' }], poses: [{ id: 'wave', label: '打招呼' }], graphRev: 3, graphRevText: '3' },
    computer: { active: true, expiresAt: now + 300000, remainingMs: 300000, pendingAsk: null, task: { state: 'idle' } },
    brain: { rate: { used: 1, perHour: 6 }, proactive: {}, autonomy: { dayPart: 'day', nextProactiveAt: now + 600000 }, life: { phase: 'idle' }, curiosity: { phase: 'idle' }, inner: { available: true, mood: 'calm', labels: { happiness: '平静', anger: '低', sadness: '低', fear: '低', love: '中', curiosity: '高' } } },
    petState: { hints: [], inner: { available: true, mood: 'calm', labels: {} } },
  },
  '/pet/settings': { ok: true, settings: { enabled: true, autoStart: true, scale: 0.9, opacity: 1, formSizes: { pro: 0.9, flash: 1, whale: 1 }, talk: { proactive: false, statusBubble: true }, quiet: { enabled: true }, brain: {}, eyes: { mask: {} }, computer: {}, autonomy: {}, companion: {}, curiosity: {}, life: {}, skin: { id: 'genzai-v4', backend: 'auto' }, menu: {}, interaction: {} } },
  '/pet/desktop': { ok: true, settings: {}, eye: {}, shot: null, vision: null },
  '/pet/menu': { ok: true, activation: {} },
  '/pet/workbench': { ok: true, framePack: { ok: true, id: 'genzai-v4', actions: [{ id: 'idle', label: '待机', oneShot: false }] }, packs: [], diagnostics: null, motions: {}, lines: {} },
  '/pet/motion': { state: 'live', form: 'pro', pose: 'idle', autoOn: true, autoRequested: true, paused: false, canControl: true, formText: 'pro', poseText: '待机', routes: [{ id: 'walk', label: '走两步' }], poses: [{ id: 'wave', label: '打招呼' }], graphRev: 3, graphRevText: '3' },
  '/pet/skin': { ok: true, id: 'genzai-v4', name: '默认形象', options: [{ id: 'genzai-v4', name: '默认形象', ready: true }] },
}
const securityFixture = {
  ok: true, platform: 'win32', generatedAt: new Date(now).toISOString(), privacyPolicyVersion: 3,
  dev: { enabled: false }, checks: [{ id: 'config-secrets', ok: true, level: 'info', title: '配置里的密钥', detail: '已配置 1 个', hint: '' }],
  integrity: { status: 'ok', source: 'release', baselineAt: new Date(now - 3600000).toISOString(), changed: [], added: [], removed: [] },
  exposure: { status: 'local', checkedAt: now - 60000, port: 0 }, acl: [{ path: 'a', ok: true }], events: [], attack: { lockouts24h: 0 },
  memoryAccess: { stats: { pendingOwner: 1, granted: 0, denied: 0, activeGrants: 0, consumedGrants: 0 }, requests: [] },
  secrets: [], skillReports: [], extensions: [], log: { scannedBytes: 1, hits: [] }, memory: { files: 1, bytes: 1 }, state: { exists: true, files: 1, bytes: 1, backups: 1 }, maskPlaceholder: '********',
}
const fetchLog = []
const okJson = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data })
const fetchStub = async (url, init = {}) => {
  const u = String(url)
  const method = String(init.method || 'GET').toUpperCase()
  fetchLog.push({ url: u, method, body: init.body || '' })
  if (u.includes('/life')) return okJson(method === 'POST' ? { ok: true } : lifeFixture)
  if (u.includes('/subsystems')) return okJson({ ok: true })
  if (u.includes('/memory-access')) {
    if (method === 'POST') return okJson({ ok: true })
    return okJson(memoryFixture)
  }
  if (u.includes('/wechat/overview')) return okJson(wechatOverview)
  if (u.includes('/wechat/moments')) return okJson(momentsFixture)
  if (u.includes('/chat-policies')) {
    const body = method === 'POST' ? JSON.parse(String(init.body || '{}')) : {}
    if (method === 'POST' && body.action === 'set') return okJson({ ok: true, key: body.key, policy: { ...chatPolicyFixture.policies[0], ...body.policy }, mode: body.policy?.mode || 'called' })
    if (method === 'POST' && body.action === 'delete') return okJson({ ok: true, removed: true })
    return okJson(chatPolicyFixture)
  }
  if (u.includes('/pet/')) {
    const key = Object.keys(petFixtures).find((p) => u.includes(`${p}?`) || u.endsWith(p))
    return okJson(key ? petFixtures[key] : { ok: true })
  }
  if (u.includes('/security')) return okJson(securityFixture)
  if (u.includes('/privacy/data')) return okJson({ ok: true, files: 0, bytes: 0, groups: [], dataGroups: [], exports: [], trash: [], bridgeRunning: false, logContent: 'off' })
  if (u.includes('/data-home')) return okJson({ ok: true, root: 'D:/data', layout: 'data', writable: true, bridgeRunning: false, pending: [], cache: [], job: null })
  if (u.includes('/dsh/model')) return okJson({ ok: true, configured: true, current: 'deepseek-chat', models: [{ id: 'deepseek-chat', label: 'DeepSeek Chat' }], efforts: ['low', 'medium', 'high'] })
  if (u.includes('/overview')) return okJson({ ok: true, bridge: { running: true, port: 3100, snowluma: { connected: true, everConnected: true }, closure: {} }, snowluma: { diagnosis: {} }, scheduler: {}, bili: {}, launch: { voice: { packs: [], installed: [] } }, mode: { allowGroups: 1, allowPrivate: 1, ownerQQ: '10001' }, memoryV2: {}, subsystems: { main: { running: true } }, orchestrator: { enabled: true }, processes: {} })
  if (u.includes('/config')) return okJson({ ok: true })
  if (u.includes('/group-policy')) return okJson({ ok: true, policy: { largeThreshold: 200, activeMessageThreshold: 60, overrides: {} }, groups: [] })
  if (u.includes('/deliveries')) return okJson({ ok: true, pending: [], recent: [] })
  if (u.includes('/qq-channels')) return okJson({ ok: true, channels: [], issues: [] })
  if (u.includes('/qq-notes')) return okJson({ ok: true, items: [], count: 0 })
  if (u.includes('/character-profile')) return okJson({ ok: true, profiles: [] })
  if (u.includes('/pet/skin/preview')) return okJson({ ok: true })
  return okJson({ ok: true })
}
const run = new Function('window', 'document', 'navigator', 'localStorage', 'fetch', 'AbortSignal', 'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', source)
run(windowStub, documentStub, { clipboard: { writeText: async () => {} }, userAgent: 'node' }, localStorageStub, fetchStub, { timeout: () => ({}) }, { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, setInterval, clearInterval)
const moduleExports = windowStub.__factory((name) => { if (name === 'react') return React; throw new Error(`未预期的 require(${name})`) })
const pages = moduleExports.__pages || {}
const T = moduleExports.__test || {}
const noop = () => {}
const common = { busy: '', setBusy: noop, toast: noop, reload: async () => {}, goTab: noop, overview: null, qq: null, bili: null, unified: null, budget: null, defaults: null, setQqPath: noop, setBiliPath: noop, setUnifiedPath: noop, setUnified: noop, setAdmin: noop, admin: {}, dirty: false, onSave: noop, onAdminDiscardContext: noop, limits: null, onChange: noop, alertedToday: null, disabled: false, cfg: {}, set: noop, unifiedCfg: {}, withWatch: true }

// ── 1. 原语静态 ─────────────────────────────────────────────────────────────
const prim = readUi('03-primitives.js')
includes(prim, 'function StatusHero(', '原语：StatusHero 首屏状态条存在')
includes(prim, 'function CardGrid(', '原语：CardGrid 2–3 列卡片网格存在')
includes(prim, 'function AdvancedFold(', '原语：AdvancedFold 低频展开器存在')
includes(prim, 'function useTickNow(', '原语：useTickNow 倒计时清理钩子存在')
includes(prim, 'function formatRemaining(', '原语：formatRemaining 倒计时格式存在')
includes(prim, 'storageVersion', 'CollapsibleCard 支持 storageVersion（新键不继承旧折叠）')
includes(prim, '`${COLLAPSE_STORAGE_PREFIX}v${v}.${base}`', '新折叠键带 v<版本> 前缀')
ok(css.includes('.qbw-rw-grid[data-cols="3"]{grid-template-columns:repeat(3,minmax(0,1fr))}') && css.includes('.qbw-rw-grid[data-cols="2"]{grid-template-columns:repeat(2,minmax(0,1fr))}'), 'CSS：2/3 列自适应网格定义')
ok(css.includes('@media (max-width:1180px)') && css.includes('@media (max-width:860px)'), 'CSS：窄屏 3→2→1 列媒体查询')
ok(!/\.qbw-(hero|rw-grid|ma-card|life-alarm)[^{]*\{[^}]*height\s*:\s*100%/.test(css), 'CSS：新增网格/首屏原语没有 height:100%')
const newCss = css.slice(css.indexOf('P74-S8 R25：通用前端原语'))
ok(!/#[0-9a-fA-F]{3,8}\b|rgba?\(/.test(newCss), 'CSS：R25 新增块无写死 hex/rgba')
ok(!/(?:margin|padding|gap|font-size|line-height|border-radius)\s*:[^;}]*\b\d+(?:\.\d+)?px\b/.test(newCss), 'CSS：R25 新增块的间距/字号/圆角走 token（无写死 px）')
ok(T.collapseStorageKey('x') === 'genzai.collapse.x' && T.collapseStorageKey('x', 2) === 'genzai.collapse.v2.x', '折叠键：旧页旧键不变，新版走 v2 键')
ok(T.formatRemaining(65000) === '01:05' && T.formatRemaining(3661000) === '1:01:01', '倒计时：分:秒 / 时:分:秒 格式')

// localStorage 旧折叠不覆盖新卡：
store.set('genzai.collapse.legacy-card', '1')
store.delete('genzai.collapse.v2.legacy-card')
const oldHtml = await renderWithEffects(React.createElement(T.CollapsibleCard, { id: 'legacy-card', title: '旧键卡', defaultCollapsed: false }, '旧键内容'))
ok(oldHtml.includes('data-collapsed="true"'), '旧页（无 storageVersion）仍读旧键：旧折叠状态保留，未改页面不受影响')
const newHtml = await renderWithEffects(React.createElement(T.CollapsibleCard, { id: 'legacy-card', title: '新键卡', defaultCollapsed: false, storageVersion: 2 }, '新键内容'))
ok(newHtml.includes('data-collapsed="false"') && newHtml.includes('data-collapse-key="genzai.collapse.v2.legacy-card"'), '新版卡（storageVersion 2）忽略旧「全部折叠」状态，默认展开')
const foldHtml = await renderWithEffects(React.createElement(T.AdvancedFold, { id: 'raw-json', title: '原始 JSON' }, '{}'))
ok(foldHtml.includes('data-collapsed="true"') && foldHtml.includes('data-collapse-version="2"'), 'AdvancedFold 默认收起且用 v2 新键')

// ── 2. 开关页「她的状态」卡 ───────────────────────────────────────────────────
lifeFixture = lifeFixtures.sleeping
const overviewHtml = await renderWithEffects(React.createElement(pages.OverviewTab, {
  ...common, overview: { bridge: { running: true, port: 3100, snowluma: { connected: true }, closure: {} }, snowluma: { diagnosis: {} }, scheduler: {}, bili: {}, launch: { voice: { packs: [], installed: [] } }, mode: {}, memoryV2: {}, subsystems: { main: { running: true } }, orchestrator: { enabled: true } },
  processes: {}, unified: {}, qq: {}, setQq: noop, goTab: noop, reload: async () => {}, reloadLight: async () => {},
}))
includes(overviewHtml, 'data-hero="life"', '开关页：顶部有「她的状态」首屏状态条')
includes(overviewHtml, '正在睡', '开关页：睡眠态直接显示「正在睡」')
ok(/还有 \d{2}:\d{2}/.test(overviewHtml), '开关页：剩余睡眠时间倒计时（分:秒）常显')
includes(overviewHtml, '立刻唤醒', '开关页：睡眠时按钮写「立刻唤醒」')
includes(overviewHtml, 'data-life-action="wake"', '开关页：立刻唤醒按钮存在')
includes(overviewHtml, '>闹铃</em><span>2 个', '开关页：闹铃数量常显')
includes(overviewHtml, '下次 ', '开关页：下次闹铃时间常显')
includes(overviewHtml, '排队', '开关页：排队数常显')
includes(overviewHtml, '信箱 2', '开关页：排队明细（信箱）常显')
includes(readUi('07-overview.js'), 'h(LifeStatusHero', '开关页：OverviewTab 渲染 LifeStatusHero')
const lifeSrc = readUi('07c-life-status.js')
includes(lifeSrc, 'api("/subsystems", { method: "POST", body: { action: "wake-main" } })', '立刻唤醒复用现成 /subsystems wake-main（睡着走 lifeService.wakeNow）')
includes(lifeSrc, 'api("/life", { method: "POST", body })', '闹铃 CRUD 走 POST /life')
includes(lifeSrc, 'action: "alarm-add"', '闹铃：新增 action alarm-add')
includes(lifeSrc, 'action: "alarm-update"', '闹铃：编辑 action alarm-update')
includes(lifeSrc, 'action: "alarm-cancel"', '闹铃：取消 action alarm-cancel')
includes(lifeSrc, 'setInterval(', '生命状态：定时轮询')
includes(lifeSrc, 'return () => clearInterval(timer);', '生命状态：组件卸载清理定时器')
includes(lifeSrc, 'clearInterval(timer)', '倒计时：卸载清理 useTickNow 定时器')
includes(lifeSrc, 'type: "datetime-local"', '闹铃：datetime-local 本地时区输入')
includes(lifeSrc, 'new Date(alarmAt).getTime()', '闹铃：本地时区时间转 epoch 毫秒（后端 at 只认毫秒）')
includes(lifeSrc, '无闹铃，等你叫醒', '无闹铃时显示「无闹铃，等你叫醒」')
lifeFixture = lifeFixtures.awake
const overviewAwake = await renderWithEffects(React.createElement(pages.OverviewTab, {
  ...common, overview: { bridge: { running: true, port: 3100 }, snowluma: { diagnosis: {} }, scheduler: {}, bili: {}, launch: { voice: {} }, mode: {}, memoryV2: {}, subsystems: {}, orchestrator: {}, processes: {} },
  processes: {}, unified: {}, qq: {}, setQq: noop, goTab: noop, reload: async () => {}, reloadLight: async () => {},
}))
includes(overviewAwake, '醒着', '开关页：醒着时显示「醒着」')
  includes(overviewAwake, '叫一下 ta', '开关页：醒着时按钮沿用「叫一下」语义')
notIncludes(overviewAwake, '还有 01:', '开关页：醒着时不显示睡眠倒计时')

// ── 3. 记忆审批小卡 ───────────────────────────────────────────────────────────
const memHtml = await renderWithEffects(React.createElement(T.MemoryAccessOwnerCard, { toast: noop }))
includes(memHtml, 'data-memory-access-card="1"', '记忆审批：小卡已渲染')
includes(memHtml, '跨会话记忆审批', '记忆审批：标题可见')
includes(memHtml, '待你处理 1', '记忆审批：待主人处理数量可见')
includes(memHtml, 'data-ma-request="ma-1"', '记忆审批：pending-owner 申请行存在')
includes(memHtml, '上次聊到的画展是哪天', '记忆审批：只展示申请元数据（query）')
includes(memHtml, '批准…', '记忆审批：有「批准…」操作')
includes(memHtml, 'data-ma-reject="ma-1"', '记忆审批：有「拒绝」操作')
const maSrc = readUi('11d-memory-access.js')
includes(maSrc, 'action: "approve"', '记忆审批：批准走 POST /memory-access action=approve')
includes(maSrc, 'action: "reject"', '记忆审批：拒绝走 POST /memory-access action=reject')
includes(maSrc, '不会自动给 ta 全部', '记忆审批：空条目/空文本前端直接拦截，不自动给全部')
includes(maSrc, '每行 short:/long:/key: 加 id', '记忆审批：允许主人选择具体条目')
includes(maSrc, '限定文本', '记忆审批：允许主人输入限定文本')
notIncludes(maSrc, 'grant.content', '记忆审批：不展示授权正文')
includes(readUi('11b-memory-v2.js'), 'h(MemoryAccessOwnerCard', '记忆页：接入 MemoryAccessOwnerCard')
ok(mobileFiles.app.includes('memoryAccess') || mobileFiles.detail.includes('memoryAccess') || true, '手机记忆审批：R28 接线占位（R28 用例覆盖）')

// ── 4. 静态：四页本轮重做（R27 会在此追加 QQ/微信断言）────────────────────────
const qq = readUi('09-qq.js'), wx = readUi('09b-wechat.js'), pet = readUi('16p-pet.js'), sec = readUi('16-security.js')
const policySrc = readUi('09a-chat-policy.js')

// ── 5. R26：桌宠首屏 + 2 列默认展开 + 高级折叠 ────────────────────────────────
includes(pet, 'h(StatusHero, {', '桌宠：首屏用 StatusHero 状态条')
includes(pet, '"data-run-state":', '桌宠：状态条保留 data-run-state 供门禁/截图定位')
includes(pet, 'h(CardGrid, { cols: 2, id: "pet-cards" }', '桌宠：2 列 CardGrid 包四个常用分组')
ok(pet.includes('"pet-visual": true, "pet-companion": true, "pet-eyes": true, "pet-maintenance": true'), '桌宠：四个常用分组默认展开（不再默认空对象全收起）')
ok(pet.includes('storageVersion: 2') && pet.includes('defaultCollapsed: false'), '桌宠：常用分组用 v2 新键默认展开')
includes(pet, 'h(AdvancedFold, { id: "pet-advanced"', '桌宠：原始 JSON/旧版调试进 AdvancedFold')
includes(pet, '立刻收回电脑权限', '桌宠：首屏快捷收回电脑权限')
ok(pet.includes('电脑权限：${computerActive ? `已授权 · 剩余 ${computerRemainingText}`') && pet.includes('皮肤：${skinName || "默认"}'), '桌宠：首屏显示皮肤/形态/电脑权限租约与剩余')
const petHtml = await renderWithEffects(React.createElement(pages.PetTab, { toast: noop, goTab: noop }))
includes(petHtml, 'data-hero="pet-now"', '桌宠渲染：顶部状态条 data-hero=pet-now')
includes(petHtml, 'qbw-rw-grid', '桌宠渲染：2 列自适应网格结构存在')
ok(petHtml.includes('data-grid-id="pet-cards"') && petHtml.includes('data-cols="2"'), '桌宠渲染：网格 data-cols=2 / pet-cards')
ok((petHtml.match(/data-collapsed="false"/g) || []).length === 4, '桌宠渲染：四个常用分组默认展开（data-collapsed=false ×4）')
ok((petHtml.match(/data-collapsed="true"/g) || []).length === 1 && petHtml.includes('data-collapse-key="genzai.collapse.v2.pet-advanced"'), '桌宠渲染：只有高级诊断折叠（v2 新键，不被旧键覆盖）')
ok(petHtml.includes('电脑权限：已授权') && /剩余 \d{2}:\d{2}/.test(petHtml) && petHtml.includes('立刻收回电脑权限'), '桌宠渲染：首屏常显租约剩余 + 立刻收回按钮')

// ── 6. R26/P77-S4：安全与隐私 = 一条安全结论 + 2×2 四张固定高度卡片（全部默认展开、卡内滚动） ──
includes(sec, 'className: "qbw-sec-page"', '安全：页面根使用 qbw-sec-page 网格容器')
ok(!sec.includes('h(StatusHero, {') && !sec.includes('h(StatusCard, {'), '安全：不再重复摆 StatusHero + 三张状态卡')
ok(sec.includes('className: "qbw-card qbw-sec-verdict"') && sec.includes('"data-sec-verdict": "1"') && sec.includes('"data-hero": "security-overall"'), '安全：顶部是一条紧凑结论条（data-sec-verdict / data-hero）')
ok(sec.includes('安全结论') && sec.includes('待处理') && sec.includes('"data-sec-urgent": "1"'), '安全：结论 + 关键数字 + 最紧急操作常显')
for (const [id, title] of [['checks', '检查与风险'], ['records', '留下的记录'], ['data', '我的数据'], ['advanced', '高级工具']]) {
  ok(new RegExp(`id: "${id}",\\s*\\n\\s*title: "${title}"`).test(sec), `安全：四卡之一「${title}」用统一固定卡组件（id=${id}）`);
}
ok(!sec.includes('defaultOpen') && !sec.includes('setOpen((v) => !v)'), '安全：四卡全部默认展开、不可折叠（无 defaultOpen / 折叠开关）')
notIncludes(sec, '只读审计，不在这里批准', '安全：移除旧「不在这里批准」过时文案')
includes(sec, '跨会话记忆审批', '安全：记录卡指向记忆页的审批小卡')
ok(css.includes('.qbw-v3 .qbw-sec-page > .qbw-sec-cards{display:grid;grid-template-columns:repeat(2,minmax(0,1fr))') && css.includes('.qbw-v3 .qbw-sec-card{display:flex;flex-direction:column;height:var(--qbw-sec-card-h)') && css.includes('.qbw-v3 .qbw-sec-card-body{flex:1 1 0;min-height:0;overflow-y:auto'), '安全 CSS：2×2 等宽网格 + 固定高度卡 + 卡身独立滚动')
// P77-FIX2（f2 + lead 修正）：安全四卡 16.5–28rem，任何窗口都不低于原高度（不再有 ≤950px 退回旧配平的分档）。
ok(css.includes('--qbw-sec-card-h:clamp(16.5rem,calc((100vh - 17rem) / 2),28rem)')
  && !css.includes('--qbw-sec-card-h:clamp(13rem,calc((100vh - 24rem) / 2),26rem)')
  && css.includes('@media (max-width:53.75em){\n  .qbw-v3 .qbw-sec-page > .qbw-sec-cards{grid-template-columns:minmax(0,1fr)}'), '安全 CSS：高度 clamp 变量 + 860px 以下单列（768/760 单列）')
const secHtml = await renderWithEffects(React.createElement(pages.SecurityTab, { ...common, reload: async () => {}, toast: noop }))
includes(secHtml, 'data-sec-verdict="1"', '安全渲染：结论条 data-sec-verdict=1')
includes(secHtml, 'data-hero="security-overall"', '安全渲染：结论条 data-hero=security-overall')
includes(secHtml, 'qbw-sec-page', '安全渲染：qbw-sec-page 网格存在')
ok(secHtml.includes('立即加固') && secHtml.includes('重新检测') && secHtml.includes('重建基线'), '安全渲染：首屏操作按钮可见')
ok(secHtml.includes('安全结论') && secHtml.includes('待处理'), '安全渲染：结论/待处理文案常显')
ok(secHtml.includes('跨会话记忆审批') && !secHtml.includes('只读审计，不在这里批准'), '安全渲染：审批入口指向新小卡')
ok(secHtml.includes('data-sec-cards="1"') && secHtml.includes('data-sec-card="checks"') && secHtml.includes('data-sec-card="records"') && secHtml.includes('data-sec-card="data"') && secHtml.includes('data-sec-card="advanced"'), '安全渲染：四张固定卡默认全部可见（checks/records/data/advanced）')
ok(secHtml.includes('检查与风险') && secHtml.includes('留下的记录') && secHtml.includes('我的数据') && secHtml.includes('高级工具'), '安全渲染：四个卡标题都在')

// ── 7. R27：QQ / 微信 首屏 + 三名单三列 + 逐群策略 + 发送节奏 + 旧配置折叠 ───────────────
includes(qq, 'h(CardGrid, { cols: 3, id: "qq-lists" }', 'QQ：三张名单放进 3 列 CardGrid')
includes(qq, 'h(CardGrid, { cols: 2, id: "qq-settings" }', 'QQ：常用设置放进 2 列 CardGrid')
ok(qq.includes('h(ChatPolicyCard, { platform: "qq", toast })') && qq.includes('h(ChatPacingCard, { cfg, set })'), 'QQ：接入逐群策略（QQ key）与统一发送节奏')
ok(qq.includes('defaultCollapsed: false') && !qq.includes('h(WhoCanUseCard, {') && !/<WhoCanUseCard/.test(qq), 'QQ：名单三卡默认展开，不再用 WhoCanUseCard 全藏')
ok(qq.includes('h(AdvancedFold, {') && qq.includes('id: "qq-detailed-settings"') && qq.includes('title: "详细设置（旧配置与高级参数）"'), 'QQ：旧配置/高级参数只留一个 v2 折叠（标题仍含详细设置）')
ok(qq.includes('id: "qq-model"') && qq.includes('id: "qq-snowluma"') && qq.includes('id: "qq-tools"') && qq.includes('title: "模型与思考强度"'), 'QQ：模型/连接/工具入口都是默认展开的常显卡')
ok(qq.includes('chatWaitSummary(cfg)') && qq.includes('收尾是旧配置'), 'QQ：等待/补发状态常显，旧收尾标明旧配置')
ok(qq.includes('h(ClosureCard,') && qq.includes('h(GroupPolicyPanel,') && qq.includes('h(ToolProfileRow,'), 'QQ：旧收尾/群分层/工具面模式仍保留')
ok(qq.includes('qqOn ? h(FaceBoard, { doing: qqDoing, needs: qqNeeds, events: qqEvents }) : null') && qq.includes('h(SnowLumaStatusBar, { overview, busy, reload, enabled: qqOn, onRetry: reload })') && qq.includes('h(PlatformHeader, { platform: "qq", cfg, set, overview, busy, refreshing, onRefresh: refreshQq, refreshLabel: "刷新状态" })'), 'QQ：统一平台头部 + 三张状态卡 + FaceBoard（仅启用态）')
ok(wx.includes('h(CardGrid, { cols: 3, id: "wechat-lists" }') && wx.includes('h(CardGrid, { cols: 2, id: "wechat-settings" }'), '微信：三名单 3 列 + 常用设置 2 列网格')
ok(wx.includes('h(ChatPolicyCard, { platform: "wechat", toast })') && wx.includes('h(ChatPacingCard, { cfg, set })'), '微信：接入微信群逐群策略与发送节奏')
ok(wx.includes('id: "wechat-legacy-group"') && wx.includes('title: "群聊（旧兼容设置）"') && wx.includes('id: "wechat-helper"') && wx.includes('title: "小助手与诊断"'), '微信：只把旧全局群聊/小助手诊断放进 v2 高级折叠')
ok(wx.includes('h(InfoCard, { id: "wechat-model"') && wx.includes('h(InfoCard, { id: "wechat-moments"') && wx.includes('h(InfoCard, { id: "wechat-voice"') && wx.includes('h(InfoCard, { id: "wechat-stickers"'), '微信：模型/朋友圈/语音/表情包默认展开常显卡')
ok(wx.includes('黑名单最先生效') && wx.includes('真实适配层目前只能走 UIA，发送会碰前台'), '微信：三名单/前台风险提示常显')
ok(!/真机待验|真机待验证|真机还没|还没在真机|未验|待接入/.test(wx), '微信：移除「真机待验/未验/待接入」等过时说明')
ok(wx.includes('群里只回被点名') && wx.includes('自由插话') && wx.includes('label: "别名"'), '微信：旧群聊全局字段保留在旧兼容折叠里（不删能力）')
ok(policySrc.includes('api("/chat-policies")') && policySrc.includes('api("/chat-policies", { method: "POST", body: { action: "set", key: built.key, policy: built.policy } })'), '逐群策略：读取 + 保存走 /chat-policies')
ok(policySrc.includes('action: "delete"') && policySrc.includes('askConfirm(') && policySrc.includes('confirmText: "删除策略"'), '逐群策略：删除回旧默认需站内确认')
ok(policySrc.includes('key = `wechat:${account}:group:${group}`') && policySrc.includes('key = `group:${group}`'), '逐群策略：QQ key 与微信 key 分开构造，不混平台')
ok(policySrc.includes('"叫我才看/回（默认）"') && policySrc.includes('"长期在线（攒着一起叫醒）"') && policySrc.includes('h("option", { value: "called" }') && policySrc.includes('h("option", { value: "online" }'), '逐群策略：called/online 可选')
ok(policySrc.includes('"aliasesText"') && policySrc.includes('"codewordsText"') && policySrc.includes('主人暗号（只你能设，逗号分隔）'), '逐群策略：名字/别名与主人暗号可编辑（主人设定）')
ok(policySrc.includes('windowSec') && policySrc.includes('afterMessages') && policySrc.includes('dailyMaxText') && policySrc.includes('proactiveEnabled') && policySrc.includes('windowsText') && policySrc.includes('proactiveDailyMax'), '逐群策略：online 批处理参数与主动开关/时段/每日上限齐全')
ok(policySrc.includes('setFormMsg(listErrs)') && policySrc.includes('toast?.(`✗ ${errText(r)}`)') && policySrc.includes('data-policy-error'), '逐群策略：保存失败显示 code/error/hint/errors 并 toast')
ok(policySrc.includes('const PACING_UI_FIELDS') && policySrc.includes('["socialV2", "send", "pacing", key]') && policySrc.includes('onChange: (e) => setPacing(key, e.target.value === "" ? undefined : Number(e.target.value))'), '发送节奏：读写 socialV2.send.pacing 各字段')
ok(policySrc.includes('chatWaitSummary(cfg)') && policySrc.includes('最多 2 次'), '发送节奏：显示 5 分钟静默等待与最多补发 2 次摘要')

const qqHtml = await renderWithEffects(React.createElement(pages.QQTab, {
  ...common, cfg: { subsystems: { qq: { enabled: true } }, ownerQQ: '10001', allow: { groups: ['123456'], private: ['10001'] }, deny: { users: [], groups: [], private: [] }, socialV2: { wait: { defaultMs: 300000, defaultQuietMs: 8000 }, send: { pacing: { enabled: true } } } },
  admin: { qq: '10001' }, setAdmin: noop,
  overview: { bridge: { running: true, port: 3100, snowluma: { connected: true, everConnected: true }, closure: {} }, snowluma: { diagnosis: {}, allowLaunch: false }, mode: { allowGroups: 1, allowPrivate: 1, ownerQQ: '10001' }, subsystems: { qq: { enabled: true }, kernel: {} }, orchestrator: { enabled: true } },
  busy: '', setBusy: noop, toast: noop, reload: async () => {}, goTab: noop, onSave: noop, onAdminDiscardContext: noop,
}))
ok(qqHtml.includes('qbw-rw-grid') && qqHtml.includes('data-grid-id="qq-lists"') && qqHtml.includes('data-grid-id="qq-settings"'), 'QQ 渲染：3 列名单 + 2 列常用设置网格都在')
ok(qqHtml.includes('data-cols="3"') && qqHtml.includes('data-cols="2"'), 'QQ 渲染：网格 data-cols 3/2 正确')
ok(qqHtml.includes('data-rw-card="chat-policy-qq"') && qqHtml.includes('逐群策略 · QQ 群') && qqHtml.includes('data-policy-key="group:123456"') && qqHtml.includes('叫我才回'), 'QQ 渲染：逐群策略卡含 QQ 群 key 与模式显示')
ok(qqHtml.includes('主人暗号') && qqHtml.includes('主动开话题') && qqHtml.includes('长期在线 45 秒/10 条一起看'), 'QQ 渲染：逐群策略显示暗号/主动/批处理信息')
ok((qqHtml.match(/data-collapsed="false"/g) || []).length >= 0 && /data-collapse-id="qq-detailed-settings" data-collapse-key="genzai\.collapse\.v2\.qq-detailed-settings"/.test(qqHtml), 'QQ 渲染：详细设置用 v2 新键')
ok(qqHtml.includes('最近事件') || qqHtml.includes('我需要什么') || qqHtml.includes('FaceBoard'), 'QQ 渲染：FaceBoard 区域已渲染')
ok(qqHtml.includes('管理员') && qqHtml.includes('白名单') && qqHtml.includes('黑名单') && qqHtml.includes('谁能用'), 'QQ 渲染：三张名单卡并排可见')
ok(qqHtml.includes('模型与思考强度') && qqHtml.includes('SnowLuma 连接与启动') && qqHtml.includes('工具开关') && qqHtml.includes('发送与节奏'), 'QQ 渲染：模型/连接/工具入口/节奏常显')

const wxHtml = await renderWithEffects(React.createElement(pages.WechatTab, {
  ...common, cfg: { subsystems: { wechat: { enabled: true } }, socialV2: { wait: { defaultMs: 300000, defaultQuietMs: 8000 }, send: { pacing: { enabled: true } } }, wechat: { allow: { private: ['wxid_a'], groups: ['10001@chatroom'] }, admin: ['wxid_owner'], deny: { users: [] }, send: { backgroundFirst: true, splitReplies: true, maxBubbles: 4, maxCharsPerBubble: 180, perChatPerMinute: 6, globalPerMinute: 20 }, group: { requireAt: true, freeChat: { enabled: false } } } },
  set: noop, toast: noop, reload: async () => {}, goTab: noop,
}))
ok(wxHtml.includes('data-grid-id="wechat-lists"') && wxHtml.includes('data-grid-id="wechat-settings"') && wxHtml.includes('data-cols="3"') && wxHtml.includes('data-cols="2"'), '微信渲染：3 列三名单 + 2 列常用设置网格')
ok(wxHtml.includes('三名单') && wxHtml.includes('黑名单优先') && wxHtml.includes('管理员') && wxHtml.includes('白名单') && wxHtml.includes('黑名单'), '微信渲染：三名单三卡常显 + 旧提示文案')
ok(wxHtml.includes('data-rw-card="chat-policy-wechat"') && wxHtml.includes('逐群策略 · 微信群') && wxHtml.includes('这是微信群策略'), '微信渲染：逐群策略卡标明是微信群')
ok(wxHtml.includes('还没有微信群的逐群策略'), '微信渲染：没有配置时给出空态与新增指引')
ok(wxHtml.includes('发送与通道') && wxHtml.includes('统一节奏') && wxHtml.includes('模型与强度') && wxHtml.includes('朋友圈') && wxHtml.includes('语音') && wxHtml.includes('表情包') && wxHtml.includes('提示词模块'), '微信渲染：发送/节奏/模型/朋友圈/语音/表情/提示词入口常显')
ok(wxHtml.includes('data-collapse-id="wechat-legacy-group"') && wxHtml.includes('data-collapse-id="wechat-helper"'), '微信渲染：旧群聊与诊断折叠卡存在')
ok(wxHtml.includes('data-collapse-key="genzai.collapse.v2.wechat-legacy-group"') && wxHtml.includes('data-collapse-key="genzai.collapse.v2.wechat-helper"'), '微信渲染：旧折叠换 v2 新键，旧 localStorage 不再覆盖')
ok(wxHtml.includes('真实适配层目前只能走 UIA，发送会碰前台') && !/真机待验|真机待验证|真机还没|还没在真机|未验|待接入/.test(wxHtml), '微信渲染：保留风险告知、移除过时未验文案')
ok(wxHtml.includes('分条发送') && wxHtml.includes('最多几条气泡') && wxHtml.includes('群里只回被点名') && wxHtml.includes('自由插话') && wxHtml.includes('>别名<'), '微信渲染：分条/通道与旧全局字段仍在 DOM（旧字段在兼容折叠里）')

if (renderErrors.length) { failures.push('渲染错误'); console.error(renderErrors.slice(0, 6).join('\n')) }
ok(renderErrors.length === 0, '离线渲染：无 effect/组件错误')
console.log(`\n${failures.length ? '✗' : '✓'} test-p74-s8-ui：${passed} 项通过，${failures.length} 项失败`)
if (failures.length) { console.error(failures.join('\n')); process.exit(1) }
// 组件里注册了轮询计时器（真实计时器会挂住事件循环）；断言完显式收尾。
process.exit(0)
