#!/usr/bin/env node
// @domain ui
// @fast
// P80-S8：发声页 Mirli 只读状态卡 +「她的声音」卡（档案/试听/上传/删除）——全离线。
// 真实 lib/client.js + 极小 React 运行时渲染；夹具只读，不连 Mirli/DSH、不写 data、不合成音频。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi')
const source = fs.readFileSync(path.join(PLUGIN, 'lib', 'client.js'), 'utf8')
const readUi = (name) => fs.readFileSync(path.join(PLUGIN, 'src-ui', name), 'utf8')
const voiceSrc = readUi('11-persona-memory.js')
const css = readUi('console.css')
const profileRouteSrc = fs.readFileSync(path.join(PLUGIN, 'lib', 'routes', 'voice-profile.js'), 'utf8')

let passed = 0
const failures = []
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`) }
  else { failures.push(label); console.error(`❌ ${label} ${extra}`) }
}
const includes = (text, needle, label) => ok(String(text).includes(needle), label)
const notIncludes = (text, needle, label) => ok(!String(text).includes(needle), label)

// ── 极小 React（同步渲染 + 保留 vnode 树，便于真交互）─────────────────────────
const Fragment = Symbol('Fragment')
const hookStore = new Map()
// 已挂载过的组件路径：只有「新出现」的组件才跑 useEffect（模拟 React 只挂载时跑一次，
// 否则每次重渲都会重新 load()，把页面上刚输入的参考音频转写冲掉）。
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
function walk(node, fn) { if (!node) return; fn(node); for (const child of node.children ?? []) walk(child, fn) }
function find(tree, pred) { let hit = null; walk(tree, (node) => { if (!hit && pred(node)) hit = node }); return hit }
function textOf(node) { if (!node) return ''; if (node.text != null) return node.text; return (node.children ?? []).map(textOf).join('') }
function attr(node, name) { return node?.props ? node.props[name] : undefined }

// ── 环境替身（确认框：可切「确认 / 取消」）────────────────────────────────────
let confirmMode = 'yes'
const dispatched = []
const windowStub = {
  __ModuleLoader__: { load({ factory }) { windowStub.__factory = factory } },
  addEventListener: () => {}, removeEventListener: () => {}, open: () => {},
  location: { href: 'http://127.0.0.1:3158/' },
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  dispatchEvent: (event) => {
    dispatched.push(event?.type)
    if (event?.type === 'genzai:confirm-request' && confirmMode === 'yes' && event.detail) event.detail.resolve(true)
    return true
  },
  setTimeout: (fn) => setTimeout(fn, 0), clearTimeout: () => {},
}
const documentStub = {
  hidden: false, getElementById: () => null,
  createElement: () => ({ set textContent(v) { this._t = v }, get textContent() { return this._t } }),
  head: { appendChild: () => {} }, querySelector: () => null, querySelectorAll: () => [],
  addEventListener: () => {}, removeEventListener: () => {},
}

// ── 夹具 ────────────────────────────────────────────────────────────────────
const now = Date.now()
const voiceCaps = {
  ok: true, checkedAt: new Date(now).toISOString(),
  local: { speak: { state: 'ready', model: 'VoxCPM2', format: 'wav', maxInputChars: 300 }, models: {}, depsReady: { cli: true, model: true }, notes: [] },
  sing: { state: 'unconfigured', adapters: [], reason: '本机没有已安装并验活的唱歌模型' },
  song: { state: 'unconfigured', adapters: [], reason: '没有已注册的歌曲适配器' },
  cloud: { providers: [
    { id: 'cloud.minimax.tts', role: 'primary', registered: true, state: 'unconfigured', pricingKnown: true, models: [], reasons: [{ code: 'MINIMAX_CREDENTIAL_MISSING', hint: '没有 MINIMAX_API_KEY' }] },
    { id: 'cloud.volcengine.tts', role: 'backup', registered: true, state: 'unconfigured', pricingKnown: true, models: [], reasons: [] },
  ], music: { state: 'unavailable', reason: '' }, pricingNote: '', uploadPolicy: '' },
  routing: { capability: 'speak', default: { adapter: 'local.audiocpp.tts', model: 'VoxCPM2', origin: 'local', billable: false }, sing: null, song: null, fallback: { cloudAutoOnFailure: false, cloudDefaultOff: true } },
  legacy: {}, noAutoSend: '',
}
function capsFixture(mirliState, hint) {
  return {
    ok: true,
    adapters: [
      { id: 'local.audiocpp.tts', displayName: '本地说话（VoxCPM2）', kind: 'model', origin: 'local', billable: false, enabled: true, cost: { billable: false, unit: 'request' }, health: { state: 'ready', reasons: [] } },
      mirliState === 'absent' ? null : {
        id: 'local.mirli.tts', displayName: '本地说话 · Mirli（VoxCPM2 / CosyVoice3 克隆）', kind: 'model', origin: 'local',
        billable: false, enabled: true, cost: { billable: false, unit: 'request' },
        capabilities: [{ id: 'speak', modes: [], cancel: 'provider', async: true, streaming: false, models: [{ id: 'mirli-voxcpm2', label: 'VoxCPM2' }, { id: 'mirli-cosyvoice3', label: 'CosyVoice3' }] }],
        health: { state: mirliState, reasons: hint ? [{ code: mirliState === 'unavailable' ? 'MIRLI_UNREACHABLE' : 'MIRLI_NOT_INSTALLED', hint }] : [] },
      },
    ].filter(Boolean),
  }
}
const configuredProfile = {
  state: 'configured', engine: 'mirli-cosyvoice3', configured: true, hasReference: true,
  format: 'wav', durationMs: 12000, bytes: 240000, referenceText: '今天想早点睡，晚安。',
  voiceIdBound: true, createdAt: '2026-12-21T10:00:00.000Z', updatedAt: '2026-12-21T10:05:00.000Z', reason: '',
}
const missingProfile = { state: 'missing', engine: 'mirli-cosyvoice3', configured: false, hasReference: false, format: '', durationMs: 0, bytes: 0, referenceText: '', voiceIdBound: false, createdAt: '', updatedAt: '', reason: '还没有配置她的声音（没有音色档案）' }
const missingRefProfile = { ...missingProfile, state: 'reference-missing', hasReference: true, format: 'wav', durationMs: 9000, bytes: 200000, reason: '音色档案在，但参考音频文件丢了' }
const limits = { maxBytes: 10 * 1024 * 1024, maxDurationMs: 60000 }

let mirliCaps = capsFixture('ready')
let profileReply = { ok: true, characterId: 'c1', engine: 'mirli-cosyvoice3', profile: configuredProfile, recycled: [], limits, hint: '' }
let profileStatus = 200
let uploadReply = null
let deleteReply = null
const requestLog = []
const okJson = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data })
const fetchStub = async (url, init = {}) => {
  const u = String(url)
  const method = String(init.method || 'GET').toUpperCase()
  const body = init.body ? JSON.parse(String(init.body)) : null
  requestLog.push({ url: u, method, body })
  if (u.includes('/voice/profile')) {
    if (method === 'GET') {
      if (profileStatus !== 200) return okJson({ ok: false, code: 'VOICE_PROFILE_FAILED', error: '读不到' }, profileStatus)
      return okJson(profileReply)
    }
    if (method === 'POST') {
      if (uploadReply) return uploadReply
      return okJson({ ok: true, characterId: 'c1', replaced: false, profile: configuredProfile, hint: '已保存参考音频' })
    }
    if (method === 'DELETE') {
      if (deleteReply) return deleteReply
      return okJson({ ok: true, characterId: 'c1', state: 'missing', recycled: true, note: '参考音频已移入回收站（可恢复）', profile: missingProfile })
    }
  }
  if (u.includes('/voice/capabilities')) return okJson(voiceCaps)
  if (u.includes('/capabilities/status')) return okJson(mirliCaps)
  if (u.includes('/capabilities/budget')) return okJson({ ok: true, budget: { paidAdapters: {} } })
  return okJson({ ok: true })
}
const run = new Function('window', 'document', 'navigator', 'localStorage', 'fetch', 'AbortSignal', 'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', source)
run(windowStub, documentStub, { clipboard: { writeText: async () => {} }, userAgent: 'node' }, windowStub.localStorage, fetchStub,
  { timeout: () => ({}) }, { log() {}, warn() {}, error() {} }, () => 0, () => {}, () => 0, () => {})
const moduleExports = windowStub.__factory((name) => { if (name === 'react') return React; throw new Error(`未预期的 require(${name})`) })
const pages = moduleExports.__pages || {}
const noop = () => {}
const VoiceTab = pages.VoiceTab
ok(typeof VoiceTab === 'function', 'lib/client.js 里能取到 VoiceTab（不是旧产物）')

// ── 1. 静态契约 ─────────────────────────────────────────────────────────────
includes(voiceSrc, 'const VOICE_MIRLI_ADAPTER_ID = "local.mirli.tts";', 'Mirli 只读状态按适配器 id local.mirli.tts 过滤')
includes(voiceSrc, 'api("/capabilities/status")', 'Mirli 健康来自 /capabilities/status（只读，不新建后端）')
includes(voiceSrc, '"mirli-voxcpm2": "默认音色 · 48kHz"', 'VoxCPM2 标 48kHz')
includes(voiceSrc, '"mirli-cosyvoice3": "克隆她的声音 · 24kHz"', 'CosyVoice3 标 24kHz（不统一写 48k）')
ok(!voiceSrc.includes('48kHz 统一') && !voiceSrc.includes('都 48k') && !voiceSrc.includes('统一 48k'), '源码没有「统一 48k」口径')
includes(voiceSrc, 'api("/voice/profile")', '档案读取走 GET /voice/profile')
includes(voiceSrc, 'method: "POST", body: { audioBase64: btoa(binary), referenceText:', '上传走 POST /voice/profile + base64')
includes(voiceSrc, 'method: "DELETE"', '删除走 DELETE /voice/profile')
includes(voiceSrc, 'askConfirm({', '删除前有站内确认')
includes(voiceSrc, 'confirmText: "删除"', '确认键写动作词「删除」')
includes(voiceSrc, 'function voiceMirliView(caps)', 'Mirli 视图独立成纯函数（可测）')
includes(voiceSrc, 'function voiceSafeText(', '页面对原因做脱敏（绝对路径/Bearer/sk-）')
includes(voiceSrc, '试听接口待接', '没有可播放媒体时如实写「试听接口待接」')
includes(voiceSrc, 'h("audio", { className: "qbw-voice-audio", src: previewUrl', '有可播放媒体时才渲染 <audio>')
includes(voiceSrc, 'profileErr ? null : h("div", { className: "qbw-voice-formgrid" }', '档案接口读不到时不给假上传按钮')
includes(voiceSrc, 'h(CardGrid, { cols: 2, id: "voice-mirli" }', '两张卡复用 CardGrid（等宽、不写 height:100%）')
notIncludes(voiceSrc, 'height: "100%"', '发声页新增代码不写 height:100%')
notIncludes(voiceSrc, 'fontSize:', '发声页仍没有内联字号')
// 路由契约：POST base64 + DELETE 走回收（S4 已实现，本阶段只读确认，不改）
includes(profileRouteSrc, 'body.audioBase64', '路由接受页面 base64 上传（≤10MB）')
ok(profileRouteSrc.includes("req.method === 'DELETE'"), '路由支持 DELETE（走回收）')
// CSS 块：发声两卡 1100/760 单列、audio 宽度 100%、无写死颜色
const p80Css = css.slice(css.indexOf('P80-S8：出片 / 发声页'))
includes(p80Css, '.qbw-v3 .qbw-voice-audio{', '音频试听有样式（宽度 100%、不撑破卡）')
includes(css, '[data-grid-id="voice-mirli"]', '1100/760 单列：voice-mirli 网格有单列覆盖')
ok(!/#[0-9a-fA-F]{3,8}\b/.test(p80Css) && !/rgba?\(/.test(p80Css), 'P80-S8 块无写死 hex/rgba')

// ── 2. 已配置态：Mirli 卡 + 她的声音卡 ────────────────────────────────────────
mirliCaps = capsFixture('ready')
profileReply = { ok: true, characterId: 'c1', engine: 'mirli-cosyvoice3', profile: configuredProfile, recycled: [], limits, hint: '' }
profileStatus = 200
let tree = await renderTree(React.createElement(VoiceTab, { toast: noop, goTab: noop }))
let text = textOf(tree)
const mirliCard = find(tree, (n) => attr(n, 'data-rw-card') === 'voice-mirli')
const selfCard = find(tree, (n) => attr(n, 'data-rw-card') === 'voice-self')
ok(Boolean(mirliCard) && Boolean(selfCard), '渲染出 Mirli 卡与「她的声音」卡')
includes(textOf(mirliCard), 'Mirli 发声引擎', 'Mirli 卡标题')
includes(textOf(mirliCard), '服务：已就绪', 'Mirli 卡显示服务状态')
includes(textOf(mirliCard), 'mirli-voxcpm2（默认音色 · 48kHz）', 'Mirli 卡显示模型与其采样率')
includes(textOf(mirliCard), 'mirli-cosyvoice3（克隆她的声音 · 24kHz）', '克隆模型单独标 24kHz')
includes(textOf(mirliCard), '显存：接口未接', '没有显存读数时如实写未接（不编数字）')
ok(attr(find(mirliCard, (n) => attr(n, 'data-voice-mirli')), 'data-voice-mirli') === '1', 'Mirli 卡带 data-voice-mirli')
includes(textOf(selfCard), '已配置', '她的声音：档案摘要显示已配置')
includes(textOf(selfCard), '时长：12.0 秒', '档案摘要显示参考音频时长')
includes(textOf(selfCard), '已在本机 Mirli 上绑定音色', '档案摘要显示克隆绑定状态')
includes(textOf(selfCard), '试听接口待接', '没有可播放地址时如实写「试听接口待接」')
ok(!find(selfCard, (n) => n.tag === 'audio'), '没有可播放地址时不渲染 <audio>（不假试听）')
ok(Boolean(find(selfCard, (n) => attr(n, 'data-voice-self-pick'))), '已配置态有「替换参考音频」入口')
ok(Boolean(find(selfCard, (n) => attr(n, 'data-voice-self-delete'))), '已配置态有「删除」入口')
includes(textOf(selfCard), '≤60 秒 · ≤10MB', '上传上限常显（60 秒 / 10MB）')
// 不显示绝对路径/密钥/内部文件名
ok(!/[A-Za-z]:\\/.test(text), '整页不出现 Windows 绝对路径')
ok(!/\bsk-[A-Za-z0-9]{6,}/.test(text) && !/Bearer\s+[A-Za-z0-9]/i.test(text), '整页不出现密钥/令牌')
ok(!text.includes('voice-profile.json') && !text.includes('data/characters'), '不显示档案文件路径')

// ── 3. 未配置 / 参考缺失 ──────────────────────────────────────────────────────
profileReply = { ok: true, characterId: 'c1', engine: 'mirli-cosyvoice3', profile: missingProfile, recycled: [], limits, hint: '' }
tree = await renderTree(React.createElement(VoiceTab, { toast: noop, goTab: noop }))
let selfCardNode = find(tree, (n) => attr(n, 'data-rw-card') === 'voice-self')
includes(textOf(selfCardNode), '未配置', '未配置态显示「未配置」')
includes(textOf(selfCardNode), '上传参考音频', '未配置态入口写「上传参考音频」')
ok(!find(selfCardNode, (n) => attr(n, 'data-voice-self-delete')), '未配置态没有删除按钮（没有东西可删）')
ok(!find(selfCardNode, (n) => attr(n, 'data-voice-self-preview') && n.tag === 'audio'), '未配置态没有假试听')

profileReply = { ok: true, characterId: 'c1', engine: 'mirli-cosyvoice3', profile: missingRefProfile, recycled: [], limits, hint: '' }
tree = await renderTree(React.createElement(VoiceTab, { toast: noop, goTab: noop }))
selfCardNode = find(tree, (n) => attr(n, 'data-rw-card') === 'voice-self')
includes(textOf(selfCardNode), '参考缺失', '档案在但参考音频丢了 → 参考缺失')
includes(textOf(selfCardNode), '参考音频文件丢了', '参考缺失给出原因')
ok(attr(find(selfCardNode, (n) => attr(n, 'data-voice-self-state')), 'data-voice-self-state') === 'reference-missing', '参考缺失态的 data-voice-self-state')

// ── 4. Mirli 不可达：原因带路径也要脱敏 ───────────────────────────────────────
mirliCaps = capsFixture('unavailable', 'Mirli 没在运行（127.0.0.1:17494 无响应）；日志在 C:\\Users\\demo\\mirli\\logs')
tree = await renderTree(React.createElement(VoiceTab, { toast: noop, goTab: noop }))
const mirliNode = find(tree, (n) => attr(n, 'data-rw-card') === 'voice-mirli')
includes(textOf(mirliNode), '不可达', 'Mirli 不可达如实显示')
ok(!textOf(mirliNode).includes('C:\\Users'), '原因里的本机路径被抹掉')
ok(!find(mirliNode, (n) => attr(n, 'data-voice-self-delete')), 'Mirli 卡没有伪造的操作按钮')

// ── 5. 交互：上传参考音频（先写转写，再选文件）─────────────────────────────────
mirliCaps = capsFixture('ready')
profileReply = { ok: true, characterId: 'c1', engine: 'mirli-cosyvoice3', profile: missingProfile, recycled: [], limits, hint: '' }
tree = await renderTree(React.createElement(VoiceTab, { toast: noop, goTab: noop }))
const textInput = find(tree, (n) => attr(n, 'data-voice-self-text'))
ok(Boolean(textInput?.props?.onChange), '有「这段参考音频的转写」输入框')
await textInput.props.onChange({ target: { value: '今天想早点睡，晚安。' } })
await settle(4)
tree = await renderTree(React.createElement(VoiceTab, { toast: noop, goTab: noop }), { fresh: false })
ok(Boolean(find(tree, (n) => attr(n, 'data-voice-self-file'))), '文件输入存在')
requestLog.length = 0
const freshFileInput = find(tree, (n) => attr(n, 'data-voice-self-file'))
const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])
await freshFileInput.props.onChange({ target: { files: [{ name: 'ref-her.wav', size: 240000, type: 'audio/wav', arrayBuffer: async () => bytes.buffer }] } })
await settle(8)
const uploadCall = requestLog.find((row) => row.method === 'POST' && row.url.includes('/voice/profile'))
ok(Boolean(uploadCall), '选文件后发了一次 POST /voice/profile')
ok(typeof uploadCall?.body?.audioBase64 === 'string' && uploadCall.body.audioBase64.length > 0, '请求体带 base64 音频')
ok(Buffer.from(uploadCall.body.audioBase64, 'base64').length === bytes.length, 'base64 能还原成原字节数')
ok(uploadCall?.body?.referenceText === '今天想早点睡，晚安。', '请求体带转写（克隆必填）')
tree = await renderTree(React.createElement(VoiceTab, { toast: noop, goTab: noop }), { fresh: false })
includes(textOf(find(tree, (n) => attr(n, 'data-voice-self-msg'))), '已保存参考音频', '上传成功后给结果')

// 5.1 上传失败：原样显示 code + hint，不假装成功
profileReply = { ok: true, characterId: 'c1', engine: 'mirli-cosyvoice3', profile: missingProfile, recycled: [], limits, hint: '' }
uploadReply = okJson({ ok: false, code: 'VOICE_PROFILE_TOO_LONG', error: '参考音频 61.0 秒，超过 60 秒上限', hint: '裁到 60 秒以内' }, 400)
tree = await renderTree(React.createElement(VoiceTab, { toast: noop, goTab: noop }))
const textInput2 = find(tree, (n) => attr(n, 'data-voice-self-text'))
await textInput2.props.onChange({ target: { value: '一句转写' } })
await settle(4)
tree = await renderTree(React.createElement(VoiceTab, { toast: noop, goTab: noop }), { fresh: false })
await find(tree, (n) => attr(n, 'data-voice-self-file')).props.onChange({ target: { files: [{ name: 'long.wav', size: 240000, type: 'audio/wav', arrayBuffer: async () => new Uint8Array([1]).buffer }] } })
await settle(8)
tree = await renderTree(React.createElement(VoiceTab, { toast: noop, goTab: noop }), { fresh: false })
const errMsg = textOf(find(tree, (n) => attr(n, 'data-voice-self-msg')))
includes(errMsg, 'VOICE_PROFILE_TOO_LONG', '上传失败显示原始 code')
includes(errMsg, '裁到 60 秒以内', '上传失败显示 hint（下一步）')
uploadReply = null

// ── 6. 交互：删除（确认后 DELETE；取消就什么都不发）────────────────────────────
mirliCaps = capsFixture('ready')
profileReply = { ok: true, characterId: 'c1', engine: 'mirli-cosyvoice3', profile: configuredProfile, recycled: [], limits, hint: '' }
confirmMode = 'no'
tree = await renderTree(React.createElement(VoiceTab, { toast: noop, goTab: noop }))
requestLog.length = 0
dispatched.length = 0
await find(tree, (n) => attr(n, 'data-voice-self-delete')).props.onClick({ preventDefault() {}, stopPropagation() {} })
await settle(6)
ok(dispatched.includes('genzai:confirm-request'), '删除前真的弹了站内确认')
ok(!requestLog.some((row) => row.method === 'DELETE'), '取消确认时不发 DELETE')
confirmMode = 'yes'
tree = await renderTree(React.createElement(VoiceTab, { toast: noop, goTab: noop }))
requestLog.length = 0
await find(tree, (n) => attr(n, 'data-voice-self-delete')).props.onClick({ preventDefault() {}, stopPropagation() {} })
await settle(8)
ok(requestLog.some((row) => row.method === 'DELETE' && row.url.includes('/voice/profile')), '确认后发 DELETE /voice/profile')
tree = await renderTree(React.createElement(VoiceTab, { toast: noop, goTab: noop }), { fresh: false })
includes(textOf(find(tree, (n) => attr(n, 'data-voice-self-msg'))), '进回收站', '删除后说明走回收（可恢复）')
includes(textOf(find(tree, (n) => attr(n, 'data-rw-card') === 'voice-self')), '未配置', '删除后档案回到未配置')

// ── 7. 可播放媒体：有地址就出试听 ─────────────────────────────────────────────
profileReply = { ok: true, characterId: 'c1', engine: 'mirli-cosyvoice3', profile: { ...configuredProfile, previewUrl: '/dsh-genzai-sim-agi/api/voice/profile/audio?x=1' }, recycled: [], limits, hint: '' }
tree = await renderTree(React.createElement(VoiceTab, { toast: noop, goTab: noop }))
const audioNode = find(tree, (n) => n.tag === 'audio' && attr(n, 'data-voice-self-preview') === '1')
ok(Boolean(audioNode), '返回可播放媒体时渲染 <audio>')
ok(attr(audioNode, 'src') === '/dsh-genzai-sim-agi/api/voice/profile/audio?x=1', '试听 src 用的是接口给的地址')
ok(!textOf(tree).includes('试听接口待接'), '有可播放媒体时不再写「试听接口待接」')

// ── 8. 接口未接（404）：只给状态 + 重试，不给假按钮 ────────────────────────────
profileStatus = 404
tree = await renderTree(React.createElement(VoiceTab, { toast: noop, goTab: noop }))
selfCardNode = find(tree, (n) => attr(n, 'data-rw-card') === 'voice-self')
let selfText = textOf(selfCardNode)
includes(selfText, '「她的声音」接口没接上', '404 时说明接口没接上')
includes(selfText, '重试', '接口没接上时给重试')
ok(!find(selfCardNode, (n) => attr(n, 'data-voice-self-pick')), '接口没接上时没有上传按钮（不假按钮）', `card=${selfText.slice(0, 160)}`)
ok(!find(selfCardNode, (n) => attr(n, 'data-voice-self-delete')), '接口没接上时没有删除按钮')
ok(!find(selfCardNode, (n) => n.tag === 'audio'), '接口没接上时没有试听')
ok(!selfText.includes('/dsh-genzai-sim-agi/api/voice/profile'), '接口路径原文不上页面')
profileStatus = 200

if (failures.length) {
  console.error(`\n❌ test-p80-voice-ui 失败 ${failures.length} 项 / 共 ${passed + failures.length} 项`)
  process.exit(1)
}
console.log(`\n✅ test-p80-voice-ui 通过（${passed} 项断言）`)
