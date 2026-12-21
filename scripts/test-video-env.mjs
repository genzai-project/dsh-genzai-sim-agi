// P53-R2：视频环境清单/体检器（纯离线；不下载、不碰真实 <本机路径>）。
// 钉：清单缺失提示、大小/sha 探测、install-video-env --check 不创建文件、--help。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  modelSpecs, listModels, missingHints, probeFile, formatBytes, sha256File, videoRoot, pythonHome,
} from '../plugins/dsh-genzai-sim-agi/tools/lib/video/models.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const installer = path.join(here, '..', 'plugins', 'dsh-genzai-sim-agi', 'scripts', 'install-video-env.mjs')
let passed = 0
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1) }
  passed += 1
}
function tmp(prefix = 'genzai-video-env-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  assert.ok(dir.startsWith(path.join(os.tmpdir(), prefix)), `临时目录越界：${dir}`)
  return dir
}
function cleanup(dir) {
  if (!dir) return
  const base = path.join(os.tmpdir(), 'genzai-video-env-')
  assert.ok(dir.startsWith(base), `拒绝清理非临时目录：${dir}`)
  console.log(`将删除：${dir}`)
  fs.rmSync(dir, { recursive: true, force: true })
}

const work = tmp()
try {
  // 1) 清单：空根 = 全部缺失，必需项有 hint
  const empty = listModels({ root: path.join(work, 'video'), pyHome: path.join(work, 'python') })
  ok(empty.ok === false, '空根 ok=false')
  ok(empty.missing.includes('sensevoice-model') && empty.missing.includes('sherpa-offline'), '缺项含核心模型/二进制')
  ok(empty.models.every((m) => m.ready || m.hint), '每个未就绪项都有 hint')
  ok(missingHints({ root: path.join(work, 'video') }).length >= 3, 'missingHints 非空')

  // 2) 文件探测：大小/ sha 校验（用 1KB 临时文件）
  const f = path.join(work, 'a.bin')
  fs.writeFileSync(f, Buffer.alloc(1024, 7))
  ok(probeFile(f, { size: 1024 }).ok, '大小匹配 → ok')
  ok(probeFile(f, { size: 1023 }).ok === false, '大小不符 → 失败')
  const hash = sha256File(f)
  ok(/^[0-9a-f]{64}$/.test(hash), 'sha256 形状')
  ok(probeFile(f, { size: 1024, sha256: hash }).ok, 'sha256 匹配 → ok')
  ok(probeFile(f, { sha256: '0'.repeat(64) }).ok === false, 'sha256 不符 → 失败')
  ok(probeFile(path.join(work, 'none')).error === '不存在', '缺文件给“不存在”')
  ok(formatBytes(1876091704) === '1.75 GB', 'formatBytes GB')
  ok(formatBytes(239233841) === '228.2 MB', 'formatBytes MB')

  // 3) 默认根/环境变量覆盖
  ok(path.isAbsolute(videoRoot({ GENZAI_VIDEO_ROOT: path.join(work, 'v') })), 'videoRoot 绝对路径')
  ok(videoRoot({ GENZAI_VIDEO_ROOT: path.join(work, 'v') }).endsWith('v'), 'videoRoot 环境变量生效')
  ok(pythonHome({ GENZAI_PYTHON_HOME: path.join(work, 'p') }).endsWith('p'), 'pythonHome 环境变量生效')

  // 4) 真实清单形状：必需/可选标记
  const specs = modelSpecs({ root: path.join(work, 'video') })
  ok(specs.find((s) => s.id === 'sensevoice-model').optional === false, 'SenseVoice 是必需项')
  ok(specs.find((s) => s.id === 'qwen-model').optional === true, 'Qwen 是可选项')
  ok(specs.find((s) => s.id === 'clap-package').optional === true, 'CLAP 是可选项')
  const clapNative = specs.find((s) => s.id === 'clap-native')
  ok(clapNative?.optional === true && clapNative.kind === 'clap-native', 'native CLAP 是可选目录项')
  ok(Array.isArray(clapNative?.files) && clapNative.files.includes('pytorch_model.bin') && clapNative.files.includes('config.json'),
    'native CLAP 要求权重+配置+分词器')
  ok(specs.find((s) => s.id === 'clap-ckpt')?.label.includes('fallback'), '旧 1.86GB 权重只作 fallback')

  // 5) --check 不下载/不建目录（空根应该 exit 1，且不产生 .cache）
  const checkRoot = path.join(work, 'check-video')
  const r = spawnSync(process.execPath, [installer, '--check', '--json'], {
    encoding: 'utf8', windowsHide: true, timeout: 120000,
    env: { ...process.env, GENZAI_VIDEO_ROOT: checkRoot, GENZAI_PYTHON_HOME: path.join(work, 'check-python') },
  })
  ok(r.status === 1, '--check 空环境 exit 1', `status=${r.status}`)
  let report = null
  try { report = JSON.parse(r.stdout) } catch {}
  ok(report && report.ok === false, '--check --json 输出 ok=false')
  ok(fs.existsSync(checkRoot) === false, '--check 不创建视频根/缓存')

  // 6) --help exit 0；未知 --only 参数 exit 2
  const help = spawnSync(process.execPath, [installer, '--help'], { encoding: 'utf8', windowsHide: true, timeout: 30000 })
  ok(help.status === 0 && /--check/.test(help.stdout), '--help 可用')
  ok(/--diarization/.test(help.stdout), '--help 含 --diarization')
  ok(/--streaming/.test(help.stdout), '--help 含 --streaming')
  // P54-R11：--check --only streaming 只查模型/CLI，不创建目录。
  const scheck = spawnSync(process.execPath, [installer, '--check', '--only', 'streaming', '--json'], {
    encoding: 'utf8', windowsHide: true, timeout: 60000,
    env: { ...process.env, GENZAI_VIDEO_ROOT: checkRoot, GENZAI_PYTHON_HOME: path.join(work, 'check-python') },
  })
  let sreport = null
  try { sreport = JSON.parse(scheck.stdout) } catch {}
  ok(scheck.status === 1 && sreport?.items?.some((item) => item.id === 'streaming'), '--check --only streaming 空环境 exit 1 + streaming 项')
  ok(fs.existsSync(checkRoot) === false, '--check --only streaming 不创建目录')
  // P54-R9：--check --only diarization 只查模型/CLI，不创建目录。
  const dcheck = spawnSync(process.execPath, [installer, '--check', '--only', 'diarization', '--json'], {
    encoding: 'utf8', windowsHide: true, timeout: 120000,
    env: { ...process.env, GENZAI_VIDEO_ROOT: checkRoot, GENZAI_PYTHON_HOME: path.join(work, 'check-python') },
  })
  let dreport = null
  try { dreport = JSON.parse(dcheck.stdout) } catch {}
  ok(dcheck.status === 1 && dreport?.items?.some((item) => item.id === 'diarization'), '--check --only diarization 空环境 exit 1 + diarization 项')
  ok(fs.existsSync(checkRoot) === false, '--check --only diarization 不创建目录')
  const bad = spawnSync(process.execPath, [installer, '--only', 'bad'], { encoding: 'utf8', windowsHide: true, timeout: 30000 })
  ok(bad.status === 2, '--only 非法值 exit 2')
} finally {
  cleanup(work)
}

console.log(`✅ test-video-env 通过（${passed} 断言）`)
