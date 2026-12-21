#!/usr/bin/env node
// @domain mobile
// @fast
// P74-S8 R28：手机端必要入口（生命状态条/闹铃、逐群策略、记忆审批）的离线 DOM 断言；不连网关、不写 data。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const MOBILE = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'mobile')
let passed = 0
const failures = []
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`) }
  else { failures.push(label); console.error(`❌ ${label} ${extra}`) }
}
const includes = (text, needle, label) => ok(String(text).includes(needle), label)
const waits = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

// ── 最小 DOM（只覆盖这些页面用到的 API）─────────────────────────────────────
class FakeEl {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase(); this.children = []; this.parentNode = null
    this.className = ''; this._text = ''; this.attrs = {}; this.listeners = {}
    this.value = ''; this.checked = false; this.hidden = false; this.disabled = false; this.isConnected = true
  }
  get firstChild() { return this.children[0] || null }
  get textContent() { return `${this._text}${this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join('')}` }
  set textContent(v) { this._text = String(v); this.children = [] }
  append(...nodes) {
    for (const n of nodes) {
      if (n == null) continue
      if (typeof n === 'string') { this.children.push(n); continue }
      n.parentNode = this; n.isConnected = this.isConnected; this.children.push(n)
    }
  }
  appendChild(n) { this.append(n); return n }
  removeChild(n) { const i = this.children.indexOf(n); if (i >= 0) this.children.splice(i, 1); n.parentNode = null; return n }
  replaceChild(next, prev) { const i = this.children.indexOf(prev); if (i >= 0) { next.parentNode = this; this.children[i] = next } return prev }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') this.id = String(v); if (k === 'disabled') this.disabled = true }
  getAttribute(k) { return this.attrs[k] ?? null }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) }
  dispatch(type) { for (const fn of this.listeners[type] || []) fn({ target: this, preventDefault() {}, stopPropagation() {} }) }
  click() { if (this.disabled) return; this.dispatch('click') }
  contains(node) { if (!node) return false; if (node === this) return true; return this.children.some((c) => typeof c !== 'string' && c.contains(node)) }
  get classList() { return { contains: (c) => String(this.className).split(/\s+/).includes(c) } }
}
globalThis.document = {
  hidden: false, activeElement: null,
  createElement: (tag) => new FakeEl(tag),
  getElementById: () => null,
}
function walk(node, out = []) {
  if (!node || typeof node === 'string') return out
  out.push(node)
  for (const c of node.children || []) walk(c, out)
  return out
}
const byId = (root, id) => walk(root).find((n) => n.id === id || n.attrs?.id === id)
const byText = (root, text) => walk(root).find((n) => n.tagName === 'BUTTON' && n.textContent.trim() === text)
const byClass = (root, cls) => walk(root).filter((n) => String(n.className || '').split(/\s+/).includes(cls))
const byAria = (root, label) => walk(root).find((n) => n.attrs?.['aria-label'] === label)

const lifeMod = await import(pathToFileURL(path.join(MOBILE, 'life-card.js')).href)
const memoryMod = await import(pathToFileURL(path.join(MOBILE, 'pages', 'memory-access.js')).href)
const gsMod = await import(pathToFileURL(path.join(MOBILE, 'pages', 'group-settings.js')).href)

// ── 1. 生命状态条：倒计时 / 立刻唤醒 / 闹铃新增改取消 / 离线安全 ─────────────────
const now = Date.now()
const nextAt = now + 5 * 60 * 1000 + 4000
const lifeState = {
  ok: true, state: 'sleeping', awake: false, sleeping: true, alarmCount: 1,
  alarms: [{ id: 'alarm-1', kind: 'once', at: nextAt, label: '午睡', status: 'pending', enabled: true }],
}
const calls = []
async function fakeRequest(payload) {
  calls.push(payload)
  if (payload.action === 'life.status') return { ...lifeState }
  if (payload.action === 'life.wakeNow') { lifeState.state = 'awake'; lifeState.sleeping = false; return { ok: true, action: 'life', op: 'wakeNow' } }
  if (payload.action === 'life.alarmAdd') {
    lifeState.alarms.push({ id: 'alarm-2', status: 'pending', enabled: true, ...payload.alarm })
    return { ok: true, action: 'life', op: 'alarmAdd' }
  }
  if (payload.action === 'life.alarmUpdate') return { ok: true, action: 'life', op: 'alarmUpdate' }
  if (payload.action === 'life.alarmCancel') { lifeState.alarms = lifeState.alarms.filter((a) => a.id !== payload.alarmId); return { ok: true, action: 'life', op: 'alarmCancel' } }
  if (payload.action === 'life.alarmList') return { ok: true, action: 'life', op: 'alarmList', alarms: lifeState.alarms }
  return { ok: true }
}
const lifeRoot = new FakeEl('section')
const notes = []
const lifeCard = lifeMod.createLifeCard({ root: lifeRoot, request: fakeRequest, isReady: () => true, getCharacterId: () => 'char-life-1', pollMs: 999999, toast: (text, kind) => notes.push({ text, kind }) })
await waits(5)
let lifeText = lifeRoot.textContent
ok(calls.length > 0 && calls.every((c) => c.characterId === 'char-life-1'), '手机生命条：每个 life.* 请求都带当前角色 characterId（生命状态属于当前运行身份）')
ok(lifeText.includes('正在睡') && /还有 \d{2}:\d{2}/.test(lifeText), '手机生命条：睡眠态 + 剩余睡眠倒计时（MM:SS）', lifeText.slice(0, 80))
ok(lifeText.includes('下次 ') && lifeText.includes('闹铃 1'), '手机生命条：闹铃数/下次时间常显')
ok(byId(lifeRoot, 'life-wake')?.textContent.includes('立刻唤醒'), '手机生命条：睡眠时按钮写「立刻唤醒」')
ok(byId(lifeRoot, 'life-count')?.attrs?.id === 'life-count', '手机生命条：倒计时节点 id=life-count（每秒更新）')
byId(lifeRoot, 'life-wake').click(); await waits(5)
ok(calls.some((c) => c.action === 'life.wakeNow'), '手机立刻唤醒：走加密信封 life.wakeNow')
await waits(5)
ok(lifeRoot.textContent.includes('醒着') && byId(lifeRoot, 'life-wake').textContent.includes('叫一下'), '手机生命条：醒着后按钮变「叫一下」（不强制唤醒语义）')

// 打开闹铃管理 → 新增
byId(lifeRoot, 'life-alarms-toggle').click(); await waits(1)
ok(lifeRoot.textContent.includes('新增闹铃') && lifeRoot.textContent.includes('午睡'), '手机闹铃：列表 + 新增表单出现')
const atInput = walk(lifeRoot).find((n) => n.tagName === 'INPUT' && n.attrs.type === 'datetime-local')
atInput.value = '2030-01-02T03:04'; atInput.dispatch('input')
const labelInput = byAria(lifeRoot, '闹铃备注'); labelInput.value = '喝水'; labelInput.dispatch('input')
byId(lifeRoot, 'life-alarm-save').click(); await waits(10)
const addCall = calls.find((c) => c.action === 'life.alarmAdd')
ok(Boolean(addCall) && addCall.alarm.kind === 'once' && addCall.alarm.at === new Date('2030-01-02T03:04').getTime() && addCall.alarm.label === '喝水', '手机闹铃：datetime-local 本地时区→epoch 毫秒，走 life.alarmAdd')

// 编辑（新增后表单仍开着）
const editBtn = byText(lifeRoot, '改'); editBtn.click(); await waits(1)
ok(lifeRoot.textContent.includes('改闹铃') && lifeRoot.textContent.includes('保存修改'), '手机闹铃：点「改」进入编辑表单')
const kindSel = byAria(lifeRoot, '闹铃类型'); kindSel.value = 'daily'; kindSel.dispatch('change'); await waits(1)
const timeInput = byAria(lifeRoot, '每日闹铃时间'); timeInput.value = '07:30'; timeInput.dispatch('input')
const label2 = byAria(lifeRoot, '闹铃备注'); label2.value = '早起'; label2.dispatch('input')
byText(lifeRoot, '保存修改').click(); await waits(10)
const upd = calls.find((c) => c.action === 'life.alarmUpdate')
ok(Boolean(upd) && upd.alarmId === 'alarm-1' && upd.patch.kind === 'daily' && upd.patch.hour === 7 && upd.patch.minute === 30, '手机闹铃：编辑走 life.alarmUpdate（每日 hour/minute）')

// 取消
await waits(1)
const alarmRow = walk(lifeRoot).find((n) => n.attrs?.['data-alarm-id'] === 'alarm-1')
const cancelBtn = alarmRow ? walk(alarmRow).find((n) => n.tagName === 'BUTTON' && n.textContent.trim() === '取消') : null
if (cancelBtn) { cancelBtn.click(); await waits(10) }
ok(calls.some((c) => c.action === 'life.alarmCancel'), '手机闹铃：取消走 life.alarmCancel')

// 离线/失败安全
const offRoot = new FakeEl('section')
const offCard = lifeMod.createLifeCard({ root: offRoot, request: async () => { throw Object.assign(new Error('offline'), { code: 'MOBILE_OFFLINE' }) }, isReady: () => true, pollMs: 999999, toast: () => {} })
await waits(5)
ok(offRoot.textContent.includes('不影响聊天') || offRoot.textContent.includes('没刷新'), '手机生命条：接口失败只显示可读提示，不阻塞聊天', offRoot.textContent.slice(0, 80))
const notReadyRoot = new FakeEl('section')
const notReadyCard = lifeMod.createLifeCard({ root: notReadyRoot, request: async () => ({ ok: true }), isReady: () => false, pollMs: 999999, toast: () => {} })
await waits(5)
ok(notReadyRoot.textContent.includes('连上电脑后显示 ta 的状态') && notReadyRoot.textContent.includes('不影响聊天'), '手机生命条：未连电脑时不发请求，只提示')
lifeCard.destroy(); offCard.destroy(); notReadyCard.destroy()
ok(fs.readFileSync(path.join(MOBILE, 'life-card.js'), 'utf8').includes('clearInterval(ticking)') && fs.readFileSync(path.join(MOBILE, 'life-card.js'), 'utf8').includes('clearInterval(polling)'), '手机生命条：destroy 清理两个定时器')

// ── 2. 工具抽屉记忆审批卡 ───────────────────────────────────────────────────────
const maRequests = []
const maFixture = {
  ok: true, action: 'memoryAccess', op: 'list',
  stats: { pendingOwner: 1, activeGrants: 0, consumedGrants: 0 }, corrupt: false,
  requests: [
    { id: 'ma-1', status: 'pending-owner', query: '上次约的画展', reason: '群友问起', requesterKey: 'group:123', createdAt: new Date(now - 60000).toISOString(), ownerAskedAt: new Date(now - 30000).toISOString() },
    { id: 'ma-0', status: 'denied', query: '旧申请', requesterKey: 'wechat:wx:group:r', createdAt: new Date(now - 86400000).toISOString() },
  ],
}
const maHost = new FakeEl('div')
const maView = memoryMod.createMemoryAccessView({
  toast: () => {},
  onAction: async (action, body) => {
    maRequests.push({ action, body })
    if (action === 'memoryAccess.list') return { ...maFixture }
    return { ok: true, action: 'memoryAccess', op: 'ok' }
  },
})
maView.render(maHost); await waits(10)
ok(maHost.textContent.includes('跨会话记忆审批') && maHost.textContent.includes('上次约的画展') && maHost.textContent.includes('待你处理 1 条'), '手机记忆审批：标题/待处理数/申请元数据可见')
ok(maRequests.some((r) => r.action === 'memoryAccess.list' && r.body?.payload?.limit === 30), '手机记忆审批：列表走 memoryAccess.list（payload 形状）')
ok(maHost.textContent.includes('只显示申请元数据') && !maHost.textContent.includes('grant.content'), '手机记忆审批：只显示元数据、不显示正文')
walk(maHost).find((n) => n.attrs?.['data-ma-approve-open'] === 'ma-1').click(); await waits(1)
ok(Boolean(walk(maHost).find((n) => n.attrs?.['data-ma-form'] === 'ma-1')), '手机记忆审批：批准表单打开（可点名条目/限定文本）')
walk(maHost).find((n) => n.attrs?.['data-ma-approve'] === '1').click(); await waits(5)
ok(maHost.textContent.includes('不会自动给 ta 全部') && !maRequests.some((r) => r.action === 'memoryAccess.approve'), '手机记忆审批：空条目/空文本被前端拦截，不自动给全部')
const itemsTA = byAria(maHost, '批准的记忆条目'); itemsTA.value = 'long:abc\nshort:r1#m2'; itemsTA.dispatch('input')
const replyIn = byAria(maHost, '审批回复'); replyIn.value = '就这些'; replyIn.dispatch('input')
walk(maHost).find((n) => n.attrs?.['data-ma-approve'] === '1').click(); await waits(10)
const appr = maRequests.find((r) => r.action === 'memoryAccess.approve')
ok(Boolean(appr) && appr.body.payload.requestId === 'ma-1' && appr.body.payload.items.length === 2 && appr.body.payload.items[1].messageId === 'm2' && appr.body.payload.ownerAnswer === '就这些' && appr.body.payload.text === '', '手机记忆审批：批准带显式条目 + messageId + 回复，走 memoryAccess.approve')
await waits(5)
const rej = walk(maHost).find((n) => n.attrs?.['data-ma-reject'] === 'ma-1'); rej.click(); await waits(10)
ok(maRequests.some((r) => r.action === 'memoryAccess.reject' && r.body.payload.requestId === 'ma-1'), '手机记忆审批：拒绝走 memoryAccess.reject')

// ── 3. 群设置逐群策略：默认 called/主动关、只走 group.policy-* ────────────────────
const gsCalls = []
const gsRoot = new FakeEl('section')
const room = { id: 'room-1', name: '周末群', members: [{ id: 'c1', name: '小鲸' }], settings: {}, hasAvatar: false, myAlias: '', remark: '' }
const page = gsMod.createGroupSettingsPage({
  root: gsRoot, getRoom: () => room, getCharacters: () => [{ id: 'c1', name: '小鲸' }], getLocal: () => ({}), getMediaCounts: () => ({ image: 0, file: 0 }),
  onAction: async (action, payload) => {
    gsCalls.push({ action, payload })
    if (action === 'group.policy-list') return { ok: true, action: 'group.policy-list', key: 'mobile:group:room-1', members: [{ characterId: 'c1', configured: false, policy: null }] }
    if (action === 'group.policy-set') return { ok: true, action: 'group.policy-set', key: 'mobile:group:room-1' }
    return { ok: true }
  },
})
page.render(); await waits(15)
ok(gsCalls.some((c) => c.action === 'group.policy-list' && c.payload.roomId === 'room-1' && c.payload.characterId === undefined), '手机群设置：读取逐群策略走 group.policy-list（仅群 id）')
ok(gsRoot.textContent.includes('逐群策略（仅主人）') && gsRoot.textContent.includes('默认 called · 主动关'), '手机群设置：逐群策略卡可见，默认 called/主动关')
ok(Boolean(byAria(gsRoot, '小鲸 的群模式')) && gsRoot.textContent.includes('主人暗号（只有主人能设）') && gsRoot.textContent.includes('主动时段'), '手机群设置：模式/暗号/主动开关/时段控件都在')
const modeSel = byAria(gsRoot, '小鲸 的群模式'); modeSel.value = 'online'; modeSel.dispatch('change')
const aliasesI = byAria(gsRoot, '小鲸 的名字/别名'); aliasesI.value = '小鲸，鲸鲸'; aliasesI.dispatch('input')
const codeI = byAria(gsRoot, '小鲸 的主人暗号'); codeI.value = '芝麻开门'; codeI.dispatch('input')
const proCheck = byAria(gsRoot, '小鲸 主动开话题'); proCheck.checked = true; proCheck.dispatch('change')
const winI = byAria(gsRoot, '小鲸 主动时段'); winI.value = '09:00-12:00，19:00-22:00'; winI.dispatch('input')
const dailyI = byAria(gsRoot, '小鲸 主动每日上限'); dailyI.value = '5'; dailyI.dispatch('input')
walk(gsRoot).find((n) => n.attrs?.['data-policy-save'] === 'c1').click(); await waits(15)
const setCall = gsCalls.find((c) => c.action === 'group.policy-set')
ok(Boolean(setCall) && setCall.payload.characterId === 'c1' && setCall.payload.roomId === 'room-1', '手机群设置：保存走 group.policy-set（带 roomId + characterId）')
const saved = setCall?.payload?.policy || {}
ok(saved.mode === 'online' && Array.isArray(saved.aliases) && saved.aliases.length === 2 && saved.codewords?.[0] === '芝麻开门' && saved.proactive?.enabled === true && saved.proactive?.windows?.length === 2 && saved.proactive?.dailyMax === 5, '手机群设置：保存体含 mode/aliases/codewords/proactive.enabled/windows/dailyMax', JSON.stringify(saved))

// 非主人层面：手机端没有“普通群成员改策略”的入口，所有策略动作都在主人工具抽屉/群设置页（仅配对设备可达）。
const appSrc = fs.readFileSync(path.join(MOBILE, 'app.js'), 'utf8')
const gsSrc = fs.readFileSync(path.join(MOBILE, 'pages', 'group-settings.js'), 'utf8')
const charSrc = fs.readFileSync(path.join(MOBILE, 'pages', 'character.js'), 'utf8')
ok(!appSrc.includes('createLifeCard') && !appSrc.includes('chat-life') && charSrc.includes("import { createLifeCard } from '../life-card.js'") && appSrc.includes('life: {') && appSrc.includes("characterPageRef?.life?.()?.refresh()"), 'P77-S10：生命条搬到角色页「状态」页签；app 只在角色页注入网关并在连上/回前台时刷新')
ok(appSrc.includes('memoryAccess: {') && appSrc.includes("onAction: (action, body) => request({ action, ...(body && typeof body === 'object' ? body : {}) })"), '手机 app：工具抽屉记忆审批走加密信封 request')
ok(gsSrc.includes("onAction('group.policy-list'") && gsSrc.includes("onAction('group.policy-set'") && gsSrc.includes('group.policy-set'), '手机群设置：只调用 group.policy-list/set（owner 加密动作）')
ok(!fs.readFileSync(path.join(MOBILE, 'index.html'), 'utf8').includes('id="chat-life"'), 'P77-S10：手机 index.html 的聊天页不再预留生命条容器')
ok(fs.readFileSync(path.join(MOBILE, 'mobile.css'), 'utf8').includes('.life-card{') && fs.readFileSync(path.join(MOBILE, 'mobile.css'), 'utf8').includes('.gs-policy-row{') && fs.readFileSync(path.join(MOBILE, 'mobile.css'), 'utf8').includes('.ma-row{'), '手机 CSS：生命条/逐群策略/记忆审批样式存在')
const chatSrc = fs.readFileSync(path.join(MOBILE, 'pages', 'chat.js'), 'utf8')
ok(!chatSrc.includes('typing-indicator') && !chatSrc.includes('msg-typing') && chatSrc.includes('ta 正在输入…') && chatSrc.includes('setTyping'), 'P77-S10：手机聊天 typing 只在顶部状态模型（不再有底部 typing 行）')

console.log(`\n${failures.length ? '✗' : '✓'} test-p74-s8-mobile：${passed} 项通过，${failures.length} 项失败`)
if (failures.length) { console.error(failures.join('\n')); process.exit(1) }
process.exit(0)
