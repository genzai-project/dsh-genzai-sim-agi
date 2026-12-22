#!/usr/bin/env node
// @domain ui
// @fast
// P80-S8：画画页「视频引擎」选择 + Tela 只读状态卡 + 引擎徽标 + 失败原样显示（全离线）。
// 真实 lib/client.js + 极小 React 运行时渲染；夹具只读，不连 DSH、不写 data/config、不启动 Tela/ComfyUI。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi')
const source = fs.readFileSync(path.join(PLUGIN, 'lib', 'client.js'), 'utf8')
const readUi = (name) => fs.readFileSync(path.join(PLUGIN, 'src-ui', name), 'utf8')
const paintSrc = readUi('16g-paint.js')
const css = readUi('console.css')
const paintConfigSrc = fs.readFileSync(path.join(ROOT, 'src', 'paint-config.js'), 'utf8')
const paintServiceSrc = fs.readFileSync(path.join(PLUGIN, 'lib', 'paint-service.js'), 'utf8')
const mcpPaintSrc = fs.readFileSync(path.join(ROOT, 'src', 'mcp-paint-server.js'), 'utf8')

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
// 已挂载过的组件路径：只有「新出现」的组件才跑 useEffect（模拟 React 只挂载时跑一次，
// 否则每次重渲都会重新 load()，把页面上刚输入的内容冲掉）。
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

/** vnode → 简化元素树：函数组件就地展开（hooks 按路径存），host 元素保留 props/children。 */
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
function walk(node, fn, parent = null) {
  if (!node) return
  fn(node, parent)
  for (const child of node.children ?? []) walk(child, fn, node)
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
function attr(node, name) { return node?.props ? node.props[name] : undefined }
function hasClass(node, name) { return String(attr(node, 'className') || '').split(/\s+/).includes(name) }

// ── 环境替身 ────────────────────────────────────────────────────────────────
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
const windowStub = {
  __ModuleLoader__: { load({ factory }) { windowStub.__factory = factory } },
  addEventListener: () => {}, removeEventListener: () => {}, open: () => {},
  location: { href: 'http://127.0.0.1:3158/' }, localStorage: localStorageStub,
  dispatchEvent: () => true, setTimeout: (fn) => setTimeout(fn, 0), clearTimeout: () => {},
}

// ── 夹具：GET /paint（含 capabilities.lanes 与视频任务/成片）───────────────────
const now = Date.now()
function telaLane(state, hint) {
  return {
    id: 'video', label: '视频',
    adapters: [{
      id: 'local.tela.h3', displayName: '本机视频 · Tela H3（本地免费，可带声音）', origin: 'local',
      billable: false, enabled: true, health: { state, reasons: hint ? [{ code: state === 'unconfigured' ? 'TELA_NOT_CONFIGURED' : 'TELA_UNAVAILABLE', hint }] : [] },
      models: state === 'ready' ? ['tela-h3-fl2va'] : [], cancel: 'abi',
      price: { billable: false, unit: 'request', currency: 'CNY', estimate: 'exact_or_upper_bound' },
    }],
    declared: [], today: { dayKey: '2026-12-22', tasks: 1, succeeded: 1, failed: 0, running: 0, settledMicros: 0 },
  }
}
function paintFixture(patch = {}) {
  const base = {
    ok: true,
    service: {
      gateway: { ok: true, url: 'http://127.0.0.1:8190' },
      comfy: { ok: true, url: 'http://127.0.0.1:8188' },
      workflows: { total: 3, available: 2, items: [
        { id: 'image-moss-image', type: 'image', category: 'image', variants: ['t2i'], available: true },
        { id: 'video-wan-t2v', type: 'video', category: 'video', variants: ['t2v'], available: true },
        { id: 'video-wan-i2v', type: 'video', category: 'video', variants: ['i2v'], available: false, problems: ['缺模型'] },
      ] },
    },
    config: {
      enabled: true, gatewayUrl: 'http://127.0.0.1:8190', comfyUrl: 'http://127.0.0.1:8188',
      outputDir: 'demo\\chengping', inboxDir: 'demo\\zichang', videoEnabled: true, videoEngine: 'auto',
      videoMaxSeconds: 3, videoMaxSide: 480, videoTimeoutMs: 900000, musicEnabled: true, musicMaxSeconds: 120,
      musicDefaultInstrumental: true, musicTimeoutMs: 900000, autoUpscaleDefault: false, maxQueue: 3,
      libraryPageSize: 40, storageWarnBytes: 21474836480, maxImageSide: 1024, maxReferenceImages: 4,
      defaultModels: { image: '', edit: '', upscale: '' },
    },
    videoEngine: 'auto',
    telaAssembled: true,
    queue: {
      running: { id: 'paint-run-1', kind: 'video', mediaType: 'video', status: 'running', startedAt: now - 9000, engine: 'tela', progress: 0.42 },
      pending: 1,
      pendingItems: [{ id: 'paint-pend-1', kind: 'video', mediaType: 'video', status: 'queued', enqueuedAt: now - 2000, engine: 'comfyui' }],
      maxQueue: 3,
    },
    jobs: [
      { id: 'paint-old-1', kind: 'video', mediaType: 'video', status: 'failed', code: 'PAINT_VIDEO_ENGINE_UNAVAILABLE', error: '两个视频引擎都不可用：ComfyUI 没起来' },
      { id: 'paint-old-2', kind: 'image', mediaType: 'image', status: 'done' },
    ],
    usage: { version: 2, date: '2026-12-22', total: { jobs: 4, ok: 3, failed: 1, ms: 41234 }, byMedia: { image: { jobs: 2, ok: 2, failed: 0, ms: 8000 }, video: { jobs: 2, ok: 1, failed: 1, ms: 33234 }, music: { jobs: 0, ok: 0, failed: 0, ms: 0 } } },
    capabilities: {
      ok: true, checkedAt: new Date(now).toISOString(), dayKey: '2026-12-22',
      lanes: [
        { id: 'image', label: '图片', adapters: [{ id: 'local.comfyui.paint', displayName: '本机画画', origin: 'local', billable: false, enabled: true, health: { state: 'ready', reasons: [] }, models: ['moss-image'], cancel: 'none', price: { billable: false } }], declared: [], today: { tasks: 1, succeeded: 1, failed: 0 } },
        patch.videoLane || telaLane('ready'),
      ],
      budget: null,
      works: { ok: true, total: 0, items: [] },
      declaredCount: 0,
    },
    library: {
      items: [
        { id: 'w-tela', name: 'tela_001.mp4', mediaType: 'video', kind: 'video', model: 'tela-h3-fl2va', at: new Date(now - 60000).toISOString(), bytes: 439795, width: 640, height: 384, durationSec: 1.6, thumbUrl: '', mediaUrl: '' },
        { id: 'w-comfy', name: 'video_002.mp4', mediaType: 'video', kind: 'video', model: 'wan2.2-t2v', engine: 'comfyui', at: new Date(now - 120000).toISOString(), bytes: 1000000, width: 640, height: 360, durationSec: 3, thumbUrl: '', mediaUrl: '' },
        { id: 'w-dsh', name: 'h3_003.mp4', mediaType: 'video', kind: 'video', model: '', engine: 'dsh', at: new Date(now - 180000).toISOString(), bytes: 2000000, width: 1280, height: 720, durationSec: 5, thumbUrl: '', mediaUrl: '' },
      ],
      total: 3, page: 1, pages: 1, pageSize: 40,
      facets: { models: [{ value: 'tela-h3-fl2va', count: 1 }], characterIds: [] },
    },
    referencesPage: { items: [], total: 0, page: 1, pages: 1, facets: { sources: [], characters: [] } },
    storage: { bytes: 3439795, count: 3, warnBytes: 21474836480, references: { count: 0, bytes: 0 } },
    trash: [],
    currentCharacter: { id: 'c1', name: '小鲸鱼' },
    stamps: { qq: 'stamp-1' },
  }
  return base
}
let paintData = paintFixture()
let settingsReply = null
const requestLog = []
const okJson = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data })
const fetchStub = async (url, init = {}) => {
  const u = String(url)
  const method = String(init.method || 'GET').toUpperCase()
  const body = init.body ? JSON.parse(String(init.body)) : null
  requestLog.push({ url: u, method, body })
  if (u.includes('/paint') && method === 'GET') return okJson(paintData)
  if (u.includes('/paint') && method === 'POST') {
    if (body && body.action === 'settings') {
      if (settingsReply) { const reply = settingsReply; settingsReply = null; return reply }
      const next = { ...paintData.config, ...(body.settings || {}) }
      paintData = { ...paintData, config: next, videoEngine: next.videoEngine }
      return okJson({ ok: true, config: next, stamps: { qq: 'stamp-2' } })
    }
    return okJson({ ok: true })
  }
  return okJson({ ok: true })
}
const run = new Function('window', 'document', 'navigator', 'localStorage', 'fetch', 'AbortSignal', 'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', source)
run(windowStub, documentStub, { clipboard: { writeText: async () => {} }, userAgent: 'node' }, localStorageStub, fetchStub,
  { timeout: () => ({}) }, { log() {}, warn() {}, error() {} }, () => 0, () => {}, () => 0, () => {})
const moduleExports = windowStub.__factory((name) => { if (name === 'react') return React; throw new Error(`未预期的 require(${name})`) })
const pages = moduleExports.__pages || {}
const noop = () => {}
const PaintTab = pages.PaintTab
ok(typeof PaintTab === 'function', 'lib/client.js 里能取到 PaintTab（不是旧产物）')

// ── 1. 静态契约：选择器 / 保存链路 / 状态来源 / 徽标 / 失败 / 设计 token ──────────────
includes(paintSrc, 'const PAINT_VIDEO_ENGINES = [', '视频引擎选项来自 16g 的一份常量')
includes(paintSrc, '{ id: "auto", label: "自动", short: "空闲本地引擎优先" }', '默认项是 auto，说明写「空闲本地引擎优先」')
includes(paintSrc, 'subsystems.paint.videoEngine', '引擎选择明确对应 subsystems.paint.videoEngine')
includes(paintSrc, 'body: { action: "settings", settings: payload, baseStamp: data?.stamps }', '切换引擎走既有配置保存（action=settings + baseStamp）')
includes(paintSrc, 'settings: payload', '引擎保存只提交服务端当前配置 + 新引擎')
notIncludes(paintSrc, 'action: "video-engine"', '没有为引擎新造配置保存接口')
includes(paintSrc, 'function paintTelaStatus(data)', 'Tela 状态来自已读到的 data（不新开后端）')
includes(paintSrc, 'String(row?.id || "") === "local.tela.h3"', 'Tela 状态按适配器 id local.tela.h3 过滤')
includes(paintSrc, 'data?.telaAssembled === false', '未装配时如实显示「未装配」而不是假 ready')
includes(paintSrc, 'function paintSafeText(', '页面侧对原因做脱敏（绝对路径/Bearer/sk-）')
includes(paintSrc, 'function paintEngineTagOf(', '引擎徽标有统一判定函数')
for (const label of ['comfyui: "ComfyUI"', 'tela: "Tela"', 'dsh: "DSH H3"']) includes(paintSrc, label, `徽标文案含 ${label}`)
includes(paintSrc, 'status === "failed"', '视频任务失败从 data.jobs 原样取')
includes(paintSrc, 'row.code || "PAINT_FAILED"', '失败显示原始 code（缺失才兜底）')
includes(paintSrc, 'data-paint-engine', '选择器带 data-paint-engine 供测试/截图定位')
includes(paintSrc, 'data-tela-state', 'Tela 状态卡带 data-tela-state')
includes(paintSrc, 'data-job-engine', '队列任务带 data-job-engine 徽标')
includes(paintSrc, 'data-wall-engine', '作品卡带 data-wall-engine 徽标')
includes(paintSrc, 'h(CardGrid, { cols: 2, className: "qbw-paint-engines", id: "paint-engines" }', '两张卡复用 CardGrid（等宽、不写 height:100%）')
includes(paintSrc, 'h(InfoCard, {', '用 InfoCard 常显卡承载引擎/Tela')
notIncludes(paintSrc, 'height: "100%"', '16g 新增代码不写 height:100%')
notIncludes(paintSrc, 'height: "100% "', '16g 新增代码不写 height:100%（含空格变体）')

// 链路：页面写 videoEngine → paint-service 读默认 → paint_video 带 engine（既有实现，本次不改）
includes(paintConfigSrc, "videoEngine: 'auto'", 'src/paint-config.js 默认 videoEngine=auto')
includes(paintConfigSrc, 'function videoEngine(value, fallback)', 'src/paint-config.js 归一化 videoEngine')
includes(paintServiceSrc, 'paint.videoEngine', 'paint-service 从 subsystems.paint.videoEngine 读默认引擎')
includes(mcpPaintSrc, 'engine', 'paint_video 已带 engine 参数（S3 落地，本阶段不改后端）')
ok(/engine/.test(mcpPaintSrc) && /auto|comfyui|tela/.test(mcpPaintSrc), 'paint_video 的 engine 枚举仍在（auto/comfyui/tela）')

// CSS：只加 P80 块，无写死 hex/rgba/px，块尾有标记
const p80Css = css.slice(css.indexOf('P80-S8：出片 / 发声页'))
ok(p80Css.length > 200, 'console.css 有 P80-S8 块')
ok(!/#[0-9a-fA-F]{3,8}\b/.test(p80Css) && !/rgba?\(/.test(p80Css), 'P80-S8 块无写死 hex/rgba')
ok(!/(?:margin|padding|gap|font-size|line-height|border-radius|width|height)\s*:[^;}]*\b\d+(?:\.\d+)?px\b/.test(p80Css), 'P80-S8 块的间距/字号/圆角没有写死 px')
includes(p80Css, '/* P80-S8 */', 'P80-S8 块尾有 /* P80-S8 */ 标记')
includes(css, '[data-grid-id="paint-engines"]', '1100/760 单列：paint-engines 网格有单列覆盖')
ok(!/\.qbw-(?:card|collapsible|status-card)[^{]*\{[^}]*height\s*:\s*100%/.test(p80Css), '新增块没有卡片 height:100%')

// ── 2. 真渲染：引擎选择 + Tela 已就绪 + 徽标 + 失败 ────────────────────────────
paintData = paintFixture()
let tree = await renderTree(React.createElement(PaintTab, { busy: '', toast: (text) => toasts.push(text) }))
let html = walkText(tree)
function walkText(node) { return textOf(node) }
includes(html, '视频引擎', '页面渲染出「视频引擎」卡')
includes(html, 'auto：空闲本地引擎优先', '常显说明写清 auto 的含义')
includes(html, 'Tela H3', '渲染出 Tela H3 选项/卡')
includes(html, '已就绪', 'Tela 卡渲染「已就绪」')
ok(attr(find(tree, (n) => attr(n, 'data-tela-state')), 'data-tela-state') === 'ready', 'Tela 状态 data-tela-state=ready')
ok(attr(find(tree, (n) => attr(n, 'data-engine') === 'auto'), 'className')?.includes('on') === true, '默认选中的是 auto（按钮 .on）')
ok(attr(find(tree, (n) => attr(n, 'data-job-engine') === 'tela'), 'data-job-engine') === 'tela', '运行中的视频任务带 Tela 徽标')
ok(attr(find(tree, (n) => attr(n, 'data-job-engine') === 'comfyui'), 'data-job-engine') === 'comfyui', '排队中的视频任务带 ComfyUI 徽标')
ok(findAll(tree, (n) => attr(n, 'data-wall-engine')).map((n) => attr(n, 'data-wall-engine')).sort().join(',') === 'comfyui,dsh,tela', '作品卡三种引擎徽标都在（ComfyUI/Tela/DSH H3）')
includes(html, 'PAINT_VIDEO_ENGINE_UNAVAILABLE', '失败任务原样显示 code')
includes(html, '两个视频引擎都不可用', '失败任务原样显示 error 正文')
ok(html.includes('Tela') && html.includes('ComfyUI') && html.includes('DSH H3'), '三档徽标文案齐全')
// 卡片只在允许的区块里：不把路径/密钥带上页面
const telaCard = find(tree, (n) => attr(n, 'data-rw-card') === 'paint-tela')
ok(Boolean(telaCard), 'Tela 是独立的一张卡（data-rw-card=paint-tela）')
notIncludes(textOf(telaCard), 'E:\\', 'Tela 卡不出现本机绝对路径')
notIncludes(textOf(telaCard), 'token', 'Tela 卡不出现 token 字样')

// ── 3. 交互：切换引擎真的走既有配置保存 ────────────────────────────────────────
requestLog.length = 0
const comfyChip = find(tree, (n) => attr(n, 'data-engine') === 'comfyui')
ok(Boolean(comfyChip?.props?.onClick), 'ComfyUI 选项有可点的 onClick')
await comfyChip.props.onClick({ preventDefault() {}, stopPropagation() {} })
await settle(6)
const settingsCall = requestLog.find((row) => row.method === 'POST' && row.body && row.body.action === 'settings')
ok(Boolean(settingsCall), '点 ComfyUI 后发了一次 action=settings')
ok(settingsCall?.body?.settings?.videoEngine === 'comfyui', '保存体里 videoEngine=comfyui')
ok(settingsCall?.body?.baseStamp?.qq === 'stamp-1', '保存带 baseStamp（沿用既有防覆盖）')
ok(settingsCall?.body?.settings?.comfyUrl === 'http://127.0.0.1:8188', '保存体是完整配置（不是只发一个键的补丁接口）')
ok(toasts.some((t) => t.includes('视频引擎：ComfyUI')), '保存成功后 toast 写清切到了哪个引擎')
tree = await renderTree(React.createElement(PaintTab, { busy: '', toast: (text) => toasts.push(text) }))
ok(attr(find(tree, (n) => attr(n, 'data-engine') === 'comfyui'), 'className')?.includes('on') === true, '重新渲染后 ComfyUI 是选中态（写进去了）')

// 3.1 配置冲突：原样报错、不假成功
paintData = paintFixture({ videoEngine: 'comfyui' })
paintData.config.videoEngine = 'comfyui'
settingsReply = okJson({ ok: false, code: 'CONFIG_STALE', error: '配置已被别处修改' }, 409)
toasts.length = 0
tree = await renderTree(React.createElement(PaintTab, { busy: '', toast: (text) => toasts.push(text) }))
const autoChip = find(tree, (n) => attr(n, 'data-engine') === 'auto')
await autoChip.props.onClick({ preventDefault() {}, stopPropagation() {} })
await settle(6)
ok(toasts.some((t) => t.includes('重新读取')), 'CONFIG_STALE 时提示先「重新读取」')
tree = await renderTree(React.createElement(PaintTab, { busy: '', toast: (text) => toasts.push(text) }))
ok(attr(find(tree, (n) => attr(n, 'data-engine') === 'comfyui'), 'className')?.includes('on') === true, '保存失败后仍显示服务端真实引擎（不假装切过去）')

// ── 4. Tela 三态：未配置（带路径的原因要脱敏）/ 不可达 / 未装配 ──────────────────
paintData = paintFixture({ videoLane: telaLane('unconfigured', '本机缺少 <本机路径> / minimax_h3_fl2va.safetensors（不自动下载）') })
tree = await renderTree(React.createElement(PaintTab, { busy: '', toast: noop }))
ok(attr(find(tree, (n) => attr(n, 'data-tela-state')), 'data-tela-state') === 'unconfigured', '缺程序/权重 → 未配置')
const unconfiguredText = textOf(find(tree, (n) => attr(n, 'data-rw-card') === 'paint-tela'))
includes(unconfiguredText, '未配置', '未配置文案可见')
includes(unconfiguredText, '不自动下载', '未配置原因可见（人话）')
notIncludes(unconfiguredText, '<本机路径>', '原因里的本机绝对路径被抹掉')
includes(unconfiguredText, '<本机路径>', '绝对路径替换成占位符')

paintData = paintFixture({ videoLane: telaLane('unavailable', 'tela doctor --json 没通过（已脱敏）：显卡驱动异常') })
tree = await renderTree(React.createElement(PaintTab, { busy: '', toast: noop }))
ok(attr(find(tree, (n) => attr(n, 'data-tela-state')), 'data-tela-state') === 'unavailable', '自检不过 → 不可达')
includes(textOf(find(tree, (n) => attr(n, 'data-rw-card') === 'paint-tela')), '显卡驱动异常', '不可达原因原样给到页面')

paintData = paintFixture()
paintData.telaAssembled = false
paintData.capabilities.lanes = [{ id: 'image', label: '图片', adapters: [], declared: [] }]
tree = await renderTree(React.createElement(PaintTab, { busy: '', toast: noop }))
ok(attr(find(tree, (n) => attr(n, 'data-tela-state')), 'data-tela-state') === 'not-assembled', '没装配 → 未装配（不冒充可用）')
includes(textOf(find(tree, (n) => attr(n, 'data-rw-card') === 'paint-tela')), '重启 DSH', '未装配给出下一步')

// ── 5. 刷新：读 /paint?force=1（不新开探活接口）────────────────────────────────
paintData = paintFixture()
requestLog.length = 0
tree = await renderTree(React.createElement(PaintTab, { busy: '', toast: noop }))
const telaCardNode = find(tree, (n) => attr(n, 'data-rw-card') === 'paint-tela')
const refreshBtn = find(telaCardNode, (n) => n.tag === 'button' && textOf(n).includes('刷新'))
ok(Boolean(refreshBtn?.props?.onClick), 'Tela 卡上有「刷新」按钮')
await refreshBtn.props.onClick({ preventDefault() {}, stopPropagation() {} })
await settle(6)
ok(requestLog.some((row) => row.method === 'GET' && row.url.includes('/paint?force=1')), '刷新走 GET /paint?force=1（跳过状态缓存）')
ok(!requestLog.some((row) => row.url.includes('/capabilities/probe')), '刷新不调用能力探针（只读）')

// ── 6. 无密钥/路径：整页不出现密钥值与本机绝对安装路径 ──────────────────────────
const fullHtml = textOf(tree)
ok(!/\bsk-[A-Za-z0-9]{6,}/.test(fullHtml), '整页不出现 sk- 密钥值')
ok(!/Bearer\s+[A-Za-z0-9]/i.test(fullHtml), '整页不出现 Bearer 令牌')
ok(!/E:\\Tela/i.test(fullHtml), '整页不出现 Tela 安装盘符路径')

if (failures.length) {
  console.error(`\n❌ test-p80-paint-ui 失败 ${failures.length} 项 / 共 ${passed + failures.length} 项`)
  process.exit(1)
}
console.log(`\n✅ test-p80-paint-ui 通过（${passed} 项断言）`)
