#!/usr/bin/env node
// @domain character
// @fast
/**
 * P77-FIX2 f3：记忆页三处修复的离线门禁。
 * A 跨会话记忆审批卡：桥接没跑 → 一行中性细条（无红块/无空壳卡）；真有 pending 才展开完整卡；
 *   ok:false 其它错误 → 紧凑卡内错误 + 重试；空列表不渲染；corrupt → 中性一行。
 * B 微信短时命名：显示名短而可辨（微信 · 主人 / 微信 · 群聊），底层 key 不变，旧记录读时映射。
 * C 每日日记提醒：长时层=日记真源；缺失/已有/跨天/时区/重复触发纯逻辑 + 记忆页中性提示。
 * 全部离线：临时目录只建在 %TEMP%/genzai-*，不读写真实 data/。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { compactLabel, wechatDisplayName, wechatSceneLabel, memoryRequesterLabel } from '../src/memory-labels.js'
import { groupShortTermRounds } from '../src/memory-v2.js'
import { DIARY_REMINDER_TEXT, diaryDayKey, readDiaryStatus, planDiaryReminder } from '../src/memory-diary.js'
import { peekConsoleMessages } from '../src/subsystems/console-inbox.js'
import { mountDiaryReminder } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor/diary-reminder.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi')
const CLIENT = path.join(PLUGIN, 'lib', 'client.js')
const readUi = (name) => fs.readFileSync(path.join(PLUGIN, 'src-ui', name), 'utf8')
const source = fs.readFileSync(CLIENT, 'utf8')

let passed = 0
const failures = []
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`) }
  else { failures.push(label); console.error(`❌ ${label} ${extra}`) }
}
const includes = (text, needle, label) => ok(String(text).includes(needle), label, `缺少：${needle}`)
const notIncludes = (text, needle, label) => ok(!String(text).includes(needle), label, `不应出现：${needle}`)

// ════════════════════════════════════════════════════════════════════════════
// B 纯函数：显示名映射
// ════════════════════════════════════════════════════════════════════════════
console.log('\n── B 微信短时命名 ──')
const WX_PRIVATE = 'wechat:wxid_owner:private:wxid_peer'
const WX_GROUP = 'wechat:wxid_owner:group:47485033350@chatroom'

ok(compactLabel('  主人  ') === '主人', 'B1 标签去空白')
ok(compactLabel('一二三四五六七八九十', 6) === '一二三四五六…', 'B2 超长按码点截断加省略号')
ok(compactLabel('a\u0000b\nc') === 'a b c', 'B3 控制字符/换行压成一行')
ok(compactLabel('😀😀😀', 2) === '😀😀…', 'B4 emoji 不被劈开')

ok(wechatDisplayName(WX_PRIVATE, { name: '主人' }) === '微信 · 主人', 'B5 微信私聊：微信 · 昵称')
ok(wechatDisplayName(WX_GROUP, { groupName: '鲸群' }) === '微信 · 鲸群', 'B6 微信群聊：微信 · 群名')
ok(wechatDisplayName(WX_PRIVATE) === '微信 · 私聊', 'B7 缺名私聊：中性占位')
ok(wechatDisplayName(WX_GROUP) === '微信 · 群聊', 'B8 缺群名：中性占位')
ok(wechatDisplayName('wechat:broken') === '微信', 'B9 非法/老键兜底为「微信」')
const longName = wechatDisplayName(WX_PRIVATE, { name: '这是一个非常非常长的微信昵称超过上限' })
ok(!longName.includes('wechat:') && longName.endsWith('…') && Array.from(longName).length <= 20, 'B10 超长昵称截断且不含键原文')
const specialName = wechatDisplayName(WX_PRIVATE, { name: '<b>坏</b>&"名' })
ok(specialName.includes('坏') && !specialName.includes('wechat:'), 'B11 特殊字符原样保留为文本（渲染层转义），不混进键')
notIncludes(wechatSceneLabel({ key: WX_PRIVATE, kind: 'wechat', speaker: '主人', isOwner: true }), 'wechat:', 'B12 私聊场景名不含键原文')
ok(wechatSceneLabel({ key: WX_PRIVATE, kind: 'wechat', speaker: '主人', isOwner: true }) === '微信 · 主人', 'B13 私聊场景名 = 微信 · 主人')
ok(wechatSceneLabel({ key: WX_GROUP, kind: 'wechat', groupName: '' }) === '微信 · 群聊', 'B14 群聊无群名 = 微信 · 群聊')

// 旧记录（缺 scene/groupName/kind 被写成 wechat）读时映射，kinds 不再被硬塞成 group，key 一个字节不改。
const oldWechatRecords = [
  { id: 'w1', at: '2026-12-19T03:18:00.000Z', key: WX_PRIVATE, kind: 'wechat', speaker: '主人', isOwner: true, isSelf: false, text: '早' },
  { id: 'w2', at: '2026-12-19T03:19:00.000Z', key: WX_PRIVATE, kind: 'wechat', speaker: '主人', isOwner: true, isSelf: false, text: '在吗' },
  { id: 'g1', at: '2026-12-19T03:40:00.000Z', key: WX_GROUP, kind: 'wechat', speaker: '群友甲', isOwner: false, isSelf: false, text: '周末聚？' },
]
const rounds = groupShortTermRounds(oldWechatRecords, { gapMinutes: 30 })
const privateRound = rounds.find((r) => r.key === WX_PRIVATE)
const groupRound = rounds.find((r) => r.key === WX_GROUP)
ok(privateRound?.key === WX_PRIVATE, 'B15 底层存储键不变（私聊）')
ok(groupRound?.key === WX_GROUP, 'B16 底层存储键不变（群聊）')
ok(privateRound?.scene === '微信 · 主人', 'B17 私聊轮次 scene 已映射为短名', privateRound?.scene)
ok(groupRound?.scene === '微信 · 群聊', 'B18 群聊轮次 scene 已映射为短名', groupRound?.scene)
ok(privateRound?.kind === 'wechat' && groupRound?.kind === 'wechat', 'B19 kind=wechat 不再被硬塞成 group')
ok(rounds.every((r) => !String(r.scene).includes('wechat:')), 'B20 所有轮次 scene 都不含键原文')

ok(memoryRequesterLabel('wechat', WX_GROUP) === '微信 · 群聊', 'B21 审批卡申请方：微信 · 群聊')
ok(memoryRequesterLabel('qq', 'private:10001') === 'QQ · 私聊', 'B22 审批卡申请方：QQ · 私聊')
ok(memoryRequesterLabel('bili', 'bili') === 'B站', 'B23 审批卡申请方：B站')
ok(memoryRequesterLabel('', '') === '其他会话', 'B24 缺字段申请方：其他会话（占位而非空白）')

// ════════════════════════════════════════════════════════════════════════════
// C 纯逻辑：日记真源 + 每日提醒
// ════════════════════════════════════════════════════════════════════════════
console.log('\n── C 每日日记提醒 ──')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-fix2-diary-'))
if (!root.startsWith(path.join(os.tmpdir(), 'genzai-fix2-diary-'))) throw new Error('临时目录越界：' + root)
const longDir = path.join(root, 'memory-v2', 'long-term')
fs.mkdirSync(longDir, { recursive: true })
const longFile = path.join(longDir, '2026-12.jsonl')
const writeDay = (entries) => fs.writeFileSync(longFile, entries.map((e) => JSON.stringify(e)).join('\n') + '\n')
const DAY = '2026-12-20'
const now = new Date('2026-12-20T14:00:00+08:00').getTime()
const at = (iso) => ({ id: `lt-${Math.random().toString(36).slice(2, 8)}`, at: iso, title: '今天', review: '经过', thought: '', source: 'model' })

ok(diaryDayKey(now, 'Asia/Shanghai') === DAY, 'C1 本地日按配置时区算')
writeDay([])
const empty = readDiaryStatus(root, { now, timeZone: 'Asia/Shanghai' })
ok(empty.ok === true && empty.written === false, 'C2 缺失：今天还没写')
ok(fs.existsSync(longFile), 'C3 注入夹具后真实 data/ 未被触碰（只写临时根）')

writeDay([at('2026-12-20T10:00:00+08:00')])
const written = readDiaryStatus(root, { now, timeZone: 'Asia/Shanghai' })
ok(written.written === true && written.count === 1, 'C4 已有：今天写了一条')
ok(written.latestAt === '2026-12-20T10:00:00+08:00', 'C5 最近一条时间正确')

writeDay([at('2026-12-19T23:50:00+08:00')])
ok(readDiaryStatus(root, { now, timeZone: 'Asia/Shanghai' }).written === false, 'C6 昨天的日记不算今天')

writeDay([{ ...at('2026-12-20T10:00:00+08:00'), source: 'migration' }])
ok(readDiaryStatus(root, { now, timeZone: 'Asia/Shanghai' }).written === false, 'C7 迁移来源不算今天写的')

writeDay([{ ...at('2026-12-20T10:00:00+08:00'), id: 'lt-archived' }])
fs.writeFileSync(path.join(root, 'memory-v2', 'archived.json'), JSON.stringify({ ids: ['lt-archived'] }))
ok(readDiaryStatus(root, { now, timeZone: 'Asia/Shanghai' }).written === false, 'C8 已归档（数字生命卡）不算今天写的')
fs.rmSync(path.join(root, 'memory-v2', 'archived.json'), { force: true })

// 时区：12-20 17:00Z = 12-21 01:00（+08）→ 对 12-20 是「还没写」，对 12-21 是「已写」。
writeDay([at('2026-12-20T17:00:00.000Z')])
const tzNow20 = new Date('2026-12-20T20:00:00+08:00').getTime()
const tzNow21 = new Date('2026-12-21T01:30:00+08:00').getTime()
ok(diaryDayKey(tzNow21, 'Asia/Shanghai') === '2026-12-21', 'C9 跨天按本地时区切日')
ok(readDiaryStatus(root, { now: tzNow20, timeZone: 'Asia/Shanghai' }).written === false, 'C10 时区：当天 20:00 还没写')
ok(readDiaryStatus(root, { now: tzNow21, timeZone: 'Asia/Shanghai' }).written === true, 'C11 时区：次日 01:30 已写（UTC 仍是前一天）')

// 提醒计划：缺失 → due；重复触发 → already-reminded；写过 → written；跨天 → 重新 due。
writeDay([])
const planMissing = planDiaryReminder({ characterDir: root, now, timeZone: 'Asia/Shanghai' })
ok(planMissing.due === true && planMissing.reason === 'missing', 'C12 没写 → 到点提醒')
const planAgain = planDiaryReminder({ characterDir: root, now: now + 60_000, timeZone: 'Asia/Shanghai', lastReminderDay: DAY })
ok(planAgain.due === false && planAgain.reason === 'already-reminded', 'C13 同一天重复触发 → 不再提醒')
const nextDayPlan = planDiaryReminder({ characterDir: root, now: now + 24 * 3600_000, timeZone: 'Asia/Shanghai', lastReminderDay: DAY })
ok(nextDayPlan.due === true && nextDayPlan.reason === 'missing', 'C14 跨天自动重置 → 再提醒一次')
writeDay([at('2026-12-20T09:00:00+08:00')])
const planWritten = planDiaryReminder({ characterDir: root, now, timeZone: 'Asia/Shanghai' })
ok(planWritten.due === false && planWritten.reason === 'written', 'C15 提醒后写入 → 不再提醒')
ok(planDiaryReminder({ characterDir: root, now, timeZone: 'Asia/Shanghai', enabled: false }).reason === 'disabled', 'C16 总开关关闭 → 不提醒')
ok(planDiaryReminder({ characterDir: '', now, timeZone: 'Asia/Shanghai' }).reason === 'no-character', 'C17 没有角色 → 不提醒')
includes(DIARY_REMINDER_TEXT, '我今天还没写日记', 'C18 提醒文案第一人称对 ta 说')
includes(DIARY_REMINDER_TEXT, 'add-long', 'C19 提醒文案指向既有写日记工具')
notIncludes(DIARY_REMINDER_TEXT, '她', 'C20 提醒文案不用「她」（泛称用 ta 或不写代词）')

// C 投递层（supervisor 节拍模块）：走既有 console-inbox，一天只投一次，写了不再投，睡着不投。
console.log('\n── C 提醒投递（supervisor 节拍）──')
const reminderRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-fix2-remind-'))
if (!reminderRoot.startsWith(path.join(os.tmpdir(), 'genzai-fix2-remind-'))) throw new Error('临时目录越界：' + reminderRoot)
function makeReminderCtx(dir, { sleeping = false } = {}) {
  const ctx = {
    runtime: { main: { running: true, delivering: false, turn: { active: false } } },
    fns: {},
    runAsMain: (_id, fn) => fn(),
    resolveCharacter: () => ({ dir, character: { id: 'c1' } }),
    isLifeSleeping: () => sleeping,
    config: () => ({ timezone: 'Asia/Shanghai' }),
    pluginLog: () => {},
  }
  mountDiaryReminder(ctx)
  return ctx
}
const reminderCtx = makeReminderCtx(reminderRoot)
const firstRemind = reminderCtx.fns.maybeRemindDiary('c1')
ok(firstRemind.ok === true && firstRemind.reminded === true, 'C26 首次节拍：今天没写 → 投提醒')
const inbox = peekConsoleMessages(reminderRoot).messages
ok(inbox.length === 1 && inbox[0].origin === 'spontaneous', 'C27 提醒走既有收件箱（origin=spontaneous，不进主人控制台）')
includes(inbox[0]?.text || '', '我今天还没写日记', 'C28 收件箱正文是第一人称提醒')
const secondRemind = reminderCtx.fns.maybeRemindDiary('c1')
ok(secondRemind.skipped === 'already-reminded', 'C29 同一天第二次节拍：不再投')
ok(peekConsoleMessages(reminderRoot).messages.length === 1, 'C30 同一天只投一次（收件箱仍 1 条）')
const sleepCtx = makeReminderCtx(reminderRoot, { sleeping: true })
ok(sleepCtx.fns.maybeRemindDiary('c1').skipped === 'sleep', 'C31 睡着时不提醒')

const wroteRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-fix2-wrote-'))
if (!wroteRoot.startsWith(path.join(os.tmpdir(), 'genzai-fix2-wrote-'))) throw new Error('临时目录越界：' + wroteRoot)
const today = new Date()
const month = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}`
fs.mkdirSync(path.join(wroteRoot, 'memory-v2', 'long-term'), { recursive: true })
fs.writeFileSync(path.join(wroteRoot, 'memory-v2', 'long-term', `${month}.jsonl`),
  JSON.stringify({ id: 'lt-today', at: today.toISOString(), title: '今天', review: '已经写了', thought: '', source: 'model' }) + '\n')
const wroteCtx = makeReminderCtx(wroteRoot)
ok(wroteCtx.fns.maybeRemindDiary('c1').skipped === 'written', 'C32 今天已写日记：不提醒')
ok(peekConsoleMessages(wroteRoot).messages.length === 0, 'C33 已写时收件箱没有提醒')

// ════════════════════════════════════════════════════════════════════════════
// A 离线渲染：极小 React 运行时（与 test-ui-render / test-p74-s8-ui 同口径）
// ════════════════════════════════════════════════════════════════════════════
console.log('\n── A 记忆审批卡离线渲染 ──')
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
  useCallback(fn) { const ctx = currentCtx; const i = ctx.i++; if (!(i in ctx.hooks)) ctx.hooks[i] = fn; return ctx.hooks[i] },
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
const store = new Map()
const localStorageStub = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { store.set(k, String(v)) }, removeItem: (k) => { store.delete(k) } }
const documentStub = {
  hidden: false, getElementById: () => null,
  createElement: () => ({ set textContent(v) { this._text = v }, get textContent() { return this._text } }),
  head: { appendChild: () => {} }, querySelector: () => null, querySelectorAll: () => [], addEventListener: () => {}, removeEventListener: () => {},
}
const windowStub = {
  __ModuleLoader__: { load({ factory }) { windowStub.__factory = factory } },
  addEventListener: () => {}, removeEventListener: () => {}, open: {},
  location: { href: 'http://127.0.0.1:3158/' }, localStorage: localStorageStub,
  dispatchEvent: () => true, setTimeout: (fn) => setTimeout(fn, 0), clearTimeout: () => {},
  matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
}

// 审批卡夹具：ok / empty / pending / missing / history / corrupt；以及桥接断开、其它错误。
const nowIso = '2026-12-20T12:00:00.000Z'
let maMode = 'pending'
const maRequests = {
  pending: [
    { id: 'ma-1', requester: 'qq', requesterLabel: 'QQ · 群聊', requesterKey: 'group:123456', query: '上次聊到的画展是哪天', reason: '群友问起之前约好的时间', status: 'pending-owner', createdAt: nowIso, ownerAskedAt: nowIso },
    { id: 'ma-2', requester: '', requesterKey: '', query: '', reason: '', status: 'pending-owner', createdAt: '', ownerAskedAt: '' },
  ],
  missing: [{ id: 'ma-3', requester: 'wechat', requesterKey: 'wechat:wx_a:private:wx_b', query: '', reason: '', status: 'pending-owner', createdAt: '', ownerAskedAt: '' }],
  history: [{ id: 'ma-4', requester: 'wechat', requesterKey: 'wechat:wx_a:group:room1', query: '旧申请', reason: '', status: 'denied', createdAt: nowIso, ownerAskedAt: '' }],
  empty: [],
}
const statsFor = (list) => ({ totalRequests: list.length, pendingMain: 0, pendingOwner: list.filter((r) => r.status === 'pending-owner').length, granted: 0, denied: 0, expired: 0, totalGrants: 0, activeGrants: 0, consumedGrants: 0 })
let memDiary = { ok: true, written: false, count: 0, day: '2026-12-20', latestAt: '' }
const memoryFixture = {
  ok: true, layer: 'short', character: { id: 'c1', name: '小鲸鱼' },
  stats: { short: 1, shortRounds: 1, long: 1, critical: 0, console: 0, bytes: { short: 10, long: 10, critical: 0, total: 20 }, clarity: { short: { high: 1, low: 0, zero: 0 }, long: { high: 1, low: 0, zero: 0 } }, digital: { total: 0 } },
  get diary() { return memDiary },
  indexCheck: { ok: true, consistent: true, missing: [], orphans: [], corrupt: [] },
  categories: [], gapMinutes: 30, conversations: [],
  rounds: [{
    // 旧宿主还会把整串 key 当 scene 返回；显示层必须自己映射（新宿主则已给短名，映射幂等）。
    id: 'r1', key: WX_PRIVATE, kind: 'wechat', scene: WX_PRIVATE, groupName: '',
    startedAt: '2026-12-19T03:18:00.000Z', endedAt: '2026-12-19T03:20:00.000Z',
    messageCount: 3, participants: ['主人'], title: '', titleSource: '', clarity: 10, owner: false, unnamed: true,
    messages: [{ id: 'm1', at: '2026-12-19T03:18:00.000Z', isSelf: false, speaker: '主人', text: '早' }],
  }],
}
const okJson = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data })
const fetchStub = async (url) => {
  const u = String(url)
  if (u.includes('/memory-access')) {
    if (maMode === 'down') return okJson({ ok: false, code: 'CONSOLE_BRIDGE_DOWN', error: '桥接控制台没有响应（QQ 桥接可能没启动）', hint: '先到「开关」页启动 QQ 桥接，再点重试；状态没有改变' }, 503)
    if (maMode === 'error') return okJson({ ok: false, code: 'MEMORY_ACCESS_READ', error: '申请文件读不了', hint: '看诊断日志' }, 500)
    if (maMode === 'corrupt') return okJson({ ok: true, corrupt: true, requests: [], grants: [], stats: statsFor([]), updatedAt: '' })
    const list = maRequests[maMode] ?? []
    return okJson({ ok: true, corrupt: false, requests: list, grants: [], stats: statsFor(list), updatedAt: nowIso })
  }
  if (u.includes('/memory-v2/inject-view')) return okJson({ ok: true, windowMode: 'narrow', layers: {}, total: {} })
  if (u.includes('/memory-v2/index-check')) return okJson({ ok: true, consistent: true, missing: [], orphans: [], corrupt: [] })
  if (u.includes('/memory-v2')) return okJson(memoryFixture)
  return okJson({ ok: true })
}
const run = new Function('window', 'document', 'navigator', 'localStorage', 'fetch', 'AbortSignal', 'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', source)
run(windowStub, documentStub, { clipboard: { writeText: async () => {} }, userAgent: 'node' }, localStorageStub, fetchStub, { timeout: () => ({}) }, { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, setInterval, clearInterval)
const moduleExports = windowStub.__factory((name) => { if (name === 'react') return React; throw new Error(`未预期的 require(${name})`) })
const pages = moduleExports.__pages || {}
const T = moduleExports.__test || {}
const noop = () => {}
const card = (props = {}) => renderWithEffects(React.createElement(T.MemoryAccessOwnerCard, { toast: noop, ...props }))

// A1 桥接没跑：一行中性细条，没有整卡、没有红块
maMode = 'down'
const downHtml = await card()
includes(downHtml, 'data-ma-unavailable="1"', 'A1 桥接断开：中性细条')
includes(downHtml, '桥接没在跑，暂不可用', 'A2 桥接断开：中性文案')
notIncludes(downHtml, 'data-memory-access-card="1"', 'A3 桥接断开：不画整卡')
notIncludes(downHtml, 'data-ma-error', 'A4 桥接断开：不出现红色错误块')
notIncludes(downHtml, 'qbw-err', 'A5 桥接断开：没有错误样式')
includes(downHtml, '重试', 'A6 桥接断开：保留重试')
const downSlim = await card({ slim: true })
includes(downSlim, 'data-memory-access-slim="1"', 'A7 瞬时层桥接断开：仍是细条')
notIncludes(downSlim, 'data-memory-access-card="1"', 'A8 瞬时层桥接断开：不画整卡')

// A9 其它真错误：紧凑卡内错误 + 重试
maMode = 'error'
const errHtml = await card()
includes(errHtml, 'data-memory-access-card="1"', 'A9 其它错误：紧凑卡存在')
includes(errHtml, 'data-ma-compact="1"', 'A10 其它错误：标记为紧凑卡')
includes(errHtml, 'data-ma-error="1"', 'A11 其它错误：卡内错误行')
includes(errHtml, 'MEMORY_ACCESS_READ', 'A12 其它错误：显示 code')
includes(errHtml, '重试', 'A13 其它错误：可重试')

// A14 空列表：整卡不渲染
maMode = 'empty'
const emptyHtml = await card()
ok(String(emptyHtml).trim() === '', 'A14 空列表：整卡不渲染', emptyHtml.slice(0, 120))

// A15 真有 pending：完整卡 + 按钮可用；缺字段有占位
maMode = 'pending'
const pendingHtml = await card()
includes(pendingHtml, 'data-memory-access-card="1"', 'A15 有 pending：展开完整卡')
includes(pendingHtml, '待你处理 2', 'A16 有 pending：数量可见')
includes(pendingHtml, 'data-ma-request="ma-1"', 'A17 有 pending：申请行存在')
includes(pendingHtml, 'data-ma-approve-open="ma-1"', 'A18 有 pending：批准按钮可用')
includes(pendingHtml, 'data-ma-reject="ma-1"', 'A19 有 pending：拒绝按钮可用')
includes(pendingHtml, '（ta 没写想读什么）', 'A20 缺 query：占位而非空白')
includes(pendingHtml, '来自 其他会话', 'A21 缺申请方：占位「其他会话」')
notIncludes(pendingHtml, 'requesterKey', 'A22 完整键不作为正文标签出现')

// A24 缺字段单独一条：占位齐全、时间「—」
maMode = 'missing'
const onlyBadHtml = await card()
includes(onlyBadHtml, '（ta 没写想读什么）', 'A24 缺字段：标题占位')
includes(onlyBadHtml, '来自 微信 · 私聊', 'A25 缺字段：申请方短名')
includes(onlyBadHtml, '—', 'A26 缺字段：时间占位')
notIncludes(onlyBadHtml, 'data-ma-error', 'A27 缺字段：不误报错误')

// A28 仅历史：一行细条 + 可展开，不铺完整卡
maMode = 'history'
const historyHtml = await card()
includes(historyHtml, 'data-ma-idle="1"', 'A28 仅历史：中性细条')
includes(historyHtml, '没有待你处理的申请', 'A29 仅历史：中性文案')
notIncludes(historyHtml, 'data-memory-access-card="1"', 'A30 仅历史：不画完整卡')

// A31 corrupt：中性一行，不是红块
maMode = 'corrupt'
const corruptHtml = await card()
includes(corruptHtml, 'data-ma-corrupt="1"', 'A31 corrupt：中性提示')
includes(corruptHtml, '记录读起来像坏了', 'A32 corrupt：文案')
notIncludes(corruptHtml, 'qbw-warnbox', 'A33 corrupt：不再用一整条警告框')
notIncludes(corruptHtml, 'qbw-err', 'A34 corrupt：不报红')
notIncludes(corruptHtml, 'data-ma-error', 'A35 corrupt：不算读取失败')

// A36 审批能力没被删：源码仍走同一 POST 动作
const maSrc = readUi('11d-memory-access.js')
includes(maSrc, 'action: "approve"', 'A36 批准动作保留')
includes(maSrc, 'action: "reject"', 'A37 拒绝动作保留')
includes(maSrc, '每行 short:/long:/key: 加 id', 'A38 逐条授权保留')
notIncludes(maSrc, 'qbw-warnbox', 'A39 不再使用刺眼警告框')

// C 页面提示：日记中性一行
const panelProps = { qq: {}, setQq: noop, busy: '', setBusy: noop, toast: noop, reload: async () => {}, initialLayer: 'short', currentCharacterId: 'c1', currentCharacterName: '小鲸鱼' }
memDiary = { ok: true, written: false, count: 0, day: '2026-12-20', latestAt: '' }
const missDiaryHtml = await renderWithEffects(React.createElement(pages.MemoryTab, panelProps))
includes(missDiaryHtml, 'data-diary-today="missing"', 'C21 记忆页：今天还没写日记')
includes(missDiaryHtml, '今天还没写', 'C22 记忆页：中性文案')
notIncludes(missDiaryHtml, 'qbw-warnbox', 'C23 记忆页：日记提示不报警')
memDiary = { ok: true, written: true, count: 1, day: '2026-12-20', latestAt: '2026-12-20T09:00:00.000Z' }
const wroteDiaryHtml = await renderWithEffects(React.createElement(pages.MemoryTab, panelProps))
includes(wroteDiaryHtml, 'data-diary-today="written"', 'C24 记忆页：今天已写')
includes(wroteDiaryHtml, '今天已写', 'C25 记忆页：已写文案')

// B UI：短时卡片标题不再拼整串会话键
includes(missDiaryHtml, '微信 · 主人 · ', 'B25 记忆页短时标题为「微信 · 主人」')
notIncludes(missDiaryHtml, 'wechat:wxid_owner:private:wxid_peer · ', 'B26 记忆页标题不含整串会话键')
const titleMatch = /qbw-round-title[^>]*>([^<]*)/.exec(missDiaryHtml)
ok(titleMatch && titleMatch[1].includes('微信 · 主人'), 'B27 短时卡片标题元素内容正确', titleMatch?.[1])
ok(titleMatch && Array.from(titleMatch[1]).length <= 40, 'B28 短时标题短而可读', `${titleMatch?.[1]?.length} 字`)

// 新宿主已给短名时，显示层映射必须幂等（不重复加前缀）。
memoryFixture.rounds[0].scene = '微信 · 主人'
const cleanSceneHtml = await renderWithEffects(React.createElement(pages.MemoryTab, panelProps))
ok(cleanSceneHtml.includes('微信 · 主人 · ') && !cleanSceneHtml.includes('微信 · 微信'), 'B29 已映射 scene 幂等（不重复拼前缀）')

// 渲染期间无异常
ok(renderErrors.length === 0, 'U 离线渲染无 effect 异常', renderErrors.join('；'))

for (const dir of [root, reminderRoot, wroteRoot]) {
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* 临时目录清理失败不影响结果 */ }
}

if (failures.length) {
  console.error(`\n❌ test-p77-fix2-memory 失败 ${failures.length} 项（通过 ${passed}）`)
  process.exit(1)
}
console.log(`\n✅ test-p77-fix2-memory 通过（${passed} 项）`)
