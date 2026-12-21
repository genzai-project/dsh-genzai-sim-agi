#!/usr/bin/env node
/**
 * @file scripts/migrate-video-data.mjs
 * @role P53-R4：把旧视频数据**复制**到新根（只复制不删除、不覆盖不同文件、可 dry-run/verify）。
 * @exports buildMigrationPlan, applyMigration, verifyMigration, formatPlan
 * @note 默认 `--dry-run`：只读清单，不建目录、不写文件。
 *       `--apply`：复制 `<数据根>/shots`→`<数据根>/video/shots`、`<数据根>/videos`→`<数据根>/video/videos`、
 *       角色 `bili/watch-history*.jsonl`→`video/`；写 `data/backups/video-migration-<ts>/manifest.json`
 *       与 `data/video/.migration.json`；冲突（目标已存在且 sha 不同）列出并跳过。
 *       `--verify`：按源文件逐项比对目标存在/大小/sha256，不一致列出并 exit 1。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { resolveDataHome, dataPaths } from '../../../src/data-home.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_HOME = () => dataPaths(resolveDataHome()).home

function sha256File(file) {
  try {
    const hash = crypto.createHash('sha256')
    const fd = fs.openSync(file, 'r')
    const buf = Buffer.alloc(1024 * 1024)
    try {
      let n
      while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n))
    } finally {
      fs.closeSync(fd)
    }
    return hash.digest('hex')
  } catch {
    return ''
  }
}

function statFile(file) {
  try {
    const st = fs.lstatSync(file)
    return st.isFile() ? st : null
  } catch {
    return null
  }
}

function walkFiles(dir, depth = 0) {
  const out = []
  if (depth > 8) return out
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) { out.push(...walkFiles(full, depth + 1)); continue }
    if (!entry.isFile()) continue
    const st = statFile(full)
    if (st) out.push({ source: full, bytes: st.size })
  }
  return out
}

function rel(base, file) {
  return path.relative(base, file).split(path.sep).join('/')
}

/**
 * 只读清单：源/目标、文件数、字节、冲突（目标已存在且 sha 不同）。
 * @param {{home?:string, charactersDir?:string, now?:Date}} [opts]
 */
export function buildMigrationPlan({ home = '', charactersDir = '', now = new Date() } = {}) {
  const base = path.resolve(String(home || DEFAULT_HOME()))
  const chars = path.resolve(String(charactersDir || path.join(base, 'characters')))
  const ts = now.toISOString().replace(/[:.]/g, '-').replace('T', 'T').replace('Z', 'Z')
  const sources = [
    { id: 'shots', from: path.join(base, 'shots'), to: path.join(base, 'video', 'shots') },
    { id: 'videos', from: path.join(base, 'videos'), to: path.join(base, 'video', 'videos') },
  ]
  const groups = []
  for (const source of sources) {
    const files = []
    for (const item of walkFiles(source.from)) {
      const target = path.join(source.to, rel(source.from, item.source))
      const exists = Boolean(statFile(target))
      let status = 'copy'
      let sha256 = ''
      if (exists) {
        sha256 = sha256File(item.source)
        const targetSha = sha256File(target)
        status = sha256 && targetSha === sha256 ? 'exists' : 'conflict'
      }
      files.push({ source: item.source, target, bytes: item.bytes, status, ...(sha256 ? { sha256 } : {}) })
    }
    groups.push({
      id: source.id,
      from: source.from,
      to: source.to,
      exists: fs.existsSync(source.from),
      files,
      bytes: files.reduce((sum, file) => sum + file.bytes, 0),
      conflicts: files.filter((file) => file.status === 'conflict').length,
      already: files.filter((file) => file.status === 'exists').length,
    })
  }
  const history = []
  let charEntries = []
  try { charEntries = fs.readdirSync(chars, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !entry.isSymbolicLink()) } catch {}
  for (const entry of charEntries) {
    const fromDir = path.join(chars, entry.name, 'bili')
    const toDir = path.join(chars, entry.name, 'video')
    let names = []
    try { names = fs.readdirSync(fromDir).filter((name) => /^watch-history(?:\.1)?\.jsonl$/.test(name)) } catch {}
    names.sort()
    for (const name of names) {
      const source = path.join(fromDir, name)
      const st = statFile(source)
      if (!st) continue
      let lines = 0
      try { lines = fs.readFileSync(source, 'utf8').split(/\r?\n/).filter(Boolean).length } catch {}
      const target = path.join(toDir, name)
      const exists = Boolean(statFile(target))
      const sha256 = sha256File(source)
      const status = !exists ? 'copy' : (sha256 && sha256File(target) === sha256 ? 'exists' : 'conflict')
      history.push({ character: entry.name, name, source, target, bytes: st.size, lines, status, sha256 })
    }
  }
  return {
    ok: true,
    home: base,
    charactersDir: chars,
    ts,
    manifestPath: path.join(base, 'backups', `video-migration-${ts}`, 'manifest.json'),
    markerPath: path.join(base, 'video', '.migration.json'),
    groups,
    history,
    totals: {
      files: groups.reduce((sum, group) => sum + group.files.length, 0) + history.length,
      bytes: groups.reduce((sum, group) => sum + group.bytes, 0) + history.reduce((sum, item) => sum + item.bytes, 0),
      conflicts: groups.reduce((sum, group) => sum + group.conflicts, 0) + history.filter((item) => item.status === 'conflict').length,
      already: groups.reduce((sum, group) => sum + group.already, 0) + history.filter((item) => item.status === 'exists').length,
    },
  }
}

/**
 * 执行复制（幂等、不覆盖不同文件、不删除）。只复制 status=copy 的项。
 * @param {object} plan
 */
export function applyMigration(plan) {
  if (!plan || plan.ok !== true) return { ok: false, error: '没有迁移清单' };
  const copied = [];
  const skipped = [];
  const conflicts = [];
  for (const group of plan.groups) {
    for (const file of group.files) {
      if (file.status === 'conflict') { conflicts.push(file); continue }
      if (file.status === 'exists') { skipped.push(file); continue }
      fs.mkdirSync(path.dirname(file.target), { recursive: true })
      fs.copyFileSync(file.source, file.target)
      copied.push(file)
    }
  }
  for (const item of plan.history) {
    if (item.status === 'conflict') { conflicts.push(item); continue }
    if (item.status === 'exists') { skipped.push(item); continue }
    fs.mkdirSync(path.dirname(item.target), { recursive: true })
    fs.copyFileSync(item.source, item.target)
    copied.push(item)
  }
  const manifest = {
    schemaVersion: 1,
    kind: 'video-migration',
    createdAt: new Date().toISOString(),
    source: plan.home,
    groups: plan.groups.map((group) => ({
      id: group.id, from: group.from, to: group.to, files: group.files.length, bytes: group.bytes,
    })),
    history: plan.history.map((item) => ({
      character: item.character, name: item.name, source: item.source, target: item.target,
      bytes: item.bytes, lines: item.lines, sha256: item.sha256, status: item.status,
    })),
    files: [...plan.groups.flatMap((group) => group.files), ...plan.history].map((file) => ({
      source: file.source,
      target: file.target,
      bytes: file.bytes,
      sha256: file.sha256 || sha256File(file.source),
      status: file.status,
    })),
    totals: {
      planned: plan.totals.files,
      plannedBytes: plan.totals.bytes,
      copied: copied.length,
      skipped: skipped.length,
      conflicts: conflicts.length,
    },
  };
  fs.mkdirSync(path.dirname(plan.manifestPath), { recursive: true })
  fs.writeFileSync(plan.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  fs.mkdirSync(path.dirname(plan.markerPath), { recursive: true })
  fs.writeFileSync(plan.markerPath, `${JSON.stringify({
    schemaVersion: 1,
    migratedAt: manifest.createdAt,
    manifest: plan.manifestPath,
    copied: copied.length,
    skipped: skipped.length,
    conflicts: conflicts.length,
  }, null, 2)}\n`, 'utf8')
  return { ok: true, copied, skipped, conflicts, manifestPath: plan.manifestPath, markerPath: plan.markerPath, manifest };
}

/**
 * 校验目标与源一致（存在/大小/sha256）。
 * @param {object} plan
 */
export function verifyMigration(plan) {
  if (!plan || plan.ok !== true) return { ok: false, error: '没有迁移清单', problems: [] };
  const problems = [];
  const check = (file) => {
    const st = statFile(file.target)
    if (!st) { problems.push({ ...file, reason: '目标不存在' }); return }
    if (st.size !== file.bytes) { problems.push({ ...file, reason: `大小不符 ${st.size} != ${file.bytes}` }); return }
    const want = file.sha256 || sha256File(file.source)
    const got = sha256File(file.target)
    if (want && got !== want) problems.push({ ...file, reason: 'sha256 不符' })
  };
  for (const group of plan.groups) for (const file of group.files) check(file)
  for (const item of plan.history) check(item)
  return {
    ok: problems.length === 0,
    checked: plan.totals.files,
    checkedBytes: plan.totals.bytes,
    problems,
  };
}

function fmtBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0)
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  if (n >= 1024) return `${Math.round(n / 1024)} KB`
  return `${n} B`
}

/** 人读的 dry-run/verify 摘要（不打印 token/绝对用户主目录以外的东西）。 */
export function formatPlan(plan, { mode = 'dry-run' } = {}) {
  const lines = [`模式: ${mode}`, `数据根: ${plan.home}`]
  for (const group of plan.groups) {
    lines.push(`${group.id}: ${group.exists ? `${group.files.length} 文件 / ${fmtBytes(group.bytes)}` : '不存在（跳过）'}`)
    lines.push(`  源: ${group.from}`)
    lines.push(`  目标: ${group.to}`)
    lines.push(`  冲突: ${group.conflicts} · 已一致: ${group.already}`)
  }
  if (plan.history.length) {
    lines.push('观看历史:')
    for (const item of plan.history) {
      lines.push(`  ${item.character}/${item.name}: ${item.lines} 行 / ${fmtBytes(item.bytes)}（${item.status}）`)
      lines.push(`    ${item.source} -> ${item.target}`)
    }
  } else {
    lines.push('观看历史: 没有角色历史文件')
  }
  lines.push(`合计: ${plan.totals.files} 文件 / ${fmtBytes(plan.totals.bytes)} · 冲突 ${plan.totals.conflicts} · 已一致 ${plan.totals.already}`)
  lines.push(`预计 manifest: ${plan.manifestPath}`)
  return lines
}

function main(argv = process.argv.slice(2)) {
  const json = argv.includes('--json')
  if (argv.includes('--apply') && argv.includes('--verify')) {
    console.error('--apply 与 --verify 只能给一个')
    process.exit(2)
  }
  const mode = argv.includes('--apply') ? 'apply' : argv.includes('--verify') ? 'verify' : 'dry-run'
  const plan = buildMigrationPlan()
  if (mode === 'dry-run') {
    if (json) console.log(JSON.stringify({ ...plan, mode }, null, 2))
    else for (const line of formatPlan(plan, { mode })) console.log(line)
    if (!json) console.log('未 apply：没有建目录、没有写文件。')
    process.exit(0)
  }
  if (mode === 'verify') {
    const result = verifyMigration(plan)
    if (json) console.log(JSON.stringify({ ...plan, mode, verify: result }, null, 2))
    else {
      for (const line of formatPlan(plan, { mode })) console.log(line)
      console.log(`校验: 检查 ${result.checked} 个 / ${fmtBytes(result.checkedBytes)}，问题 ${result.problems.length} 个`)
      for (const problem of result.problems.slice(0, 20)) console.log(`  ✗ ${problem.target}：${problem.reason}`)
    }
    process.exit(result.ok ? 0 : 1)
  }
  const result = applyMigration(plan)
  if (json) console.log(JSON.stringify({ ...plan, mode, apply: { ok: result.ok, copied: result.copied.length, skipped: result.skipped.length, conflicts: result.conflicts.length, manifestPath: result.manifestPath } }, null, 2))
  else {
    for (const line of formatPlan(plan, { mode })) console.log(line)
    console.log(`已复制: ${result.copied.length} · 已一致跳过: ${result.skipped.length} · 冲突跳过: ${result.conflicts.length}`)
    console.log(`manifest: ${result.manifestPath}`)
    console.log(`migration marker: ${result.markerPath}`)
  }
  process.exit(result.ok ? 0 : 1)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
