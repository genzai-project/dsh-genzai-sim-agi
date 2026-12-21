#!/usr/bin/env node
// P53-R2：视频 Python 边车启停器（只绑回环；隐藏窗口；token 不打印）。
//
// 用法:
//   node video-sidecar.mjs start [--port 8765] [--root <本机路径>]
//   node video-sidecar.mjs stop|status
//   node video-sidecar.mjs run            # 前台（给 supervisor 用，不写 pid）
//
// 安全：token 文件只在本机；日志脱敏；不把 token 写 stdout；默认 127.0.0.1。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const SIDECAR_PORT = 8765
export const SIDECAR_HOST = '127.0.0.1'

export function videoPaths(root = process.env.GENZAI_VIDEO_ROOT || '<本机路径>') {
  const base = path.resolve(root)
  const deployed = path.join(base, 'server', 'video_sidecar.py')
  const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server', 'video_sidecar.py')
  return {
    root: base,
    serverDir: path.join(base, 'server'),
    logsDir: path.join(base, 'logs'),
    tokenFile: path.join(base, 'server', 'token'),
    pidFile: path.join(base, 'server', 'sidecar.pid'),
    logFile: path.join(base, 'logs', 'sidecar.log'),
    python: path.join(base, 'venv', 'Scripts', 'python.exe'),
    script: fs.existsSync(deployed) ? deployed : repo,
    deployedScript: deployed,
    modelDir: path.join(base, 'models', 'qwen3-asr'),
  }
}

/** 生成/读取 token（32 字节 hex）；写入 0600。文件存在但太短则重建。 */
export function ensureToken(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8').trim()
    if (/^[0-9a-f]{64}$/i.test(raw)) return raw
  } catch {}
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const token = crypto.randomBytes(32).toString('hex')
  fs.writeFileSync(file, `${token}\n`, { encoding: 'utf8', mode: 0o600 })
  return token
}

export function buildStartArgs({ paths, port = SIDECAR_PORT, host = SIDECAR_HOST } = {}) {
  return [
    paths.script,
    '--host', host,
    '--port', String(port),
    '--token-file', paths.tokenFile,
    '--log-file', paths.logFile,
    '--model-dir', paths.modelDir,
    '--allow-root', paths.root,
    '--allow-root', path.join(paths.root, 'tmp'),
  ]
}

function timeoutSignal(ms) {
  return AbortSignal.timeout ? AbortSignal.timeout(Math.max(1000, Number(ms) || 5000)) : undefined
}

/** GET /health（带 token）；token 错误返回 401，不抛。 */
export async function healthCheck({ port = SIDECAR_PORT, token = '', fetchImpl = globalThis.fetch, timeoutMs = 5000, host = SIDECAR_HOST } = {}) {
  try {
    const res = await fetchImpl(`http://${host}:${port}/health`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: timeoutSignal(timeoutMs),
    })
    let body = null
    try { body = await res.json() } catch {}
    return { ok: res.ok && body?.ok === true, status: res.status, body }
  } catch (error) {
    return { ok: false, status: 0, error: String(error?.message || error) }
  }
}

export function waitHealth({ port = SIDECAR_PORT, token = '', timeoutMs = 90000, intervalMs = 500, fetchImpl = globalThis.fetch, host = SIDECAR_HOST } = {}) {
  const deadline = Date.now() + Math.max(1000, timeoutMs)
  return new Promise((resolve) => {
    const tick = async () => {
      const r = await healthCheck({ port, token, fetchImpl, host, timeoutMs: 3000 })
      if (r.ok) return resolve(r)
      if (Date.now() >= deadline) return resolve({ ok: false, error: r.error || `端口 ${port} 无响应` })
      setTimeout(tick, intervalMs)
    }
    tick()
  })
}

/** 启动（后台、隐藏窗口）；返回 pid；token 只留在文件里。 */
export function startSidecar({ root, port = SIDECAR_PORT, host = SIDECAR_HOST, spawnImpl = spawn, waitHealthImpl = waitHealth } = {}) {
  const paths = videoPaths(root)
  for (const dir of [paths.serverDir, paths.logsDir, paths.modelDir]) fs.mkdirSync(dir, { recursive: true })
  if (!fs.existsSync(paths.python)) return { ok: false, error: `venv python 不存在：${paths.python}`, hint: '先运行 install-video-env.mjs' }
  if (!fs.existsSync(paths.script)) return { ok: false, error: `边车脚本不存在：${paths.script}` }
  const token = ensureToken(paths.tokenFile)
  const existing = readPid(paths.pidFile)
  if (existing && isProcessAlive(existing)) {
    return { ok: true, already: true, pid: existing, port, tokenFile: paths.tokenFile }
  }
  if (existing) { try { fs.rmSync(paths.pidFile, { force: true }) } catch {} }
  const logFd = fs.openSync(paths.logFile, 'a')
  let child
  try {
    child = spawnImpl(paths.python, buildStartArgs({ paths, port, host }), {
      cwd: paths.root, windowsHide: true, detached: true, stdio: ['ignore', logFd, logFd],
      env: { ...process.env, GENZAI_VIDEO_ROOT: paths.root, PYTHONIOENCODING: 'utf-8', HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' },
    })
    child.unref?.()
  } catch (error) {
    try { fs.closeSync(logFd) } catch {}
    return { ok: false, error: String(error?.message || error) }
  }
  try { fs.closeSync(logFd) } catch {}
  fs.writeFileSync(paths.pidFile, `${child.pid}\n`, 'utf8')
  return { ok: true, pid: child.pid, port, tokenFile: paths.tokenFile, health: waitHealthImpl({ port, token }) }
}

export function readPid(file) {
  try {
    const pid = Number(fs.readFileSync(file, 'utf8').trim())
    return Number.isInteger(pid) && pid > 0 ? pid : 0
  } catch { return 0 }
}

/** pid 是否还活着（Windows 上 process.kill(pid,0) 可用）。 */
export function isProcessAlive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export function stopSidecar({ root, killImpl = null } = {}) {
  const paths = videoPaths(root)
  const pid = readPid(paths.pidFile)
  if (!pid) return { ok: true, stopped: false, reason: '没有 pid 文件' }
  const kill = killImpl || ((target) => spawnSync('taskkill.exe', ['/PID', String(target), '/T', '/F'], { windowsHide: true, encoding: 'utf8' }))
  const r = kill(pid)
  try { fs.rmSync(paths.pidFile, { force: true }) } catch {}
  return { ok: true, stopped: true, pid, status: r?.status ?? null }
}

/** 前台运行（给 supervisor/调试用）。 */
export function runForeground({ root, port = SIDECAR_PORT, host = SIDECAR_HOST, spawnImpl = spawn } = {}) {
  const paths = videoPaths(root)
  for (const dir of [paths.serverDir, paths.logsDir, paths.modelDir]) fs.mkdirSync(dir, { recursive: true })
  ensureToken(paths.tokenFile)
  return spawnImpl(paths.python, buildStartArgs({ paths, port, host }), {
    cwd: paths.root, windowsHide: true, stdio: 'inherit',
    env: { ...process.env, GENZAI_VIDEO_ROOT: paths.root, PYTHONIOENCODING: 'utf-8', HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' },
  })
}

function parseArgs(argv) {
  const out = { cmd: argv[0] || 'help', port: SIDECAR_PORT, root: process.env.GENZAI_VIDEO_ROOT || '<本机路径>' }
  for (let i = 1; i < argv.length; i += 1) {
    if (argv[i] === '--port') { out.port = Number(argv[++i]) || SIDECAR_PORT }
    else if (argv[i] === '--root') { out.root = argv[++i] }
    else if (argv[i] === '--json') { out.json = true }
  }
  return out
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.cmd === 'start') {
    const r = startSidecar({ root: args.root, port: args.port })
    if (r.health) {
      const h = await r.health
      r.health = { ok: h.ok, status: h.status, error: h.error }
    }
    console.log(JSON.stringify({ ok: r.ok && (!r.health || r.health.ok), pid: r.pid ?? null, port: args.port,
      already: Boolean(r.already), health: r.health ?? null, error: r.error || r.health?.error || '' }, null, 2))
    process.exit(r.ok && (!r.health || r.health.ok) ? 0 : 1)
  }
  if (args.cmd === 'stop') {
    console.log(JSON.stringify(stopSidecar({ root: args.root }), null, 2))
    process.exit(0)
  }
  if (args.cmd === 'status') {
    const paths = videoPaths(args.root)
    const token = fs.existsSync(paths.tokenFile) ? fs.readFileSync(paths.tokenFile, 'utf8').trim() : ''
    const health = await healthCheck({ port: args.port, token })
    console.log(JSON.stringify({ ok: health.ok, pid: readPid(paths.pidFile), port: args.port,
      tokenConfigured: Boolean(token), health: { status: health.status, ok: health.body?.ok ?? false,
        asr: health.body?.asr ?? null, music: health.body?.music ?? null, demucs: health.body?.demucs ?? null },
      error: health.error || '' }, null, 2))
    process.exit(health.ok ? 0 : 1)
  }
  if (args.cmd === 'run') {
    const child = runForeground({ root: args.root, port: args.port })
    child.on('exit', (code) => process.exit(code ?? 0))
    return
  }
  console.log('用法: node video-sidecar.mjs start|stop|status|run [--port 8765] [--root <dir>]')
  process.exit(2)
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((error) => { console.error(`✗ ${error?.message || error}`); process.exit(1) })
}
