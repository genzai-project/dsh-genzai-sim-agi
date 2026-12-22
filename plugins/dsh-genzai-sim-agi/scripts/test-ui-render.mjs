#!/usr/bin/env node
/**
 * test-ui-render.mjs —— 不打开浏览器，直接把设置页各标签渲染一遍（离线）。
 *
 * 为什么需要：`node --check` 只验语法，`test-client-scope` 只验名字；两者都发现不了
 * 「某个页面在拿到真实数据后崩了」（例如 props 少传、字段名写错、条件分支里访问 undefined）。
 * 这里用一个 ~150 行的极小 React 运行时（hooks + effect + 一次重渲染）把组件树真的跑一遍，
 * 断言每个页面都能产出 HTML 且包含预期的标题。
 *
 * 限制（诚实说明）：
 *   · 这不是浏览器：没有布局、没有 CSS、没有真实事件；点了按钮不会发生任何事。
 *   · effect 只跑第一轮（我们的组件都是「加载一次 → setState → 重渲染」模式）。
 *   · 事件处理器里的代码路径不会被覆盖。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SCENARIOS, SCENARIO_GROUPS } from '../../../src/prompt-scenarios.js'
import { buildTokenReport } from '../../../src/token-report.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT = path.join(HERE, '..', 'lib', 'client.js')
const source = fs.readFileSync(CLIENT, 'utf8')

// ── 极小 React：只实现本插件用到的 API ─────────────────────────────────────
const Fragment = Symbol('Fragment')
const hookStore = new Map()
const effectQueue = []
let currentCtx = null
let dirty = false

const React = {
  Fragment,
  Component: class Component {
    constructor(props) { this.props = props ?? {}; this.state = {}; }
    setState(next) {
      const value = typeof next === 'function' ? next(this.state) : next;
      this.state = { ...this.state, ...(value ?? {}) };
    }
  },
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children: children.flat(Infinity) }
  },
  useState(init) {
    const ctx = currentCtx
    const i = ctx.i++
    if (!(i in ctx.hooks)) ctx.hooks[i] = typeof init === 'function' ? init() : init
    return [ctx.hooks[i], (next) => {
      const value = typeof next === 'function' ? next(ctx.hooks[i]) : next
      if (value !== ctx.hooks[i]) { ctx.hooks[i] = value; dirty = true }
    }]
  },
  useRef(init) {
    const ctx = currentCtx
    const i = ctx.i++
    if (!(i in ctx.hooks)) ctx.hooks[i] = { current: init }
    return ctx.hooks[i]
  },
  useMemo(fn, deps) {
    const ctx = currentCtx
    const i = ctx.i++
    const prev = ctx.hooks[i]
    const list = Array.isArray(deps) ? deps : null
    const same = prev && list && prev.deps
      && list.length === prev.deps.length
      && list.every((value, j) => Object.is(value, prev.deps[j]))
    if (!prev || !same) {
      ctx.hooks[i] = { value: fn(), deps: list ? [...list] : null }
    }
    return ctx.hooks[i].value
  },
  useCallback(fn) {
    const ctx = currentCtx
    const i = ctx.i++
    if (!(i in ctx.hooks)) ctx.hooks[i] = fn
    return ctx.hooks[i]
  },
  useEffect(fn) { currentCtx.effects.push(fn) },
  useLayoutEffect(fn) { currentCtx.effects.push(fn) },
}
React.Component.prototype.isReactComponent = true

const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const VOID = new Set(['input', 'br', 'hr', 'img', 'meta', 'link'])
const SHOT_ATTRS = process.env.GENZAI_S8_SHOT_ATTRS === '1'
// P76-S8：离线截图夹具需要真实 class/style/data-* 属性才能套 console.css；断言读文本节点不受影响。
const htmlAttr = (v) => String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
const styleText = (obj) => Object.entries(obj || {}).map(([k, v]) => `${k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}:${String(v)}`).join(';')
const attrsOf = (props) => {
  const out = []
  for (const [k, v] of Object.entries(props || {})) {
    if (k === 'children' || k === 'key' || k === 'ref' || typeof v === 'function' || v === undefined || v === null || v === false) continue
    if (k === 'style' && v && typeof v === 'object') { out.push(` style="${htmlAttr(styleText(v))}"`); continue }
    if (k === 'className') { out.push(` class="${htmlAttr(v)}"`); continue }
    if (k === 'htmlFor') { out.push(` for="${htmlAttr(v)}"`); continue }
    if (k === 'checked') { if (v === true) out.push(' checked'); continue }
    if (k === 'disabled') { if (v === true) out.push(' disabled'); continue }
    if (k === 'value') { out.push(` value="${htmlAttr(v)}"`); continue }
    out.push(` ${k}="${htmlAttr(v)}"`)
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
    try {
      out = type({ ...props, children })
    } finally {
      const effects = currentCtx.effects
      currentCtx = prev
      effectQueue.push(...effects)
    }
    return render(out, `${key}/c`)
  }
  if (type === Fragment) return children.map((c, i) => render(c, `${key}.${i}`)).join('')
  const tag = String(type)
  const kids = children.length ? children : (props?.children != null ? [props.children] : [])
  const inner = kids.map((c, i) => render(c, `${key}.${i}`)).join('')
  const attrs = SHOT_ATTRS ? attrsOf(props) : ''
  return VOID.has(tag) ? `<${tag}${attrs}/>` : `<${tag}${attrs}>${inner}</${tag}>`
}

async function renderWithEffects(vnode) {
  let html = ''
  for (let pass = 0; pass < 4; pass += 1) {
    effectQueue.length = 0
    dirty = false
    html = render(vnode, 'root')
    for (const effect of effectQueue) {
      try { effect() } catch (error) { errors.push(`effect 失败：${error.message}`) }
    }
    // 让 fetch/await 的微任务与 0ms 定时器跑完，再看有没有 setState
    await new Promise((resolve) => setTimeout(resolve, 0))
    if (!dirty) break
  }
  return html
}

const errors = []
const results = []
const ok = (cond, message) => results.push([Boolean(cond), message])

// ── 浏览器环境替身 ────────────────────────────────────────────────────────
const styleTags = new Map()
const documentStub = {
  getElementById: (id) => styleTags.get(id) ?? null,
  createElement: () => ({ set textContent(v) { this._text = v }, get textContent() { return this._text } }),
  head: { appendChild: (el) => { /* 记录样式已注入 */ } },
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener: () => {},
  removeEventListener: () => {},
}
const windowStub = {
  __ModuleLoader__: { load({ factory }) { windowStub.__factory = factory } },
  open: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  location: { href: 'http://127.0.0.1:3158/' },
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  __surfcoreToast: undefined,
}

// 让页面拿到「看起来真实」的数据，而不是全空——空数据会让大部分分支根本走不到。
const okJson = (data) => async () => ({ ok: true, status: 200, json: async () => data })
// P58-R14：记录页面发出的请求，用来证明四页读写都带「编辑对象」id。
const requestLog = []
// P73-S7：微信页夹具（/wechat/overview、/wechat/moments）；wechatFail=true 时模拟桥接不可达。
let wechatFail = false
const wechatOverviewFixture = {
  ok: true, enabled: true, mode: 'ondemand',
  model: { configured: true, effort: 'high', spec: 'deepseek-official/deepseek-chat' },
  account: { masked: 'wxid***re', name: '小鲸鱼的小号', bound: true },
  binding: { bound: true, characterId: 'c1', characterName: '小鲸鱼', accountMasked: 'wxid***re' },
  helper: { running: true, childAlive: true, restarts: 0, lastError: '', lastErrorCode: '', loggedIn: true, windowFound: true, wechatVersion: '4.2.0.53', supportedVersion: '4.2.0.53', adapter: 'vendor', simulated: false, lastProbeAt: Date.now() - 3000, expectedAccountMasked: 'wxid***re', manualStopped: false, lastAction: 'healthy' },
  runtime: { lastPollAt: Date.now() - 2000, lastError: '', lastErrorCode: '', sessions: 2, chats: 3, unread: 1, pendingWakes: 0, activeTurns: 0, counters: { polls: 10, inbound: 4, wakeScheduled: 1, woke: 1 }, outbox: { ok: true, processed: 0, sent: 1, failed: 0, unknown: 0, pending: 0, retryScheduled: 0, nextWakeupAt: 0, at: Date.now() - 5000 } },
  lastChannel: { at: '2026-12-18T03:00:00.000Z', ts: Date.now() - 60000, action: 'reply', ok: true, code: '', channel: 'uia', foregroundTouched: true, sent: 2, failed: 0 },
  foregroundTouched: { count: 3, sends: 5, last: true },
  config: { freeChatEnabled: false, requireAt: true, autoStartHelper: true, handoffEnabled: true, contextBudgetTokens: 300000, forceAtTokens: 350000 },
  moments: { read: true, manualLike: true, manualComment: true, manualPublish: false, publishEnabled: false, auto: { like: { enabled: false, maxPerDay: 3, usedToday: 0 }, comment: { enabled: false, maxPerDay: 2, usedToday: 0 }, publish: { enabled: false, configured: false, maxPerDay: 1, usedToday: 0 } }, snapshot: { exists: true, count: 2, updatedAt: '2026-12-18T02:50:00.000Z', fetchedAt: Date.now() - 600000 }, daily: { manualLike: 1, manualComment: 0, manualPublish: 0 }, manualCaps: { manualLike: 20, manualComment: 10, manualPublish: 3 }, lastRun: null },
  momentsAuto: { ok: true, at: Date.now() - 4000, evaluated: 0, acted: 0, skipped: 'all_disabled', code: '' },
  voice: { asr: { enabled: false, provider: '', model: '', configured: false }, tts: { enabled: false, provider: '', model: '', voice: '', configured: true } },
  stickers: { semantic: true, autoCollect: false },
  updatedAt: '2026-12-18T03:00:00.000Z',
  logs: { helperLog: 'wechat/logs/helper.log', auditLog: 'wechat/audit.jsonl' },
}
const wechatMomentsFixture = {
  ok: true, readOnly: true, count: 2,
  snapshot: { updatedAt: '2026-12-18T02:50:00.000Z', fetchedAt: Date.now() - 600000, stale: false, fromCache: true },
  moments: [
    { momentId: 'moment-fixture-0001', authorName: '测试好友', text: '今天去爬山了，山顶风很大。', timestamp: Date.now() - 3600000, media: [], likeCount: 2, likedByMe: false, comments: [{ commentId: 'cm-1', authorName: '主人', text: '风景不错', timestamp: Date.now() - 1800000 }] },
    { momentId: 'moment-fixture-0002', authorName: '小鲸鱼的小号', text: '窗外的光有点亮。', timestamp: Date.now() - 7200000, media: [{ mediaId: 'mm-1', type: 'image', mime: 'image/jpeg', width: 10, height: 10 }], likeCount: 0, likedByMe: true, comments: [] },
  ],
}
// P76-FIX S3：离线截图可用 GENZAI_S8_VOICE_VOLC_CONFIGURED=1 生成“火山备选已配置”夹具（仅截图用；不影响默认断言）。
const SHOT_VOLC_CONFIGURED = process.env.GENZAI_S8_VOICE_VOLC_CONFIGURED === '1'
const fetchStub = async (url, init) => {
  const u = String(url)
  requestLog.push({ url: u, method: String(init?.method || 'GET').toUpperCase() })
  // P77-S11：关于页只读真实发行版更新状态与项目/许可信息夹具（离线，无真实请求）。
  if (u.includes('/release-update')) return okJson({ ok: true, kind: 'release-update', schemaVersion: 1, channel: 'stable', state: 'dev-workspace', code: 'UPDATE_DEV_WORKSPACE', error: '', hint: '开发工作区不自动更新：请用 git pull / 切换分支', install: { kind: 'git', evidence: 'dot-git', currentVersion: '1.31.0' }, currentVersion: '1.31.0', source: { configured: false, valid: true, type: 'none' }, available: null, progress: null, pending: null, lastResult: null, history: [], rollbackAvailable: false, rollbackTarget: '', canCheck: false, canUpdate: false })()
  if (u.includes('/about')) return okJson({ ok: true, version: '1.31.0', plugin: 'dsh-genzai-sim-agi', license: 'Apache-2.0', copyright: 'The GENZAI Project Authors', changelog: { text: '# 更新日志\n\n## [1.31.0] - 2026-12-20\n- 夹具说明', truncated: false, totalLines: 4 }, history: { total: 1, entries: [{ version: '1.31.0', date: '2026-12-20', title: '夹具版本', items: ['夹具更新说明'] }] }, docs: [{ name: 'ACKNOWLEDGEMENTS.md', title: 'ACKNOWLEDGEMENTS' }, { name: 'THIRD-PARTY.md', title: 'THIRD-PARTY' }, { name: 'RELEASE.md', title: 'RELEASE' }], paths: { plugin: '…/plugin', root: '…/root' }, versionSource: 'package.json', developerMode: false })()
  // P76-S8：共享「能力与额度」卡与发声只读状态夹具（截图/直接渲染用；不碰真实 data）。
  if (u.includes('/capabilities/status')) return okJson({ ok: true, adapters: [
    { id: 'local.audiocpp.tts', displayName: '本地说话（VoxCPM2）', kind: 'model', origin: 'local', billable: false, enabled: true, cost: { billable: false, unit: 'request' }, health: { state: 'ready', reasons: [] } },
    { id: 'local.comfyui.paint', displayName: '本机画画', kind: 'model', origin: 'local', billable: false, enabled: true, cost: { billable: false, unit: 'request' }, health: { state: 'ready', reasons: [] } },
    { id: 'dsh.video.minimax', displayName: 'DSH 视频（H3）', kind: 'model', origin: 'dsh', billable: true, enabled: false, cost: { billable: true, unit: 'second' }, health: { state: 'ready', reasons: [] } },
    { id: 'cloud.minimax.tts', displayName: 'MiniMax 语音', kind: 'model', origin: 'cloud', billable: true, enabled: true, cost: { billable: true, unit: 'char' }, health: { state: 'ready', reasons: [] } },
    { id: 'cloud.volcengine.tts', displayName: '火山引擎语音', kind: 'model', origin: 'cloud', billable: true, enabled: false, cost: { billable: true, unit: 'char' }, health: { state: 'unconfigured', reasons: [{ code: 'VOLC_TTS_NOT_CONFIGURED', hint: '火山备选未配置（缺 AppID / AccessKey / 音色 ID）；不会发起任何云端请求' }] } },
  ] })()
  if (u.includes('/capabilities/budget') && String(init?.method || 'GET').toUpperCase() === 'POST') return okJson({ ok: true })()
  if (u.includes('/capabilities/budget')) return okJson({ ok: true, budget: { schemaVersion: 1, currency: 'CNY', limits: { perTaskMicros: 2000000, dailyMicros: 20000000, monthlyMicros: 200000000 }, paidAdapters: { 'cloud.minimax.tts': { enabled: true } } }, view: { limits: { perTaskMicros: 2000000, dailyMicros: 20000000, monthlyMicros: 200000000 }, dayUsedMicros: 1234567, dayHeldMicros: 0, dayRemainingMicros: 18765433, monthUsedMicros: 4567890, monthHeldMicros: 0, monthRemainingMicros: 195432110, paused: false, pausedInfo: null, capsSet: true, paidEnabledCount: 1, dayKey: '2026-12-20', monthKey: '2026-12' } })()
  if (u.includes('/capabilities/ledger')) return okJson({ ok: true, total: 3, events: [
    { id: 'ev_fixture_1', seq: 2, at: '2026-12-20T01:10:00.000Z', kind: 'settle', capability: 'speak', adapterId: 'cloud.minimax.tts', model: 'speech-2.8-turbo', amountMicros: 700000, quantity: 3500, unit: 'char', unverified: false },
    { id: 'ev_fixture_2', seq: 1, at: '2026-12-20T01:09:00.000Z', kind: 'hold', capability: 'speak', adapterId: 'cloud.minimax.tts', model: 'speech-2.8-turbo', amountMicros: 700000, quantity: 3500, unit: 'char' },
    { id: 'ev_fixture_3', seq: 0, at: '2026-12-19T12:00:00.000Z', kind: 'budget', amountMicros: 0, note: 'budget:set' },
  ] })()
  if (u.includes('/voice/capabilities')) return okJson({ ok: true, checkedAt: '2026-12-20T01:30:00.000Z',
    local: { speak: { state: 'ready', model: 'VoxCPM2', format: 'wav', maxInputChars: 300 }, models: {}, depsReady: { cli: true, model: true }, notes: [] },
    sing: { state: 'unconfigured', adapters: [], reason: '本机没有已安装并验活的唱歌/歌声合成模型；说话 TTS 不能冒充唱歌。', hint: '是否下载本地唱歌模型需主人拍板' },
    song: { state: 'unconfigured', adapters: [], reason: '没有已注册的歌曲/纯音乐生成适配器；本机没有可用的歌曲/纯音乐模型（不自动下载）', hint: '是否下载本地歌曲模型需主人拍板' },
    cloud: { providers: [
      { id: 'cloud.minimax.tts', role: 'primary', registered: true, state: 'ready', pricingKnown: true, currency: 'CNY', unit: 'char', selectedOnly: true, autoOnFailure: false, configurable: false, credentialRef: 'MINIMAX_API_KEY', models: [], reasons: [] },
      { id: 'cloud.volcengine.tts', role: 'backup', registered: true, state: SHOT_VOLC_CONFIGURED ? 'ready' : 'unconfigured', pricingKnown: true, currency: 'CNY', unit: 'char', selectedOnly: true, autoOnFailure: false, configurable: true, models: [], reasons: SHOT_VOLC_CONFIGURED ? [] : [{ code: 'VOLC_TTS_NOT_CONFIGURED', hint: '火山备选未配置（缺 AppID / AccessKey / 音色 ID）；不会发起任何云端请求' }] },
    ], music: { state: 'unavailable', reason: '音乐生成 API 不再面向新用户；未注册云歌曲适配器' }, pricingNote: '', uploadPolicy: '' },
    routing: { capability: 'speak', default: { adapter: 'local.audiocpp.tts', model: 'VoxCPM2', origin: 'local', billable: false }, sing: null, song: null, fallback: { cloudAutoOnFailure: false, cloudDefaultOff: true } },
    legacy: {}, noAutoSend: '' })()
  if (u.includes('/voice/providers/cloud.volcengine.tts/config')) return okJson({ ok: true, providerId: 'cloud.volcengine.tts', role: 'backup', state: SHOT_VOLC_CONFIGURED ? 'ready' : 'unconfigured', config: SHOT_VOLC_CONFIGURED ? { providerId: 'cloud.volcengine.tts', role: 'backup', appId: 'app-volc-demo', speaker: 'S_volc_demo', resource: 'seed-icl-2.0', resourceIsDefault: true, hasAccessKey: true, configured: true } : { providerId: 'cloud.volcengine.tts', role: 'backup', appId: '', speaker: '', resource: 'seed-icl-2.0', resourceIsDefault: true, hasAccessKey: false, configured: false } })()
  if (u.includes('/prompt-modules') && init?.method === 'POST') {
    let body = {}
    try { body = JSON.parse(init.body || '{}') } catch {}
    if (body.action === 'preview') {
      return okJson({
        ok: true, platform: body.platform || 'qq',
        scenario: body.scenario || 'qq:called',
        scenarioLabel: '被叫醒',
        scenarioGroups: SCENARIO_GROUPS,
        defaultScenario: 'qq:called',
        stage: body.stage || body.variant || 'wake',
        entries: [
          { id: 'qq-time', title: '现在时间', step: 1, chars: 8, status: 'injected' },
          { id: 'identity', title: '身份锚点', step: 2, chars: 22, status: 'injected' },
          { id: 'anti-ai', title: '反 AI 味', step: 4, chars: 0, status: 'empty' },
        ],
        skipped: [
          { id: 'qq-scene', reason: 'pointer' },
          { id: 'qq-wake-tail', reason: 'stage' },
          { id: 'qq-extra', reason: 'event' },
        ],
        event: body.event || '',
        variables: [
          { name: 'owner', label: '主人称呼', source: 'character-card', editable: true, note: '角色卡', value: '理安', usedBy: ['identity'] },
          { name: 'characterName', label: '角色名', source: 'character-card', editable: false, note: '角色卡', value: '小鲸鱼', usedBy: [] },
        ],
        unresolved: [],
        events: ['qq:reason:bootstrap', 'qq:reason:poke'],
        preview: {
          text: '【注入层】测试文本',
          parts: [
            { id: 'qq-time', title: '现在时间', chars: 8, text: '【现在时间】测试真实时间' },
            { id: 'identity', title: '身份锚点', chars: 22, text: '身份真实正文' },
          ],
          chars: 8, trimmed: [], missing: ['missingVar'],
        },
      })()
    }
    return okJson({ ok: true })()
  }
  // P53-R5：「视频」页（四卡 + 模型 + 开关 + 服务）。宿主未重启时页面用这份夹具。
  if (u.includes('/video')) return okJson({
    ok: true,
    checkedAt: '2026-12-05T10:00:00.000Z',
    configValid: true,
    warnings: [],
    config: {
      enabled: true, preferNew: true,
      asr: { provider: 'auto', cloud: false, language: 'zh' },
      music: { tags: true, clap: false, acoustid: false, demucs: 'on-demand' },
      gpu: { lease: true },
      sidecar: { port: 8765, idleMinutes: 10 },
      callers: ['bili', 'main'],
      keys: {
        asrCloud: { env: 'GENZAI_ASR_KEY', configured: false },
        acoustid: { env: 'GENZAI_ACOUSTID_KEY', configured: false },
      },
    },
    stamps: { unified: 'video-stamp' },
    service: {
      ffmpeg: { path: '<本机路径>', ok: true, version: '7.1', hint: '' },
      python: { path: '<本机路径>', ok: true, version: '3.12.10' },
      venv: { path: '<本机路径>', ok: true, version: '3.12.10' },
      sidecar: {
        running: true, ok: true, pid: 4242, port: 8765, tokenConfigured: true,
        warming: false, ready: true,
        asr: { provider: 'qwen', model: 'Qwen3-ASR-0.6B', ready: true, warming: false },
        music: { librosa: true, clap: false }, demucs: { ready: true }, error: '', hint: '',
      },
      install: {
        ok: true, pending: false, checkedAt: '2026-12-05T10:00:00.000Z',
        required: ['python', 'venv', 'packages', 'sherpa', 'sensevoice', 'qwen', 'fpcalc', 'demucs_weights'],
        failed: [],
        items: [
          { id: 'python', ok: true, path: '<本机路径>', version: '3.12.10', packages: null },
          { id: 'venv', ok: true, path: '<本机路径>', version: '3.12.10', packages: null },
          { id: 'packages', ok: true, path: '', version: '', packages: { torch: { ok: true, version: '2.15.0+cpu' }, librosa: { ok: true, version: '1.0.1' }, laion_clap: { ok: true, version: 'ok' } } },
          { id: 'clap_ckpt', ok: false, optional: true, path: '<本机路径>', version: '', packages: null },
        ],
      },
      disk: { ok: true, freeBytes: 99700000000, totalBytes: 429496729600, freeLabel: '92.9 GB', totalLabel: '400.0 GB' },
      paths: {
        videoRoot: '<本机路径>', pythonHome: '<本机路径>',
        modelsRoot: '<本机路径>', dataRoot: 'C:/data/video', dataHome: 'C:/data',
        ffmpeg: '<本机路径>',
      },
    },
    models: [
      { id: 'qwen-model', label: 'Qwen3-ASR 0.6B', ready: true, optional: true, bytes: 1876091704, sizeLabel: '1.75 GB', path: '<本机路径>', hint: '' },
      { id: 'qwen-config', label: 'Qwen3-ASR 配置', ready: true, optional: true, bytes: 6193, sizeLabel: '6 KB', path: '<本机路径>', hint: '' },
      { id: 'sensevoice-model', label: 'SenseVoice int8', ready: true, bytes: 239233841, sizeLabel: '228.2 MB', path: '<本机路径>', hint: '' },
      { id: 'sensevoice-tokens', label: 'SenseVoice tokens', ready: true, bytes: 315894, sizeLabel: '309 KB', path: '<本机路径>', hint: '' },
      { id: 'demucs-weights', label: 'Demucs htdemucs 权重', ready: true, bytes: 84141911, sizeLabel: '80.2 MB', path: '<本机路径>', hint: '' },
      { id: 'clap-package', label: 'laion-clap', ready: true, bytes: 0, sizeLabel: '0 B', path: '<本机路径>', hint: '' },
      { id: 'clap-ckpt', label: 'CLAP 权重', ready: false, optional: true, bytes: 0, sizeLabel: '0 B', path: '<本机路径>', hint: '可选；1.86GB，按需下载' },
      { id: 'fpcalc', label: 'Chromaprint fpcalc', ready: true, bytes: 3418112, sizeLabel: '3.3 MB', path: '<本机路径>', hint: '' },
      { id: 'venv', label: '视频 venv', ready: true, bytes: 0, sizeLabel: '0 B', path: '<本机路径>', hint: '' },
      { id: 'python', label: '基础 Python 3.12', ready: true, bytes: 0, sizeLabel: '0 B', path: '<本机路径>', hint: '' },
    ],
    data: {
      mode: 'new', home: 'C:/data', root: 'C:/data/video',
      shots: 'C:/data/video/shots', legacyShots: 'C:/data/shots', activeShots: 'C:/data/video/shots',
      videos: 'C:/data/video/videos', legacyVideos: 'C:/data/videos', activeVideos: 'C:/data/video/videos',
      watchHistory: 'C:/data/characters/c1/video/watch-history.jsonl',
      legacyWatchHistory: 'C:/data/characters/c1/bili/watch-history.jsonl',
      cache: { files: 499, bytes: 46828418, label: '44.7 MB', legacyFiles: 499, legacyBytes: 46828418, legacyLabel: '44.7 MB', totalFiles: 998, totalBytes: 93656836, totalLabel: '89.3 MB' },
      videosDir: { files: 0, bytes: 0, label: '0 B', legacyFiles: 0, legacyBytes: 0 },
      migration: { present: true, at: '2026-12-05T09:41:30.792Z', copied: 500, skipped: 0, conflicts: 0, manifestName: 'manifest.json', manifestAt: '2026-12-05T09:41:29.796Z' },
    },
    gpu: {
      ok: true, used: 1234, total: 8151, usedLabel: '1234 MB', totalLabel: '8151 MB', error: '',
      lease: {
        enabled: true, available: true, holder: 'paint', kind: 'paint', untilMs: Date.now() + 299000,
        waiting: 1, waitTime: 1200, note: '测试',
      },
      ollama: { running: true, loaded: [{ id: 'qwen2.5:7b-instruct', sizeVram: 4.7 * 1024 ** 3, sizeLabel: '4.70 GB' }] },
      lastOom: { at: Date.now() - 5000, kind: 'paint', message: 'CUDA out of memory（测试）' },
    },
    usage: { date: '2026-12-05', calls: 2, failures: 0, ms: 1500, byAction: { asr: { calls: 1, failures: 0, ms: 900 }, music: { calls: 1, failures: 0, ms: 600 }, clap: { calls: 0, failures: 0, ms: 0 } } },
  })()
  // P54-R8：「音乐」页（四卡 + 左库右设 + 底服务）。
  if (u.includes('/music')) return okJson({
    ok: true,
    checkedAt: '2026-12-06T04:00:00.000Z',
    configValid: true, warnings: [], legacyConfig: false, configSource: 'music',
    config: {
      enabled: true, dataRoot: '', preferLegacy: false,
      tags: { enabled: true, emotion: true, instruments: true, genre: true, scene: true },
      clap: { enabled: false },
      identify: { enabled: false, acoustidKeyRef: 'GENZAI_ACOUSTID_KEY' },
      demucs: 'on-demand',
      speakers: { enabled: false, maxSpeakers: 0 },
      stream: { enabled: false },
      language: 'auto',
      deepListen: { enabled: false, port: 8767, idleMs: 600000, maxMemoryGiB: 6 },
      tts: { enabled: false, maxChars: 500 },
      keys: { acoustid: { ref: 'GENZAI_ACOUSTID_KEY', configured: false } },
    },
    stamps: { unified: 'music-stamp' },
    service: {
      sidecar: { running: true, port: 8765, tokenConfigured: true, music: { librosa: true }, error: '', hint: '' },
      install: { ok: true, pending: false, items: [{ id: 'packages', packages: { librosa: { ok: true, version: '1.0.1' } } }] },
      paths: {
        dataHome: 'C:/data', musicRoot: 'C:/data/music', musicTags: 'C:/data/music/tags',
        musicNotes: 'C:/data/music/notes.jsonl', musicAcoustidCache: 'C:/data/music/acoustid-cache.json',
        musicUsage: 'C:/data/music/usage.json', legacyRoot: 'C:/data/video/music',
      },
    },
    data: {
      home: 'C:/data', root: 'C:/data/music', legacyRoot: 'C:/data/video/music', mode: 'default', outside: false,
      migration: { present: true, at: '2026-12-06T02:44:11.000Z', copied: 9, skipped: 0, conflicts: 0, files: 9, bytes: 8959 },
    },
    library: {
      songs: 2, notes: 2, tagged: 2, recentTagged: 2, lastAt: '2026-12-05T12:08:13.651Z',
      rows: [
        { sourceId: 'BV1PFyWzqE4z', title: '翻唱《哪里都是你》', at: '2026-12-05T12:08:13.651Z', note: '慢速钢琴 + 弦乐，偏治愈。', kind: 'bili', tags: [] },
        { sourceId: 'AI歌-第一版.mp4', title: 'AI 歌 · 第一版', at: '2026-12-05T12:01:00.000Z', note: '副歌音量高一点。', kind: 'local', tags: [] },
      ],
      recent: [
        { sourceId: 'BV1PFyWzqE4z', title: '翻唱《哪里都是你》', at: '2026-12-05T12:08:13.651Z', note: '慢速钢琴 + 弦乐，偏治愈。' },
      ],
      file: 'C:/data/music/notes.jsonl', hasLegacy: true,
    },
    tags: {
      enabled: true, toggles: { emotion: true, instruments: true, genre: true, scene: true }, enabledCount: 4,
      librosa: true,
      clap: { enabled: false, packageReady: true, checkpointReady: false, ready: false, sizeLabel: '0 B' },
      files: 2, lastAt: '2026-12-05T12:05:55.050Z', dir: 'C:/data/music/tags', entries: [],
    },
    identify: {
      enabled: false, configured: false, source: '', invalid: false, keyRef: 'GENZAI_ACOUSTID_KEY',
      fpcalc: { ready: true, path: '<本机路径>', sizeLabel: '3.3 MB' },
      lastAt: '', cacheFile: 'C:/data/music/acoustid-cache.json', cacheBytes: 27,
    },
    deepListen: { installed: false, running: false, ready: false, enabled: true, port: 8767, idleMs: 600000, maxMemoryGiB: 7, note: '未安装；可选，装不上不影响 CLAP/BPM/调性' },
    gpu: {
      ok: true, used: 152, total: 8151, usedLabel: '152 MB', totalLabel: '8151 MB',
      lease: { enabled: true, available: true, holder: 'voice', kind: 'voice', untilMs: Date.now() + 180000, waiting: 0, waitTime: 0 },
      ollama: { running: true, loaded: [] }, lastOom: null,
    },
    usage: { calls: 1, deepListen: 0, lastAt: 0, lastTestAt: 0, acoustidCacheBytes: 27, acoustidCacheFile: 'C:/data/music/acoustid-cache.json' },
    models: [
      { id: 'clap-package', label: 'laion-clap', ready: true, sizeLabel: '0 B', path: 'venv/laion_clap' },
      { id: 'clap-ckpt', label: 'CLAP 权重', ready: false, optional: true, sizeLabel: '0 B', path: 'models/clap' },
      { id: 'fpcalc', label: 'fpcalc', ready: true, sizeLabel: '3.3 MB', path: '<本机路径>' },
    ],
    // P76-FIX：听音新栈状态真源（与 audio-center 的 hear 同形；只读状态，不代表模型会被启动）。
    hear: {
      ok: true, schemaVersion: 1, checkedAt: '2026-12-20T01:30:00.000Z',
      local: {
        schemaVersion: 1, kind: 'local-audio-stack', checkedAt: '2026-12-20T01:30:00.000Z',
        paths: { cli: true, ffmpeg: true, modelsRootPresent: true, venvPresent: true },
        deps: { ready: true, torch: true, transformers: true, onnxruntime: true, soundfile: true },
        mirli: { reachable: false, role: '工作台/语音合成与分离服务（只读探活；听音转写不依赖其 HTTP 模型目录）' },
        models: {
          asr: { id: 'fun-asr-nano-2512', label: 'Fun-ASR-Nano-2512（本地转写）', engine: 'audio.cpp CLI', runtime: 'audiocpp_cli + Vulkan', free: true, installed: true, state: 'ready', verified: true, verifiedAt: '2026-12-19', reason: '', capabilities: ['transcribe', 'auto'], file: 'fun-asr-nano-2512-q8.gguf', sizeMb: 1100 },
          vad: { id: 'firered-vad-f32', label: 'FireRedVAD（语音活动检测）', free: true, installed: true, state: 'ready', verified: true, reason: '', capabilities: ['vad'] },
          sep: { id: 'mel-band-roformer', label: 'Mel-Band RoFormer（人声/伴奏分离）', free: true, installed: true, state: 'ready', verified: true, verifiedAt: '2026-12-19', reason: '', capabilities: ['separate'] },
          diarize: { id: 'moss-transcribe-diarize', label: 'MOSS-Transcribe-Diarize（分人转写）', free: true, installed: false, state: 'unconfigured', verified: false, reason: '本轮真机冒烟未通过/未验证，不报可用', capabilities: ['diarize'] },
          music: { id: 'hearttranscriptor', label: 'HeartTranscriptor（音乐歌词/分段转写）', free: true, installed: false, state: 'unconfigured', verified: false, reason: '本轮真机冒烟未通过/未验证，不报可用', capabilities: ['music'] },
        },
        defaultModel: 'fun-asr-nano-2512',
        summary: { transcribe: 'ready', track: 'ready', separate: 'ready', diarize: 'unconfigured', music: 'unconfigured' },
        notes: ['本地优先、0 元；不访问外网、不上传媒体。'],
      },
      cloud: {
        providers: [
          { id: 'cloud.dashscope.audio', role: 'primary', vendor: 'DashScope', state: 'unconfigured', pricingKnown: false, secrets: [{ configured: false }], reasons: [{ code: 'PRICE_UNKNOWN', hint: '官方价格未核实：不填价、不估价、不调用' }] },
          { id: 'cloud.volcengine.audio', role: 'backup', vendor: '火山引擎', state: 'unconfigured', pricingKnown: false, secrets: [{ configured: false }], reasons: [{ code: 'PRICE_UNKNOWN', hint: '官方价格未核实：不填价、不估价、不调用' }] },
        ],
        pricingNote: '官方价格未核实：不填价、不估价、不调用；缺凭据时健康=unconfigured。',
        uploadPolicy: '只有主人显式选择云适配器、已核价、已启用并设额度时才上传选定的受控音频；不自动上传聊天媒体，不因本地失败自动转云。',
      },
      routing: { capability: 'understand_audio', default: { adapter: 'local.audiocpp.asr', model: 'fun-asr-nano-2512', origin: 'local', billable: false }, fallback: { cloudAutoOnFailure: false, cloudDefaultOff: true, localPrimary: true } },
      legacy: {
        videoCli: '旧听写命令行保留：provider=auto 先试本地新栈 Fun-ASR-Nano，失败回退旧 SenseVoice/Qwen 边车。',
        homeMusic: '旧深度听懂入口保留：status/deep/speak/stop 名称与返回形状不变；新栈可用时走音乐新栈，否则回退旧深度听懂。',
        legacySidecars: '旧听写边车（8765/8767）不启动、不改动；不可达时由旧入口给出原错误/回退。',
        dataReadOnly: '旧 data/video、data/music 标签/笔记/片库/缓存只读兼容，不删除不迁移。',
      },
    },
  })()
  if (u.includes('/local-text')) return okJson({
    ok: true,
    service: {
      installed: true, running: true, version: '0.40.12', exe: 'C:/x/ollama.exe', baseUrl: 'http://127.0.0.1:11434',
      modelsDir: '<本机路径>',
      models: [{ id: 'qwen2.5:7b-instruct', name: 'qwen2.5:7b-instruct', sizeLabel: '4.70 GB', params: '7.6B', quantization: 'Q4_K_M', family: 'qwen2', loaded: true, sizeVram: 4.7 * 1024 ** 3 }],
      loaded: [{ id: 'qwen2.5:7b-instruct', sizeLabel: '4.70 GB' }], error: '', hint: '',
    },
    provider: { ok: true, hasBlock: true, local: [{ id: 'qwen2.5:7b-instruct' }], needsRestart: false },
    config: {
      enabled: true, baseUrl: 'http://127.0.0.1:11434', ollamaExe: '', modelsDir: '', defaultModel: 'qwen2.5:7b-instruct',
      autoStartService: true, timeoutMs: 120000, lowTimeoutMs: 45000, queueWaitMs: 60000, fallbackToCloud: true,
      tasks: { memoryTitle: 'local', characterCard: 'local', cardExtract: 'local', personaSplit: 'local', petChat: '' },
      limits: { main: 0, work: 6, qq: 4, bili: 3 },
      roles: { main: true, work: true, qq: true, bili: true }, toolEnabled: true,
    },
    usage: { date: '2026-11-28', bySource: {}, total: { calls: 2, failures: 0, ms: 800 } },
    queue: { running: null, pending: 0 },
    stamps: { qq: 'a', unified: 'b' },
  })()
  if (u.includes('/config/defaults')) return okJson({ ok: true, qq: { sendDelayMs: 300 }, bili: { limits: {} }, unified: { memory: {} } })()
  if (u.includes('/config')) return okJson({
    ok: true,
    qq: { sendDelayMs: 300, social: {}, socialV2: { wake: {} }, allow: { groups: ['123'], private: ['456'] }, fishGuard: {}, dsh: {} },
    bili: { self: { mid: '1', name: '测试号' }, limits: {}, night: { windows: [] }, preferences: { like: [], dislike: [] } },
    unified: { admin: { qq: '456' }, memory: { qqToBili: {} }, persona: {}, platforms: { start: {} } },
    stamps: { qq: 'a', bili: 'b', unified: 'c' },
  })()
  if (u.includes('/watch-history')) return okJson({
    ok: true, file: 'C:/data/bili/watch-history.jsonl', total: 2,
    stats: { today: 2, last7d: 2, deep: 2, storyboard: 1, backfilled: 0, uniqueVideos: 2 },
    actions: { comments: 0, main: 0, gather: 0, reply: 0, ta: 0, share: 0, favorite: 0, dynamic: 0, watchedOnly: 2 },
    items: [
      { at: '2026-12-03T01:00:00.000Z', bvid: 'BV1xx411c7mD', title: '分镜样本', up: '测试UP', duration: 47, mode: 'storyboard', frames: true, sheet: 'C:/data/shots/video/s-board.jpg', cellCount: 7, imageBytes: 123456, hasLines: true, local: false, score: null, actions: [] },
      { at: '2026-12-03T00:30:00.000Z', bvid: '', title: '本地样本', up: '本地', duration: 30, mode: 'storyboard', frames: true, sheet: 'C:/data/shots/video/l-board.jpg', cellCount: 5, imageBytes: 80000, hasLines: true, local: true, score: null, actions: [] },
    ],
  })()
  if (u.includes('/processes')) return okJson({
    ok: true, checkedAt: '2026-11-28T12:00:00Z',
    rows: {
      qq: {
        id: 'qq', label: 'QQ 桥接', running: true, ok: true, port: 3100, pid: 42,
        stale: false, staleReason: '', snowluma: { connected: true, everConnected: true, accountOnline: true, state: 'ok', hint: '' },
        sessions: 1, queues: { depth: 0, pendingWake: 0, outbox: 0 }, busy: false, autoStart: true, error: '',
      },
      bili: { id: 'bili', label: 'B站 调度器', running: true, lastTickAt: null, reason: '', error: '', loggedIn: true, autoStart: false },
      voice: { id: 'voice', label: '本地语音', installed: true, running: false, packId: 'voice-local', name: '本地语音包', degraded: false, ports: { voxd: false, gsv: false }, error: '', autoStart: false },
      pet: { id: 'pet', label: '桌宠', installed: false, running: false, pid: null, electronOk: false, electronPath: '', appDir: '', statusKnown: true },
    },
    autoStart: { qq: true, bili: false, voice: false },
    counts: { running: 2, total: 4 },
  })()
  // P73-S7：微信页（要在通用 /overview 之前拦，/wechat/overview 也含 '/overview'）。
  if (u.includes('/wechat/overview')) return okJson(wechatFail
    ? { ok: false, code: 'WECHAT_BRIDGE_DOWN', error: 'QQ 桥接没在跑，微信状态和操作现在都到不了', hint: '先到「开关」页启动 QQ 桥接，起来后刷新本页重试' }
    : wechatOverviewFixture)()
  if (u.includes('/wechat/moments')) return okJson(wechatFail
    ? { ok: false, code: 'WECHAT_BRIDGE_DOWN', error: 'QQ 桥接没在跑，微信状态和操作现在都到不了', hint: '先到「开关」页启动 QQ 桥接，起来后刷新本页重试' }
    : wechatMomentsFixture)()
  if (u.includes('/wechat/helper')) return okJson({ ok: true, action: 'restart', started: true, helper: wechatOverviewFixture.helper })()
  if (u.includes('/overview')) return okJson({
    ok: true, version: 'test', privacyPolicyVersion: 3,
    bridge: { running: true, ok: true, port: 3100, pid: 42, snowluma: { connected: true, everConnected: true }, wakeGuard: { conversations: [] } },
    bili: { available: true, enabled: true, briefChars: 1200 },
    memory: { qqToBili: { enabled: true, chars: 100 } },
    memoryCard: { enabled: true, total: 42, percent: 12, level: 0 },
    scheduler: { running: true }, snowluma: { diagnosis: { hint: '' } }, platformStart: { qq: true, bili: true },
    updates: { pendingCount: 0, results: [], pending: [] }, launch: {}, alignment: { links: 0, candidates: 0 },
    mode: { effective: 'reserved2', allowGroups: 1, allowPrivate: 1 }, character: { id: 'c1', name: '小鲸鱼' },
    // P58-R13：角色卡页右侧「运行态」块的数据（已启用 N/3、前台、每角色今日花费）。
    // P64-R11-fix2：花费带 day——等于今天才写「今日」，旧日期写「上次 月-日」。
    subsystems: {
      ok: true,
      fleet: {
        maxConcurrent: 3, foregroundId: 'c1', enabledCount: 1, currentId: 'c1',
        characters: [
          { id: 'c1', name: '小鲸鱼', enabled: true, isForeground: true, heartbeatMs: 300000, lastTickAt: 0, lastError: '', cost: { cny: 0.12, tokens: 3456, day: todayKey }, running: true, sessionId: 's1', contextTokens: 0, turnActive: false },
          { id: 'c2', name: '大肥鱼', enabled: false, isForeground: false, heartbeatMs: 300000, lastTickAt: 0, lastError: '', cost: { cny: 0.5, tokens: 100, day: '2026-01-02' }, running: false, sessionId: '', contextTokens: 0, turnActive: false },
        ],
      },
      work: { queueByOwner: [{ characterId: 'c1', name: '小鲸鱼', running: 1, queued: 1 }] },
      paint: { queueByOwner: [{ characterId: 'c1', name: '小鲸鱼', running: 1, queued: 0 }] },
    },
    orchestrator: {
      enabled: true, ready: true, character: { id: 'c1', name: '小鲸鱼' },
      steps: [
        { id: 'read', order: 1, title: '读角色卡与记忆', detail: '先读角色卡与记忆索引' },
        { id: 'inner', order: 2, title: '读内心活动并更新', detail: '读内心并完成一次更新' },
        { id: 'act', order: 3, title: '按规划选技巧与平台', detail: '按重要度选技巧和平台' },
        { id: 'remember', order: 4, title: '更新记忆', detail: '值得记住才更新' },
      ],
      platforms: [
        { id: 'qq', label: 'QQ 二代仿真', mode: 'tools', modeLabel: '指针 + home_* 工具', setupTab: 'qq', running: true, active: true },
        { id: 'bili', label: 'B站生物钟', mode: 'inline', modeLabel: '内联紧凑上下文 + bili.mjs', setupTab: 'bili', running: true, active: true },
        { id: 'pet', label: '桌宠', mode: 'inline', modeLabel: '内联紧凑上下文', setupTab: 'pet', running: false, active: false },
      ],
    },
  })()
  // P12-R3：六类口径（主循环/QQ/B站/工作/其他/总额）+ 历史
  if (u.includes('/token-budget-history')) return okJson(tokenHistoryFixture)()
  if (u.includes('/token-budget')) return okJson(tokenBudgetFixture)()
  // P36-R4：Shell 首屏只发 /bootstrap；四块用与单独接口相同的夹具。
  if (u.includes('/bootstrap')) return okJson({
    ok: true, checkedAt: '2026-11-28T12:00:00Z', errors: [],
    overview: {
      ok: true, version: 'test', privacyPolicyVersion: 3,
      bridge: { running: true, ok: true, port: 3100, pid: 42, snowluma: { connected: true, everConnected: true }, wakeGuard: { conversations: [] } },
      bili: { available: true, enabled: true, briefChars: 1200 },
      memory: { qqToBili: { enabled: true, chars: 100 }, paths: {} },
      memoryV2: { short: 1, long: 2, critical: 3, categories: 4 },
      scheduler: { running: true }, snowluma: { diagnosis: { hint: '' } }, platformStart: { qq: true, bili: true },
      updates: { pendingCount: 0, results: [], pending: [] }, launch: {}, alignment: { links: 0, candidates: 0 },
      mode: { effective: 'reserved2', allowGroups: 1, allowPrivate: 1 }, character: { id: 'c1', name: '小鲸鱼' },
      orchestrator: { enabled: true, ready: true, character: { id: 'c1', name: '小鲸鱼' }, steps: [], platforms: [] },
      subsystems: {
        ok: true, switches: { main: false, qq: false, bili: false, work: false }, main: { running: false }, work: {}, bili: {},
        fleet: {
          maxConcurrent: 3, foregroundId: 'c1', enabledCount: 1, currentId: 'c1',
          characters: [
            { id: 'c1', name: '小鲸鱼', enabled: true, isForeground: true, heartbeatMs: 300000, lastTickAt: 0, lastError: '', cost: { cny: 0.12, tokens: 3456 }, running: true, sessionId: 's1', contextTokens: 0, turnActive: false },
            { id: 'c2', name: '大肥鱼', enabled: false, isForeground: false, heartbeatMs: 300000, lastTickAt: 0, lastError: '', cost: { cny: 0, tokens: 0 }, running: false, sessionId: '', contextTokens: 0, turnActive: false },
          ],
        },
        work: { queueByOwner: [{ characterId: 'c1', name: '小鲸鱼', running: 1, queued: 1 }] },
        paint: { queueByOwner: [{ characterId: 'c1', name: '小鲸鱼', running: 1, queued: 0 }] },
      },
      paths: {}, files: {},
    },
    config: {
      ok: true,
      qq: { sendDelayMs: 300, social: {}, socialV2: { wake: {} }, allow: { groups: ['123'], private: ['456'] }, fishGuard: {}, dsh: {} },
      bili: { self: { mid: '1', name: '测试号' }, limits: {}, night: { windows: [] }, preferences: { like: [], dislike: [] } },
      unified: { admin: { qq: '456' }, memory: { qqToBili: {} }, persona: {}, platforms: { start: {} } },
      stamps: { qq: 'a', bili: 'b', unified: 'c' },
    },
    budget: tokenBudgetFixture,
    processes: {
      ok: true, checkedAt: '2026-11-28T12:00:00Z',
      rows: {
        qq: { id: 'qq', label: 'QQ 桥接', running: true, ok: true, port: 3100, pid: 42, stale: false, staleReason: '', snowluma: { connected: true }, sessions: 1, queues: { depth: 0, pendingWake: 0, outbox: 0 }, busy: false, autoStart: true },
        bili: { id: 'bili', label: 'B站 调度器', running: true, loggedIn: true, autoStart: false },
        voice: { id: 'voice', label: '本地语音', installed: true, running: false, ports: {}, autoStart: false },
        pet: { id: 'pet', label: '桌宠', installed: false, running: false },
      },
      autoStart: { qq: true, bili: false, voice: false },
      counts: { running: 2, total: 4 },
    },
  })()
  if (u.includes('/characters')) return okJson({ ok: true, current: { id: 'c1', name: '小鲸鱼', epoch: 1 }, characters: [{ id: 'c1', name: '小鲸鱼', current: true, personaChars: 500, snapshots: 2 }], snapshots: [] })()
  // P72-S4：姿态与动作链卡夹具（S2 的 /pet/status.motion 与 GET /pet/motion 同源）。
  const petMotionFixture = {
    ok: true, reported: true, stale: false, hint: '', enabled: true, reason: '', packId: 'fixture', graphId: 'fixture-graph', graphRev: 'rev-7',
    form: 'flash', available: true, mode: 'pose', safetyPose: 'idle', poseId: 'idle', loopId: 'idle-loop', loopKind: 'cycle',
    edgeId: '', edgeFrom: '', edgeTo: '', routeId: '', routeStepIndex: -1, routeStepKind: '', goalPoseId: '', overlay: true,
    paused: false, auto: false, autoRequested: false, autoAllowed: true, blocked: '', capability: 'flash-full', capabilityReady: true,
    degraded: false, packDegraded: false, generation: 1, revision: 3, dead: false, runtimeReason: '', autoOverride: '',
    legacySceneYield: '', lastProAction: '', lastError: '', removed: {}, lastInterrupt: null, resumable: null,
    catalog: {
      graphId: 'fixture-graph', graphRev: 'rev-7', safetyPose: 'idle',
      poses: [
        { id: 'idle', label: '站好', role: 'core', direction: 'front', tags: [], defaultLoop: 'idle-loop', loops: [] },
        { id: 'wave', label: '挥手招呼', role: 'extension', direction: 'front', tags: [], defaultLoop: 'wave-loop', loops: [] },
      ],
      edges: [{ id: 'idle-to-wave', label: '站好 → 挥手', from: 'idle', to: 'wave', weight: 1, priority: 1, cooldownMs: 0, durationMs: 800, tags: [] }],
      routes: [{ id: 'wake-greet', label: '醒来 → 挥手', entryPose: 'idle', endPose: 'idle', repeat: 1, tags: [], steps: [{ kind: 'pose', pose: 'idle' }, { kind: 'edge', edge: 'idle-to-wave' }, { kind: 'pose', pose: 'wave' }] }],
      capabilities: { flash: { poses: ['idle', 'wave'], edges: ['idle-to-wave'], routes: ['wake-greet'] } },
      legacy: { chainAliases: {}, unsupportedChains: {} },
    },
    capabilities: {
      flash: { available: true, poses: ['idle', 'wave'], loops: ['idle-loop', 'wave-loop'], edges: ['idle-to-wave'], routes: ['wake-greet'] },
      pro: { available: true, poses: ['idle'], loops: ['idle-loop'], edges: [], routes: [] },
      whale: { available: false, poses: [], loops: [], edges: [], routes: [] },
    },
  }
  if (u.includes('/pet/motion')) return okJson(petMotionFixture)()
  // P66-R4：桌宠页（技能组）——状态四卡 + 启停 + Electron/位置。
  if (u.includes('/pet/settings')) return okJson({ ok: true, settings: { enabled: true, autoStart: true, scale: 0.9, opacity: 1, sandbox: false, eyes: { intervalMs: 300000, fullscreen: 'hide', showTitle: false, peek: true, keepShots: false, mask: { phone: true, id: true, bank: true, email: true, ip: true, key: true, address: true } } } })()
  // P66-S4：眼睛卡（前台摘要只给 app 名；试拍预览是打码后的图）。
  if (u.includes('/pet/desktop')) return okJson({
    ok: true,
    settings: { intervalMs: 300000, fullscreen: 'hide', showTitle: false, peek: true, keepShots: false, mask: { phone: true, id: true, bank: true, email: true, ip: true, key: true, address: true } },
    focus: false,
    locked: false,
    running: true,
    last: { at: new Date(1765000000000).toISOString(), changedAt: new Date(1765000000000).toISOString(), app: 'code.exe', pid: 4321, fullscreen: false },
    lastCheckedAt: 1765000000000,
    request: null,
    shot: { id: 'shot-test', at: new Date(1765000000000).toISOString(), width: 1280, height: 720, maskedCount: 2, categories: { phone: 1, email: 1 }, kept: false },
    vision: null,
    canVisionAt: 0,
  })()
  if (u.includes('/pet/status')) return okJson({
    ok: true,
    installed: true,
    running: true,
    pid: 4321,
    electronOk: true,
    electronPath: 'D:/data/runtime/electron-v45.0.0/electron.exe',
    electronVersion: '45.0.0',
    appDir: 'D:/plugin/pet-app',
    version: 'test',
    model: { id: 'placeholder', backend: 'placeholder' },
    position: { x: 100, y: 200 },
    autoStart: true,
    enabled: true,
    lastError: '',
    installing: null,
    focus: { enabled: false },
    llm: { ready: true, provider: 'deepseek', model: 'test' },
    role: { id: 'c1', name: '小鲸鱼' },
    motion: petMotionFixture,
  })()
  if (u.includes('/prompt-modules')) return okJson({
    ok: true,
    platform: 'qq',
    version: 'v1',
    // P55-R8：场景页只认后端返回的场景表。
    scenarios: SCENARIOS,
    scenarioGroups: SCENARIO_GROUPS,
    defaultScenario: 'qq:called',
    scenario: 'qq:called',
    scenarioLabel: '被叫醒',
    gate: { requiredReads: ['pointer-address'], requiredTools: [], enforceAt: 'close' },
    layout: ['qq-time', 'identity', 'safety', 'anti-ai', 'qq-wake-tail', 'qq-scene'],
    presetReference: '【系统预设】测试文本',
    effectivePreset: '【系统预设】测试文本（含覆盖）',
    presetOverrideBlock: '【预设覆盖】测试覆盖块',
    presetSections: [
      { id: 'sec-test', title: '必读指针', safety: false, overridden: false, status: 'same', order: 0, chars: 12, referenceChars: 12, body: '【必读指针】测试正文', referenceBody: '【必读指针】测试正文' },
      { id: 'sec-safe', title: '安全规则', safety: true, overridden: true, status: 'changed', order: 1, chars: 18, referenceChars: 20, body: '【安全规则】改过的安全正文', referenceBody: '【安全规则】出厂安全正文' },
    ],
    presetOrphans: [{ id: 'sec-old', title: '旧小节', body: '旧正文', chars: 3 }],
    presetChanged: 1,
    presetPresets: [{ id: 'qq-chat-v2', label: 'QQ', file: 'dsh/agent-presets/qq-chat-v2/agent.cordis.yml' }],
    variables: [
      { name: 'owner', label: '主人称呼', source: 'character-card', editable: true, note: '角色卡', value: '理安', usedBy: ['identity'] },
      { name: 'characterName', label: '角色名', source: 'character-card', editable: false, note: '角色卡', value: '小鲸鱼', usedBy: [] },
    ],
    unresolved: [{ id: 'anti-ai', title: '反 AI 味', vars: ['missingVar'] }],
    events: ['qq:reason:bootstrap', 'qq:reason:poke'],
    languageModes: {
      modes: [
        { id: 'min', name: '极简模式', summary: '能短则短', variants: {
          owner: { id: 'lang-min-owner', label: '主人', missing: false, body: '极简主人正文', chars: 6, examples: { total: 2 } },
          outsider: { id: 'lang-min-outsider', label: '外人', missing: false, body: '极简外人正文', chars: 6, examples: { total: 2 } },
        } },
        { id: 'sim', name: '仿真模式', summary: '像真人', variants: {
          owner: { id: 'lang-sim-owner', label: '主人', missing: false, body: '仿真主人正文', chars: 6, examples: { total: 2 } },
          outsider: { id: 'lang-sim-outsider', label: '外人', missing: false, body: '仿真外人正文', chars: 6, examples: { total: 2 } },
        } },
        { id: 'scene', name: '场景模式', summary: '括号 + 颜文字', variants: {
          owner: { id: 'lang-scene-owner', label: '主人', missing: false, body: '场景主人正文', chars: 6, examples: { total: 2 } },
          outsider: { id: 'lang-scene-outsider', label: '外人', missing: false, body: '场景外人正文', chars: 6, examples: { total: 2 } },
        } },
      ],
      defaults: { qq: 'sim', bili: 'sim' },
    },
    languageModeDefaults: { qq: 'sim', bili: 'sim' },
    languageModeMax: 4000,
    languageModeAudiences: [{ id: 'owner', label: '主人' }, { id: 'outsider', label: '外人' }],
    languageModePointer: '【语言模式】默认：仿真模式。对主人用 audience="owner"，对外人用 audience="outsider"；正文用 home_language_mode 读。',
    segments: [
      { id: 'qq-time', title: '现在时间', scope: 'qq', group: 'runtime', groupLabel: '运行时', kind: 'dynamic', type: 4, typeLabel: '短值', pointer: null, canRead: true, description: '本地时间', guide: '', inject: 'append', locked: false, safety: false, moduleIndex: false, templateable: false, enabled: true, order: 0, body: '', defaultBody: '', factoryBody: '', referenceBody: '', addendum: '', isDefault: true, chars: 0, defaultChars: 0, updatedAt: '', variants: ['wake', 'reminder'], events: null, canSplit: false, platformOverride: false, inherits: false, bodySource: 'factory', sharedBody: '', platformBody: '', trimTier: 0, custom: false },
      { id: 'identity', title: '身份锚点', scope: 'global', group: 'boundary', groupLabel: '身份与边界', kind: 'module', type: 1, typeLabel: '全文', pointer: null, canRead: true, description: '名字/主人/场景', guide: '先认人', inject: 'inline', locked: false, safety: true, moduleIndex: true, templateable: false, enabled: true, order: 1, body: '由运行时生成：角色名、主人、平台、场景。', defaultBody: '由运行时生成：角色名、主人、平台、场景。', factoryBody: '由运行时生成：角色名、主人、平台、场景。', referenceBody: '由运行时生成：角色名、主人、平台、场景。', isDefault: true, chars: 22, defaultChars: 22, updatedAt: '', variants: null, events: null, canSplit: true, platformOverride: true, inherits: false, bodySource: 'platform', sharedBody: '共享身份正文', platformBody: '由运行时生成：角色名、主人、平台、场景。', trimTier: 0, custom: false },
      { id: 'anti-ai', title: '反 AI 味', scope: 'qq', group: 'behavior', groupLabel: '行为规则', kind: 'module', type: 1, typeLabel: '全文', pointer: null, canRead: true, description: '语气', guide: '', inject: 'replace', locked: false, safety: false, moduleIndex: true, templateable: false, enabled: true, order: 3, body: '【反AI味】默认正文', defaultBody: '【反AI味】默认正文', factoryBody: '【反AI味】默认正文', referenceBody: '', addendum: '', isDefault: true, chars: 10, defaultChars: 10, updatedAt: '', variants: null, trimTier: 0, custom: false },
      { id: 'safety', title: '安全规则', scope: 'global', group: 'boundary', groupLabel: '身份与边界', kind: 'module', type: 1, typeLabel: '全文', pointer: null, canRead: true, description: '安全', guide: '越界先拒绝', inject: 'inline', locked: false, safety: true, moduleIndex: true, templateable: false, enabled: true, order: 2, body: '【安全规则】默认正文', defaultBody: '【安全规则】默认正文', factoryBody: '【安全规则】默认正文', referenceBody: '', addendum: '', isDefault: true, chars: 10, defaultChars: 10, updatedAt: '', variants: null, trimTier: 0, custom: false },
      { id: 'qq-wake-tail', title: '唤醒尾巴', scope: 'qq', group: 'runtime', groupLabel: '运行时', kind: 'dynamic', type: 3, typeLabel: '模板', pointer: null, canRead: true, description: '尾巴', guide: '', inject: 'append', locked: false, safety: false, moduleIndex: false, templateable: false, enabled: true, order: 4, body: '', defaultBody: '', factoryBody: '', referenceBody: '', addendum: '', isDefault: true, chars: 0, defaultChars: 0, updatedAt: '', variants: ['wake'], events: ['*'], canSplit: false, platformOverride: false, inherits: false, bodySource: 'factory', sharedBody: '', platformBody: '', trimTier: 0, custom: false },
      { id: 'qq-scene', title: 'QQ 场景', scope: 'qq', group: 'behavior', groupLabel: '行为规则', kind: 'module', type: 1, typeLabel: '全文', pointer: null, canRead: true, description: '场景', guide: '', inject: 'inline', locked: false, safety: false, moduleIndex: true, templateable: false, enabled: true, order: 5, body: '【QQ 场景】默认正文', defaultBody: '【QQ 场景】默认正文', factoryBody: '【QQ 场景】默认正文', referenceBody: '', addendum: '', isDefault: true, chars: 10, defaultChars: 10, updatedAt: '', variants: ['wake'], trimTier: 0, custom: false },
    ],
    modules: [],
  })()
  if (u.includes('/character-card')) return okJson({
    ok: true, character: { id: 'c1', name: '小鲸鱼' }, hasCardFile: true, maxChars: 6000,
    characters: [{ id: 'c1', name: '小鲸鱼', current: true }, { id: 'c2', name: '大肥鱼' }],
    card: { version: 1, name: '小鲸鱼', values: { ji: { identity: { realName: '小鲸鱼' } }, shen: { views: { worldView: '世界是流动的' } } }, legacy: { personaText: '旧版人格' } },
    stats: { filled: 2, total: 173, percent: 1, dimensions: { ji: { label: '际', filled: 1, total: 32 }, xing: { label: '形', filled: 0, total: 35 }, xi: { label: '喜', filled: 0, total: 31 }, shi: { label: '识', filled: 0, total: 20 }, ye: { label: '业', filled: 0, total: 11 }, shen: { label: '神', filled: 1, total: 44 } } },
    schema: { removedFields: [{ path: 'ji.identity.idNumber', label: '身份证号' }], dimensions: [
      { id: 'ji', label: '际', note: '身份与关系', groups: [{ id: 'identity', label: '身份', removed: [{ path: 'ji.identity.idNumber', label: '身份证号' }], fields: [
        { id: 'realName', label: '本名', path: 'ji.identity.realName', multiline: false, visibility: 'public', suggest: [] },
        { id: 'cf-1', label: '口头禅', path: 'ji.identity.cf-1', multiline: false, visibility: 'public', suggest: [], custom: true },
      ] }] },
      { id: 'xing', label: '形', note: '身体', groups: [] }, { id: 'xi', label: '喜', note: '偏好', groups: [] },
      { id: 'shi', label: '识', note: '能力', groups: [] }, { id: 'ye', label: '业', note: '工作', groups: [] },
      { id: 'shen', label: '神', note: '人格', groups: [{ id: 'views', label: '观念', fields: [{ id: 'worldView', label: '世界观', path: 'shen.views.worldView', multiline: true, visibility: 'public', suggest: [] }] }] },
    ] },
    previews: { 'qq-group': { text: '【角色卡】', chars: 6, omitted: [] } },
    paths: {},
  })()
  // P58-R4：7 天趋势（只进页面）。必须在 snapshot 分支之前判 action=history。
  if (u.includes('/inner-state') && /[?&]action=history/.test(u)) {
    return okJson({
      ok: true, days: 7,
      points: [
        { date: '2026-12-02', emotions: { happiness: 320, anger: 280, sadness: 300, fear: 260, 'emo-x': 500 }, feelings: { justice: 1, guilt: 0, shame: 0, patriotism: 0, empathy: 2, honesty: 1, love: 3, curiosity: 4 } },
        { date: '2026-12-03', emotions: { happiness: 400, anger: 260, sadness: 300, fear: 250, 'emo-x': 520 }, feelings: { justice: 1, guilt: 0, shame: 0, patriotism: 0, empathy: 2, honesty: 1, love: 4, curiosity: 5 } },
        { date: '2026-12-04', emotions: { happiness: 520, anger: 220, sadness: 280, fear: 240, 'emo-x': 560 }, feelings: { justice: 2, guilt: 0, shame: 0, patriotism: 0, empathy: 3, honesty: 1, love: 5, curiosity: 6 } },
        { date: '2026-12-05', emotions: { happiness: 610, anger: 200, sadness: 260, fear: 230, 'emo-x': 600 }, feelings: { justice: 2, guilt: 0, shame: 0, patriotism: 0, empathy: 3, honesty: 2, love: 6, curiosity: 6 } },
        { date: '2026-12-06', emotions: { happiness: 700, anger: 180, sadness: 240, fear: 220, 'emo-x': 640 }, feelings: { justice: 3, guilt: 0, shame: 0, patriotism: 0, empathy: 4, honesty: 2, love: 7, curiosity: 7 } },
        { date: '2026-12-07', emotions: { happiness: 760, anger: 160, sadness: 220, fear: 210, 'emo-x': 680 }, feelings: { justice: 3, guilt: 0, shame: 0, patriotism: 0, empathy: 4, honesty: 2, love: 8, curiosity: 8 } },
        { date: '2026-12-08', emotions: { happiness: 820, anger: 140, sadness: 200, fear: 200, 'emo-x': 700 }, feelings: { justice: 3, guilt: 0, shame: 0, patriotism: 0, empathy: 4, honesty: 2, love: 9, curiosity: 8 } },
      ],
      labels: {
        emotions: [{ id: 'happiness', label: '快乐' }, { id: 'anger', label: '愤怒' }, { id: 'sadness', label: '悲伤' }, { id: 'fear', label: '恐惧' }, { id: 'emo-x', label: '期待' }],
        feelings: [{ id: 'justice', label: '正义感' }, { id: 'guilt', label: '愧疚感' }, { id: 'shame', label: '羞耻心' }, { id: 'patriotism', label: '爱国心' }, { id: 'empathy', label: '同理心' }, { id: 'honesty', label: '诚实' }, { id: 'love', label: '热爱' }, { id: 'curiosity', label: '好奇' }],
      },
    })();
  }
  if (u.includes('/inner-state')) {
    const innerNow = new Date().toISOString();
    return okJson({
    ok: true,
    state: { plans: {
      short: [
        { id: 'p1', text: '找主人聊天', status: 'open', source: 'owner', importance: 10, importanceLocked: true },
        { id: 'p2', text: '昨天完成的事', status: 'done', source: 'owner', importance: 5, completedAt: new Date().toISOString() },
      ],
      medium: [], long: [],
    }, emotions: { base: { happiness: { value: 300, short: 0, long: 0 }, anger: { value: 300, short: 0, long: 0 }, sadness: { value: 300, short: 0, long: 0 }, fear: { value: 300, short: 0, long: 0 } }, custom: [{ id: 'emo-x', label: '期待', value: 0, short: 0, long: 0 }] }, feelings: { base: { justice: 0, guilt: 0, shame: 0, patriotism: 0, empathy: 0, honesty: 0, love: 0, curiosity: 0 }, custom: [] },
    thoughts: {
      pinned: [{ id: 'th-1', text: '还没想好怎么开口', createdAt: innerNow }],
      stream: [{ id: 'th-2', text: '今天刷到一条有意思的视频', createdAt: innerNow }],
      updatedAt: innerNow,
    } },
    stats: { plans: 2, openPlans: 1, completedPlans: 1, dominant: { label: '快乐', value: 300, band: '较低' }, feelings: 8, positive: 0, thoughts: { pinned: 1, stream: 1, total: 2 } },
    thoughtsStats: { pinned: 1, stream: 1, total: 2, chars: 24, tokens: 16, budget: 2000, overBudget: false },
    thoughtCaps: { pinSlots: 3, maxTokens: 2000 },
    schema: {
      emotions: [{ id: 'happiness', label: '快乐' }], feelings: [{ id: 'justice', label: '正义感' }],
      thoughts: { pinSlots: 3, maxTokens: 2000, itemChars: 300, maxItems: 500, note: '置顶放暂时没想好的' },
      moodScale: {
        levels: 7,
        labels: ['极低', '低', '较低', '一般', '较高', '高', '超级高'],
        emotion: { min: 0, max: 1000, bands: [{ label: '极低', min: 0, max: 142 }, { label: '低', min: 143, max: 285 }, { label: '较低', min: 286, max: 428 }, { label: '一般', min: 429, max: 571 }, { label: '较高', min: 572, max: 714 }, { label: '高', min: 715, max: 857 }, { label: '超级高', min: 858, max: 1000 }] },
        feeling: { min: -10, max: 10, bands: [{ label: '极低', min: -10, max: -8 }, { label: '低', min: -7, max: -5 }, { label: '较低', min: -4, max: -2 }, { label: '一般', min: -1, max: 1 }, { label: '较高', min: 2, max: 4 }, { label: '高', min: 5, max: 7 }, { label: '超级高', min: 8, max: 10 }] },
      },
      planCaps: { short: 100, medium: 80, long: 60 },
      completedWindows: { short: 21, medium: 90, long: 730 },
      planLayers: [{ id: 'short', label: '短期规划', note: '14 天内或跨度≤7天' }, { id: 'medium', label: '中期规划', note: '14 天后~3 个月' }, { id: 'long', label: '长期规划', note: '3 个月后或跨度>6个月' }],
    },
  })();
  }
  if (u.includes('/skills')) return okJson({ ok: true, entries: [{ id: 'lang-sim-owner', title: '语言模式 · 仿真（主人）', summary: '主人：像真人聊天', tags: ['语言模式', '仿真模式'], scope: 'global', source: 'owner', text: true, program: false, languageMode: true, useCount: 0 }, { id: 's1', title: '群聊接话', summary: '先看气氛', tags: [], scope: 'qq-group', source: 'owner', text: true, program: false, useCount: 0 }, { id: 'p1', title: '算加法', summary: '纯函数示例', tags: [], scope: 'global', source: 'owner', kind: 'program', text: false, program: true, permissions: 1, enabled: false, useCount: 0 }], stats: { total: 3, programs: 1, languageModes: 1 }, readers: [{ id: 'qq-group', label: 'QQ 群聊' }, { id: 'qq-private', label: 'QQ 私聊' }, { id: 'qq-owner', label: 'QQ·主人私聊' }, { id: 'bili', label: 'B站' }, { id: 'pet', label: '桌宠' }], channels: [{ id: 'main', label: '主循环' }, { id: 'qq', label: 'QQ' }, { id: 'bili', label: 'B站' }, { id: 'work', label: '工作' }, { id: 'pet', label: '桌宠' }], shelves: {}, tagPool: ['接话'], permissionLevels: [{ level: 0, label: '禁用' }, { level: 1, label: '纯计算（只处理传入 JSON）' }], proposals: [], indexPreview: '【技巧索引】' })()
  if (u.includes('/console-chat')) {
    if (init?.method === 'POST') {
      let body = {};
      try { body = JSON.parse(init.body || '{}'); } catch {}
      return okJson({
        ok: true,
        message: { id: 'cc-new', at: new Date().toISOString(), role: 'owner', text: body.text || '', thinking: '', thinkingMs: 0, asThought: false },
        delivery: { mode: 'wait' },
      })();
    }
    const nowIso = new Date().toISOString();
    return okJson({
      ok: true,
      character: { id: 'c1', name: '小鲸鱼' },
      messages: [
        { id: 'cc1', at: nowIso, role: 'owner', text: '你好', thinking: '', thinkingMs: 0, asThought: false },
        { id: 'cc2', at: nowIso, role: 'assistant', text: '在呢。', thinking: '先确认主人在控制台。', thinkingMs: 4200, asThought: true },
      ],
      count: 2, hasMore: false,
      state: { mainEnabled: true, running: true, starting: false, waiting: false, turnActive: false, sessionId: 's1', phase: 'running', lastError: '', contextTokens: 0 },
      limits: { default: 80, max: 200 },
    })();
  }
  // P58-R8/R9：记忆页三个数 / 索引体检 / 归档搜索 / 整理草稿（放在通用 memory-v2 分支之前）。
  if (u.includes('/memory-v2/inject-view')) {
    return okJson({
      ok: true, face: 'main', windowMode: 'wide', windowLimitChars: 1500, pointerChars: 96,
      recentChars: 608, recentRounds: 6,
      layers: {
        short: { bytes: 48297, bodyChars: 24000, bodyTokens: 12000, injectedChars: 704, injectedTokens: 352, readOnceChars: 2000, readOnceTokens: 1000 },
        long: { bytes: 267042, bodyChars: 100000, bodyTokens: 50000, injectedChars: 96, injectedTokens: 48, readOnceChars: 7000, readOnceTokens: 3500 },
        critical: { bytes: 9056, bodyChars: 3000, bodyTokens: 1500, injectedChars: 96, injectedTokens: 48, readOnceChars: 600, readOnceTokens: 300 },
        digitalLife: { bytes: 1024, count: 2 },
      },
      total: { bytes: 325419, bodyChars: 127000, bodyTokens: 63500, injectedChars: 704, injectedTokens: 352 },
      indexCheck: {
        ok: false,
        long: { disk: 69, index: 68, missing: ['l-1'], orphans: [] },
        critical: { disk: 4, index: 4, missing: [], orphans: [] },
        actions: ['重建长时索引：补 1 条缺条'],
      },
      note: 'token 是「字符 ÷ 2」的粗估',
    })();
  }
  if (u.includes('/memory-v2/index-check')) {
    return okJson({
      ok: true, at: '2026-12-08T00:00:00.000Z',
      long: { disk: 69, index: 69, missing: [], orphans: [] },
      critical: { disk: 4, index: 4, missing: [], orphans: [] },
      actions: ['索引一致，不用修'],
      after: { long: { index: 69 }, critical: { index: 4 } },
      backupDir: '_work/memory-index-backup/2026-12-08',
    })();
  }
  if (u.includes('/memory-v2/archive/restore')) {
    return okJson({ ok: true, layer: 'long', clarity: 8, alreadyRestored: false, backupFile: '_work/archive-restore-backup/x.json' })();
  }
  if (u.includes('/memory-v2/archive')) {
    const nowIso2 = new Date().toISOString();
    return okJson({
      ok: true, layer: '', q: '', limit: 200, from: '', to: '', total: 1,
      items: [{ id: 'a1', layer: 'long', title: '归档的那天', at: nowIso2, archivedAt: nowIso2, reason: 'owner' }],
    })();
  }
  if (u.includes('/memory-v2/consolidation')) {
    return okJson({
      ok: true,
      drafts: [{ id: '2099-01-01', status: 'pending', experiences: 2, corrections: 1 }],
      draft: {
        id: '2099-01-01', status: 'pending', reviewedBy: '', rejectedCount: null,
        experiences: [{ title: '看鲸鱼', review: '在B站看了《鲸鱼》' }, { title: '修台灯', review: '修好了台灯' }],
        corrections: [{ title: '她怕冷', summary: '以前觉得不怕冷', conclusion: '现在看是怕冷' }],
        questions: ['这周最在意什么？'],
      },
      reviewedByLabel: '主人（控制台）',
    })();
  }
  if (u.includes('/memory-v2')) {
    const memUrl = new URL(u, 'http://127.0.0.1');
    const memLayer = memUrl.searchParams.get('layer') || 'short';
    const memEntry = memUrl.searchParams.get('entry') || '';
    const nowIso = new Date().toISOString();
    const shortRecord = { id: 'm1', at: nowIso, key: 'private:1', kind: 'private', source: 'inbound', speaker: '主人', isOwner: true, isSelf: false, text: '测试短时' };
    const round = { id: 'm1', key: 'private:1', kind: 'private', scene: 'QQ 私聊', startedAt: nowIso, endedAt: nowIso, messages: [shortRecord, { id: 'm2', at: nowIso, key: 'private:1', kind: 'private', source: 'self', speaker: '她', isSelf: true, text: '在。' }, { id: 'm2b', at: nowIso, key: 'private:1', kind: 'private', source: 'inbound', speaker: '主人', isOwner: true, isSelf: false, text: '嗯。' }], participants: ['主人', '她'], messageCount: 3, charCount: 10, title: '测试轮次', titleSource: 'model' };
    // P52-R6：同一天同一场景的 1–2 条小轮次应并成「当日流水」；>2 条的上面那轮仍是一张卡。
    const flowRound = (id, text) => ({ id, key: 'private:1', kind: 'private', scene: 'QQ 私聊', startedAt: nowIso, endedAt: nowIso, messages: [{ id: `${id}m`, at: nowIso, key: 'private:1', kind: 'private', source: 'inbound', speaker: '主人', isOwner: true, isSelf: false, text }], participants: ['主人'], messageCount: 1, charCount: text.length, title: '', titleSource: '' });
    const flowA = flowRound('sf1', '流水一');
    const flowB = flowRound('sf2', '流水二');
    const categories = [{ id: 'highlights', label: '高光时刻' }];
    const stats = {
      short: 120, shortRounds: 24, long: 69, critical: 4, comments: 1,
      bytes: { short: 48297, long: 267042, critical: 9056, total: 324395 },
      inject: {
        short: { chars: 2225, tokens: 1113, budget: 1500 },
        long: { chars: 1218, tokens: 609, budget: 1200 },
        critical: { chars: 348, tokens: 174, budget: 600 },
        total: { chars: 3791, tokens: 1896 },
      },
    };
    const critical = { id: 'k1', category: 'highlights', categoryLabel: '高光时刻', title: '第一次一起做饭', summary: '第一次一起做饭', time: ['2026-10-02 20:00'], place: ['家里'], people: ['主人'], tags: [], source: 'model', createdAt: nowIso, commentCount: 1 };
    const detail = { entry: { ...critical, style: '信件', story: '那天我们一起切菜，最后饭很好吃。' }, comments: [{ id: 'c1', at: nowIso, author: '主人', authorType: 'owner', text: '这句要记住。' }] };
    if (memLayer === 'transient') return okJson({ ok: true, layer: 'transient', records: [shortRecord], stats, categories, note: '瞬时记忆仅做视觉回放' })();
    if (memLayer === 'long') return okJson({ ok: true, layer: 'long', records: [{ id: 'l1', at: nowIso, title: '一次关于记忆的讨论', place: ['家里'], people: ['主人'], tags: ['深夜'], review: '我们聊了很久。', thought: '被认真对待的感觉。', source: 'model' }], stats, categories })();
    if (memLayer === 'critical') return okJson(memEntry
      ? { ok: true, layer: 'critical', entry: detail.entry, comments: detail.comments, stats, categories }
      : { ok: true, layer: 'critical', records: [critical], stats, categories })();
    return okJson({ ok: true, layer: 'short', records: [shortRecord], rounds: [round, flowA, flowB], titles: { m1: { title: '测试轮次', by: 'model' } }, gapMinutes: 30, stats, categories })();
  }
  if (u.includes('/preset/sim-prompt')) return okJson({ ok: true, content: '【二代仿真模式】', chars: 9, bytes: 27, synced: true, warnings: [], status: { version: '1.0.0' } })()
  if (u.includes('/memory-card')) return okJson({ ok: true, enabled: true, status: { percent: 12, level: 0 } })()
  if (u.includes('/security')) return okJson({
    ok: true, privacyPolicyVersion: 3, platform: 'win32',
    rules: [{ id: 'a', title: '私信永不跨平台', detail: '只读群聊' }],
    checks: [{ id: 'x', ok: true, level: 'info', title: '配置里的密钥', detail: '已配置 1 个', hint: '' }],
    secrets: [{ id: 'qq', label: 'QQ 配置', configured: true, bytes: 100, permission: '仅本人（600）', path: '$DSH_HOME/surfcore/config.json' }],
    log: { scannedBytes: 100, hits: [] }, memory: { files: 1, bytes: 1 }, state: { exists: true, files: 1, bytes: 1, backups: 1 },
    extensions: [], paths: { stateDir: '$DSH_HOME/surfcore' }, maskPlaceholder: '********',
  })()
  if (u.includes('/gate-events')) return okJson({ ok: true, events: [{
    id: 'g1', gate: 'turn-guard', level: 'L3', event: 'TURN_STEPS_EXCEEDED', kind: 'fault',
    reason: { code: 'TURN_STEPS_EXCEEDED', message: '单轮工具步数超过 40' },
    recommendation: '到「QQ → 详细设置 → 群聊与安全 → 单轮保护」调整上限',
    evidence: { steps: 41, maxSteps: 40, path: 'QQ → 详细设置 → 群聊与安全 → 单轮保护', tab: 'qq' },
    ack: false,
  }] })()
  if (u.includes('/diagnostics')) return okJson({ ok: true, checks: [], logs: {}, backups: [] })()
  if (u.includes('/logs')) return okJson({ ok: true, plugin: '[10:00:00] 旧日志\n[10:01:00] 新日志', bridge: '[10:00:00] 桥接旧\n[10:01:00] 桥接新', paths: {} })()
  if (u.includes('/memory-card')) return okJson({ ok: true, enabled: true, status: { percent: 12, level: 0 } })()
  if (u.includes('/tools')) return okJson((() => {
    const mk = (shortName, extra = {}) => ({
      key: `mcp__genzai__${shortName}`, fullName: `mcp__genzai__${shortName}`, shortName, server: 'genzai', source: 'genzai-mcp', sourceLabel: '主服务 MCP',
      purpose: '测试用途一句话。', group: 'home', groupLabel: '角色之家', visible: true, hiddenReasons: [], needsRestart: true, legacyCompat: false, ...extra,
    })
    const mainTools = [
      mk('home_inner_state', { purpose: '读取当前内心活动。' }),
      mk('web_search', { group: 'web', groupLabel: '联网', purpose: '联网搜索。' }),
      mk('qq_read', { group: 'qq', groupLabel: 'QQ', visible: false, hiddenReasons: [{ code: 'profile-denied', label: '当前子系统/场景的权限名单不给' }] }),
    ]
    const minimal = (id, label, profile, firstTool) => ({
      id, label, profile, visibleCount: 1, totalCount: 1, sceneIds: [id],
      scenes: [{ id, systemId: id, systemLabel: label, label: `${label}场景`, hint: '测试提示。', profile, summary: { visibleCount: 1, hiddenCount: 0, totalCount: 1 }, tools: [firstTool] }],
    })
    const systems = [
      { id: 'main', label: '主循环', profile: 'main', visibleCount: 2, totalCount: 3, sceneIds: ['main'], scenes: [{ id: 'main', systemId: 'main', systemLabel: '主循环', label: '常规回合', hint: '主循环常规回合。', profile: 'main', summary: { visibleCount: 2, hiddenCount: 1, totalCount: 3 }, tools: mainTools }] },
      minimal('qq', 'QQ', 'qq', mk('qq_read', { group: 'qq', groupLabel: 'QQ' })),
      minimal('wechat', '微信', 'wechat', mk('wx_status', { group: 'wechat', groupLabel: '微信' })),
      minimal('bili', 'B站', 'bili', mk('bili_cli', { group: 'bili', groupLabel: 'B站' })),
      minimal('work', '工作', 'work', mk('home_command', { group: 'home', groupLabel: '角色之家' })),
      minimal('paint', '画画', 'paint', { key: 'mcp__paint__paint_image', fullName: 'mcp__paint__paint_image', shortName: 'paint_image', server: 'paint', source: 'paint-mcp', sourceLabel: '画画 MCP', purpose: '生成图片。', group: 'paint', groupLabel: '画画', visible: true, hiddenReasons: [], needsRestart: true, legacyCompat: false }),
    ]
    return {
      ok: true, schemaVersion: 2, toolGeneration: 16, toolProfile: 'balanced', total: 91, prefix: 'mcp__genzai__', paintPrefix: 'mcp__paint__',
      counts: { genzaiMcp: 87, paintMcp: 4, mcpRegistered: 91, hostCatalog: 54 },
      caveat: '按当前已保存配置预演；模型真正收到的 MCP 工具定义要等完全重启 DSH 后才更新。',
      systems,
      switches: {
        effectiveCount: 2, dropped: [],
        groups: [
          { title: 'QQ · 发送与收尾', items: [
            { path: 'socialV2.tools.sendMessage', kind: 'boolean', label: '统一发送', value: true, timing: 'restart', timingShort: '保存 + 重启 DSH', timingLabel: '需保存并完全重启 DSH 才更新模型看到的工具定义', affectsCount: 1, affectsProfiles: ['qq'], note: '', readOnly: false },
            { path: 'socialV2.toolProfile', kind: 'select', label: 'QQ 工具面档位', value: 'balanced', options: [{ value: 'full', label: 'full · 全量' }, { value: 'balanced', label: 'balanced · 平衡' }, { value: 'compact', label: 'compact · 最省' }], timing: 'restart', timingShort: '保存 + 重启 DSH', timingLabel: '需保存并完全重启 DSH', affectsCount: 9, affectsProfiles: ['qq'], note: '', readOnly: false },
            { path: 'socialV2.tools.sendGroup', kind: 'boolean', label: '发群消息', value: true, timing: 'call', timingShort: '仅调用期 403', timingLabel: '仅调用期生效：保存并生效后由桥接在调用时拒绝（403）', affectsCount: 0, affectsProfiles: [], note: '调用期由桥接判定（403）；不隐藏工具定义', readOnly: false },
          ] },
        ],
        readOnly: [{ label: '宿主内置工具目录', value: '只读 · 按当前预设与已知宿主目录推算', note: '由 DSH 预设/安装的全局包决定', readOnly: true }],
      },
      reasonLabels: { 'profile-denied': '当前子系统/场景的权限名单不给', 'flag-off': '配置开关关闭' },
    }
  })())()
  return okJson({ ok: true })()
}

// ── 加载 client.js（它自己会调 window.__ModuleLoader__.load）──────────────
const run = new Function(
  'window', 'document', 'navigator', 'localStorage', 'fetch', 'AbortSignal', 'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
  source,
)
run(
  windowStub, documentStub, { clipboard: { writeText: async () => {} }, userAgent: 'node' },
  windowStub.localStorage, fetchStub, { timeout: () => ({}) },
  { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, setInterval, clearInterval,
)
if (!windowStub.__factory) {
  console.error('✗ 没有捕获到 ModuleLoader factory')
  process.exit(1)
}
const moduleExports = windowStub.__factory((name) => {
  if (name === 'react') return React
  throw new Error(`未预期的 require(${name})`)
})
const pages = moduleExports.__pages ?? {}
ok(Object.keys(pages).length >= 10, `导出的页面太少：${Object.keys(pages).length}`)
// P54-R8：新增「音乐」页后导出数 26 → 27。
ok(Object.keys(pages).length >= 27, `P54-R8 后导出的页面应有 27 个：${Object.keys(pages).length}`)
ok(typeof pages.VideoTab === 'function', '缺少「视频」页组件 VideoTab（或未导出）')
ok(typeof pages.MusicTab === 'function', '缺少「音乐」页组件 MusicTab（或未导出）')

// ── 逐页渲染 ──────────────────────────────────────────────────────────────
const noop = () => {}
const common = {
  busy: '', setBusy: noop, toast: noop, reload: async () => {}, goTab: noop,
  overview: null, qq: null, bili: null, unified: null, budget: null, defaults: null,
  setQqPath: noop, setBiliPath: noop, setUnifiedPath: noop, setUnified: noop, setAdmin: noop, admin: {},
  dirty: false, onSave: noop, onAdminDiscardContext: noop, limits: null, onChange: noop,
  alertedToday: null, disabled: false, cfg: {}, set: noop, unifiedCfg: {}, withWatch: true,
}

// P12-R3 的额度页夹具：六类 + 历史（页面自己渲染，不依赖 Shell 的 fetch）。
const tokenBudgetFixture = {
  ok: true,
  day: '2026-11-21',
  updatedAt: 1763700000000,
  limits: {
    main: { cny: 2, tokens: null }, qq: { cny: 8, tokens: null }, wechat: { cny: null, tokens: null }, bili: { cny: null, tokens: 5_000_000 },
    work: { cny: 1, tokens: null }, other: { cny: null, tokens: null }, total: { cny: 20, tokens: null },
  },
  usage: {
    main: { cost: 0.1, tokens: 1000 }, qq: { cost: 1.2, tokens: 1200 }, bili: { cost: 0.3, tokens: 300 },
    work: { cost: 0, tokens: 0 }, other: { cost: 0, tokens: 0 }, total: { cost: 1.6, tokens: 2500 },
  },
  ratios: { main: { cny: 0.05 }, qq: { cny: 0.15 }, wechat: {}, bili: { tokens: 0.00006 }, work: {}, other: {}, total: { cny: 0.08 } },
  blocked: {},
  alertedToday: null,
  priceTable: { version: '2026-11-04' },
  // P62-R7：峰谷（有 provider 规则时页面才渲染 hero 那一行）
  peak: {
    provider: 'deepseek', peak: true, window: { start: '09:00', end: '12:00' },
    discount: 1, reason: 'peak-window', source: 'default', known: true, label: '高峰',
  },
}
const tokenHistoryFixture = {
  ok: true,
  retentionDays: 90,
  firstDay: '2026-11-19',
  today: '2026-11-21',
  days: [
    { day: '2026-11-19', main: { cost: 0.2, tokens: 2000 }, qq: { cost: 1.2, tokens: 1200 }, bili: { cost: 0.3, tokens: 300 }, work: { cost: 0.1, tokens: 100 }, other: { cost: 0, tokens: 0 }, total: { cost: 1.8, tokens: 3600 } },
    { day: '2026-11-20', main: { cost: 0.3, tokens: 3000 }, qq: { cost: 0.9, tokens: 900 }, bili: { cost: 0.1, tokens: 100 }, work: { cost: 0, tokens: 0 }, other: { cost: 0.05, tokens: 50 }, total: { cost: 1.35, tokens: 4050 } },
    { day: '2026-11-21', main: { cost: 0.1, tokens: 1000 }, qq: { cost: 0.2, tokens: 200 }, bili: { cost: 0, tokens: 0 }, work: { cost: 0, tokens: 0 }, other: { cost: 0, tokens: 0 }, total: { cost: 0.3, tokens: 1200 } },
  ],
}
// P63-R8：同一份历史附带周报（后端 /token-budget-history 的 reports）。夹具直接调用纯逻辑生成，
// 保证页面读到的是真实形状；固定 now，不依赖机器时钟。
const tokenReportNow = new Date(2026, 10, 21, 12).getTime()
tokenHistoryFixture.reports = {
  week: buildTokenReport({ days: tokenHistoryFixture.days, range: 'week', now: tokenReportNow }),
  month: buildTokenReport({ days: tokenHistoryFixture.days, range: 'month', now: tokenReportNow }),
}
const tokenKeysFixture = {
  ok: true,
  supported: true,
  accountNote: '同一个 DeepSeek 账号下的多把 key 共用同一个余额。',
  systems: {
    main: { configured: true, mode: 'default', lastTest: { ok: true, total: '12.34', at: 1763700000000 } },
    qq: { configured: true, mode: 'route', lastTest: null },
    bili: { configured: false, mode: 'default', lastTest: null },
    work: { configured: false, mode: 'default', lastTest: null },
  },
  routes: { applied: true, needsRestart: false, file: 'C:/Users/test/.dsh/profiles/desktop/cordis.patch.yml' },
}
const tokenTabProps = {
  budget: tokenBudgetFixture,
  limits: tokenBudgetFixture.limits,
  history: tokenHistoryFixture,
  historyDays: 30,
  // P63-R8：周报独立 90 天窗口（与历史卡 7/30/90 互不影响）。
  reportHistory: tokenHistoryFixture,
  onSaveScope: noop,
  onHistoryDays: noop,
  savingScope: '',
  historyLoading: false,
  keys: tokenKeysFixture,
  keyBusy: '',
  onKeyAction: noop,
  onApplyRoutes: noop,
  routesBusy: false,
}

// Shell 需要真实数据：让它自己 fetch（effect → setState → 重渲染）。
const shellHtml = await renderWithEffects(React.createElement(pages.Shell))
ok(shellHtml.length > 2000, `Shell 渲染内容过短：${shellHtml.length}`)
ok(shellHtml.includes('开关'), 'Shell 缺少左侧导航「开关」')
ok(shellHtml.includes('安全与隐私'), 'Shell 缺少左侧导航「安全与隐私」')
for (const group of ['总控制台', '角色之家', '平台', '技能', '系统']) {
  ok(shellHtml.includes(group), `Shell 缺少导航分组「${group}」`)
}
ok(shellHtml.includes('B站') && !source.includes('["bili", "bilibili", "▶"]'), 'Shell 左侧导航按词表显示「B站」（内部 id 仍 bili）')
// P76-S8：技能组显示名按拍板更新为 文字/观影/听音/画画/发声/桌宠/工作；内部 id 与顺序不变，旧「扩展」页退场。
ok(shellHtml.includes('观影') && shellHtml.includes('听音') && shellHtml.includes('发声'), 'Shell 缺少左侧导航「观影/听音/发声」')
ok(!/\["extensions", "扩展"/.test(source) && !source.includes('h(ExtensionsTab') && !source.includes('extensions: { title: "扩展"'), 'Shell 仍残留旧「扩展」导航/页面/渲染分支')
// P61-R9：NAV 三元组不再是手写字面量，而是从生成的 CAPABILITY_CATALOG 派生；
// 断言改成「目录里有 video 的 id+图标 + 05c 的派生代码在」。
ok(source.includes('"id": "video"') && source.includes('"icon": "▣"')
  && source.includes('CAPABILITY_NAV = Object.freeze(CAPABILITY_CATALOG.map'), '导航「技能」组缺少视频项/图标（应由能力目录派生）')
ok(source.includes('if (tab === "video") return h(VideoTab, { busy, toast: notify, reload, goTab: navigate });'), '视频页渲染分支缺失')
ok(source.includes('if (tab === "music") return h(MusicTab, { busy, toast: notify, goTab: navigate });'), '音乐页渲染分支缺失')
ok(!shellHtml.includes('全部参数'), 'Shell 不应再有「全部参数」分组')
ok(shellHtml.includes('dsh-genzai-sim-agi'), 'Shell 缺少插件名')
// P48-R2：顶栏胶囊 = 各子系统 + 开/关 + 今日用量；旧的四胶囊（QQ 在线 / SnowLuma / B站 在跑 / 今日花费）移除。
// P73-S7：五 → 六（加「微信」，顺序跟 catalog：主循环/QQ/微信/B站/工作/画画）。
for (const pillName of ['主循环', 'QQ', '微信', 'B站', '工作', '画画']) {
  ok(shellHtml.includes(pillName), `Shell 顶栏缺少胶囊「${pillName}」`)
}
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
for (const [pillName, amount] of [['主循环', '¥0.10'], ['QQ', '¥1.20'], ['微信', '—'], ['B站', '¥0.30'], ['工作', '¥0.00'], ['画画', '—']]) {
  // P80-FIX：关闭态不再渲染「关」字，胶囊只留名称 + 今日用量；开态才多一个「开」chip。
  const pillRe = new RegExp(`<span>${reEsc(pillName)}</span>(?:<span>开</span>)?<span>${reEsc(amount)}</span>`)
  ok(pillRe.test(shellHtml), `顶栏胶囊「${pillName}」缺少今日用量 ${amount}`)
}
ok(source.includes('pill.stateText === "开" ? " on" : ""'), '顶栏胶囊缺少开/关 chip 的选中样式切换')
ok(source.includes('SUBSYS_PILLS') && source.includes('budget?.usage?.[item.id]'), '顶栏胶囊没有读六子系统/今日用量')
ok(source.includes('qbw-pill-state') && source.includes('qbw-pill-usage'), '顶栏胶囊缺少开/关 chip 或今日用量')
ok(source.includes('qbw-pill-usage') && source.includes('pill.hasUsage ? "" : " muted"'), '顶栏胶囊缺少未采集用量的「—」样式')
ok(!source.includes('QQ 在线') && !source.includes('B站 在跑'), '顶栏旧四胶囊文案仍在')
ok(source.includes('className: "qbw-page"'), '产物缺少切页容器 qbw-page（切页动画/宽度稳定依赖它）')
ok(source.includes('bodyRef.current.scrollTop = 0'), '产物缺少切页滚动归零（新页面会停在上一页的半截）')
// P66-R4：桌宠回到「技能」组独立页（旧的技巧库第三方卡已在 R1 退役）。
ok(/\[\s*"pet"\s*,\s*"桌宠"/.test(source), '左侧技能组有「桌宠」')
ok(source.includes('function PetTab') && source.includes('tab === "pet"'), '独立桌宠页存在且已接进 renderTab')
ok(!source.includes('function PetModuleSection') && !source.includes('第三方模块 · 桌宠'), '技巧库第三方桌宠卡应已退役')

const expectations = {
  // P80-S9：第七个子系统「游戏」——总控七格 + 顶栏七胶囊 + 额度八桶。
  OverviewTab: ['总控 · 七个子系统', '主循环', '微信', '画画', '工作', '游戏', '角色之家上下文', '启动所选', '停止所选', '勾选后点启动/停止', '进程启动', '进程层 · 不是角色开关', '随 DSH 启动', '本地语音', '桌宠', '运行参数', '待执行', '待派单', '参数 →', '状态 · 参数 · 上下文', '此刻'],
  // P59-R19：六维改成 6 个折叠组、默认全收起；字段面板的文案用 initialDim 单独渲染验证。
  CharactersTab: ['运行身份', '切换运行身份（会重启 QQ/B站）', '新建角色', '际', '形', '喜', '识', '业', '神', '最终提示词预览', '提示词注入', '存档与回档', '没有改动', '撤销', '从记忆生成', '重命名', '设为模板', '套用内置模板', '立即存档', '运行态'],
  // P77-S4：安全页 = 一条安全结论 + 2×2 四张固定高度卡片（检查与风险 / 留下的记录 / 我的数据 / 高级工具）。
  SecurityTab: ['安全结论', '待处理', '检查与风险', '留下的记录', '我的数据', '高级工具', '立即加固', '重建基线', '重新检测外网', '跨会话记忆审批'],
  SettingsPointer: ['GENZAI 控制台在左侧栏', '左侧栏的 GENZAI 图标', '这里不再渲染控制台'],
  AboutTab: ['版本与更新', '项目与许可', '当前版本', '安装与更新指南', '致谢与需自备', '许可证与第三方边界', '外观配色', '浅色', '深色', '跟随系统', '高级参数（参数中心）', '更新记录', '项目信息与随包文档', 'Apache-2.0', '开发工作区，不自动更新'],
  ParameterCenter: ['全部来源', '只看和默认不同'],
  // P76-S3：文字页改读 DSH 真源（不再展示旧 Ollama 服务/同步主路径）。
  // P76-S8：文字页常显不再列旧 Ollama 配置（旧数据只读兼容留在后端）。
    TextTab: ['DSH 统一文字配置', 'DSH 模型服务', '文字分配', '本地 Qwen4 启动管理'],
  VideoTab: ['看懂视频', '问答', '片库', '高光', '看懂视频要用的本地模型', '能力与开关', '服务与接入', 'Qwen3-ASR', 'SenseVoice', 'Demucs', '谁能调用', '启动本地转写服务', '停止本地转写服务', '重新体检', '测说话识别', '听音设置入口'],
  // P54-R8 → P76-FIX：听音页重做（首屏状态条 + 真实听音栈 6 卡 + 默认展开的真设置 + 自检 + 曲库/最近听懂/标签明细 + 旧兼容）。
  MusicTab: ['听音 · 现在能听懂什么', '听懂说话', '音乐歌词', '人声分离', '音轨抽取', '分说话人', '云端备选', '听音设置', '听写默认语言', '音乐标签', 'CLAP 语义标签', '听歌识曲', '深度听懂', '模型自检', '测标签', '测 CLAP', '测识曲', '保存设置', '重新读取', '曲库', '最近听懂', '标签明细', '服务与接入 · 旧兼容', '谁能调用', 'fpcalc', '翻唱《哪里都是你》', 'AI 歌 · 第一版', '释放租约', 'Fun-ASR-Nano-2512', '本地工作台 Mirli', '未核价 · 不调用', '已就绪', '未配置/未验证'],
  ToolsTab: ['先选系统，再看场景', '按当前已保存配置预演', '主循环', 'QQ', '微信', 'B站', '工作', '画画', '将拿到', '同时看被隐藏及原因', '工具开关（只列真正影响工具面的）', '口径与隐藏原因码', 'home_inner_state', 'mcp__genzai__home_inner_state', '注册期 · 需重启 DSH', '统一发送', '宿主内置工具目录'],
  PaintTab: ['本机画画服务', '本机画画引擎', '队列', '今日产出', '可用工作流', '当前任务与排队', '参考图库', '作品墙', '存储占用', '画画设置'],
  QQTab: ['管理员', '白名单', '黑名单', 'QQ 的提示词段', '详细设置', 'QQ 连接状态', 'SnowLuma 安装', '自动启动权限'],
  // P73-S7：第六个子系统「微信」页（默认折叠卡的内容也在 DOM 里，首屏文案必须齐全）。
  WechatTab: ['微信子系统', '小助手', '账号', '桥接与收发', '个人微信自动化不是官方能力', '风险由主人自担', '三名单', '群聊', '发送', '模型与强度', '朋友圈', '语音', '表情包', '提示词模块', '小助手与诊断', '快照预览'],
  BiliTab: ['管理员', '白名单', '黑名单', 'B站登录', 'B站 状态', '登录核查', '详细设置', '观看历史', 'B站 的提示词段'],
  MemoryTab: ['瞬时', '短时', '长时', '关键', '显示设置', '测试轮次', '120 条事件', '合计占用'],
  SkillsTab: ['技巧库', '文本', '程序', '程序 · 草稿', '语言模式', '详细设置', '全部技巧', '从没用过', '用得少（≤2 次）', '按次数', '用 0 次'],
  // P76-FIX：能力与额度卡迁到本页正文最末（唯一挂载点）。
  TokenTab: ['主循环', 'QQ', '微信', 'B站', '工作', '画画', '后台其他', '今日总额', '总额度', '历史', '保存这张卡', '保存总额', '周报', '本周', '本月', '合计花费', '日均', '最贵的一天', '按子系统', '能力与额度'],
  // P64-R5：页内重复的「内心活动」分类标题已删（只留顶栏）；P75-R12：悬空双色图例删除，规则并入顶栏标题问号。
  InnerActivityTab: ['重要度 0–10。', '规划', '情绪', '情感', '心念', '重要度', '已完成', '历史', '已放下', '详细设置', '设闹钟'],
  // P76-FIX S3：「发声」页只保留新架构（voiceCenter 状态条 + 4 状态卡 + 云端来源卡/火山备选配置 + 本地说明 + 额度入口）。
  VoiceTab: ['发声 · 现在能做什么', '本地说话', '唱歌', '生成歌曲', '云端备选', '云端发声', 'MiniMax 语音', '火山引擎语音', '火山引擎备选配置', 'AppID', 'AccessKey', '音色 ID', '资源 ID', '保存配置', '检查填写（不发送请求）', '去用量与额度设置', '付费云端默认关闭', '说话、配音、唱歌、生成歌曲和输出音频', '本地说话与歌曲'],
  PetTab: ['运行状态', 'Electron 运行时', '当前形象', '窗口位置', '启动', '停止', '重启', '重置位置', '启动与窗口', '形象与动作', '眼睛与桌面', '说话与功能键',
    '姿态与动作链', '图修订', '试播路线', '醒来 → 挥手', '试播姿势', '自动活动', '陪伴与说话', '眼睛与电脑权限', '维护与诊断', '相位预览（旧版调试）'],
  DiagnosticsTab: ['体检', '日志', 'LIVE', '已跟随最新', '需要你处理', '备份', '最近唤醒', '队列 / 延迟', '路径'],
}

const rendered = {}
for (const [name, needles] of Object.entries(expectations)) {
  const Comp = pages[name]
  if (typeof Comp !== 'function') { ok(false, `缺少页面组件 ${name}`); continue }
  hookStore.clear()
  let html = ''
  try {
    html = await renderWithEffects(React.createElement(Comp, {
      ...common,
      overview: undefined,
      ...(name === 'TokenTab' ? tokenTabProps : {}),
      ...(name === 'ToolsTab' ? { cfg: { socialV2: { tools: { sendMessage: true, memory: false, characterCard: true, sendSticker: false } } } } : {}),
      // P48-R4：默认层改成瞬时，通用渲染要看短时轮次卡，显式传 short。
      ...(name === 'MemoryTab' ? { initialLayer: 'short' } : {}),
      // P54-R7：视频页默认是「片库」；通用渲染看原模型/开关/服务，显式打开「设置」。
      ...(name === 'VideoTab' ? { initialTab: 'settings' } : {}),
    }))
  } catch (error) {
    ok(false, `${name} 渲染抛错：${String(error.message).slice(0, 120)}`)
    continue
  }
  rendered[name] = html
  if (html.length < 10) { ok(false, `${name} 渲染结果为空（可能首屏就是 loading）`); continue }
  const missing = needles.filter((n) => !html.includes(n))
  const excerpt = html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160)
  ok(missing.length === 0, `${name} 缺少关键文案：${missing.join('、')}（html ${html.length} 字节；正文开头：${excerpt}）`)
}

// ── P76-FIX S3：发声页只留新架构 -- 无旧兼容面板/旧表单/旧兜底文案（渲染 + 源码）────────────
{
  const voiceHtml = rendered.VoiceTab || ''
  const voiceSrc = fs.readFileSync('plugins/dsh-genzai-sim-agi/src-ui/11-persona-memory.js', 'utf8')
  ok(voiceSrc.includes('function VoiceVolcConfigForm('), '发声页有新架构火山备选配置组件 VoiceVolcConfigForm')
  for (const legacy of ['voice-legacy-compat', 'data-voice-legacy', 'LegacyVoicePanel', 'CloudForm', 'CloudStats']) {
    ok(!voiceSrc.includes(legacy), `发声页源码不再含旧组件/标记 ${legacy}`)
    ok(!voiceHtml.includes(legacy), `发声页渲染不含旧标记 ${legacy}`)
  }
  for (const gone of ['兼容：旧语音包', '旧云端连接', '兼容区', '兼容期', 'paint_music', '旧画画音乐', '语音自检', '测试连接', '触发规则', '运行状态与参数', '本地模型']) {
    ok(!voiceHtml.includes(gone), `发声页渲染不再出现旧展示/兜底文案「${gone}」`)
  }
  for (const gone of ['旧语音包', '旧云端', '兼容区', '兼容期', 'paint_music', 'home_music', '/voice/packs', '/voice/cloud/', '/voice/tts-check', '/voice/rules']) {
    ok(!voiceSrc.includes(gone), `发声页源码不再含旧兼容/旧接口引用「${gone}」`)
  }
  ok(!/fontSize\s*:/.test(voiceSrc), '发声页源码不再用内联字号（全部走样式类与 token）')
  ok(voiceSrc.includes('voice-rules') === false && voiceSrc.includes('qbw-qq-mini') === false, '发声页不再使用旧 qbw-qq-mini 表单样式或旧触发规则 UI')
  ok(voiceHtml.includes('火山引擎备选配置') && voiceHtml.includes('保存配置') && voiceHtml.includes('检查填写（不发送请求）') && voiceHtml.includes('清除 AccessKey') === false, '发声页含火山备选新配置表单（不再有测试连接；未配置时无清除按钮）')
  ok((voiceHtml.match(/去用量与额度设置/g) || []).length === 2 && voiceHtml.includes('付费云端默认关闭'), '发声页有去「用量与额度」页底部设置额度的入口（主用适配器行 + 页尾入口条）')
  ok(!voiceHtml.includes('保存能力与额度') && !voiceHtml.includes('单任务上限'), '发声页不挂第二张能力与额度卡')
}

// ── P76-FIX：能力与额度卡只在「用量与额度」页 -- 7 个技能页渲染结果都不含它 ──────────────
{
  const skillTabs = ['text', 'video', 'music', 'paint', 'voice', 'pet', 'work']
  const skillComps = { text: 'TextTab', video: 'VideoTab', music: 'MusicTab', paint: 'PaintTab', voice: 'VoiceTab', pet: 'PetTab', work: 'WorkTab' }
  if (!rendered.WorkTab) {
    hookStore.clear()
    try { rendered.WorkTab = await renderWithEffects(React.createElement(pages.WorkTab, { ...common, overview: undefined, toasted: noop })) } catch { rendered.WorkTab = '' }
  }
  for (const id of skillTabs) {
    const html = rendered[skillComps[id]] || ''
    // 注：个别技能页的说明句里会提到「能力与额度」这个去处（如发声/画画提示去哪里设付费），所以这里钉的是卡本身的正文标记。
    ok(html.length > 0 && !html.includes('保存能力与额度') && !html.includes('单任务上限'), `${id} 技能页不再出现「能力与额度」卡（保存按钮/额度身体都没有）`)
    ok(!html.includes('刷新额度和用量') && !html.includes('付费适配器（默认关闭）') && !html.includes('最近账本（脱敏）'), `${id} 技能页没有额度卡的身体内容`)
  }
  const tokensHtml = rendered.TokenTab || ''
  ok(tokensHtml.includes('能力与额度') && tokensHtml.includes('保存能力与额度') && tokensHtml.includes('单任务上限'), '用量与额度页包含唯一一张「能力与额度」卡（标题 + 保存按钮 + body）')
  const budgetAt = tokensHtml.indexOf('能力与额度')
  ok(budgetAt > tokensHtml.lastIndexOf('保存这张卡') && budgetAt > tokensHtml.lastIndexOf('历史'), '能力与额度卡位于用量与额度页现有内容（七卡/历史）之后')
  ok((tokensHtml.match(/保存能力与额度/g) || []).length === 1, '用量与额度页只有一份额度身体（保存按钮只出现一次）')
  for (const id of skillTabs) ok((rendered[skillComps[id]] || '').includes('保存能力与额度') === false, `${id} 技能页没有额度身体`)
}

// ── P73-S7：微信页（第六个子系统）关键态 ────────────────────────────────────
{
  ok(typeof pages.WechatTab === 'function', '缺少「微信」页组件 WechatTab（或未导出）')
  ok(source.includes('if (tab === "wechat") return h(WechatTab, {') && source.includes('["wechat", "微信", "✉"]') && source.includes('wechat: { title: "微信"'), '微信页未接进导航 / PAGES / renderTab')
  ok(source.includes('{ id: "wechat", name: "微信", go: "wechat", page: "微信" }'), '顶栏六胶囊缺少微信（或顺序不对）')
  const onCfg = {
    subsystems: { wechat: { enabled: true } },
    wechat: { admin: ['wxid_owner_fixture'], allow: { private: ['wxid_friend_fixture'], groups: ['10001@chatroom'] }, deny: { users: [] } },
  }
  hookStore.clear()
  const onHtml = await renderWithEffects(React.createElement(pages.WechatTab, { ...common, cfg: onCfg }))
  for (const text of [
    '微信子系统', '开着：白名单里的私聊和群按规则收发', '运行中', '小鲸鱼的小号', '绑定角色：小鲸鱼', '账号守卫已通过',
    '最近发送通道：UIA 界面自动化 · 碰了前台', '最近 5 次发送里有 3 次碰了前台',
    '个人微信自动化不是官方能力', '风险由主人自担', '只支持 4.2.0.53',
    '管理员（主人）', '白名单 · 私聊好友', '白名单 · 群', '黑名单 · 用户', '黑名单优先',
    '群里只回被点名', '自由插话', 'ta 的群昵称', '别名', '分条发送', '最多几条气泡',
    '后台优先', '真实适配层目前只能走 UIA，发送会碰前台', '模型与强度', '发布朋友圈总闸', '自动发朋友圈',
    '快照预览', '测试好友', '今天去爬山了，山顶风很大。', '风景不错', '立即读取', '今日已用',
    '语音转文字（ASR）', '语音回复（TTS）', 'ASR 密钥引用名', '语义选图', '自动收藏收到的表情',
    '去改微信提示词', '启动小助手', '重启小助手', '停止小助手', '日志已写入数据目录（data/ 下）；具体文件路径看右侧问号。',
  ]) ok(onHtml.includes(text), `WechatTab 开态缺少文案：${text}`)
  // P79-S3：完整日志路径收进问号，常显区不再出现原始文件名。
  ok(!onHtml.includes('wechat/logs/helper.log') && !onHtml.includes('wechat/audit.jsonl'), 'WechatTab 常显区不应出现日志原始路径')
  ok(!/authorId/.test(onHtml), 'WechatTab 不应出现 authorId 字段')
  ok(!onHtml.includes('WECHAT_BRIDGE_DOWN'), 'WechatTab 正常态不应出现桥接错误码')
  // 手动发布默认关：两个发布开关都没开时，不出发布按钮（无假按钮）
  ok(!onHtml.includes('发布朋友圈</button>') && onHtml.includes('手动发布默认关'), 'WechatTab 默认关时不应出现发布按钮，且要说明怎么开')

  // 关态（草稿开关关着）：清楚说明不会收发、不唤醒、小助手不会自动启动
  hookStore.clear()
  const offHtml = await renderWithEffects(React.createElement(pages.WechatTab, { ...common, cfg: { subsystems: { wechat: { enabled: false } }, wechat: {} } }))
  ok(offHtml.includes('关着：不收不发、不唤醒，小助手也不会自动启动'), 'WechatTab 关态缺少关闭说明')
  ok(!offHtml.includes('开着：白名单里的私聊和群按规则收发'), 'WechatTab 关态不应显示开态说明')

  // 桥接不可达：错误条带 code + hint + 重试，配置区仍渲染，状态卡显示读不到
  wechatFail = true
  try {
    hookStore.clear()
    const downHtml = await renderWithEffects(React.createElement(pages.WechatTab, { ...common, cfg: onCfg }))
    ok(downHtml.includes('WECHAT_BRIDGE_DOWN'), 'WechatTab 桥接不可达缺少 WECHAT_BRIDGE_DOWN')
    ok(downHtml.includes('先到「开关」页启动 QQ 桥接'), 'WechatTab 桥接不可达缺少下一步提示')
    ok(downHtml.includes('重试') && downHtml.includes('三名单'), 'WechatTab 桥接不可达时缺重试按钮或配置区')
    ok(downHtml.includes('读不到'), 'WechatTab 桥接不可达时状态卡应显示读不到')
    ok(downHtml.includes('读不到运行态'), 'WechatTab 桥接不可达时不应假装有运行态')
  } finally { wechatFail = false }

  // 静态门禁：不用原生 confirm/alert；不手改默认值；网格子卡不写 height:100%
  ok(!source.includes('window.confirm') && !source.includes('window.alert'), '前端不得用原生 confirm/alert')
  ok(!source.includes('height: "100%"') && !source.includes('height:"100%"'), '网格子卡禁止 height:100%（含微信页）')
  ok(source.includes('WechatIdListEditor') && source.includes('WechatNamesEditor'), '微信页缺少微信 id/昵称编辑器（wxid / @chatroom 不能用 QQ 数字校验）')
}

// P62-R13：开关页「自选任务」小卡两态（mock overview 数据，不启服务、不读配置）。
{
  const selfWorkOverview = (sw) => ({ subsystems: { main: { running: true, selfWork: sw } } })
  hookStore.clear()
  const onHtml = await renderWithEffects(React.createElement(pages.OverviewTab, {
    ...common,
    overview: selfWorkOverview({
      enabled: true, maxTasksPerWindow: 3, maxMinutesPerWindow: 30, windowMinutes: 180,
      windowTasks: 2, windowMinutesUsed: 18, pending: 1, failed: 1,
      nextDueAt: Date.now() + 90 * 60_000, lastReportAt: Date.now() - 3 * 60 * 60_000,
    }),
  }))
  for (const text of ['自选任务', '本窗口 2/3 件', '约 18/30 分钟', '待做 1 件', '没做成 1 件']) {
    ok(onHtml.includes(text), `P62-R13：自选任务小卡（开）缺少 ${text}`)
  }
  hookStore.clear()
  const offHtml = await renderWithEffects(React.createElement(pages.OverviewTab, {
    ...common,
    overview: selfWorkOverview({ enabled: false }),
  }))
    ok(offHtml.includes('关着：ta 不会自己排活'), 'P62-R13：自选任务小卡（关）缺少默认关说明')
  ok(!offHtml.includes('本窗口 0/3'), 'P62-R13：关着时不显示窗口用量')
}

// P59-R19：六维默认全收起时首屏没有字段面板；显式 initialDim 展开后字段/隐藏项仍在。
hookStore.clear()
const charDimHtml = await renderWithEffects(React.createElement(pages.CharactersTab, { ...common, overview: undefined, initialDim: 'ji' }))
for (const text of ['子项默认收起', '隐藏 1', '补全原版项（1）', '身份']) {
  ok(charDimHtml.includes(text), `P59-R19：展开「际」后缺少 ${text}`)
}

// ── P60-R9：四页只读写「运行身份」（R8 单指针），顶部不再有「编辑对象」横条 ─────
// 当前身份 = c1；四页的读取请求都必须带 id=c1，页面里不再出现切换器/非当前角色警告。
const identityProps = {
  ...common,
  overview: undefined,
  currentCharacterId: 'c1',
  currentCharacterName: '小鲸鱼',
}
const identityPages = [
  ['CharactersTab', '/character-card'],
  ['InnerActivityTab', '/inner-state'],
  ['SkillsTab', '/skills'],
  ['MemoryTab', '/memory-v2'],
]
const urlPath = (value) => { try { return new URL(String(value), 'http://127.0.0.1').pathname } catch { return String(value) } }
const urlId = (value) => { try { return new URL(String(value), 'http://127.0.0.1').searchParams.get('id') || '' } catch { return '' } }
for (const [name, endpoint] of identityPages) {
  hookStore.clear()
  requestLog.length = 0
  const html = await renderWithEffects(React.createElement(pages[name], {
    ...identityProps,
    ...(name === 'MemoryTab' ? { initialLayer: 'short' } : {}),
  }))
  const reqs = requestLog.filter((item) => urlPath(item.url).endsWith(endpoint))
  const withId = reqs.filter((item) => urlId(item.url) === 'c1')
  ok(reqs.length > 0, `P60-R9：${name} 没有请求 ${endpoint}`)
  ok(reqs.length > 0 && withId.length === reqs.length,
    `P60-R9：${name} 有 ${reqs.length - withId.length} 个请求没带运行身份 id：${reqs.map((item) => item.url).join('、')}`)
  if (name === 'MemoryTab') {
    const inject = requestLog.filter((item) => urlPath(item.url).endsWith('/memory-v2/inject-view'))
    ok(inject.length > 0 && inject.every((item) => urlId(item.url) === 'c1'), 'P60-R9：记忆页 inject-view 没带运行身份 id')
  }
  ok(!html.includes('编辑对象') && !html.includes('正在编辑'), `P60-R9：${name} 仍渲染「编辑对象/正在编辑」横条`)
  ok(!html.includes('qbw-chbar'), `P60-R9：${name} 仍渲染 qbw-chbar 切换器`)
  ok(!html.includes('不是当前角色'), `P60-R9：${name} 仍渲染「不是当前角色」整行警告`)
  ok(html.length > 500, `P60-R9：${name} 渲染结果过短`)
}
// 删掉的切换器文件/类，四页都不应再出现。
ok(!source.includes('CharacterSwitcher'), 'P60-R9：产物里仍有 CharacterSwitcher（应已删 12b）')
ok(!source.includes('qbw-chbar'), 'P60-R9：产物里仍有 qbw-chbar 样式/结构')
const homePropsBlock = (source.match(/const homeCharacterProps = \{[\s\S]*?\};/) || [''])[0]
ok(homePropsBlock.includes('currentCharacterId') && homePropsBlock.includes('currentCharacterName'),
  'P60-R9：外壳没有把运行身份交给四页')
ok(!homePropsBlock.includes('editingCharacterId') && !homePropsBlock.includes('onEditingCharacterChange'),
  'P60-R9：外壳还在传第二份「编辑对象」')
ok((source.match(/\.\.\.homeCharacterProps/g) ?? []).length === 4, 'P60-R9：四页没有全部拿到 homeCharacterProps')
ok(source.includes('targetId = String(currentCharacterId'), 'P60-R9：四页 targetId 没改成运行身份')
for (const [endpoint, pageName] of [['/character-card', '角色卡'], ['/inner-state', '内心'], ['/skills', '技巧'], ['/memory-v2', '记忆']]) {
  ok(source.includes(`withCharacterId("${endpoint}", targetId)`), `P60-R9：${pageName}页读写没有统一带运行身份 id（${endpoint}）`)
}
ok(source.includes('withCharacterId("/memory-v2", targetId), { method: "POST"'), 'P60-R9：记忆页 POST 没带运行身份 id')
ok(source.includes('withCharacterId("/inner-state", targetId), { method: "POST"'), 'P60-R9：内心页 POST 没带运行身份 id')
ok(source.includes('withCharacterId("/skills", targetId), { method: "POST"'), 'P60-R9：技巧页 POST 没带运行身份 id')
ok(source.includes('withCharacterId("/character-card", targetId), { method: "POST"'), 'P60-R9：角色卡页 POST 没带运行身份 id')
ok(source.includes('function withCharacterId('), 'P60-R9：withCharacterId 没有搬进 02-runtime')
// 角色卡页：大卡片仍切运行身份（action:load），只是文案统一。
const charIdentityHtml = rendered.CharactersTab ?? ''
ok(charIdentityHtml.includes('切换运行身份（会重启 QQ/B站）'), 'P60-R9：角色卡页大卡片没写「切换运行身份（会重启 QQ/B站）」')
ok(!charIdentityHtml.includes('当前角色') && !charIdentityHtml.includes('编辑对象'), 'P60-R9：角色卡页仍有旧术语')
ok(source.includes('body: { action: "load", id: c.id }'), 'P60-R9：大卡片不再走 action:load（切运行身份的行为丢了）')
ok(source.includes('setRefreshToken((n) => n + 1)'), 'P60-R9：切运行身份后没有重读页面')

// ── P60-R9：顶栏运行身份胶囊（所有页面都显示；18px 头像 + 名字 + ▾）────────────
ok(source.includes('className: "qbw-idpill-name"') && shellHtml.includes('小鲸鱼'), 'P60-R9：Shell 顶栏缺少运行身份胶囊')
ok(source.includes('"qbw-idpill-avatar"') && source.includes('qbw-idpill-avatar{flex:0 0 auto;width:18px;height:18px'), 'P60-R9：顶栏胶囊缺少 18px 头像（或首字回退）')
ok(shellHtml.includes('▾'), 'P60-R9：顶栏胶囊缺少 ▾')
ok(shellHtml.indexOf('小鲸鱼') < shellHtml.indexOf('主循环'), 'P60-R9：运行身份胶囊不在五个子系统胶囊左侧')
    ok(source.includes('ta 是谁：切换后 QQ/B站 会用这个人格；只影响运行身份'), 'P60-R9：胶囊 title 没写人话')
ok(source.includes('把运行身份切成『'), 'P60-R9：切换确认框文案缺失')
    ok(source.includes('QQ/B站 会用 ta 的人格；如果 ta 还没启用，会同时把 ta 上线。'), 'P60-R9：确认框没写清 QQ/B站/上线后果')
ok(source.includes('action: "set-foreground"'), 'P60-R9：胶囊切换没走 /fleet set-foreground')
ok(source.includes('运行身份已切成'), 'P60-R9：切换成功后没有提示')
ok(source.includes('code: String(e?.code'), 'P60-R9：接口失败没有把 code 显示出来')
ok(source.includes('h("span", { className: "qbw-badge ok" }, "当前")'), 'P60-R9：下拉没有标「当前」')
ok(source.includes('h("span", { className: "qbw-badge" }, "已停用")'), 'P60-R9：下拉标「已停用」（P69-S6 改中性徽标）')
ok(source.includes('IDENTITY_PILL_TITLE'), 'P60-R9：胶囊 title 没有单一常量（两处会漂移）')
ok(source.includes('className: "qbw-modal-backdrop"') && source.includes('qbw-identity-confirm'), 'P60-R9：切换没有一次性确认弹窗')
ok(source.includes('onChanged: loadOverview'), 'P60-R9：切换成功后没有刷新 /overview')
ok(source.includes('identityAvatarUrls'), 'P60-R9：顶栏胶囊没有读头像 URL')

// ── P60-R9：角色卡「提示词注入与最终提示词预览」默认展开 + 双栏各自滚动 ─────────
// P64-R4：提示词工作区改成「左右两张卡、不套外层折叠卡」，默认展开由 PromptWorkspace 的 initialOpen 保证。
ok(/id: "char-prompt"[\s\S]{0,400}PromptWorkspace/.test(source) && source.includes('initialOpen = true')
  && !/id: "char-prompt"[\s\S]{0,120}defaultCollapsed/.test(source), 'P60-R9：提示词工作区不是默认展开（或又套回了折叠卡）')
const promptStart = source.indexOf('id: "char-prompt"')
ok(promptStart >= 0 && source.slice(promptStart, promptStart + 480).includes('PromptWorkspace') && !source.slice(promptStart, promptStart + 480).includes('ScrollBox'), 'P60-R9：提示词卡外层还是 ScrollBox(140)')
ok(source.includes('qbw-char-prompt-body'), 'P60-R9：提示词卡没有固定高度容器')
ok(source.includes('--qbw-pi-h:clamp(420px,55vh,760px)'), 'P60-R9：提示词内容高度不是 clamp(420px,55vh,760px)')
ok(source.includes('min-height:clamp(420px,55vh,760px)'), 'P60-R9：提示词容器最小高度不是 420px')
ok(source.includes('.qbw-prompt-workspace > .qbw-pi{height:var(--qbw-pi-h)}'), 'P60-R9：1100 以下单栏没有各自滚动')
ok((rendered.CharactersTab ?? '').includes('最终提示词预览'), 'P60-R9：默认展开后首屏看不到最终提示词预览')
ok(/id: "char-prompt"[\s\S]{0,900}PromptWorkspace/.test(source), 'P60-R9：提示词卡里没有 PromptWorkspace（默认展开后应直接渲染）')

// ── P77-S6：工具页重做（先选系统 → 再看场景；旧手抄 KPI/chips/开关网格退役）────────
{
  const toolsPage = fs.readFileSync('plugins/dsh-genzai-sim-agi/src-ui/16h-tools.js', 'utf8')
  const toolsPageCss = fs.readFileSync('plugins/dsh-genzai-sim-agi/src-ui/console.css', 'utf8')
  const toolsPageCode = toolsPage.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  ok(toolsPage.includes('toolsBuildGroup') || toolsPage.includes('api("/tools")'), 'P77-S6：工具页只消费 /api/tools 同源视图')
  ok(toolsPage.includes('data-tools-system') && toolsPage.includes('role: "tablist"'), 'P77-S6：工具页有系统选择 tablist')
  ok(toolsPage.includes('data-tools-scene') && toolsPage.includes('data-tools-show-hidden'), 'P77-S6：工具页有场景选择 + 只列将拿到/同时看隐藏的切换')
  ok(toolsPage.includes('data-tools-tool') && toolsPage.includes('hiddenReasons'), 'P77-S6：工具行带隐藏原因')
  ok(toolsPage.includes('data-tools-switch') && toolsPage.includes('set && set(item.path'), 'P77-S6：开关仍写同一份配置路径（走底部保存）')
  ok(toolsPage.includes('api("/tools")') && !toolsPageCode.includes('MAIN_RAW') && !toolsPageCode.includes('PAINT_RAW') && !toolsPageCode.includes('TOOL_SWITCH_GROUPS'), 'P77-S6：旧 MAIN_RAW/PAINT_RAW/TOOL_SWITCH_GROUPS 手抄已退役')
  ok(!toolsPage.includes('主循环 · B站 · 画画') && !toolsPage.includes('每个系统能看到什么') && !toolsPage.includes('怎么理解这张表') && !toolsPage.includes('开 ${onCount} · 关 ${offCount}'), 'P77-S6：旧 KPI/手抄说明/假开关计数已退役')
  ok(!toolsPage.includes('关掉即从模型工具面移除'), 'P77-S6：旧「关掉即从工具面移除」一刀切说明已换成按开关标注生效时机')
  ok(toolsPageCss.includes('.qbw-v3 .qbw-tools-systems{display:grid') && toolsPageCss.includes('.qbw-v3 .qbw-tools-surface{') && toolsPageCss.includes('.qbw-v3 .qbw-tools-surface-body{flex:1 1 0;min-height:0;overflow-y:auto'), 'P77-S6：工具页 CSS 有系统网格/固定高度卡/卡身滚动')
}

// ── P60-R9：CSS 卫生（.qbw-v3 前缀 / 只用 token / 顶栏高度 / 滚动条槽位）────────
ok(!source.includes('.qbw-chbar'), 'P60-R9：CSS 里还留着 qbw-chbar')
ok(source.includes('.qbw-v3 .qbw-idpill{'), 'P60-R9：胶囊 CSS 没有挂 .qbw-v3 前缀')
ok(source.includes('min-height:57px'), 'P60-R9：顶栏 min-height:57px 丢了')
ok(source.includes('scrollbar-gutter:stable'), 'P60-R9：切页 scrollbar-gutter:stable 丢了')
ok(!/\.qbw-idpill[^}]*height:100%/.test(source), 'P60-R9：胶囊/子卡出现 height:100%')

// P47-R6：观看历史把分镜读法/元数据/本地标记渲染出来。
// P47-R6：观看历史把分镜读法/本地标记渲染出来（hover 的 title 属性由 client-contract 静态钉住）。
const biliWatchHtml = rendered.BiliTab ?? ''
ok(biliWatchHtml.includes('分镜 · 7格'), '观看历史显示「分镜 · N格」')
ok(biliWatchHtml.includes('分镜 · 5格') && biliWatchHtml.includes('本地 · 本地'), '本地视频也显示分镜格数并标「本地」')
// P49-R6：B站 页新增一行对称三卡（分镜与放大 / 档位与预算 / 本地视频）。
for (const title of ['分镜与放大', '档位与预算', '本地视频']) {
  ok(biliWatchHtml.includes(title), `B站 看视频三卡缺少「${title}」`)
}
ok(biliWatchHtml.includes('最近一次分镜') && biliWatchHtml.includes('打开最近一次详情'), '分镜卡缺少最近一次分镜摘要/详情入口')
ok(biliWatchHtml.includes('清理扫描缓存') && biliWatchHtml.includes('保留 7 天'), '档位与预算卡缺少缓存清理/保留期')
ok(biliWatchHtml.includes('上传视频') && biliWatchHtml.includes('data/videos'), '本地视频卡缺少上传/目录说明')
// 抽屉入口 title 只存在于属性（渲染 stub 不输出属性），改在源码里钉。
ok(source.includes('点开详情：分镜图 / 清单全文'), '观看历史行缺少抽屉入口 title')

// P53-R5：视频页四卡 / 左模型 / 右开关 / 底服务；页面只显示「已配置/未配置」，不出 key 明文。
const videoHtml = rendered.VideoTab ?? ''
ok(videoHtml.includes('就绪') && !videoHtml.includes('缺 ffmpeg'), '视频页首卡没有就绪/缺项判断')
ok(videoHtml.includes('Qwen3-ASR 0.6B') && videoHtml.includes('SenseVoice') && videoHtml.includes('Demucs'), '视频页模型清单缺视频模型')
// P54-R12：CLAP/fpcalc/librosa 只在音乐页，视频页不重复列（指针也不点这些模型名）。
ok(!videoHtml.includes('CLAP') && !videoHtml.includes('fpcalc') && !videoHtml.includes('librosa'), '视频页仍列了音乐模型（应只在音乐页）')
ok(videoHtml.includes('89.3 MB') && videoHtml.includes('已迁移') && videoHtml.includes('复制 500'), '视频页缺缓存/迁移信息')
ok(videoHtml.includes('未配置'), '视频页缺云端 key「未配置」')
ok(videoHtml.includes('Qwen3-ASR（本地）'), '视频页设置下拉缺 provider 选项')
ok(!videoHtml.includes('GENZAI_ASR_KEY') && !videoHtml.includes('GENZAI_ACOUSTID_KEY'), '视频页渲染了密钥引用名（只应显示已配置/未配置）')
// P61-R16：视频页改由通用能力渲染器承载——这些断言从「旧模块源码字符串」改成
// 「目录/接线/渲染器里的等价结构」（旧 16i-video.js 已删；断言条数不减，语义等价）。
const videoCatalog = source.slice(source.indexOf('"id": "video"'), source.indexOf('"id": "music"'))
const videoWire = source.slice(source.indexOf('16z-capability-video'), source.indexOf('17-app'))
ok(videoCatalog.includes('"className": "qbw-video-page"') && videoCatalog.includes('"statusClassName": "qbw-video-cards"'), '视频页缺页面/四卡结构 class')
ok(source.includes('qbw-video-model') && source.includes('qbw-video-path') && source.includes('谁能调用'), '视频页缺模型行/路径省略/调用方行结构')
ok(videoCatalog.includes('"action": "test-asr"') && !videoCatalog.includes('test-music'), '视频页测试入口应只剩语音识别（音乐测试搬去音乐页）')
// P54-R8：音乐块已搬走，视频页只留指针。
ok(videoCatalog.includes('都在「听音」页设置和查看') && videoCatalog.includes('"tab": "music"'), '观影页缺少去「听音」页的设置指针')
ok(videoCatalog.includes('"action": "start-sidecar"') && videoCatalog.includes('"action": "stop-sidecar"'), '视频页边车启停没有接动作')
ok(videoCatalog.includes('"action": "check-env"'), '视频页缺少 check-env 入口')
// 10 秒静默刷新不覆盖草稿：通用页只在 !dirty 时同步草稿（对应旧页 dirtyRef 判断）。
ok(source.includes('if (dirty) return;') && source.includes('setDraft(capabilitySettingsDraft(entry, model));'), '能力页 10s 静默刷新会覆盖草稿')
// 保存带 baseStamp：通用页的 stamp 扩展槽字段恒在（无戳也传 null）。
ok(source.includes('baseStamp: stamp === undefined ? null : capabilityClone(stamp)'), '视频页保存没有带 baseStamp（冲突会覆盖）')
ok(source.includes('function capabilityVideoPost') && source.includes('api("/video"'), '视频页接线没有走 /video 接口')

// 画画页「可用工作流」默认折叠，别再撑满首屏。
const paintFoldHtml = rendered.PaintTab ?? ''
ok(paintFoldHtml.includes('可用工作流') && paintFoldHtml.includes('点开看明细') && !paintFoldHtml.includes('文生图优先 MOSS'), '画画可用工作流默认收起')
ok(source.includes('className: "qbw-workflow-fold"') && source.includes('workflowOpen ?'), '画画可用工作流有折叠开关')
// P43-R7：四状态卡 + 左 2/3 / 右 1/3；设置默认折叠；页面没有试画/重跑/换风格入口。
ok(paintFoldHtml.includes('本机画画服务') && paintFoldHtml.includes('本机画画引擎') && paintFoldHtml.includes('队列') && paintFoldHtml.includes('今日产出'),
  '画画四张状态卡')
ok(paintFoldHtml.includes('当前任务与排队') && paintFoldHtml.includes('存储占用') && paintFoldHtml.includes('作品墙'), '画画页面分区')
ok(!paintFoldHtml.includes('试画') && !paintFoldHtml.includes('重跑') && !paintFoldHtml.includes('换风格'), '画画页没有试画/重跑/换风格')
ok(!paintFoldHtml.includes('启用画画'), '画画设置默认折叠')
ok(source.includes('qbw-paint-main') && source.includes('qbw-paint-thumb') && source.includes('cancel-queue'), '画画页布局/缩略图/队列操作接线')
// P43-R8：作品墙筛选/详情/对比/收藏/回收站 + 参考图全量库。
ok(source.includes('qbw-paint-filters') && source.includes('qbw-paint-wall-grid') && source.includes('qbw-paint-pager'),
  '作品墙筛选/网格/分页接线')
ok(source.includes('qbw-paint-detail') && source.includes('qbw-paint-meta') && source.includes('qbw-paint-prompt'), '详情弹窗接线')
ok(source.includes('qbw-paint-compare') && source.includes('toggleCompare'), '图片两两对比接线')
ok(source.includes('qbw-paint-ref-grid') && source.includes('qbw-paint-ref-filters') && source.includes('reference-trash'), '参考图库筛选/缩略图/回收站接线')
ok(source.includes('"favorite"') && source.includes('"trash"') && source.includes('"restore"') && source.includes('"reference-trash"'),
  '收藏/回收站恢复接线')

// P66-R1：第三方桌宠模块卡已整体退役（P66-R4 起由独立「桌宠」页接管）。

// P12-R3 用量与额度：一个系统一张卡（八张同构卡 + 7 天迷你柱 + 历史 + 每卡保存）。
// P48-R6：总额拆成顶部 hero；P73-S5 加微信桶、P80-S9 加游戏桶后网格为八张分系统卡。
const tokenHtml = rendered.TokenTab ?? ''
ok(source.includes('function SystemCard') && source.includes('function HistoryCard') && source.includes('function MiniBars'), '额度页缺少一系统一卡/历史/迷你柱组件')
ok(source.includes('qbw-budget-grid-auto'), '额度页八卡网格缺少自适应 class')
ok(!source.includes('qbw-budget-grid-3') && !source.includes('qbw-token-breakdown'), '额度页仍保留旧的三列小计结构')
ok((tokenHtml.match(/保存这张卡/g) ?? []).length === 8, `八张分系统卡各自保存（实得 ${(tokenHtml.match(/保存这张卡/g) ?? []).length}）`)
ok((tokenHtml.match(/保存总额/g) ?? []).length === 1, `hero 只能有一个「保存总额」（实得 ${(tokenHtml.match(/保存总额/g) ?? []).length}）`)
ok(tokenHtml.includes('今日总额') && tokenHtml.includes('总额度'), 'hero 缺少「今日总额」/「总额度」')
ok(tokenHtml.includes('主循环') && tokenHtml.includes('微信') && tokenHtml.includes('游戏') && tokenHtml.includes('后台其他') && tokenHtml.includes('总额'), '额度页缺少八类标题')
ok(!tokenHtml.includes('qbw-token-summary'), '总额不应再渲染成旧 summary 块（P48-R6 换成 hero）')
ok(source.includes('qbw-budget-mini') && source.includes('近 7 天用量'), '额度页缺少 7 天迷你柱')
ok(tokenHtml.includes('保留 90 天') && tokenHtml.includes('90 天') && tokenHtml.includes('今天'), '额度页历史卡缺少保留天数 / 7·30·90 切换 / 今天标记')
// P76-FIX-S1 + P77-S4：DeepSeek 统一走 deepseek-official：七张卡不再各摆一行旧密钥；旧分系统凭据只在页首统一入口的折叠面板里留档与清理。
ok(tokenHtml.includes('DeepSeek 统一入口') && tokenHtml.includes('deepseek-official'), '额度页显示统一入口 deepseek-official')
const tokenModule = fs.readFileSync('plugins/dsh-genzai-sim-agi/src-ui/14-token.js', 'utf8');
ok(!tokenHtml.includes('写入 DSH 路由') && !tokenModule.includes('写入 DSH 路由'), '额度页不再提供写 genzai-* 分系统路由入口')
ok(tokenModule.includes('const [open, setOpen] = useState(false)') && !tokenModule.includes('调用也走这把 key'), '旧分系统凭据折叠面板默认收起，不再提供分系统密钥路由开关')
ok(!tokenHtml.includes('调用走默认 key') && !tokenHtml.includes('调用走自己的 key'), '页面不再宣称调用走各子系统自己的 key')
ok(tokenModule.includes('function LegacyKeys') && tokenModule.includes('data-legacy-toggle') && tokenModule.includes('data-legacy-panel') && !tokenModule.includes('function KeyRow') && !tokenModule.includes('hasKey'), '旧分系统凭据集中在 LegacyKeys 折叠面板；KeyRow/hasKey 已退役')
ok(tokenHtml.includes('所有子系统共用同一份默认 DeepSeek 凭据') && tokenHtml.includes('DEEPSEEK_API_KEY') && tokenHtml.includes('model-keys.json'), '统一入口写明所有子系统共用同一份默认凭据及实际来源')
// 注：test-ui-render 的渲染器不输出 class 属性，这里用文案/源码两路断言。
const legacyMentionsInTokenHtml = (tokenHtml.match(/旧分系统凭据/g) ?? []).length;
const systemCardSrc = (tokenModule.match(/function SystemCard\([\s\S]*?\n    \}\n/) ?? [''])[0];
ok(legacyMentionsInTokenHtml <= 1 && systemCardSrc.length > 0 && !systemCardSrc.includes('LegacyKeys') && !systemCardSrc.includes('旧分系统') && !tokenHtml.includes('微信用默认模型 key') && !tokenHtml.includes('不单列密钥行'), '七张分系统卡里不再重复旧密钥行/误导文案（旧凭据只在页首统一入口折叠面板出现一次）')
ok(tokenHtml.includes('DeepSeek 统一入口') && tokenHtml.includes('本页只读余额，不改密钥'), '统一入口写清本页只读余额、不改密钥；不提供按子系统写密钥入口')
ok(tokenModule.includes('清除「${label}」的旧分系统凭据？') && !tokenModule.includes('保存 key') && !tokenModule.includes('action: "set"'), '旧凭据展开区只保留清理入口，不再新写入分系统 key')
ok(tokenModule.includes('旧凭据已配置（仅留档）') && tokenModule.includes('没有发现旧分系统凭据'), '旧凭据状态只读展示已配置/未配置，并有无旧凭据空态')
ok(!tokenHtml.includes('+1元') && !tokenHtml.includes('设为 ¥8'), '额度页不应恢复快捷加数字按钮')

// P73-S5/S9：微信 token 桶（后端七桶）必须在用量页有分项卡和历史列，不能只在账本里。
hookStore.clear()
const wechatUsageDay = { ...tokenHistoryFixture.days[2], wechat: { cost: 0.42, tokens: 4321 }, total: { cost: 0.72, tokens: 5521 } }
const wechatTokenHtml = await renderWithEffects(React.createElement(pages.TokenTab, {
  ...common,
  ...tokenTabProps,
  budget: { ...tokenBudgetFixture, usage: { ...tokenBudgetFixture.usage, wechat: { cost: 0.42, tokens: 4321 } } },
  history: { ...tokenHistoryFixture, days: [...tokenHistoryFixture.days.slice(0, 2), wechatUsageDay] },
}))
ok((wechatTokenHtml.match(/4,321/g) ?? []).length >= 2 && wechatTokenHtml.includes('¥0.42'),
  'P73：微信分项卡显示今日用量，历史表有微信列（同一数值出现 >=2 次）')
hookStore.clear()

// P63-R8：周报卡（hero 与七卡之间，只读；本周/本月；七项 + 合计 + 日均 + 较上期 + 最贵一天）。
ok(source.includes('function ReportCard') && source.includes('qbw-card qbw-token-report'), 'P63-R8：额度页缺少周报卡组件/class')
ok(source.includes('reportHistory'), 'P63-R8：TokenTab 没有接 reportHistory（周报独立 90 天窗口）')
ok(source.includes('qbw-token-report-rows') && source.includes('report.scopeRows.map'), 'P63-R8：周报缺少七条占比渲染')
ok(tokenHtml.includes('周报') && tokenHtml.includes('本周') && tokenHtml.includes('本月'), 'P63-R8：周报缺少「周报 / 本周 / 本月」')
ok(tokenHtml.includes('合计花费') && tokenHtml.includes('合计 token') && tokenHtml.includes('日均'), 'P63-R8：周报缺少三个数（合计花费 / 合计 token / 日均）')
ok(tokenHtml.includes('¥3.45') && tokenHtml.includes('8,850'), 'P63-R8：周报合计取本周数据')
ok(tokenHtml.includes('按子系统 · 不按角色'), 'P63-R8：周报要写明按子系统、不按角色')
ok(tokenHtml.includes('第一期'), 'P63-R8：没有上期时写「第一期」')
ok(tokenHtml.includes('历史不足') && tokenHtml.includes('本期还没走完'), 'P63-R8：数据不完整时诚实标注')
ok(source.includes('日均除已过天数'), 'P63-R8：日均写明除的是已过天数（P64-R10：说明只在问号里，不再常显重复）')
ok(tokenHtml.includes('最贵的一天：2026-11-19'), 'P63-R8：周报缺少最贵的一天')
ok(tokenHtml.includes('¥0.60 / 6000 tok') && tokenHtml.includes('¥2.30 / 2300 tok'), 'P63-R8：七条占比每行要有金额 + token')
ok(!tokenHtml.includes('qbw-token-summary'), 'P63-R8：周报没有改变 hero/七卡结构')

// 本月页签用另一份数据：只切数据、不重新请求（direct render 传 initialRange 模拟已点的状态）。
hookStore.clear()
const reportMonthHtml = await renderWithEffects(React.createElement(pages.ReportCard, {
  reportHistory: tokenHistoryFixture,
  initialRange: 'month',
}))
ok(reportMonthHtml.includes('本月 · 2026-11-01 ~ 2026-11-21 · 已过 21 天'), 'P63-R8：本月页签显示本月区间/天数')

// 有上期：显示「较上期 ±%」；没有上期已由上面的「第一期」覆盖。
hookStore.clear()
const prevDays = []
for (let d = 9; d <= 14; d += 1) prevDays.push({ day: `2026-11-${String(d).padStart(2, '0')}`, main: { cost: 0.1, tokens: 100 } })
const reportPrevHtml = await renderWithEffects(React.createElement(pages.ReportCard, {
  reportHistory: {
    reports: {
      week: buildTokenReport({ days: [...prevDays, ...tokenHistoryFixture.days], range: 'week', now: tokenReportNow }),
    },
  },
}))
ok(reportPrevHtml.includes('较上期 +'), 'P63-R8：有上期时显示「较上期 ±%」')

// 空数据 / 历史不足：不假装完整，给出可读的空态。
hookStore.clear()
const reportEmptyHtml = await renderWithEffects(React.createElement(pages.ReportCard, {
  reportHistory: {
    reports: {
      week: buildTokenReport({ days: [], range: 'week', now: tokenReportNow }),
    },
  },
}))
ok(reportEmptyHtml.includes('历史从今天开始记') && reportEmptyHtml.includes('历史不足'), 'P63-R8：空数据/历史不足要有诚实空态')
hookStore.clear()
const reportLoadingHtml = await renderWithEffects(React.createElement(pages.ReportCard, {}))
ok(reportLoadingHtml.includes('正在读取周报'), 'P63-R8：没拿到周报数据时显示读取中')
hookStore.clear()
const reportStaleHtml = await renderWithEffects(React.createElement(pages.ReportCard, {
  reportHistory: { ...tokenHistoryFixture, reports: undefined },
}))
ok(reportStaleHtml.includes('周报暂时不可用'), 'P63-R8：旧后端没带 reports 时给可操作的提示（不是空白卡）')

// P48-R6：总额未设时不假装 0：hero 显示「总额未设」+ 两条 meter 的「未设上限 / 今日 …」。
hookStore.clear()
const noTotalLimits = { ...tokenBudgetFixture.limits, total: { cny: null, tokens: null } }
const noTotalHtml = await renderWithEffects(React.createElement(pages.TokenTab, {
  ...common,
  ...tokenTabProps,
  budget: { ...tokenBudgetFixture, limits: noTotalLimits, ratios: { ...tokenBudgetFixture.ratios, total: {} } },
  limits: noTotalLimits,
}))
ok(noTotalHtml.includes('总额未设') && noTotalHtml.includes('未设上限'), '总额未设时 hero 要显示「总额未设」/「未设上限」')
ok(noTotalHtml.includes('今日 ¥1.60') && noTotalHtml.includes('今日 2,500 token'), '总额未设时 hero 仍显示今日总额（不假装 0）')

// P62-R7：hero 峰谷一行——有 provider 规则才显示；空闲显示「空闲（半价）」；没规则整行不渲染。
// 注意：这个渲染器不输出 HTML 属性，class 断言走 `source`，文案断言走渲染结果。
ok(source.includes('className: "qbw-p48-hero-peak"'), 'P62-R7：额度页 hero 缺少峰谷行 class')
ok(tokenHtml.includes('当前：高峰') && tokenHtml.includes('09:00–12:00') && tokenHtml.includes('全价'),
  'P62-R7：峰谷行缺少「当前：高峰」/窗口/全价')
hookStore.clear()
const offpeakHtml = await renderWithEffects(React.createElement(pages.TokenTab, {
  ...common,
  ...tokenTabProps,
  budget: {
    ...tokenBudgetFixture,
    peak: { ...tokenBudgetFixture.peak, peak: false, window: null, discount: 0.5, reason: 'outside-window', label: '空闲（半价）' },
  },
}))
ok(offpeakHtml.includes('当前：空闲（半价）') && offpeakHtml.includes('高峰时段外'),
  'P62-R7：空闲时 hero 要显示「当前：空闲（半价）」+ 原因')
hookStore.clear()
const noPeakHtml = await renderWithEffects(React.createElement(pages.TokenTab, {
  ...common,
  ...tokenTabProps,
  budget: {
    ...tokenBudgetFixture,
    peak: { provider: 'my-relay', peak: false, window: null, discount: null, reason: 'no-rules', source: 'none', known: false, label: '' },
  },
}))
ok(!noPeakHtml.includes('当前：'), 'P62-R7：没有 provider 规则时不应渲染峰谷行')
ok((noPeakHtml.match(/保存这张卡/g) ?? []).length === 8, 'P62-R7：峰谷行不影响八卡布局')
hookStore.clear()

// 开关页 R10.1：只保留“四子系统 + 进程启动”两层；主编排不再单独占卡。
const switchHtml = await renderWithEffects(React.createElement(pages.OverviewTab, {
  ...common,
  qq: { characterHome: { enabled: true } },
  overview: {
    bridge: { running: true }, bili: {}, scheduler: { running: true }, launch: {},
    platformStart: {}, mode: {}, memoryV2: {}, orchestrator: { enabled: true, ready: true },
  },
}));
ok(switchHtml.includes('角色之家上下文') && switchHtml.includes('进程层 · 不是角色开关'), '开关页缺少两层说明');
ok(switchHtml.includes('上下文 · 会话寿命') && switchHtml.includes('近 7 天'), 'P39：开关页缺少上下文·会话寿命卡');
// P48-R2：结构固定为 总控 → 进程 → 「状态 · 参数 · 上下文」合并卡；旧的独立状态条/骨架/运行参数区/上下文卡不再渲染。
ok(switchHtml.includes('状态 · 参数 · 上下文') && switchHtml.includes('此刻'), 'P48：开关页缺少合并状态卡/此刻');
ok(switchHtml.includes('运行参数') && switchHtml.includes('上下文 · 会话寿命') && switchHtml.includes('参数 →'), 'P48：合并卡缺少运行参数/上下文表/参数入口');
ok(source.includes('qbw-p48-status-card') && source.includes('qbw-p48-param-table') && source.includes('qbw-p48-context-table') && source.includes('qbw-p48-now'), 'P48：开关页缺少合并状态卡的结构 class');
ok(!source.includes('h(FaceStrip') && !source.includes('h(FaceBoard, { doing: faceDoing'), 'P48：开关页不应再单独渲染 FaceStrip/FaceBoard');
ok(/return h\("div", \{ className: "qbw-p48-overview" \},[\s\S]*?subsystemCard,[\s\S]*?ProcessStartCard[\s\S]*?statusCard\);/.test(source), 'P48：开关页顺序应为 总控 → 进程 → 状态卡');
ok(source.includes('子系统 · 上下文与交接') && source.includes('context.toolResultDetail'), 'P39：参数页缺少上下文/交接组');
ok(!switchHtml.includes('角色之家 · 主编排'), '开关页仍出现独立主编排卡');
ok(switchHtml.includes('桌宠') && switchHtml.includes('随 DSH 启动'), '进程卡应包含桌宠与“随 DSH 启动”');

// P48-R3：加载态（overview 未到）不按“未启动/关闭”染红；四格与新小字提示读取中，此刻也提示。
hookStore.clear()
const loadingHtml = await renderWithEffects(React.createElement(pages.OverviewTab, { ...common, qq: null, overview: undefined }))
ok(loadingHtml.includes('还在读取状态'), '开关页加载态缺少「还在读取状态」')
ok(loadingHtml.includes('此刻：'), '加载态「此刻」行应保留（提示读取中）')
ok(!loadingHtml.includes('主循环关着') && !loadingHtml.includes('主人关的不会自动开'), '加载态不应显示关闭态文案')
ok(source.includes('const statusReady = overview != null'), '状态卡缺少加载 ready 判断')
ok(source.includes('const mainTruth = deriveSubsystemStatus({') && source.includes('tone: mainTruth.tone'), '加载态/状态格 tone 必须来自共享真值表（unknown→中性，不看残留 error）')
// P48-R3：错误 / 旧运行态 / 上下文开关关闭都回归。
hookStore.clear()
const errHtml = await renderWithEffects(React.createElement(pages.OverviewTab, {
  ...common,
  qq: { subsystems: { main: { enabled: true }, qq: { enabled: true } } },
  overview: {
    bridge: { running: true, ok: false, error: '桥接异常' },
    subsystems: { main: { running: false, error: '启动失败' }, qq: {}, bili: {}, work: {}, paint: {} },
    scheduler: { running: false }, bili: {}, launch: {}, mode: {}, memoryV2: {}, orchestrator: { enabled: true },
  },
}))
ok(errHtml.includes('出错：桥接异常'), 'QQ 桥接 ok=false 应按真值表显示「出错：<原因>」（红）')
ok(errHtml.includes('启动失败'), '主循环 subsystems.error 应显示「启动失败」')
ok(!errHtml.includes('旧运行态'), '桥接异常不应被当成旧运行态')
hookStore.clear()
const oldHtml = await renderWithEffects(React.createElement(pages.OverviewTab, {
  ...common,
  qq: { subsystems: { main: { enabled: false }, qq: { enabled: false }, bili: { enabled: false }, work: { enabled: false }, paint: { enabled: false } } },
  overview: {
    bridge: { running: true, ok: true }, subsystems: { main: {}, qq: {}, bili: {}, work: {}, paint: {} },
    scheduler: { running: true }, bili: {}, launch: {}, mode: {}, memoryV2: {}, orchestrator: { enabled: true },
  },
}))
ok(oldHtml.includes('已关闭') && oldHtml.includes('桥接进程仍在跑') && !oldHtml.includes('旧运行态'), 'QQ 开关关、桥接在跑：关闭=中性（不叫旧运行态/不染黄）')
hookStore.clear()
const ctxOffHtml = await renderWithEffects(React.createElement(pages.OverviewTab, {
  ...common,
  qq: { characterHome: { enabled: false }, subsystems: {} },
  overview: { bridge: {}, subsystems: { main: {}, qq: {}, bili: {}, work: {}, paint: {} }, scheduler: {}, bili: {}, launch: {}, mode: {}, memoryV2: {} },
}))
ok(ctxOffHtml.includes('角色之家上下文已关'), 'orchOn=false 警告应回归')
// 残留桥接：状态文案 + 修复按钮仍在；主循环被拦 warnbox/一起停止仍在源码里。
hookStore.clear()
const staleHtml = await renderWithEffects(React.createElement(pages.OverviewTab, {
  ...common,
  qq: { subsystems: {} },
  processes: { rows: { qq: { stale: true, running: true, staleReason: '还连着旧 DSH：QQ 收发不可用' } } },
  overview: { bridge: { running: true, ok: true }, subsystems: { main: {}, qq: {}, bili: {}, work: {}, paint: {} }, scheduler: {}, bili: {}, launch: {}, mode: {}, memoryV2: {} },
}))
ok(staleHtml.includes('残留（连着旧 DSH）') && staleHtml.includes('修复'), '残留桥接缺少「修复」')
ok(source.includes('qbw-subsys-blocked') && source.includes('一起停止') && source.includes('MAIN_REQUIRED'), '主循环被拦 warnbox/一起停止应保留')

// 角色卡：六维按钮必须由服务端 schema 全量渲染（不能只硬编码「际」），选择/新建常在。
// 注意：极小 React 运行时只输出标签和文本，不序列化 class/props，所以结构标记查源码。
const charHtml = rendered.CharactersTab ?? ''
ok(source.includes('...(viewSchema?.dimensions ?? []).map') && source.includes('"data-dim"'), '角色卡六维按钮没有按 schema 全量渲染')
ok(!source.includes('dim.id'), '角色卡仍在使用字符串 dim.id（会导致字段写进 undefined）')
ok(charHtml.includes('际') && charHtml.includes('形') && charHtml.includes('神'), '角色卡首屏应出现六维标签')
ok(source.includes('qbw-role-bar'), '角色卡缺少角色选择/新建行')
ok(source.includes('qbw-role-grid') && source.includes('qbw-role-card'), '角色切换必须用大卡片按钮')
ok(!source.includes('选择当前角色'), '角色切换不应再保留下拉框')
// 自定义项 / 删除角色 / 折叠存档
ok(source.includes('add-field') && source.includes('remove-field') && source.includes('restore-fields'), '角色卡缺少字段增删/补全接口')
ok(source.includes('qbw-field-tools') && source.includes('添加自定义项'), '角色卡缺少子维添加自定义项入口')
ok(source.includes('qbw-archive') && source.includes('h("details"'), '存档与回档必须默认折叠')

// P58-R13：角色卡「运行态」块（有 overview 数据时）与总控队列归属行。
{
  // P64-R11-fix2：本地日期键（YYYY-MM-DD），与 fleet.js 的 cost.day 同口径。
  const todayKey = (() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  })();
  const fleetOverview = {
    ok: true,
    subsystems: {
      ok: true,
      fleet: {
        maxConcurrent: 3, foregroundId: 'c1', enabledCount: 1,
        characters: [
          { id: 'c1', name: '小鲸鱼', enabled: true, isForeground: true, cost: { cny: 0.12, tokens: 3456, day: todayKey } },
          { id: 'c2', name: '大肥鱼', enabled: false, isForeground: false, cost: { cny: 0, tokens: 0, day: todayKey } },
          { id: 'c3', name: '小蓝鱼', enabled: true, isForeground: false, cost: { cny: 0.01, tokens: 10, day: '2026-01-02' } },
        ],
      },
      work: { queueByOwner: [{ characterId: 'c1', name: '小鲸鱼', running: 1, queued: 1 }] },
      paint: { queueByOwner: [{ characterId: 'c1', name: '小鲸鱼', running: 1, queued: 0 }] },
    },
  };
  hookStore.clear();
  const runStateHtml = await renderWithEffects(React.createElement(pages.CharactersTab, { ...common, overview: fleetOverview }));
  ok(runStateHtml.includes('已启用 1/3'), '运行态：已启用 1/3');
  ok(runStateHtml.includes('运行身份：小鲸鱼'), '运行态：运行身份徽章');
  ok(runStateHtml.includes('今日 ¥0.12') && runStateHtml.includes('3456 tok'), '运行态：每角色今日花费');
  // P64-R11-fix2：不是今天的花费不能写「今日」（c3 的 day=2026-01-02 → 「上次 …（01-02）」）。
  ok(runStateHtml.includes('上次 ¥0.01') && runStateHtml.includes('（01-02）'), '运行态：旧日期花费写成「上次 月-日」');
  ok(runStateHtml.includes('设为运行身份') && runStateHtml.includes('启用'), '运行态：开关与设为运行身份');
  hookStore.clear();
  const queueOverviewHtml = await renderWithEffects(React.createElement(pages.OverviewTab, {
    ...common,
    overview: {
      ok: true,
      subsystems: {
        ok: true, switches: {}, main: {},
        work: { queueByOwner: [{ characterId: 'c1', name: '小鲸鱼', running: 1, queued: 1 }] },
        paint: { queueByOwner: [{ characterId: 'c1', name: '小鲸鱼', running: 1, queued: 0 }] },
      },
    },
  }));
  ok(queueOverviewHtml.includes('2 条（小鲸鱼 2）'), '总控队列按角色显示「N（A 2 / B 1）」', queueOverviewHtml.includes('小鲸鱼 2'));
}

// 提示词注入卡（P2-R7）：四板块、段清单、编辑/开关/排序入口。
hookStore.clear()
const promptHtml = await renderWithEffects(React.createElement(pages.PromptInjectionCard, { ...common, initialOpen: true, defaultPlatform: 'qq', initialVariablesOpen: true }))
ok(promptHtml.includes('提示词注入'), '提示词注入卡标题')
ok(promptHtml.includes('主循环') && promptHtml.includes('B站') && promptHtml.includes('工作'), '提示词注入四板块')
ok(promptHtml.includes('身份锚点') && promptHtml.includes('反 AI 味'), '提示词段清单渲染')
ok(promptHtml.includes('启用') && promptHtml.includes('编辑') && promptHtml.includes('更多'), '段操作渲染')
ok(!promptHtml.includes('全部变体') && source.includes('搜索段名 / id / 说明'), '工具栏不再有变体下拉（搜索仍在）')
ok(promptHtml.includes('新建自定义段') && promptHtml.includes('复制到'), '自定义段/复制入口')
// UI-R2：类型只写名字，不再带编号；图例收进「筛选」里的 ?。
ok(!promptHtml.includes('1 全文') && !promptHtml.includes('5 工具') && !promptHtml.includes('类型5'), '类型胶囊/筛选不再带编号')
ok(promptHtml.includes('全文') && promptHtml.includes('短值') && promptHtml.includes('筛选'), '类型胶囊/筛选（无编号）在')
ok(source.includes('展开编辑') && source.includes('qbw-pi-editor-pop'), '编辑区有展开大编辑入口')
ok(source.includes('qbw-type t5') || source.includes('qbw-type t${seg.type}'), '段行/预览类型胶囊在')
ok(promptHtml.includes('全部类型') && promptHtml.includes('全部来源'), '类型/来源筛选选项在')
ok(promptHtml.includes('可改') && !promptHtml.includes('按需读'), '7 条是普通可改段（无按需读）')
ok(!promptHtml.includes('保存门禁') && !promptHtml.includes('门禁（必读'), 'P5-R1 起门禁界面已下线')
// UI-R2：上下变量区（按钮/面板/徽章/速查）全部删掉，只留预览里一行没值提示。
ok(!promptHtml.includes('查看变量') && !promptHtml.includes('变量速查') && !promptHtml.includes('主人称呼'), '上下变量区已删')
ok(!source.includes('initialVariablesOpen') && !source.includes('qbw-pi-vars') && !source.includes('qbw-var-row'), '变量面板代码/CSS 已移除')
// 默认收起：顶部只剩段数/新建/更多，不再有变量按钮。
hookStore.clear()
const promptCollapsedHtml = await renderWithEffects(React.createElement(pages.PromptInjectionCard, { ...common, initialOpen: true, defaultPlatform: 'qq' }))
ok(!promptCollapsedHtml.includes('查看变量') && !promptCollapsedHtml.includes('主人称呼'), '顶部不再有变量按钮')
ok(source.includes('qbw-pi-scenario') && promptHtml.includes('被叫醒'), '场景选择器在（中文场景名）')
ok(promptHtml.includes('共享') && promptHtml.includes('独立'), '全局段共享/独立标记在')
ok(promptHtml.includes('来源') || promptHtml.includes('全部来源'), '来源筛选在')
ok(promptHtml.includes('运行时') && promptHtml.includes('身份与边界') && promptHtml.includes('行为规则'), '注入清单按 groupLabel 分组')
ok(source.includes('其他段（') && source.includes('qbw-pi-others'), '未启用段收进其他段折叠')
// UI-R2：分组/其他段对四个板块一视同仁，不再只在 QQ 生效。
hookStore.clear()
const mainPromptHtml = await renderWithEffects(React.createElement(pages.PromptInjectionCard, { ...common, initialOpen: true, defaultPlatform: 'main' }))
ok(mainPromptHtml.includes('身份与边界') && mainPromptHtml.includes('行为规则'), '主循环板块也按分组渲染')
  ok(source.includes('分组对七个板块一视同仁'), '分组逻辑不再按板块分叉（P80：七个板块）')
ok(source.includes('改成本板块独立') && source.includes('恢复继承共享'), '板块独立/恢复继承入口在')
ok(source.includes('页面自定义段只支持纯文本'), '自定义段纯文本校验在')

// 提示词工作区（P4-R1）：注入卡在左、最终提示词预览常显在右；旧的「实际注入预览」已删除。
hookStore.clear()
// 默认板块 = 主循环；下面再用 initialPlatform:'qq' 保住 QQ 场景断言。
const defaultWorkspaceHtml = await renderWithEffects(React.createElement(pages.PromptWorkspace, { ...common, initialOpen: true }))
ok(defaultWorkspaceHtml.includes('提示词注入') && !defaultWorkspaceHtml.includes('私聊'), '工作区默认打开主循环')
ok(source.includes('initialPlatform = "main"'), '工作区默认板块来自代码')
hookStore.clear()
const workspaceHtml = await renderWithEffects(React.createElement(pages.PromptWorkspace, { ...common, initialOpen: true, initialPlatform: 'qq' }))
ok(workspaceHtml.includes('提示词注入'), '工作区缺少提示词注入卡')
ok(workspaceHtml.includes('最终提示词预览'), '工作区缺少最终提示词预览卡')
ok(workspaceHtml.includes('群聊') && workspaceHtml.includes('私聊'), 'QQ 预览有群聊/私聊切换')
ok(workspaceHtml.includes('场景 ') && workspaceHtml.includes('私聊'), '最终预览默认私聊')
ok(workspaceHtml.includes('刷新预览') && workspaceHtml.includes('复制'), '最终预览缺少刷新/复制')
ok(workspaceHtml.includes('总 ') && workspaceHtml.includes('预设 ') && workspaceHtml.includes('注入 '), '最终预览缺少一行统计')
ok(!workspaceHtml.includes('实际注入预览'), '工作区不应再出现「实际注入预览」')
ok(source.includes('序号 = 清单位置；分组标题按 groupLabel 插入，序号仍连续'), '左侧缺少顺序说明')
// UI-R2/R3：统一两行工具栏、筛选/更多收起面板、左右共享内容区高度。
ok(source.includes('qbw-pi-toolbar-row') && source.includes('qbw-pi-tabs') && source.includes('qbw-pi-tools'), '工具栏统一两行')
ok(source.includes('qbw-pi-menu') && source.includes('qbw-pi-filter-body'), '筛选/更多收起面板在')
ok(source.includes('--qbw-pi-h:clamp(420px,55vh,760px)') && source.includes('align-items:stretch'), '左右共用内容区高度/同高（P60-R9：clamp 420/55vh/760）')
ok(!source.includes('qbw-fp-footer') && !source.includes('qbw-fp-vars'), '右侧变量速查 footer 已删')
ok(workspaceHtml.includes('有 1 个变量当前没有值'), '预览里只保留一行“没值变量”提示')
ok(workspaceHtml.includes('>01<') && workspaceHtml.includes('>02<'), '左侧缺少注入序号 01/02')
ok(source.includes('时机：') && source.includes('HoverHint'), '左侧缺少时机悬停说明')
ok(!workspaceHtml.includes('按需读取（不进正文）'), '不再有按需读取清单')
ok(!workspaceHtml.includes('完整模式'), '不应出现“完整模式”')
ok(source.includes('状态说明') && source.includes('工具指针只显示工具/回读指针行'), '缺少“进正文/工具指针”说明')
ok(source.includes('layoutIds') && source.includes('skippedById'), '右侧未按 layout 补齐未注入段')
ok(workspaceHtml.includes('只在其他场景'), '只在别的场景注入的块显示原因')
ok(source.includes('指引词（清单旁注）') && source.includes('不会替换上面的正文'), '正文/指引词没有区分标签')
ok(source.includes('模块名') && source.includes('载入当前内容再改'), '缺少模块名/载入运行时内容入口')
ok(workspaceHtml.includes('收起预览') && source.includes('展开预览'), '预览缺少同步收起/展开入口')
ok(!workspaceHtml.includes('全部变体'), '非工作板块不应再有变体下拉')
ok(workspaceHtml.includes('【现在时间】测试真实时间') && workspaceHtml.includes('身份真实正文'), '右侧显示真实分段文本')
ok(workspaceHtml.includes('场景 ') && source.includes('本场景不注入'), '预览包含场景与不注入原因')

// 预设层（P4-R3）：小节列表、安全标记、恢复/差异入口。
hookStore.clear()
const presetHtml = await renderWithEffects(React.createElement(pages.PromptInjectionCard, {
  ...common, initialOpen: true, initialView: 'preset', defaultPlatform: 'qq',
}))
ok(presetHtml.includes('系统预设') && presetHtml.includes('注入层'), '系统预设/注入层页签在')
ok(presetHtml.includes('必读指针') && presetHtml.includes('安全规则'), '预设小节列表渲染')
ok(presetHtml.includes('安全') && presetHtml.includes('已改 1'), '预设安全标记/已改数量在')
ok(presetHtml.includes('恢复整份') && presetHtml.includes('恢复本节'), '预设恢复入口在')
ok(presetHtml.includes('全文预览') && presetHtml.includes('复制全文') && presetHtml.includes('导出 .txt'), '预设全文预览/复制/导出口在')
ok(source.includes('qbw-hint-pop') && source.includes('aria-expanded'), '问号缺少点按展开')
ok(presetHtml.includes('失效的小节覆盖') && presetHtml.includes('旧小节'), '失效覆盖提示在')

// 语言模式（P4-R5）：三模式 × 主人/外人、默认、指针、去技巧页。
hookStore.clear()
const languageHtml = await renderWithEffects(React.createElement(pages.PromptInjectionCard, {
  ...common, initialOpen: true, initialView: 'language', defaultPlatform: 'qq',
}))
ok(languageHtml.includes('语言模式') && languageHtml.includes('极简模式') && languageHtml.includes('场景模式'), '语言模式三张卡')
ok(languageHtml.includes('主人') && languageHtml.includes('外人'), '语言模式主人/外人两栏')
ok(languageHtml.includes('设为默认') && languageHtml.includes('去技巧页'), '语言模式默认/技巧页入口')
ok(languageHtml.includes('改对话参考'), '语言模式对话参考入口')
ok(languageHtml.includes('看唤醒里的语言模式指针') && languageHtml.includes('home_language_mode'), '语言模式指针预览')

// P55-R8：五个板块统一用场景下拉（工作默认「执行」），不再有阶段/事件下拉。
hookStore.clear()
const workPromptHtml = await renderWithEffects(React.createElement(pages.PromptInjectionCard, {
  ...common, initialOpen: true, defaultPlatform: 'work',
}))
ok(source.includes('qbw-pi-scenario') && workPromptHtml.includes('等关键节点'), '工作板块用场景下拉（六阶段场景在）')
ok(!workPromptHtml.includes('默认（执行）'), '工作板块不再有阶段下拉')
ok(!workPromptHtml.includes('全部变体'), '工作板块也不显示变体下拉')

// 内心活动：规划必须显示重要度控件；情绪/情感页要有自定义维度入口。
ok(source.includes('qbw-plan-importance'), '规划缺少重要度控件')
ok(source.includes('qbw-plan-list') && source.includes('qbw-plan-completed'), '规划缺少固定滚动列表/完成区')
ok(source.includes('重要度 0–10'), '规划重要度没有标成 0–10')
// 首屏是规划页；切到情绪页由按钮事件控制，静态渲染看不到。这里只断言“自定义维度”文案在源码里存在。
ok(source.includes('新增情绪维度') && source.includes('新增情感维度'), '情绪/情感缺少自定义维度入口')
// 七档刻度：用 initialInner 直接渲染情绪/情感内页，断言刻度带和只读文案真的出现。
hookStore.clear()
const emotionsHtml = await renderWithEffects(React.createElement(pages.InnerActivityTab, { ...common, initialInner: 'emotions' }))
ok(emotionsHtml.includes('情绪刻度') && emotionsHtml.includes('极低') && emotionsHtml.includes('超级高'), '情绪页缺少七档刻度带')
ok(emotionsHtml.includes('数值只由角色更新'), '情绪页缺少「数值只由角色更新」提示')
ok(emotionsHtml.includes('较低') && emotionsHtml.includes('一般'), '情绪卡缺少档位章')
hookStore.clear()
const feelingsHtml = await renderWithEffects(React.createElement(pages.InnerActivityTab, { ...common, initialInner: 'feelings' }))
ok(feelingsHtml.includes('情感刻度') && feelingsHtml.includes('负向') && feelingsHtml.includes('正向'), '情感页缺少刻度带/正负方向')
ok(feelingsHtml.includes('数值只由角色更新'), '情感页缺少「数值只由角色更新」提示')

// P58-R4：情绪/情感 7 天 sparkline；P75-R12：悬空双色图例已删，规则并入顶栏标题问号。
const planHtml = await renderWithEffects(React.createElement(pages.InnerActivityTab, { ...common, initialInner: 'plans' }))
ok(!planHtml.includes('这些会进提示词') && !planHtml.includes('这些只给你看'), '内心页已移除悬空双色图例')
ok(!source.includes('qbw-inner-scope-in') && !source.includes('qbw-inner-scope-out') && source.includes('help: "进提示词的只有：进行中规划里最重要的 3 条'), '内心页不再保留双色标记 class，进提示词规则并入标题问号')
ok(emotionsHtml.includes('7 天情绪趋势') && emotionsHtml.includes('只给你看，不进提示词'), '情绪页缺少 7 天趋势标题/口径')
ok(emotionsHtml.includes('2026-12-02') && emotionsHtml.includes('2026-12-08'), '情绪趋势缺少日期窗口')
ok(/2026-12-0[2-8] 快乐 \d+（(极低|低|较低|一般|较高|高|超级高)）/.test(emotionsHtml), '趋势点缺少「日期 + 值 + 七档文案」悬浮提示')
ok(feelingsHtml.includes('7 天情感趋势'), '情感页缺少 7 天趋势标题')
ok(/2026-12-0[2-8] 热爱 \+?\d+（(极低|低|较低|一般|较高|高|超级高)）/.test(feelingsHtml), '情感趋势点缺少「日期 + 值 + 七档文案」')
ok(source.includes('qbw-inner-spark') && source.includes('qbw-inner-trend') && source.includes('InnerTrendChart'), 'sparkline 结构/组件缺失')
ok(source.includes('var(--qbw-spark-') && !/stroke:\s*"#/.test(source), 'sparkline 颜色必须走 CSS 变量')
ok(source.includes('prefers-reduced-motion'), '趋势图缺少 reduced-motion 静态约束')
// 只有一个点时画水平线（不报错）：直接调组件渲染单个点。
const onePointHistory = { ok: true, days: 7, points: [{ date: '2026-12-08', emotions: { happiness: 500 }, feelings: { justice: 0 } }], labels: { emotions: [{ id: 'happiness', label: '快乐' }], feelings: [{ id: 'justice', label: '正义感' }] } }
const onePointHtml = await renderWithEffects(React.createElement(pages.InnerTrendChart, { kind: 'emotion', history: onePointHistory, schema: {} }))
ok(onePointHtml.includes('7 天情绪趋势') && onePointHtml.includes('2026-12-08') && onePointHtml.includes('一般'), '单点趋势应画成水平线并带悬浮提示')
const noDataHtml = await renderWithEffects(React.createElement(pages.InnerTrendChart, { kind: 'emotion', history: { ok: true, days: 7, points: [], labels: { emotions: [], feelings: [] } }, schema: {} }))
ok(noDataHtml.includes('还没有趋势数据') && !noDataHtml.includes('qbw-err'), '没有趋势数据时不空报警')

// 心念（P2-R2）：置顶卡 + 流水 + 预算 + 只读；详细设置里能改置顶槽位/上限。
hookStore.clear()
const thoughtsHtml = await renderWithEffects(React.createElement(pages.InnerActivityTab, { ...common, initialInner: 'thoughts' }))
ok(thoughtsHtml.includes('心念'), '心念页缺少标题')
ok(thoughtsHtml.includes('置顶') && thoughtsHtml.includes('流水'), '心念页缺少置顶/流水分区')
ok(thoughtsHtml.includes('还没想好怎么开口') && thoughtsHtml.includes('今天刷到一条有意思的视频'), '心念页缺少置顶/流水内容')
ok(thoughtsHtml.includes('1/3 置顶') && thoughtsHtml.includes('2 条'), '心念页缺少置顶槽位/条数徽章')
ok(thoughtsHtml.includes('16 / 2000 token'), '心念页缺少预算')
ok(thoughtsHtml.includes('置顶 = 还没想好；流水 = 其余想法。') && source.includes('只有角色能写，主人只读'), '心念常显精简为一句，只读/排序规则留在问号')
ok(source.includes('characterHome.thoughts.pinSlots') && source.includes('characterHome.thoughts.maxTokens'), '详细设置缺少心念两项参数')
ok(source.includes('qbw-thought-pinned') && source.includes('qbw-thought-list'), '心念缺少置顶卡/流水列表结构')

// 诊断日志：显示顺序必须是从新到旧（顶部最新）。
hookStore.clear()
const diagHtml = await renderWithEffects(React.createElement(pages.DiagnosticsTab, { ...common, reload: async () => {} }))
const newerPos = diagHtml.indexOf('新日志')
const olderPos = diagHtml.indexOf('旧日志')
ok(newerPos >= 0 && olderPos >= 0 && newerPos < olderPos, '诊断日志应从新到旧显示')
ok(diagHtml.includes('单轮工具步数超过 40') && diagHtml.includes('去改设置') && diagHtml.includes('单轮保护'), '诊断止血事件缺少去改设置/设置路径')

// 记忆四层：短时轮次卡、长时日记卡、关键书页+评论、瞬时终端。
hookStore.clear()
const memoryShortHtml = await renderWithEffects(React.createElement(pages.MemoryTab, { ...common, qq: { characterHome: { memoryUi: { shortMaxRounds: 40 } } }, initialLayer: 'short' }))
ok(memoryShortHtml.includes('测试轮次') && memoryShortHtml.includes('ROUND'), '短时缺少轮次卡/角色标题')
ok(memoryShortHtml.includes('显示设置') && memoryShortHtml.includes('一轮一张卡') && source.includes('未命名可让角色取名'), '短时缺少显示设置/取名入口')
ok(memoryShortHtml.includes('24') && memoryShortHtml.includes('120 条事件') && memoryShortHtml.includes('合计占用'), '静态参数卡缺少轮/条/合计')
// P52-R6：1–2 条小轮次并进「当日流水」；页签行固定在汇总/四卡之前；关掉回旧视图。
ok(memoryShortHtml.includes('当日流水 · 2 条') && memoryShortHtml.includes('FLOW'), '短时缺少当日流水折叠组')
ok(source.includes('shortCompact: true') && source.includes('shortCompact: raw.shortCompact !== false'), 'shortCompact 默认开未接线')
const switchAt = source.indexOf('className: "qbw-mem-switchrow"')
ok(switchAt > 0
  && switchAt < source.indexOf('className: "qbw-p48-mem-summary"')
  && switchAt < source.indexOf('className: "qbw-mem-cards"'), '页签行没有固定在汇总/四卡之前')
hookStore.clear()
const memoryShortPlainHtml = await renderWithEffects(React.createElement(pages.MemoryTab, { ...common, qq: { characterHome: { memoryUi: { shortCompact: false } } }, initialLayer: 'short' }))
ok(!memoryShortPlainHtml.includes('当日流水') && memoryShortPlainHtml.includes('ROUND'), 'shortCompact:false 应回一轮一张卡')
hookStore.clear()
const memoryLongHtml = await renderWithEffects(React.createElement(pages.MemoryTab, { ...common, qq: { characterHome: { memoryUi: { longMaxEntries: 80 } } }, initialLayer: 'long' }))
ok(memoryLongHtml.includes('一次关于记忆的讨论') && source.includes('想法 / 感悟'), '长时缺少日记卡/想法')
hookStore.clear()
const memoryCriticalHtml = await renderWithEffects(React.createElement(pages.MemoryTab, { ...common, qq: { characterHome: { memoryUi: { criticalMaxEntries: 120 } } }, initialLayer: 'critical' }))
ok(memoryCriticalHtml.includes('第一次一起做饭') && memoryCriticalHtml.includes('评论 1') && memoryCriticalHtml.includes('这句要记住'), '关键缺少书页/评论')
hookStore.clear()
const memoryTransientHtml = await renderWithEffects(React.createElement(pages.MemoryTab, { ...common, qq: { characterHome: { memoryUi: { consoleMessages: 80, consoleStream: false, transientSpeed: 2 } } }, initialLayer: 'transient' }))
ok(memoryTransientHtml.includes('已连接') && !memoryTransientHtml.includes('TRANSIENT // MAIN LINK') && !memoryTransientHtml.includes('MAIN LINK') && memoryTransientHtml.includes('流式') && memoryTransientHtml.includes('显示设置'), '瞬时缺少中文控制台状态/流式/显示设置')
    ok(memoryTransientHtml.includes('已深度思考（用时 4 秒）') && memoryTransientHtml.includes('在呢。') && memoryTransientHtml.includes('>主人<') && memoryTransientHtml.includes('>ta<') && !memoryTransientHtml.includes('>OWNER<') && !memoryTransientHtml.includes('>MAIN<'), '瞬时缺少思考块/中文双方消息标签')
// P48-R5：岛屿输入（细栏 + 岛内发送）；字数只在接近上限时出现。
ok(memoryTransientHtml.includes('发送') && memoryTransientHtml.includes('最近 2 条') && memoryTransientHtml.includes('空闲回放 开') && memoryTransientHtml.includes('显示设置'), '瞬时缺少发送/最近条数/空闲回放/显示设置')
ok(!memoryTransientHtml.includes('0/4000'), '字数应只在接近上限时显示，不再常显 0/4000')
ok(source.includes('CONSOLE_COUNT_VISIBLE_AT') && source.includes('qbw-p48-composer-island') && source.includes('qbw-p48-composer-bar'), '岛屿输入/细栏/字数阈值缺失')
ok(source.includes('qbw-p48-jump') && source.includes('stickRef') && source.includes('showJump'), '回到底部/跟随状态缺失')

// P63-R2：群视图结构（满页/单列滚动在 CSS 里；这里钉结构 + 关键类 + qbw-mem-group 接线）。
// 之前群视图不是 .qbw-console 的直系 flex 子节点，composer 被 auto 高度顶出 overflow:hidden。
hookStore.clear()
const groupConsoleRoom = {
  id: 'r1', name: '她的家', memberCount: 1,
  members: [{ characterId: 'c1', name: '小鲸鱼', enabled: true }],
  settings: { maxRepliesPerMinute: 6, maxPerHour: 60, cooldownMs: 8000, maxChainDepth: 2, allowCharacterToCharacter: false },
  topic: { text: '测试话题', by: '主人', mentioned: [], at: new Date().toISOString(), messageId: 'gm1' },
}
const groupConsoleHtml = await renderWithEffects(React.createElement(moduleExports.__test.GroupConsole, {
  room: groupConsoleRoom,
  roomBar: null,
  characters: [{ id: 'c1', name: '小鲸鱼', enabled: true }],
  avatarUrls: {},
  notice: '',
  onChanged: async () => {},
  onNotice: () => {},
}))
ok(groupConsoleHtml.includes('GROUP // 群聊') && groupConsoleHtml.includes('她的家 · 1 人'),
  '群视图渲染：标题与房间状态')
ok(groupConsoleHtml.includes('当前话题：测试话题') && groupConsoleHtml.includes('群管理') && groupConsoleHtml.includes('谁在群里'),
  '群视图渲染：话题胶囊 + 群管理卡')
ok(groupConsoleHtml.includes('发言节奏') && groupConsoleHtml.includes('清空群记录'), '群视图渲染：群管理保存/清空块')
ok(groupConsoleHtml.includes('群里还没有消息') || groupConsoleHtml.includes('正在读群记录'), '群视图渲染：消息区有加载/空态')
ok(source.includes('placeholder: canSend ? "在群里说点什么'), '群视图与私聊输入框有各自的提示')
// 极小 React 不输出 class/属性，所以「关键类」在构建产物源码里钉。
ok(source.includes('className: "qbw-group-console"') && source.includes('className: "qbw-console qbw-group-view"'),
  '群视图结构：双列容器 + 群视图关键类')
ok(source.includes('className: "qbw-group-admin"') && source.includes('className: "qbw-console-body"') && source.includes('qbw-console-composer'),
  '群视图结构：群管理 + 消息区 + composer')
ok(source.includes('body.classList.add("qbw-mem-group")') && source.includes('body.classList.remove("qbw-mem-group")'),
  '群视图挂载/卸载加清 qbw-mem-group')
ok(source.includes('qbw-body.qbw-p48-mem-fill .qbw-mem > .qbw-group-console'),
  '群视图进入瞬时层满页的 CSS 选择器')

// P48-R4：默认瞬时；四页签；数字生命卡改成按钮入口；瞬时一行汇总（不再四卡）；填满 class；返回记忆。
hookStore.clear()
const memoryDefaultHtml = await renderWithEffects(React.createElement(pages.MemoryTab, { ...common }))
ok(memoryDefaultHtml.includes('已连接') && !memoryDefaultHtml.includes('TRANSIENT // MAIN LINK') && !memoryDefaultHtml.includes('测试轮次'), '记忆页默认应为瞬时（不显示短时轮次）')
ok(!memoryDefaultHtml.includes('120 条事件') && !memoryDefaultHtml.includes('回放缓冲'), '瞬时层不应再渲染四张统计卡')
// P64-R5：瞬时数字只取自 console-log（读不到才是「—」，不再拿短时条数冒充）；四层仍同一行。
ok(/瞬时 (\d+|—) 条/.test(memoryDefaultHtml) && memoryDefaultHtml.includes('短时 24 轮') && memoryDefaultHtml.includes('长时 69 篇') && memoryDefaultHtml.includes('关键 4 条'), '瞬时汇总缺少四层数字')
ok(memoryDefaultHtml.includes('数字生命卡 0'), '瞬时汇总缺少「数字生命卡」按钮入口（缺数字时按 0 条）')
ok(memoryDefaultHtml.includes('合计占用'), '瞬时汇总缺少「合计占用」')
for (const label of ['瞬时', '短时', '长时', '关键']) ok(memoryDefaultHtml.includes(`>${label}</button>`), `记忆页缺少页签「${label}」`)
ok(!memoryDefaultHtml.includes('>数字生命卡</button>'), '数字生命卡不应再作为第 5 个页签')
ok(source.includes('initialLayer = "transient"'), '记忆页默认层应为瞬时')
ok(source.includes('qbw-p48-mem-summary') && source.includes('qbw-p48-mem-digital'), '瞬时汇总行/数字生命卡按钮结构缺失')
ok(source.includes('classList.toggle("qbw-p48-mem-fill"') && source.includes('body.classList.remove("qbw-p48-mem-fill")'), '填满 class 的加/清未接线')
ok(source.includes('qbw-body.qbw-p48-mem-fill') && source.includes('qbw-p48-mem-fill .qbw-console{flex:1 1 auto;height:auto;min-height:420px}'), '填满 flex 链缺失')
ok(memoryShortHtml.includes('120 条事件') && memoryShortHtml.includes('数字生命卡 0 条') && memoryShortHtml.includes('合计占用'), '短时/长时/关键应保留四张统计卡 + 合计行的数字生命卡按钮')
hookStore.clear()
const memoryDigitalHtml = await renderWithEffects(React.createElement(pages.MemoryTab, { ...common, initialLayer: 'digital' }))
ok(memoryDigitalHtml.includes('返回记忆') && memoryDigitalHtml.includes('数字生命卡'), '数字生命卡面板缺少「返回记忆」')
// P58-R8：归档搜索（关键词/层/时间范围）+ 恢复。
ok(memoryDigitalHtml.includes('归档的那天') && memoryDigitalHtml.includes('全部层') && memoryDigitalHtml.includes('长时'), '数字生命卡缺少搜索/按层筛选')
ok(source.includes('/memory-v2/archive') && source.includes('/memory-v2/archive/restore'), '归档搜索/恢复接口未接线')
// P58-R8：三个数（占用 / 正文 ≈ token / 进上下文 ≈ token），不再「注入 ≈ 0」。
ok(memoryShortHtml.includes('正文') && memoryShortHtml.includes('进上下文'), '记忆卡缺少「正文 / 进上下文」两行')
ok(!memoryShortHtml.includes('注入 ≈ 0') && !memoryShortHtml.includes('注入 ≈  '), '不应再出现「注入 ≈ 0」')
ok(memoryShortHtml.includes('≈ 12000 tok') && memoryShortHtml.includes('≈ 352 tok'), '三个数没有用 inject-view 的口径')
    ok(memoryShortHtml.includes('ta 读一次约 1000 tok'), '每层缺少「读一次约 N tok」')
ok(memoryShortHtml.includes('≈ 63500 tok') && memoryShortHtml.includes('合计占用'), '合计行缺少正文 ≈ token')
// P58-R8：索引不一致 → 红条 + 一键修。
ok(memoryShortHtml.includes('索引不一致') && memoryShortHtml.includes('磁盘 69 篇 / 索引 68 条') && memoryShortHtml.includes('一键修'),
  '索引不一致时应标红并给「一键修」')
ok(source.includes('qbw-mem-indexwarn') && source.includes('/memory-v2/index-check'), '索引体检/一键修未接线')
// P58-R9：整理草稿抽屉入口（逐条收 / 整份拒）。
ok(memoryShortHtml.includes('整理草稿'), '记忆页缺少「整理草稿」入口')
ok(source.includes('qbw-cons-item') && source.includes('整份拒') && source.includes('qbw-cons-pick'), '整理草稿抽屉（逐条收/整份拒）未接线')
ok(source.includes('onApply: applyConsolidation') && source.includes('memory-v2/consolidation'), '整理草稿 apply/reject 接口未接线')
ok(source.includes('characterHome.memoryUi.consoleReplay') && source.includes('consoleReplay: raw.consoleReplay !== false') && source.includes('consoleReplay: true'), '空闲回放默认开/schema 字段未接线')

// ── P62-R6：确认弹窗（ConfirmModal）──────────────────────────────────────────
// 现象：08c / 13 两页 20 处原生 confirm() 在深色界面是系统灰白框，`\n\n` 分段说明挤成一坨。
// 这里钉住：两页 0 原生 confirm；原文案关键片段仍在（不重写）；原语有 Esc / 焦点圈定 / 危险标记 /
// 点遮罩关闭；Shell 真的挂了 ConfirmHost（页面 container-type 会把 fixed 当成包含块）。
const UI_DIR = path.join(HERE, '..', 'src-ui')
const readUi = (name) => fs.readFileSync(path.join(UI_DIR, name), 'utf8')
const promptUi = readUi('08c-prompt-inject.js')
const characterUi = readUi('13-characters.js')
const securityUi = readUi('16-security.js')
const aboutUi = readUi('16c-about.js')
const primitives = readUi('03-primitives.js')
const uiCss = readUi('console.css')
const p62Failures = []
const p62ok = (cond, label) => { ok(cond, label); if (!cond) p62Failures.push(label) }
// 原生 confirm：window.confirm 与裸 confirm( 都不许有；askConfirm( 前面是字母 k，不算。
const nativeConfirmCount = (text) =>
  [...text.matchAll(/(?<![A-Za-z0-9_$.])confirm\s*\(/g)].length + [...text.matchAll(/window\.confirm/g)].length
for (const [name, text, expected] of [
  ['08c-prompt-inject.js', promptUi, 11],
  // P64-R4：13 加了「切换运行身份」的一次确认 + 脏草稿的「保存后再切 / 放弃并切换」两步 → 12 处。
  // 只钉下限（迁移过的不能回退成原生 confirm），上不封顶。
  ['13-characters.js', characterUi, 12],
  // P64-R10-fix：安全页 8 处原生 confirm 迁到站内 askConfirm（只钉下限）。
  // P77-S11：关于页旧组件更新流程退役，现保留取消下载/待应用与回滚两处站内确认。
  ['16-security.js', securityUi, 8],
  ['16c-about.js', aboutUi, 2],
  // P69-S4：07 概览 4 处 + 07b 进程 1 处原生 confirm 迁站内确认弹窗。
  ['07-overview.js', readUi('07-overview.js'), 6],
  ['07b-processes.js', readUi('07b-processes.js'), 1],
  // P69-S5：记忆/人格/群聊/技巧/用量页剩余原生 confirm 迁 askConfirm。
  // P76-FIX S3：11-persona-memory.js 的旧语音包导入/卸载确认入口随旧兼容面板一并退役，现仅断言原生 confirm 为 0。
  ['11-persona-memory.js', readUi('11-persona-memory.js'), 0],
  ['11b-memory-v2.js', readUi('11b-memory-v2.js'), 3],
  ['11c-console-chat.js', readUi('11c-console-chat.js'), 1],
  // P76-S8：旧扩展页退场后 12-tabs-memory 只剩记忆/诊断的 1 处确认迁移（不再是 2）。
  ['12-tabs-memory.js', readUi('12-tabs-memory.js'), 1],
  ['13b-skills.js', readUi('13b-skills.js'), 2],
  ['12c-character-profile.js', readUi('12c-character-profile.js'), 2],
  ['14-token.js', readUi('14-token.js'), 1],
]) {
  p62ok(nativeConfirmCount(text) === 0, `P62-R6：${name} 仍有原生 confirm（${nativeConfirmCount(text)} 处，应为 0）`)
  p62ok((text.match(/await askConfirm\(/g) || []).length >= expected, `P62-R6：${name} 应迁至少 ${expected} 处 await askConfirm`)
}
// 原文案关键片段：只按 `\n\n` 分段，不改词。
for (const [name, text, needles] of [
  ['08c', promptUi, [
    '恢复「${seg.title}」继承共享正文？',
    '本板块单独改过的内容会删掉。',
    '改错会让角色越权、丢边界或泄露令牌。确定保存？',
    '会删掉主人改过的共用硬边界正文，恢复为默认。',
  ]],
  ['13', characterUi, [
    '把「${row.name || row.id}」设为运行身份？',
    '会先停 QQ/B站 并归档它们的会话，再按原状态重启；四页读写对象会跟着变。',
    '会移动到数据目录的 backups/deleted-character-…，不是不可逆删除。',
    '点「取消」会停止；点「先保存再套用」会先保存当前草稿。',
  ]],
]) {
  for (const needle of needles) p62ok(text.includes(needle), `P62-R6：${name} 原文案片段丢失：${needle}`)
}
// 多段文案：至少一处 message 仍带 `\n\n`（原语按段渲染，不是把说明挤成一坨）。
p62ok(characterUi.includes("套用模板会直接写盘并可能混入草稿，先保存再套用？\\n\\n"), 'P62-R6：13 的多段原文案没有保留 `\\n\\n` 分段')
// 原语实现（看源码而不是产物，避免拼接顺序掩盖问题）。
for (const [label, pattern] of [
  ['ConfirmModal 组件', /function ConfirmModal\s*\(/],
  ['ConfirmHost 宿主', /function ConfirmHost\s*\(/],
  ['返回 Promise<boolean> 的 askConfirm', /function askConfirm\s*\(options\)/],
  ['Esc 关闭', /event\.key === "Escape"/],
  ['焦点圈定（activeElement + querySelectorAll）', /document\.activeElement/],
  ['点遮罩关闭', /event\.target === event\.currentTarget/],
  ['危险态标记 data-confirm-danger', /data-confirm-danger/],
  ['危险确认键走 .danger', /className: "qbw-btn" \+ \(danger \? " danger" : ""\)/],
  ['多段正文按 \\n\\n 分段', /split\(\/\\n\{2,\}\/\)/],
]) p62ok(pattern.test(primitives), `P62-R6：ConfirmModal 缺 ${label}`)
p62ok(/\.qbw-v3 \.qbw-modal \.qbw-confirm-msg\{white-space:pre-wrap/.test(uiCss), 'P62-R6：多段正文不是 pre-wrap')
p62ok(/\.qbw-v3 \.qbw-modal\.qbw-confirm-danger h3\{color:var\(--qbw-err-text\)\}/.test(uiCss), 'P62-R6：危险态标题没有走 --qbw-err-text')
p62ok(source.includes('function ConfirmHost('), 'P62-R6：产物里缺 ConfirmHost')
p62ok(/h\(ConfirmHost\)/.test(source), 'P62-R6：Shell 没有渲染 ConfirmHost')
p62ok(source.includes('// P62-R6：确认弹窗宿主'), 'P62-R6：ConfirmHost 没有挂在外壳（fixed 会被页面 container-type 当包含块）')
if (p62Failures.length) {
  console.error(`code=UI_CONFIRM_MODAL error=${p62Failures.length} 项 P62-R6 断言未通过 hint=先看上面的 ✗；两页原生 confirm 必须为 0，原语改完记得 build-client`)
}

// ── P69-S4：概览 / 内心 / 提示词注入 / QQ / B站 / SnowLuma 的 D4 修复 ─────────
// 只钉「口径/分支/确认」这几类会被后续改动悄悄回退的点；视觉走截图，不在这里量像素。
const overviewUi = readUi('07-overview.js')
const healthUi = readUi('07a-health-banner.js')
const processUi = readUi('07b-processes.js')
const innerUi = readUi('08-inner.js')
const coreUi = readUi('01-core.js')
const qqUi = readUi('09-qq.js')
const biliUi = readUi('10-bili.js')
const snowUi = readUi('16b-snowluma.js')
ok(overviewUi.includes('const mainTruth = deriveSubsystemStatus({') && !overviewUi.includes('mainError ? "bad"'), 'P77-S7 FE-1：主循环状态走真值表（关闭/启动中/无法确认中性；真实 error 才红）')
ok(overviewUi.includes('toneBadge(biliTruth.tone)') && !overviewUi.includes('scheduler.running ? "ok" : ""'), 'P77-S7 FE-2：B站调度状态走真值表（关闭中性，启用未跑=黄提示，运行中=绿）')
ok(overviewUi.includes('metric("记忆简报", bili.available ? `${bili.briefChars ?? 0} 字` : "未生成", "B站 → QQ 的记忆摘要字数", "")'), 'P69-S4 FE-2：记忆简报未生成不再上黄')
ok(!overviewUi.includes('go: "qq" },') && /const contextRows = \[\s*\{ id: "main", label: "主循环", icon: "◉" \}/.test(overviewUi), 'P69-S4 FE-15：上下文表不再带死 go 字段')
ok(healthUi.includes('const HEALTH_WARN_EVENTS = ["probe-degraded"]') && !/HEALTH_WARN_EVENTS\s*=\s*\[[^\]]*probe-never-up/.test(healthUi), 'P77-S7 FE-10：从没起来不进黄横幅（只按事件名染色，不看注释）')
ok(healthUi.includes('function healthBannerTone(events, applicability)') && healthUi.includes('healthEventApplicable(event, applicability)'), 'P77-S7：看护横幅按当前适用性过滤（healthBannerTone(events, applicability)）')
ok(innerUi.includes('最近触发 · 显示最近 6 条') && !innerUi.includes('最近 30 次触发'), 'P69-S4 FE-12：触发记录标题与 6 条列表对齐')
ok(!innerUi.includes('embedded ? null : "qbw-card"') && !innerUi.includes('QQ 同类账号保护 · 最近触发'), 'P69-S4 FE-11：未嵌入死分支已删')
  ok(promptUi.includes('七个板块（主循环 / QQ / 微信 / B站 / 工作 / 画画 / 游戏）') && !promptUi.includes('四个板块'), 'P69-S4 FE-13：提示词注入注释与七平台一致（P80 加游戏）')
ok(!coreUi.includes('opacity: 0.82') && coreUi.includes('fontSize: "var(--qbw-font-md)"'), 'P69-S4 FE-14：01-core 进度条走 token')
ok(!promptUi.includes('padding: "12px"') && !promptUi.includes('margin: "0 0 10px"') && !promptUi.includes('margin: "0 12px 10px"'), 'P69-S4 FE-14：08c 内联 px 走 token')
ok(qqUi.includes('把选中的文件发给主人私聊？') && qqUi.includes('confirmText: "发送"'), 'P69-S4 FE-16：手动选文件直发有二次确认')
ok(qqUi.includes('tone: qqLive.connected ? "ok" : qqLive.everConnected ? "warn" : ""'), 'P69-S4 FE-17：从未连上走中性')
ok(snowUi.includes('if (!qqOn)') && snowUi.includes('connectionTone = "warn"') && snowUi.includes('connectionTone = "bad"') && snowUi.includes('connectionTone = "good"'), 'P69-S4 FE-18：SnowLuma 关态中性；从未连上黄提示不红；曾连上掉线/桥接异常才红（S9 改用共享真值分支）')
ok(biliUi.includes('pendingErr') && !biliUi.includes('setPending(r.items ?? []); } catch {}') && biliUi.includes('读不到待审草稿'), 'P69-S4 FE-19：待审读取失败显示错误态')
ok(biliUi.includes('换号并清除旧凭据？') && biliUi.includes('confirmText: "清除并归档"'), 'P69-S4 FE-20：换号清凭据有二次确认')
ok(biliUi.includes('只读抓取；主人号需扫码。'), 'P69-S4 FE-21：抓取边界常显缩短')
ok(biliUi.includes('小程序卡片（已下架，仅旧值）'), 'P69-S4 FE-22：存量 miniapp 旧值仍能显示')
ok(processUi.includes('confirmText: "停止"') && processUi.includes('title: "停止 QQ 桥接？"'), 'P69-S4 FE-27b：07b 停 QQ 迁 askConfirm')
ok(overviewUi.includes('title: "给主循环开新会话？"') && overviewUi.includes('title: "让卡住的回合先收一下？"')
  && overviewUi.includes('title: `给「${label}」交接并换新会话？`') && overviewUi.includes('title: "关闭角色之家上下文？"'),
  'P69-S4 FE-27b：07-overview 4 处原生 confirm 已迁 askConfirm')

// ── P69-S5：角色 / 人格 / 记忆 / 技巧 / 用量页的 D4 修复 ─────────
const personaUi = readUi('11-persona-memory.js')
const memoryV2Ui = readUi('11b-memory-v2.js')
const consoleChatUi = readUi('11c-console-chat.js')
const tabsMemoryUi = readUi('12-tabs-memory.js')
const profileUi = readUi('12c-character-profile.js')
const skillsUi = readUi('13b-skills.js')
const tokenUi = readUi('14-token.js')
ok(!tabsMemoryUi.includes('ExtensionsTab') && !tabsMemoryUi.includes('启用扩展「') && !tabsMemoryUi.includes('await api("/extensions"'), 'P76-S8：旧扩展页（ExtensionsTab/扩展 API/启用确认）已退场，不留隐藏占位页')
ok(characterUi.includes('点「先保存再套用」会先保存当前草稿。') && !characterUi.includes('点「确定」'), 'P69-S5 FE-26：确认弹窗文案与真实确认键一致')
ok(!personaUi.includes('删除导入用的源文件夹？') && !personaUi.includes('删除旧包备份？') && nativeConfirmCount(personaUi) === 0, 'P76-FIX S3：旧语音包导入/卸载确认入口随兼容面板退役（原生 confirm 仍为 0）')
ok(memoryV2Ui.includes('title: "强制归档这条关键记忆？"') && memoryV2Ui.includes('confirmText: "强制归档"') && memoryV2Ui.includes('title: "整份都不写？"') && memoryV2Ui.includes('confirmText: "整份拒"'), 'P69-S5 FE-27：强制归档/整份拒迁 askConfirm')
ok(tabsMemoryUi.includes('title: `用备份「${name}」覆盖当前文件？`') && tabsMemoryUi.includes('confirmText: "覆盖"'), 'P69-S5 FE-27：备份回档覆盖迁 askConfirm')
ok(consoleChatUi.includes('title: `清空「${room?.name || "这个群"}」的全部群消息？`') && consoleChatUi.includes('confirmText: "清空"'), 'P69-S5 FE-27：清空群消息迁 askConfirm')
ok(skillsUi.includes('title: `归档技巧「${detail.title}」？`') && skillsUi.includes('title: "允许模型运行这段程序？"') && skillsUi.includes('confirmText: "允许运行"'), 'P69-S5 FE-27：技巧归档/放行迁 askConfirm')
ok(personaUi.includes('fontSize: "var(--qbw-font-xl)"') === false && !personaUi.includes('fontSize: "15px"') && !personaUi.includes('minWidth: "92px"') && personaUi.includes('className: "qbw-voice-'), 'P76-FIX S3：发声页只留新架构结构（旧语音统计格的 token/92px 断言随旧面板退役；新页不用内联字号）')
ok(!tabsMemoryUi.includes('margin: "6px 0 10px"') && !tabsMemoryUi.includes('"extensions/README.md"'), 'P76-S8：旧扩展页的旧间距/说明路径随退场移除')
ok(characterUi.includes('marginTop: "var(--qbw-space-2)"') && !characterUi.includes('fontSize: "11.5px"') && characterUi.includes('minWidth: "112px"'), 'P69-S5 FE-28：角色页字号/间距走 token（112px 注结构尺寸）')
ok(skillsUi.includes('margin: "var(--qbw-space-1) 0 var(--qbw-space-3)"') && skillsUi.includes('minHeight: "180px"'), 'P69-S5 FE-28：技巧页间距走 token（编辑区高度注结构尺寸）')
ok(profileUi.includes('marginBottom: "var(--qbw-space-2)"') && !profileUi.includes('marginBottom: "6px"'), 'P69-S5 FE-28：对外资料错误条间距走 token')
ok(consoleChatUi.includes('主人在群里发一句话后，消息才会出现在这里。') && consoleChatUi.includes('说一句，角色想接话会自己出现。'), 'P69-S5 FE-29：群聊空态补「什么时候会有」')
ok(tokenUi.includes('title: `清除「${label}」的旧分系统凭据？`') && tokenUi.includes('这只是清理旧凭据，清除后不可恢复；调用统一走 deepseek-official，不受影响。') && tokenUi.includes('confirmText: "清除"') && !tokenUi.includes('onClick: () => run("clear")'), 'P69-S5 FE-34a/P77-S4：清除旧分系统凭据仍走站内确认（统一入口折叠面板内）')

// ── P69-S6：工作 / 画画 / 工具 / 手机 / 桌宠 / 参数 / 能力页的 D4 修复 ─────────
const petUi = readUi('16p-pet.js')
const paramsUi = readUi('16e-params.js')
const schemaUi = readUi('05-schema.js')
const paintUi = readUi('16g-paint.js')
const workUi = readUi('16d-work.js')
const pillUi = readUi('16m-identity-pill.js')
const mobileUi = readUi('16l-mobile.js')
const toolsUi = readUi('16h-tools.js')
const adminUi = readUi('04-admin.js')
const modalsUi = readUi('06-modals.js')
const appUi = readUi('17-app.js')
const sameAccountUi = readUi('16k-same-account.js')
const videoCapUi = readUi('16z-capability-video.js')
const musicCapUi = readUi('16z-capability-music.js')
const catalogUi = fs.readFileSync(path.join(HERE, '../../../src/capabilities/catalog.js'), 'utf8')
ok(!petUi.includes('P69 启用') && !petUi.includes('电脑权限：P69') && !petUi.includes('完整时间轴 P67') && !petUi.includes('留 P67')
  && !petUi.includes('第 9 个「电脑权限」P69'), 'P69-S6 FE-5：桌宠页可见文案去掉 P67/P69')
const petShortHints = [
  '我住在桌面上：透明、置顶、不挡点击，拖走会记住位置。',
  '鼠标在屏幕上会有反应：眼睛/头跟着转，靠近会前倾，快速划过会吓一跳。',
    '主循环可以请 ta：过来、回去、站好、躲开、跟随、做动作、换表情、自拍、报状态。',
    '隐私：截图只在你点「试拍」时抓当前屏；先在本机打码，再把打码后的图给 ta 看。',
  '右键连点两下展开 8 个纯图标菜单；左键双击=反应，不再开菜单。',
]
ok(petShortHints.every((text) => text.length <= 80 && petUi.includes(text)), 'P69-S6 FE-6：桌宠 5 处常显压到 ≤80 字')
ok((petUi.match(/h\(HoverHint/g) || []).length >= 5, 'P69-S6 FE-6：桌宠细节收进 5 个 HoverHint')
ok(petUi.includes('电脑权限：在桌宠菜单里授权或收回（右键不会自动收回）') && petUi.includes('点桌宠菜单第 9 个「电脑权限」授权') && !petUi.includes('电脑权限：本版只说明'), 'P71-S8：电脑权限说明改成可用授权文案（不写轮次号）')
ok(paramsUi.includes('goTab?.("pet")') && paramsUi.includes('"桌宠"') && !paramsUi.includes('桌宠（技巧页底部）'), 'P69-S6 FE-7：参数中心的桌宠入口指向独立桌宠页')
ok(!schemaUi.includes('P27 起') && !schemaUi.includes('R10 起') && !schemaUi.includes('P45，默认') && !schemaUi.includes('P56，默认关闭')
  && !schemaUi.includes('P60）') && !schemaUi.includes('（R4）') && !schemaUi.includes('（R5')
  && !schemaUi.includes('R9 起 listen') && !schemaUi.includes('R11 起 listen') && !schemaUi.includes('看视频 v3（P49）'), 'P69-S6 FE-8：schema 可见文案去掉 R/P 版本编号')
ok(paintUi.includes('detail.mediaType === "image"') && /detail\.mediaType === "image"[\s\S]{0,180}加入对比/.test(paintUi), 'P69-S6 FE-30：非图片详情弹层隐藏「加入对比」')
ok(workUi.includes('const stateTone = !status.enabled ? normalizeStatusTone("off")') && workUi.includes('tone: status.enabled ? (status.running ? "good" : "warn") : normalizeStatusTone("off")'),
  'P69-S6 FE-31：工作子系统关闭走中性色')
ok(pillUi.includes('h("span", { className: "qbw-badge" }, "已停用")'), 'P69-S6 FE-31：运行身份「已停用」走中性徽标')
ok(paintUi.includes('tone: gateway.ok ? "ok" : normalizeStatusTone("unknown")') && paintUi.includes('tone: comfy.ok ? "ok" : normalizeStatusTone("unknown")')
  && paintUi.includes('detail: gateway.error || "先启动本机画画服务；DSH 生图和云端备选不受影响", tone: normalizeStatusTone("unknown")')
  && !paintUi.includes('(wallTotal ? "ok" : "warn")') && !paintUi.includes('(referenceTotal ? "ok" : "warn")'), 'P69-S6 FE-31：画画未连接/空库不再上红黄')
ok(mobileUi.includes('撤销后公钥删除、记录保留；已撤销的行可「彻底移除」，删前自动备份设备列表。')
  && '撤销后公钥删除、记录保留；已撤销的行可「彻底移除」，删前自动备份设备列表。'.length <= 80
  && mobileUi.includes('被撤销的设备下次联网才清缓存。更新包只放数据根的 mobile/app/，不进 git。'), 'P69-S6 FE-32：手机端设备说明压短，细节进问号')
ok(aboutUi.includes('qbw-about-page') && !aboutUi.includes('marginTop: "14px"') && !aboutUi.includes('marginBottom: "10px"') && uiCss.includes('.qbw-v3 .qbw-about-page{') && uiCss.includes('gap:var(--qbw-space-4)'), 'P69-S6 FE-33 / P77-S11：关于页间距走 CSS 类与 token')
ok(paramsUi.includes('marginBottom: "var(--qbw-space-2)"') && !paramsUi.includes('marginBottom: "10px"') && !paramsUi.includes('marginTop: "10px"') && paramsUi.includes('style: { maxWidth: "132px" }'), 'P69-S6 FE-33：参数中心间距走 token（132px 结构尺寸保留）')
// P77-S5：同类保护页重做为平台选择 + 固定高度卡；不再用内联 margin，间距与卡高全走 CSS 类/ token。
ok(sameAccountUi.includes('"data-same-page": "1"') && !sameAccountUi.includes('marginTop: "4px"') && !sameAccountUi.includes('style: { margin'), 'P69-S6 FE-33：同类保护页间距走 CSS 类/token（P77-S5 重做后）')
ok(pillUi.includes('marginTop: "var(--qbw-space-1)"') && pillUi.includes('marginTop: "var(--qbw-space-3)"'), 'P69-S6 FE-33：运行身份弹层间距走 token')
ok(tokenUi.includes('marginLeft: "var(--qbw-space-2)"') && !tokenUi.includes('marginLeft: "6px"') && !tokenUi.includes('marginLeft: "8px"'), 'P69-S6 FE-33：用量页徽标间距走 token')
ok(workUi.includes('style: { margin: "var(--qbw-space-2) 0" }') && !workUi.includes('margin: "6px 0"'), 'P69-S6 FE-33：工作页错误条间距走 token')
ok(petUi.includes('title: "清理保留的截图？"') && petUi.includes('confirmText: "清理截图"') && petUi.includes('删了找不回来') && petUi.includes('danger: true'), 'P69-S6 FE-34b：清理保留截图有站内危险确认')
ok(paintUi.includes('展开下方「画画设置」，核对本机服务地址与端口') && !paintUi.includes('仍失败就去「参数」看一眼网关地址'), 'P69-S6 FE-35：画画报错指回本页设置')
ok(petUi.includes('hunmer/aboutme-pets') && petUi.includes('A8Chann/dsh-pet-live2d') && petUi.includes('CC BY-NC-SA 4.0')
  && !/docs\/(?:PET|PET-ASSETS|THIRD-PARTY)\.md/.test(petUi), 'P69-S6 FE-36 → P72-S4：第三方署名保留，本地 docs 路径不再外露')
ok(aboutUi.includes('还没有更新记录') && aboutUi.includes('history == null && !err'), 'P69-S6 FE-38：更新日志空态区分加载中与暂无记录')
ok(toolsUi.includes('按当前已保存配置预演') && toolsUi.includes('完全重启 DSH 后 MCP schema 才实际更新')
  && !/src\/tool-(?:scope|surface)/.test(toolsUi.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')), 'P77-S6 FE-39：工具页常显不再贴源码路径（口径在同源求值里）')
ok(!videoCapUi.includes('video_cli') && !musicCapUi.includes('migrate-music-data') && !catalogUi.includes('video clips')
  && !catalogUi.includes('listen --speakers') && !catalogUi.includes('listen --stream') && !catalogUi.includes('install-video-env')
  && !catalogUi.includes('--with-clap-model'), 'P69-S6 FE-40：能力目录与接线不再外露内部工具 id/脚本/CLI')
ok(catalogUi.includes('高光只剪本地片：先把要剪的视频加进「片库」，再点「扫描」。') && !catalogUi.includes('B站 片不能直剪'), 'P69-S6 FE-41：高光片源说明改成真实可达动作')
ok(appUi.includes('title: "离开当前页？"') && appUi.includes('confirmText: "离开"') && appUi.includes('cancelText: "留在本页"')
  && !appUi.includes('confirm("当前页有未保存的改动，确定离开？")'), 'P69-S6 FE-42：离开脏页迁 askConfirm（动作词）')
ok(primitives.includes('改完在底部保存条保存。') && !primitives.includes('改完在底部点「保存并生效」。') && !schemaUi.includes('改完点底部「保存并生效」。'), 'P69-S6 FE-43：帮助句不再写死「保存并生效」')
ok(!adminUi.includes('fontSize: "12px"') && adminUi.includes('fontSize: "var(--qbw-font-md)"') && adminUi.includes('maxWidth: "760px"')
  && !modalsUi.includes('fontSize: "11.5px"') && modalsUi.includes('fontSize: "var(--qbw-font-sm)"') && modalsUi.includes('maxHeight: "150px"'), 'P69-S6 FE-44：管理员/弹窗间距字号走 token（结构尺寸注明保留）')
ok(schemaUi.includes('原生约 586MB，旧版兜底 1.86GB') && !schemaUi.includes('权重 1.86GB；未下载时'), 'P69-S6 FE-45：CLAP 默认权重口径改为 native 586MB')
ok(adminUi.includes('还没有记录。管理员操作（开关温柔模式、改白名单等）后会记在这里；点「刷新」可重读。'), 'P69-S6 FE-46：管理记录空态补时机与下一步')
ok(primitives.includes('legacyValue') && paramsUi.includes('biliBridge.share.cardMode') && paramsUi.includes('legacyValue: "miniapp"'), 'P69-S6 FE-22 补：参数中心旧 miniapp 值补禁用显示项')
{
  // P69-S6 FE-22 补：参数中心旧 miniapp 值在下拉里有显示项；新值不出现旧项。
  const legacyProps = {
    ...common, qq: { biliBridge: { share: { cardMode: 'miniapp' } } }, bili: {}, unified: {}, defaults: {},
    query: '分享形式', setQuery: () => {},
  }
  hookStore.clear()
  const legacyHtml = await renderWithEffects(React.createElement(pages.ParameterCenter, legacyProps))
  ok(legacyHtml.includes('小程序卡片（已下架，仅旧值）'), 'P69-S6 FE-22 补：参数中心旧 miniapp 值有显示项')
  hookStore.clear()
  const textHtml = await renderWithEffects(React.createElement(pages.ParameterCenter, {
    ...legacyProps, qq: { biliBridge: { share: { cardMode: 'text' } } },
  }))
  ok(!textHtml.includes('小程序卡片（已下架，仅旧值）'), 'P69-S6 FE-22 补：参数中心新值不出现下架旧项')
}

// ── 汇总 ──────────────────────────────────────────────────────────────────
const failed = results.filter(([pass]) => !pass)
for (const [pass, message] of results) {
  if (!pass) console.log(`  ✗ ${message}`)
}
if (errors.length) {
  console.log('渲染期捕获的错误：')
  for (const line of errors.slice(0, 10)) console.log(`  ! ${line}`)
}
if (failed.length && !process.env.GENZAI_S8_DUMP_DIR) {
  console.error(`✗ test-ui-render：${failed.length}/${results.length} 项失败`)
  process.exit(1)
}
console.log(`✓ test-ui-render：${results.length} 项断言通过；Shell + ${Object.keys(expectations).length} 个页面均能渲染`)
// P76-S8 → P76-FIX：可选离线截图夹具导出（仅当显式设置 GENZAI_S8_DUMP_DIR；不写仓库产物）。
// 每页 = 真实页面组件本身；额度卡只在「用量与额度」页正文最末（不再往技能页外层追加槽位）。
if (process.env.GENZAI_S8_DUMP_DIR) {
  const outDir = process.env.GENZAI_S8_DUMP_DIR
  fs.mkdirSync(outDir, { recursive: true })
  const shotPages = [['text', 'TextTab'], ['video', 'VideoTab'], ['music', 'MusicTab'], ['paint', 'PaintTab'], ['voice', 'VoiceTab'], ['pet', 'PetTab'], ['work', 'WorkTab'], ['tokens', 'TokenTab']]
  const dumped = {}
  for (const [tab, comp] of shotPages) {
    hookStore.clear()
    const props = { ...common, overview: undefined, toasted: noop }
    if (tab === 'tokens') Object.assign(props, tokenTabProps)
    let html = ''
    try {
      html = await renderWithEffects(React.createElement('div', { className: 's8-skill-wrap', 'data-shot-tab': tab },
        React.createElement(pages[comp], props)))
    } catch (error) { errors.push(`shot ${tab}: ${error.message}`) }
    dumped[tab] = html
  }
  fs.writeFileSync(path.join(outDir, 'pages.json'), JSON.stringify(dumped), 'utf8')
}
// 组件里会注册 setInterval（例如记忆卡轮询），真实计时器会把事件循环挂住；这里显式收尾。
process.exit(0)
