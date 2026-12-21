#!/usr/bin/env node
/**
 * P52-R15 只读验收体检（重启后跑；不写任何文件）。
 *
 *   node scripts/verify-p52-r15.mjs
 *
 * 检查：F1 命令截断/0163 重派、F2 QQ 口径/registry、F3 整理草稿、F4 主循环状态/僵尸命令、F5 看点、
 * bili-memory 身份、prompt 自定义 qq-checklist。失败只说明还没重启/还没跑，不改数据。
 */
import fs from 'node:fs'
import path from 'node:path'
import { dataPaths, resolveDataHome } from '../../src/data-home.js'

const data = dataPaths(resolveDataHome())
const root = data.program
const charRoot = data.characters
const current = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(charRoot, 'current.json'), 'utf8')) } catch { return {} }
})()
const charId = String(current.id ?? '').trim()
const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail: String(detail ?? '') })
}
function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}
function text(file) {
  try { return fs.readFileSync(file, 'utf8') } catch { return '' }
}

check('当前角色', Boolean(charId), charId || 'current.json 没有 id')
if (!charId) {
  console.log(JSON.stringify({ ok: false, checks }, null, 2))
  process.exit(2)
}
const charDir = path.join(charRoot, charId)
const memory = path.join(charDir, 'memory-v2')
const subsystems = path.join(charDir, 'subsystems')

// F1：源码/命令
const scheduler = text(path.join(root, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'scheduler.js'))
check('F1 命令上限存在', scheduler.includes('COMMAND_PROMPT_MAX'), 'scheduler.js')
check('F1 wakeForCommand 不再 2000 截断', !/wakeForCommand[\s\S]{0,2500}slice\(0, 2000\)/.test(scheduler), '检查 wakeForCommand 附近')
check('F1 命令领行', scheduler.includes('本次命令') || scheduler.includes('COMMAND_PROMPT'), '调度器')
const commands = readJson(path.join(subsystems, 'commands.json'), { items: [] })
const items = Array.isArray(commands?.items) ? commands.items : []
const running = items.filter((item) => item.state === 'running')
const c0163 = items.find((item) => item.id === 'cmd-20261205-0163') || null
check('F1 0163 已离开 running（done/failed）', Boolean(c0163) && c0163.state !== 'running', c0163 ? `state=${c0163.state}` : '没有 0163')
check('F4 旧 QQ 僵尸不再 running', !running.some((item) => String(item.id).startsWith('cmd-20261129-') || String(item.id).startsWith('cmd-20261201-')), running.map((item) => item.id).join(',') || '无 running')

// F2：prompt/state
const store = readJson(path.join(charDir, 'prompt-modules.json'), { segments: {} })
const qqChecklist = String(store?.segments?.['qq-checklist']?.body ?? '')
check('F2 真实 qq-checklist 去旧口径', !qqChecklist.includes('别处记忆读不到是隔离') && qqChecklist.includes('别处最近动静会自动带'), `registry=${store?.registryVersion ?? '?'}`)
const state = readJson(path.join(subsystems, 'state.json'), {})
check('F2/F1 B站 primed 版本 ≥34', Number(state?.biliPrimedPromptVersion) >= 34, `biliPrimedPromptVersion=${state?.biliPrimedPromptVersion ?? '?'}`)
check('F2 主循环 promptDay 今日', String(state?.mainPromptDay ?? '') === new Date().toLocaleDateString('sv-SE'), `mainPromptDay=${state?.mainPromptDay ?? '?'}`)
check('F4 主循环状态归位', ['waiting', 'idle', 'working', 'running', 'handing-off'].includes(String(state?.kernel?.phase ?? '')), `phase=${state?.kernel?.phase ?? '?'} / waitingSince=${state?.mainWaitingSince ?? '?'}`)

// F3：草稿
const consolidationDir = path.join(charDir, '_work', 'consolidation')
const drafts = (() => {
  try { return fs.readdirSync(consolidationDir).filter((name) => name.endsWith('.json')).sort().reverse() } catch { return [] }
})()
let draftOk = false
let draftDetail = '没有草稿'
if (drafts.length) {
  const d = readJson(path.join(consolidationDir, drafts[0]), {})
  const exps = Array.isArray(d.experiences) ? d.experiences : []
  draftOk = exps.length > 0 && exps.every((x) => x?.sourceKind || x?.sourceId || x?.source)
  draftDetail = `${drafts[0]} status=${d.status ?? '?'} experiences=${exps.length}`
}
check('F3 最新草稿带 source', draftOk, draftDetail)

// F5：旧 B站 看点 / bili-memory
const short = text(path.join(memory, 'short-term.jsonl')).split(/\r?\n/).filter(Boolean).map((line) => {
  try { return JSON.parse(line) } catch { return null }
}).filter(Boolean)
const bili = short.filter((item) => item.key === 'bili')
const withBv = bili.filter((item) => String(item.text ?? '').includes('｜BV'))
const withLook = bili.filter((item) => String(item.text ?? '').includes('｜看点'))
check('F5 旧 B站 至少 16 条看点', withLook.length >= 16, `bili=${bili.length} bv=${withBv.length} look=${withLook.length}`)
const biliMemory = text(path.join(data.state, 'bili-memory.md'))
const biliMidOk = biliMemory.includes('mid 3494363829111436')
check('数据 bili-memory 身份正确', biliMidOk, biliMidOk ? 'mid 正确' : (biliMemory.includes('mid 未知') ? '仍是 mid 未知，需从 zip 恢复' : '未见 mid'))

// 日志：是否已重启加载
const pluginLog = text(path.join(data.state, '..', 'plugin.log'))
const lastActivate = [...pluginLog.matchAll(/已激活 v[\d.]+/g)].pop()
check('宿主有激活记录', Boolean(lastActivate), lastActivate ? 'plugin.log' : 'plugin.log 无激活')

const ok = checks.every((item) => item.ok)
console.log(`P52-R15 体检：${ok ? 'PASS' : 'FAIL'}（${checks.filter((x) => x.ok).length}/${checks.length}）`)
for (const item of checks) console.log(`  ${item.ok ? '✅' : '❌'} ${item.name}${item.detail ? ` — ${item.detail}` : ''}`)
if (!ok) {
  console.log('\n提示：先完全退出 DSH 再打开，并在开关页打开主循环 + B站；B站 0163 在启动 3 秒后自动重派，仍在 running 就等 30–60 秒再跑本脚本。')
  process.exit(1)
}
