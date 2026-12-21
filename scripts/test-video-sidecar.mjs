// P53-R2：视频边车启停器（离线；不启动真实 Python）。
// 钉：token 生成/复用、启动参数不含 token 值、/health 鉴权与超时、stop 的 pid 清理。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import {
  videoPaths, ensureToken, buildStartArgs, healthCheck, waitHealth, stopSidecar, readPid, isProcessAlive, SIDECAR_PORT,
} from '../plugins/dsh-genzai-sim-agi/scripts/video-sidecar.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const cli = path.join(here, '..', 'plugins', 'dsh-genzai-sim-agi', 'scripts', 'video-sidecar.mjs')
let passed = 0
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1) }
  passed += 1
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-video-sidecar-'))
assert.ok(dir.startsWith(path.join(os.tmpdir(), 'genzai-video-sidecar-')))
const cleanup = () => {
  console.log(`将删除：${dir}`)
  fs.rmSync(dir, { recursive: true, force: true })
}

const TOKEN = 'a'.repeat(64)
let server = null
try {
  // 1) 路径与 token
  const paths = videoPaths(dir)
  ok(paths.tokenFile.endsWith(path.join('server', 'token')), 'token 路径')
  ok(paths.logFile.endsWith(path.join('logs', 'sidecar.log')), '日志路径')
  const t1 = ensureToken(paths.tokenFile)
  ok(/^[0-9a-f]{64}$/.test(t1), 'token 是 32 字节 hex')
  ok((fs.statSync(paths.tokenFile).mode & 0o777) === 0o600 || process.platform === 'win32', 'token 文件权限')
  ok(ensureToken(paths.tokenFile) === t1, 'token 复用')
  fs.writeFileSync(paths.tokenFile, 'short\n')
  ok(ensureToken(paths.tokenFile) !== 'short' && fs.readFileSync(paths.tokenFile, 'utf8').trim().length === 64, '坏 token 重建')

  // 2) 启动参数：只带 token 文件，不带 token 值
  const args = buildStartArgs({ paths, port: 8899 })
  ok(args.includes('--token-file') && args.includes(paths.tokenFile), '启动参数带 token-file')
  ok(!args.includes(t1) && !args.join(' ').includes(t1), '启动参数不含 token 值')
  ok(args[args.indexOf('--host') + 1] === '127.0.0.1', '只绑回环')
  ok(args[args.indexOf('--port') + 1] === '8899', '端口透传')
  ok(SIDECAR_PORT === 8765, '默认端口 8765')

  // 3) /health：正确 token 200，错误 token 401，端口关闭 → status 0
  server = http.createServer((req, res) => {
    if (req.url !== '/health') { res.writeHead(404); res.end('{}'); return }
    const auth = String(req.headers.authorization || '')
    if (auth !== `Bearer ${TOKEN}`) { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"ok":false}'); return }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, asr: { ready: false, warming: true }, music: { librosa: true } }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const good = await healthCheck({ port, token: TOKEN })
  ok(good.ok === true && good.status === 200, '健康检查 200')
  ok(good.body.asr.warming === true, 'warming 透传')
  const bad = await healthCheck({ port, token: 'b'.repeat(64) })
  ok(bad.ok === false && bad.status === 401, '错误 token 401')
  const closed = await healthCheck({ port: 1, token: TOKEN, timeoutMs: 1500 })
  ok(closed.ok === false && closed.status === 0, '端口关闭 → status 0')
  const wait = await waitHealth({ port, token: 'b'.repeat(64), timeoutMs: 1200, intervalMs: 200 })
  ok(wait.ok === false, 'waitHealth 超时')
  server.close()
  server = null

  // 4) stop：只按 pid 文件杀，不误杀别人；杀完删 pid
  fs.mkdirSync(paths.serverDir, { recursive: true })
  fs.writeFileSync(paths.pidFile, '4242\n')
  ok(readPid(paths.pidFile) === 4242, '读 pid')
  ok(isProcessAlive(process.pid) === true && isProcessAlive(999999) === false, '存活/不存活判定')
  let killed = 0
  const stop = stopSidecar({ root: dir, killImpl: (pid) => { killed = pid; return { status: 0 } } })
  ok(stop.ok && stop.stopped && killed === 4242, 'stop 调用 taskkill')
  ok(fs.existsSync(paths.pidFile) === false, 'stop 清理 pid 文件')
  ok(stopSidecar({ root: dir, killImpl: () => { throw new Error('不该调用') } }).stopped === false, '无 pid 不杀')

  // 5) CLI 用法
  const usage = spawnSync(process.execPath, [cli], { encoding: 'utf8', windowsHide: true, timeout: 30000 })
  ok(usage.status === 2 && /start\|stop\|status\|run/.test(usage.stdout + usage.stderr), 'CLI 用法 exit 2')
} finally {
  try { server?.close() } catch {}
  cleanup()
}

console.log(`✅ test-video-sidecar 通过（${passed} 断言）`)
