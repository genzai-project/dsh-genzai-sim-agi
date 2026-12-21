// 「她的一天」—— 让主人看得见她做了什么（可见性层，2026-10-14 主人问"我怎么知道她做了什么"）
//
// 用法:
//   node diary.mjs show [--days 1]      人读摘要：今天看了什么 / 想了什么 / 发了什么 / 额度还剩多少
//   node diary.mjs show --private       只看私人那本（偏好校准/真实心情；不混进公开摘要）
//   node diary.mjs write --book public|private --text "…"   给那本日记追加一段（带时间标题）
//   node diary.mjs log <kind> [--target X] [--note "…"]   记一条结构化事件到 ~/.dsh/surfcore/bili/whale-log.jsonl
//   node diary.mjs tail [--n 20]        最近的结构化事件
//
// 三个数据源（各司其职）：
//   ~/.dsh/surfcore/bili/whale-diary.md      叙事（她自己的话：看过的、想法池、谁回过她）—— 给人读
//   ~/.dsh/surfcore/bili/whale-diary-private.md  私人那本（偏好校准/真实心情）—— 只在 show --private 出现
//   ~/.dsh/surfcore/bili/quota.json      发言账（每条对外发言，含"自主/主人授权"标记）—— 给闸门与审计用
//   ~/.dsh/surfcore/bili/whale-log.jsonl     事件流（看/想/发/被回… 结构化）—— 给程序与其他端用
//
// 关键约定（写进 AGENTS.md）：**自主发言之后必须主动通知主人**（notify_wechat），
// 因为"她自己决定的对外动作"必须让主人事后可见 —— 这是 B 档能成立的前提。
import { accountBili, biliState, biliStateDir } from '../lib/state-paths.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { config } from '../lib/config.mjs'

const argv = process.argv.slice(2)
// 设置页的「日记总开关」真的生效（2026-10-18 修）：关掉就什么都不记
if (config().diary?.enabled === false) { console.log('（日记总开关关着 —— 这次不记）'); process.exit(0) }
const cmd = argv[0]
const opt = {}
for (let i = 1; i < argv.length; i += 1) {
  if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[i + 1]?.startsWith('--') ? true : argv[++i]
  else if (!opt._a) opt._a = argv[i]
}
const HOME = (process.env.USERPROFILE || process.env.HOME || '/')
const DIARY = biliState('whale-diary.md')
const PRIVATE_DIARY = biliState('whale-diary-private.md')
const QUOTA = biliState('quota.json')
const LOG = biliState('whale-log.jsonl')
const MAX_BOOK_BYTES = 256 * 1024
const today = () => new Date().toLocaleDateString('sv-SE')
const hhmm = (iso) => String(iso).slice(11, 16)

if (cmd === 'write') {
  const book = String(opt.book ?? '').trim()
  const file = book === 'public' ? DIARY : book === 'private' ? PRIVATE_DIARY : ''
  if (!file) { console.error('用法: node diary.mjs write --book public|private --text "…"'); process.exit(2) }
  const text = String(opt.text ?? '').replace(/\r\n/g, '\n').trim()
  if (!text) { console.error('write 需要 --text "…"（这一趟想写的话）'); process.exit(2) }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  let size = 0
  try { size = fs.statSync(file).size } catch {}
  if (size > MAX_BOOK_BYTES) {
    console.error(`这本日记已经 ${(size / 1024).toFixed(0)}KB，超过 ${MAX_BOOK_BYTES / 1024}KB；先在设置页/手动归档再写。`)
    process.exit(3)
  }
  const at = new Date()
  const stamp = `${at.toLocaleDateString('sv-SE')} ${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
  fs.appendFileSync(file, `\n## ${stamp}\n\n${text}\n`, 'utf8')
  console.log(`已写入${book === 'private' ? '私人' : '公开'}日记（${text.length} 字）`)
  process.exit(0)
}

if (cmd === 'log') {
  const kind = opt._a ?? 'event'
  fs.mkdirSync(path.dirname(LOG), { recursive: true })
  fs.appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), kind, target: opt.target ?? null, note: opt.note ?? null }) + '\n')
  console.log(`已记：${kind}${opt.target ? ' → ' + opt.target : ''}`)
  process.exit(0)
}

if (cmd === 'tail') {
  const n = Number(opt.n ?? 20)
  let lines = []
  try { lines = fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean) } catch {}
  if (!lines.length) { console.log('（还没有事件记录）'); process.exit(0) }
  for (const l of lines.slice(-n)) {
    try { const e = JSON.parse(l); console.log(`  ${String(e.at).slice(0, 16).replace('T', ' ')}  ${e.kind}  ${e.target ?? ''}  ${e.note ?? ''}`) }
    catch { console.log('  ' + l) }
  }
  process.exit(0)
}

if (cmd === 'show' && (opt.private === true || argv.includes('--private'))) {
  let text = ''
  try { text = fs.readFileSync(PRIVATE_DIARY, 'utf8') } catch {}
  if (!text.trim()) { console.log('（私人日记还是空的）'); process.exit(0) }
  console.log(`════════ 私人日记（只给主人看）════════\n`)
  console.log(text.trim().slice(-20000))
  process.exit(0)
}

if (cmd === 'show' || !cmd) {
  const days = Number(opt.days ?? 1)
  const since = new Date(Date.now() - (days - 1) * 86400000).toLocaleDateString('sv-SE')
  const title = config().persona?.diaryTitle ?? '今日摘要'
  console.log(`════════ ${title}（${since} ~ ${today()}）════════\n`)

  // ① 叙事部分：解析日记
  let text = ''
  try { text = fs.readFileSync(DIARY, 'utf8') } catch { console.log(`（读不到日记 ${DIARY}）`) }
  if (text) {
    const sections = {}
    let cur = null
    for (const line of text.split('\n')) {
      const h = line.match(/^##\s+(.+)$/)
      if (h) { cur = h[1].trim(); sections[cur] = []; continue }
      if (cur) sections[cur].push(line)
    }
    // 看过的：表格里日期匹配的
    const seenKey = Object.keys(sections).find((k) => k.includes('看过')) ?? ''
    const rows = (sections[seenKey] ?? []).filter((l) => l.startsWith('|') && !/^\|\s*-+/.test(l) && !l.includes('| 时间 |'))
    const hit = rows.filter((r) => r.includes(since) || r.includes(today()))
    console.log(`【看过 ${hit.length} 条】`)
    for (const r of hit) {
      const c = r.split('|').map((s) => s.trim()).filter(Boolean)
      console.log(`  · ${c[2] ?? c[0]}  ${String(c[3] ?? '').slice(0, 46)}`)
      if (c[4]) console.log(`      她的想法：${String(c[4]).slice(0, 120)}`)
    }
    // 想法池
    const wantKey = Object.keys(sections).find((k) => k.includes('想说')) ?? ''
    const wants = (sections[wantKey] ?? []).filter((l) => l.trim().startsWith('-') && !/^-\s*（空/.test(l.trim()))
    console.log(`\n【想说但还没说 ${wants.length} 条】`)
    for (const w of wants) console.log('  ' + w.trim().replace(/^-\s*/, '  · ').slice(0, 150))
  }

  // ② 发言账（她真的对外说了什么）
  console.log('\n【对外发言（今天）】')
  try {
    const q = JSON.parse(fs.readFileSync(QUOTA, 'utf8'))
    const todayLog = (q.log ?? []).filter((x) => String(x.at).startsWith(today()))
    const auto = todayLog.filter((x) => x.auto).length
    console.log(`  共 ${todayLog.length} 条（自主 ${auto}/${q.daily}，主人授权 ${todayLog.length - auto}）`)
    for (const x of todayLog) console.log(`  · ${hhmm(x.at)}  ${x.type}${x.auto ? '（自主）' : ''}  ${x.target ?? ''}  ${x.note ?? ''}`)
    if (!todayLog.length) console.log('  （今天一条都没发）✓')
  } catch { console.log('  （还没有发言记录 —— 发第一条时 `quota record` 会自动建 quota.json）✓') }

  // ③ 事件流
  console.log('\n【最近事件】')
  let lines = []
  try { lines = fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean) } catch {}
  if (!lines.length) console.log('  （还没有事件记录 —— `diary log` 会往这里写）')
  for (const l of lines.slice(-6)) {
    try { const e = JSON.parse(l); console.log(`  · ${String(e.at).slice(5, 16).replace('T', ' ')}  ${e.kind}  ${e.target ?? ''}  ${e.note ?? ''}`) } catch {}
  }
  console.log('\n（她是主动来找你的：自主发言后必须 notify_wechat —— 见 AGENTS.md「日子」一节）')
  process.exit(0)
}

console.log('用法: node diary.mjs show [--days 1] | show --private | write --book public|private --text "…" | log <kind> [--target X] [--note "…"] | tail [--n 20]')
