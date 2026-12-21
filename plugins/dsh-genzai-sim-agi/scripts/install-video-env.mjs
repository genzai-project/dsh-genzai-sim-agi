#!/usr/bin/env node
// P53-R2：视频环境安装/体检器（幂等；只写 <本机路径> 与基础 Python 安装目录）。
//
// 用法:
//   node install-video-env.mjs                 # 安装/补齐（默认 asr+demucs+music）
//   node install-video-env.mjs --check         # 只查不下载/不安装；exit 0 = 核心就绪
//   node install-video-env.mjs --check --json  # 机器可读
//   node install-video-env.mjs --only asr      # asr|demucs|music，可重复/逗号
//   node install-video-env.mjs --no-path       # 基础 Python 不写用户 PATH（可撤销）
//   node install-video-env.mjs --no-python     # 跳过基础 Python 安装（已有 Python 时）
//
// 边界：不碰 ComfyUI；不写系统 PATH/注册表（Python 官方安装器只写 HKCU）；模型/二进制不进仓库。
// 镜像：官方源优先，失败回退 gh-proxy.com / hf-mirror.com；全部 sha256 校验。
// 测试：GENZAI_VIDEO_ROOT / GENZAI_PYTHON_HOME 可改根，避免碰真实环境。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const DEFAULT_VIDEO_ROOT = '<本机路径>'
const DEFAULT_PYTHON_HOME = '<本机路径>'
const VIDEO_ROOT = path.resolve(process.env.GENZAI_VIDEO_ROOT || DEFAULT_VIDEO_ROOT)
const PYTHON_HOME = path.resolve(process.env.GENZAI_PYTHON_HOME || DEFAULT_PYTHON_HOME)
const CACHE = path.join(VIDEO_ROOT, '.cache')
const VENV = path.join(VIDEO_ROOT, 'venv')
const PY = path.join(VENV, 'Scripts', 'python.exe')
const BASE_PY = path.join(PYTHON_HOME, 'python.exe')
const BIN = path.join(VIDEO_ROOT, 'bin')
const SHERPA = path.join(BIN, 'sherpa-onnx')
const MODELS = path.join(VIDEO_ROOT, 'models')
const LOGS = path.join(VIDEO_ROOT, 'logs')
const SERVER = path.join(VIDEO_ROOT, 'server')

const PYTHON = Object.freeze({
  version: '3.12.10',
  file: 'python-3.12.10-amd64.exe',
  size: 26964224,
  sha256: '67b5635e80ea51072b87941312d00ec8927c4db9ba18938f7ad2d27b328b95fb',
  urls: [
    'https://www.python.org/ftp/python/3.12.10/python-3.12.10-amd64.exe',
  ],
})

const SHERPA_PKG = Object.freeze({
  file: 'sherpa-onnx-v2.0.3-win-x64-shared-MT-Release.tar.bz2',
  size: 32180449,
  sha256: '1d2414ac8921f718ba3188782f80475f525a3d82eeb59cef75ceb9360fbf8182',
  urls: [
    'https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.3/sherpa-onnx-v2.0.3-win-x64-shared-MT-Release.tar.bz2',
    'https://gh-proxy.com/https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.3/sherpa-onnx-v2.0.3-win-x64-shared-MT-Release.tar.bz2',
  ],
})

const SENSEVOICE = Object.freeze({
  files: [
    { name: 'model.int8.onnx', size: 239233841, sha256: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51' },
    { name: 'tokens.txt', size: 315894, sha256: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc' },
  ],
  base: 'https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/',
  altBase: 'https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/',
})

const QWEN_REPO = 'Qwen/Qwen3-ASR-0.6B'
const QWEN_FILES = Object.freeze([
  { name: 'config.json', size: 6193 },
  { name: 'generation_config.json', size: 142 },
  { name: 'chat_template.json', size: 1161 },
  { name: 'merges.txt', size: 1671853 },
  { name: 'preprocessor_config.json', size: 330 },
  { name: 'tokenizer_config.json', size: 12487 },
  { name: 'vocab.json', size: 2776833 },
  { name: 'model.safetensors', size: 1876091704, sha256: '79d6cbd4c98c7bbffe9db2edac07f56cd6637d0d5944b27f6c2b8353840323ea' },
])
const QWEN_BASE = `https://hf-mirror.com/${QWEN_REPO}/resolve/main/`
const QWEN_ALT_BASE = `https://huggingface.co/${QWEN_REPO}/resolve/main/`

const CLAP_CKPT = Object.freeze({
  file: '630k-audioset-best.pt',
  size: 1863587645,
  urls: [
    'https://hf-mirror.com/lukewys/laion_clap/resolve/main/630k-audioset-best.pt',
    'https://huggingface.co/lukewys/laion_clap/resolve/main/630k-audioset-best.pt',
  ],
})

// P54-R14：transformers 原生 CLAP（laion/clap-htsat-unfused，约 586MB）。
// laion-clap 与 torch 2.15 / transformers 4.57 不兼容（torch.load weights_only、RoBERTa 多
// position_ids、get_*_embedding 签名），所以默认用 ClapModel/ClapProcessor；旧 1.86GB 权重
// 保留在 models/clap 作为 fallback，不删。
const CLAP_NATIVE = Object.freeze({
  repo: 'laion/clap-htsat-unfused',
  dir: 'clap-native',
  weight: { name: 'pytorch_model.bin', size: 614525833 },
  files: [
    'pytorch_model.bin',
    'config.json',
    'preprocessor_config.json',
    'tokenizer.json',
    'tokenizer_config.json',
    'vocab.json',
    'merges.txt',
    'special_tokens_map.json',
  ],
  endpoints: ['https://hf-mirror.com', 'https://huggingface.co'],
})

const FPCALC = Object.freeze({
  file: 'chromaprint-fpcalc-1.5.1-windows-x86_64.zip',
  size: 1548264,
  sha256: '36b478e16aa69f757f376645db0d436073a42c0097b6bb2677109e7835b59bbc',
  urls: [
    'https://github.com/acoustid/chromaprint/releases/download/v1.5.1/chromaprint-fpcalc-1.5.1-windows-x86_64.zip',
    'https://gh-proxy.com/https://github.com/acoustid/chromaprint/releases/download/v1.5.1/chromaprint-fpcalc-1.5.1-windows-x86_64.zip',
  ],
})

// P54-R9：说话人分离（sherpa-onnx 离线 CLI；CPU、0 显存）。总计约 46.5MB。
const DIARIZATION = Object.freeze({
  segmentation: {
    file: 'sherpa-onnx-pyannote-segmentation-3-0.tar.bz2',
    size: 6958444,
    sha256: '24615ee884c897d9d2ba09bb4d30da6bb1b15e685065962db5b02e76e4996488',
    urls: [
      'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2',
      'https://gh-proxy.com/https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2',
    ],
  },
  embedding: {
    file: '3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx',
    dest: '3dspeaker_eres2net_base.onnx',
    size: 39593762,
    sha256: 'f1ee61be04000b50392a63442e5dd9feaea7e81dddd494d3647cf1c3d88a1498',
    urls: [
      'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx',
      'https://gh-proxy.com/https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx',
    ],
  },
  segmentationModel: { name: 'model.onnx', size: 5992913, sha256: '220ad67ca923bef2fa91f2390c786097bf305bceb5e261d4af67b38e938e1079' },
})

// P54-R11：流式听写（CPU、0 显存）。zh-14M int8 约 25MB + silero VAD 2.2MB；tar 74MB。
const STREAMING = Object.freeze({
  tar: {
    file: 'sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23.tar.bz2',
    size: 74004050,
    sha256: '2cbd71b640d9c37d3784f29367333a4577b0398b62e9deeed418170b081cba8b',
    urls: [
      'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23.tar.bz2',
      'https://gh-proxy.com/https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23.tar.bz2',
    ],
  },
  vad: {
    file: 'silero_vad_v5.onnx',
    size: 2313101,
    sha256: '6b99cbfd39246b6706f98ec13c7c50c6b299181f2474fa05cbc8046acc274396',
    urls: [
      'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad_v5.onnx',
      'https://gh-proxy.com/https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad_v5.onnx',
    ],
  },
  files: [
    { name: 'tokens.txt', size: 48697, sha256: '8b294db9045d6e5f94647f4c1eec1af4da143a75053c399611444b378ff966ac' },
    { name: 'encoder-epoch-99-avg-1.int8.onnx', size: 21621684, sha256: '1c556ea57cec304e55ec4b72e52c1cc098bb01476ed7d90f3de939fe126487b1' },
    { name: 'decoder-epoch-99-avg-1.int8.onnx', size: 1888682, sha256: '22f123bb8cba9b38974b3df18a3f45e7081f4985ebb2e075d9f21f618c468bbf' },
    { name: 'joiner-epoch-99-avg-1.int8.onnx', size: 1795562, sha256: 'a7cf9d82757bdcf786059454495a9ca95e4bd7347f72473fc08d794475c36169' },
  ],
})

const PIP_MIRRORS = [
  'https://mirrors.aliyun.com/pypi/simple',
  'https://pypi.tuna.tsinghua.edu.cn/simple',
  'https://pypi.org/simple',
]

const PIP_PACKAGES = Object.freeze({
  asr: ['torch==2.15.0', 'transformers==4.57.6', 'qwen-asr==0.0.6'],
  demucs: ['demucs==4.1.0'],
  // laion-clap 只留给旧环境 fallback；native CLAP 用 asr 依赖里的 torch/transformers。
  music: ['librosa', 'laion-clap'],
})

const argv = process.argv.slice(2)
const opt = { check: false, json: false, only: null, noPath: false, noPython: false, quiet: false, withClapModel: false, diarization: false, streaming: false }
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i]
  if (a === '--check') opt.check = true
  else if (a === '--json') opt.json = true
  else if (a === '--no-path') opt.noPath = true
  else if (a === '--no-python') opt.noPython = true
  else if (a === '--with-clap-model') opt.withClapModel = true
  else if (a === '--diarization') opt.diarization = true
  else if (a === '--streaming') opt.streaming = true
  else if (a === '--quiet') opt.quiet = true
  else if (a === '--only') {
    const v = String(argv[i + 1] || '').trim()
    if (!v) fail('--only 需要 asr|demucs|music|diarization|streaming', 2)
    opt.only = new Set(v.split(',').map((s) => s.trim()).filter(Boolean))
    i += 1
  } else if (a === '--help' || a === '-h') {
    console.log('用法: node install-video-env.mjs [--check] [--json] [--only asr|demucs|music|diarization|streaming] [--diarization] [--streaming] [--no-path] [--no-python] [--with-clap-model]')
    process.exit(0)
  } else fail(`未知参数：${a}`, 2)
}
for (const id of opt.only || []) {
  if (!['asr', 'demucs', 'music', 'diarization', 'streaming'].includes(id)) fail(`--only 只支持 asr|demucs|music|diarization|streaming（收到 ${id}）`, 2)
}

function fail(message, code = 1) {
  if (opt.json) console.log(JSON.stringify({ ok: false, error: message }, null, 2))
  else console.error(`✗ ${message}`)
  process.exit(code)
}

function log(...args) { if (!opt.json && !opt.quiet) console.log(...args) }
function want(id) {
  if (id === 'diarization' && opt.diarization) return true
  if (id === 'streaming') return opt.streaming || Boolean(opt.only && opt.only.has('streaming'))
  return !opt.only || opt.only.has(id)
}

function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }) }

function fileOk(file, size = null, sha256 = null) {
  try {
    const st = fs.statSync(file)
    if (!st.isFile()) return false
    if (size != null && st.size !== size) return false
    if (sha256) return sha256File(file) === sha256
    return true
  } catch { return false }
}

function sha256File(file) {
  const h = crypto.createHash('sha256')
  const fd = fs.openSync(file, 'r')
  const buf = Buffer.alloc(1024 * 1024)
  try {
    let bytes
    while ((bytes = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, bytes))
  } finally {
    fs.closeSync(fd)
  }
  return h.digest('hex')
}

function run(cmd, args, { timeoutMs = 600000, env = {}, cwd = VIDEO_ROOT, quiet = true } = {}) {
  const r = spawnSync(cmd, args, {
    cwd, encoding: 'utf8', timeout: timeoutMs, windowsHide: true,
    env: { ...process.env, ...env },
  })
  if (!quiet && r.stdout) log(String(r.stdout).trim())
  return { ok: r.status === 0, status: r.status, stdout: String(r.stdout || ''), stderr: String(r.stderr || ''), error: r.error ? String(r.error.message || r.error) : '' }
}

async function fetchToFile(url, dest, { timeoutMs = 120000, onProgress = null } = {}) {
  ensureDir(path.dirname(dest))
  const tmp = `${dest}.part`
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'genzai-video-installer' } })
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)
  const total = Number(res.headers.get('content-length')) || 0
  const fd = fs.openSync(tmp, 'w')
  let bytes = 0
  let lastReport = 0
  try {
    for await (const chunk of res.body) {
      fs.writeSync(fd, chunk)
      bytes += chunk.length
      if (onProgress && Date.now() - lastReport > 3000) {
        lastReport = Date.now()
        onProgress(bytes, total)
      }
    }
    fs.closeSync(fd)
    fs.renameSync(tmp, dest)
    return bytes
  } catch (error) {
    try { fs.closeSync(fd) } catch {}
    try { fs.rmSync(tmp, { force: true }) } catch {}
    throw error
  }
}

async function download(fileConst, dest, { timeoutMs = 600000 } = {}) {
  const { size, sha256, urls, file } = fileConst
  if (fileOk(dest, size, sha256)) { log(`  = ${file}（已就绪）`); return { ok: true, cached: true } }
  const cacheFile = path.join(CACHE, file)
  if (fileOk(cacheFile, size, sha256)) {
    ensureDir(path.dirname(dest))
    fs.copyFileSync(cacheFile, dest)
    log(`  ✓ ${file}（从缓存复制）`)
    return { ok: true, cached: true }
  }
  let lastError = ''
  for (const url of urls || []) {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        log(`  ↓ ${file} ← ${new URL(url).host}（第 ${attempt} 次）`)
        const bytes = await fetchToFile(url, dest, { timeoutMs, onProgress: (b, t) => log(`    ${(b / 1048576).toFixed(1)}${t ? `/${(t / 1048576).toFixed(1)}` : ''} MB`) })
        if (size != null && bytes !== size) throw new Error(`字节数不符：${bytes} != ${size}`)
        if (sha256 && sha256File(dest) !== sha256) throw new Error('sha256 不符')
        ensureDir(CACHE)
        try { fs.copyFileSync(dest, cacheFile) } catch {}
        log(`  ✓ ${file}`)
        return { ok: true }
      } catch (error) {
        lastError = String(error?.message || error)
        try { fs.rmSync(dest, { force: true }) } catch {}
        await new Promise((r) => setTimeout(r, 1000 * attempt))
      }
    }
  }
  return { ok: false, error: lastError || '下载失败' }
}

/** 大文件并行 Range 下载（hf-mirror 单连接限速时用）；失败回退单流。 */
async function downloadRanges(urls, dest, { size, sha256, parts = 8, timeoutMs = 600000 } = {}) {
  if (fileOk(dest, size, sha256)) return { ok: true, cached: true }
  const cacheFile = path.join(CACHE, path.basename(dest))
  if (fileOk(cacheFile, size, sha256)) { ensureDir(path.dirname(dest)); fs.copyFileSync(cacheFile, dest); return { ok: true, cached: true } }
  for (const url of urls) {
    const partDir = path.join(CACHE, `.parts-${process.pid}-${Date.now()}`)
    try {
      ensureDir(partDir)
      const chunk = Math.ceil(size / parts)
      log(`  ⇊ ${path.basename(dest)} ← ${new URL(url).host}（${parts} 段并行）`)
      const jobs = []
      for (let i = 0; i < parts; i += 1) {
        const start = i * chunk
        const end = Math.min(size - 1, (i + 1) * chunk - 1)
        jobs.push((async () => {
          const part = path.join(partDir, `part-${i}.bin`)
          for (let attempt = 1; attempt <= 3; attempt += 1) {
            try {
              const res = await fetch(url, {
                headers: { Range: `bytes=${start}-${end}`, 'user-agent': 'genzai-video-installer' },
                signal: AbortSignal.timeout(timeoutMs),
              })
              if (res.status !== 206) throw new Error(`HTTP ${res.status}（不支持 Range）`)
              const buf = Buffer.from(await res.arrayBuffer())
              if (buf.length !== end - start + 1) throw new Error(`分段字节数不符：${buf.length}`)
              fs.writeFileSync(part, buf)
              return
            } catch (error) {
              if (attempt === 3) throw error
              await new Promise((r) => setTimeout(r, 1000 * attempt))
            }
          }
        })())
      }
      await Promise.all(jobs)
      const fd = fs.openSync(dest, 'w')
      for (let i = 0; i < parts; i += 1) fs.writeSync(fd, fs.readFileSync(path.join(partDir, `part-${i}.bin`)))
      fs.closeSync(fd)
      if (fs.statSync(dest).size !== size) throw new Error('合并后字节数不符')
      if (sha256 && sha256File(dest) !== sha256) throw new Error('sha256 不符')
      ensureDir(CACHE)
      try { fs.copyFileSync(dest, cacheFile) } catch {}
      log(`  ✓ ${path.basename(dest)}`)
      return { ok: true }
    } catch (error) {
      log(`  ! 并行下载失败（${String(error?.message || error)}），回退单流`)
      try { fs.rmSync(dest, { force: true }) } catch {}
    } finally {
      try { fs.rmSync(partDir, { recursive: true, force: true }) } catch {}
    }
  }
  return download({ file: path.basename(dest), size, sha256, urls }, dest)
}

function pyVersion(exe) {
  const r = run(exe, ['--version'], { timeoutMs: 30000 })
  return r.ok ? `${r.stdout}${r.stderr}`.trim() : ''
}

function checkPythonPackage(code) {
  return run(PY, ['-c', code], { timeoutMs: 120000 })
}

async function installPython() {
  if (fileOk(BASE_PY)) {
    const v = pyVersion(BASE_PY)
    if (/^Python 3\.12\./.test(v)) { log(`= 基础 Python 已就绪：${v}（${PYTHON_HOME}）`); return { ok: true, version: v } }
  }
  if (opt.noPython) return { ok: false, error: '基础 Python 不存在，且指定了 --no-python' }
  ensureDir(CACHE)
  const installer = path.join(CACHE, PYTHON.file)
  const dl = await download(PYTHON, installer)
  if (!dl.ok) return { ok: false, error: `Python 安装器下载失败：${dl.error}` }
  ensureDir(PYTHON_HOME)
  const args = [
    '/quiet',
    'InstallAllUsers=0',
    `TargetDir=${PYTHON_HOME}`,
    `PrependPath=${opt.noPath ? 0 : 1}`,
    'Include_launcher=1',
    'InstallLauncherAllUsers=0',
    'Include_pip=1',
    'Include_test=0',
    'Include_tcltk=1',
    'Include_doc=0',
    'Shortcuts=0',
  ]
  log(`… 安装基础 Python ${PYTHON.version} 到 ${PYTHON_HOME}（用户级，不要 UAC）`)
  const r = run(installer, args, { timeoutMs: 900000, quiet: false })
  if (!r.ok) return { ok: false, error: `Python 安装器退出 ${r.status}：${(r.stderr || '').slice(-300)}` }
  if (!fileOk(BASE_PY)) return { ok: false, error: `安装器结束但找不到 ${BASE_PY}` }
  const v = pyVersion(BASE_PY)
  if (!/^Python 3\.12\./.test(v)) return { ok: false, error: `基础 Python 版本不符：${v}` }
  log(`✓ 基础 Python：${v}`)
  return { ok: true, version: v }
}

function createVenv() {
  if (fileOk(PY)) { log(`= venv 已就绪：${VENV}`); return { ok: true } }
  if (!fileOk(BASE_PY)) return { ok: false, error: `基础 Python 缺失：${BASE_PY}` }
  ensureDir(VIDEO_ROOT)
  log(`… 创建 venv：${VENV}`)
  const r = run(BASE_PY, ['-m', 'venv', VENV], { timeoutMs: 300000, quiet: false })
  if (!r.ok) return { ok: false, error: `venv 创建失败：${(r.stderr || '').slice(-300)}` }
  return { ok: true }
}

function pipInstall(packages, { bestEffort = false } = {}) {
  if (!fileOk(PY)) return { ok: false, error: 'venv python 不存在' }
  run(PY, ['-m', 'pip', 'install', '--disable-pip-version-check', '-q', '--upgrade', 'pip'], { timeoutMs: 300000 })
  let lastError = ''
  for (const index of PIP_MIRRORS) {
    const args = ['-m', 'pip', 'install', '--disable-pip-version-check', '-q', '--index-url', index, ...packages]
    log(`… pip install（${index}）：${packages.join(' ')}`)
    const r = run(PY, args, { timeoutMs: 1200000 })
    if (r.ok) return { ok: true, index }
    lastError = (r.stderr || r.stdout || '').slice(-500)
    log(`  ! ${index} 失败，换镜像`)
  }
  if (bestEffort) return { ok: false, error: lastError }
  return { ok: false, error: lastError }
}

function ensurePackages() {
  const ids = [...(opt.only || ['asr', 'demucs', 'music'])].filter((id, i, arr) => arr.indexOf(id) === i)
  const imports = {
    asr: 'import torch, transformers, qwen_asr',
    demucs: 'import demucs',
    music: 'import librosa',
    // 说话人分离只依赖 sherpa-onnx 二进制/模型，不装 Python 包。
    diarization: 'print("ok")',
  }
  const need = ids.filter((id) => !checkPythonPackage(imports[id]).ok)
  let install = { ok: true, skipped: true }
  if (need.length) {
    const list = []
    for (const id of need) list.push(...(PIP_PACKAGES[id] || []))
    install = pipInstall(list, { bestEffort: need.includes('music') })
  }
  if (!install.ok) return install
  // laion-clap 是“尽力”项：失败只记录，不阻塞。
  if (ids.includes('music') && !checkPythonPackage('import laion_clap').ok) {
    const clap = pipInstall(['laion-clap'], { bestEffort: true })
    if (!clap.ok) log(`… laion-clap 未装上（可选，不阻塞）：${(clap.error || '').slice(-200)}`)
  }
  if (!need.length) log('= Python 依赖已就绪')
  return { ok: true }
}

function extractTarBz2(archive, destDir) {
  ensureDir(destDir)
  const r = run('tar.exe', ['-xjf', archive, '-C', destDir], { timeoutMs: 300000 })
  if (!r.ok) throw new Error(`解压失败：${(r.stderr || '').slice(-300)}`)
}

function installSherpa() {
  const exe = path.join(SHERPA, 'sherpa-onnx-offline.exe')
  const server = path.join(SHERPA, 'sherpa-onnx-offline-websocket-server.exe')
  const diarize = path.join(SHERPA, 'sherpa-onnx-offline-speaker-diarization.exe')
  const dll = path.join(SHERPA, 'onnxruntime.dll')
  if (fileOk(exe) && fileOk(server) && fileOk(diarize) && fileOk(dll)) { log('= sherpa-onnx 已就绪'); return { ok: true } }
  return download(SHERPA_PKG, path.join(CACHE, SHERPA_PKG.file)).then((dl) => {
    if (!dl.ok) return { ok: false, error: `sherpa-onnx 下载失败：${dl.error}` }
    const tmp = path.join(CACHE, `extract-sherpa-${process.pid}`)
    try {
      extractTarBz2(path.join(CACHE, SHERPA_PKG.file), tmp)
      const roots = fs.readdirSync(tmp).map((n) => path.join(tmp, n)).filter((p) => fs.statSync(p).isDirectory())
      const root = roots[0] || tmp
      const binSrc = path.join(root, 'bin')
      ensureDir(SHERPA)
      for (const name of fs.readdirSync(binSrc)) {
        const src = path.join(binSrc, name)
        if (fs.statSync(src).isFile()) fs.copyFileSync(src, path.join(SHERPA, name))
      }
      if (!fileOk(exe) || !fileOk(server) || !fileOk(diarize) || !fileOk(dll)) return { ok: false, error: '解压后缺少 sherpa 可执行文件/dll' }
      log(`✓ sherpa-onnx → ${SHERPA}`)
      return { ok: true }
    } catch (error) {
      return { ok: false, error: String(error?.message || error) }
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
    }
  })
}

async function installSenseVoice() {
  const dir = path.join(MODELS, 'sensevoice')
  ensureDir(dir)
  const results = []
  for (const f of SENSEVOICE.files) {
    const dest = path.join(dir, f.name)
    if (fileOk(dest, f.size, f.sha256)) { results.push({ ok: true, name: f.name }); continue }
    const dl = await download({ file: f.name, size: f.size, sha256: f.sha256, urls: [SENSEVOICE.base + f.name, SENSEVOICE.altBase + f.name] }, dest)
    results.push({ ok: dl.ok, name: f.name, error: dl.error })
  }
  const ok = results.every((r) => r.ok)
  if (ok) log(`✓ SenseVoice → ${dir}`)
  return { ok, results, error: results.find((r) => !r.ok)?.error }
}

async function installQwen() {
  const dir = path.join(MODELS, 'qwen3-asr')
  ensureDir(dir)
  const results = []
  for (const f of QWEN_FILES) {
    const dest = path.join(dir, f.name)
    const urls = [QWEN_BASE + f.name, QWEN_ALT_BASE + f.name]
    if (f.name === 'model.safetensors') {
      const dl = await downloadRanges(urls, dest, { size: f.size, sha256: f.sha256, parts: 8 })
      results.push({ ok: dl.ok, name: f.name, error: dl.error })
    } else {
      if (fileOk(dest, f.size)) { results.push({ ok: true, name: f.name }); continue }
      const dl = await download({ file: f.name, size: f.size, urls }, dest)
      results.push({ ok: dl.ok, name: f.name, error: dl.error })
    }
  }
  const ok = results.every((r) => r.ok)
  if (ok) log(`✓ Qwen3-ASR → ${dir}`)
  return { ok, results, error: results.find((r) => !r.ok)?.error }
}

async function installFpcalc() {
  const exe = path.join(BIN, 'fpcalc.exe')
  if (fileOk(exe)) { log('= fpcalc 已就绪'); return { ok: true } }
  const dl = await download(FPCALC, path.join(CACHE, FPCALC.file))
  if (!dl.ok) return { ok: false, error: `fpcalc 下载失败：${dl.error}` }
  const tmp = path.join(CACHE, `extract-fpcalc-${process.pid}`)
  try {
    ensureDir(tmp)
    const r = run('tar.exe', ['-xf', path.join(CACHE, FPCALC.file), '-C', tmp], { timeoutMs: 120000 })
    if (!r.ok) return { ok: false, error: 'fpcalc 解压失败' }
    const found = findFile(tmp, 'fpcalc.exe')
    if (!found) return { ok: false, error: '压缩包里没有 fpcalc.exe' }
    fs.copyFileSync(found, exe)
    log(`✓ fpcalc → ${exe}`)
    return { ok: true }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  }
}

async function installDiarization() {
  const dir = path.join(MODELS, 'diarization')
  const segDir = path.join(dir, 'pyannote-segmentation-3-0')
  const segModel = path.join(segDir, DIARIZATION.segmentationModel.name)
  const embed = path.join(dir, DIARIZATION.embedding.dest)
  const segConst = DIARIZATION.segmentationModel
  if (fileOk(segModel, segConst.size, segConst.sha256)
    && fileOk(embed, DIARIZATION.embedding.size, DIARIZATION.embedding.sha256)) {
    log(`= 说话人分离模型已就绪：${dir}`)
    return { ok: true }
  }
  ensureDir(segDir)
  ensureDir(CACHE)
  // 1) pyannote 分割包：下载 tar → 解压 → 只留 model.onnx + LICENSE。
  if (!fileOk(segModel, segConst.size, segConst.sha256)) {
    const tarPath = path.join(CACHE, DIARIZATION.segmentation.file)
    const dl = await download(DIARIZATION.segmentation, tarPath)
    if (!dl.ok) return { ok: false, error: `说话人分割包下载失败：${dl.error}` }
    const tmp = path.join(CACHE, `extract-diarization-${process.pid}-${Date.now()}`)
    try {
      extractTarBz2(tarPath, tmp)
      const found = findFile(tmp, 'model.onnx')
      if (!found) return { ok: false, error: '分割包里没有 model.onnx' }
      fs.copyFileSync(found, segModel)
      const license = findFile(tmp, 'LICENSE')
      if (license) fs.copyFileSync(license, path.join(segDir, 'LICENSE'))
      if (!fileOk(segModel, segConst.size, segConst.sha256)) {
        try { fs.rmSync(segModel, { force: true }) } catch {}
        return { ok: false, error: '分割模型 sha256/大小不符' }
      }
      log(`✓ pyannote 分割 → ${segModel}`)
    } catch (error) {
      return { ok: false, error: `分割包解压失败：${String(error?.message || error)}` }
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
    }
  }
  // 2) 3dspeaker 说话人嵌入（39.6MB；官方 sha256）。
  const dlEmbed = await download(DIARIZATION.embedding, embed)
  if (!dlEmbed.ok) return { ok: false, error: `说话人嵌入模型下载失败：${dlEmbed.error}` }
  log(`✓ 3dspeaker 嵌入 → ${embed}`)
  return { ok: true }
}

async function installStreaming() {
  const dir = path.join(MODELS, 'streaming')
  const allOk = STREAMING.files.every((f) => fileOk(path.join(dir, f.name), f.size, f.sha256))
    && fileOk(path.join(dir, STREAMING.vad.file), STREAMING.vad.size, STREAMING.vad.sha256)
  if (allOk) {
    log(`= 流式听写模型已就绪：${dir}`)
    return { ok: true }
  }
  ensureDir(dir)
  ensureDir(CACHE)
  // 1) zipformer tar → 只留 tokens/encoder/decoder/joiner（int8）。
  if (!STREAMING.files.every((f) => fileOk(path.join(dir, f.name), f.size, f.sha256))) {
    const tarPath = path.join(CACHE, STREAMING.tar.file)
    const dl = await download(STREAMING.tar, tarPath)
    if (!dl.ok) return { ok: false, error: `流式模型包下载失败：${dl.error}` }
    const tmp = path.join(CACHE, `extract-streaming-${process.pid}-${Date.now()}`)
    try {
      extractTarBz2(tarPath, tmp)
      for (const f of STREAMING.files) {
        const found = findFile(tmp, f.name)
        if (!found) return { ok: false, error: `流式包里没有 ${f.name}` }
        fs.copyFileSync(found, path.join(dir, f.name))
        if (!fileOk(path.join(dir, f.name), f.size, f.sha256)) {
          try { fs.rmSync(path.join(dir, f.name), { force: true }) } catch {}
          return { ok: false, error: `${f.name} sha256/大小不符` }
        }
      }
      log(`✓ zipformer zh-14M → ${dir}`)
    } catch (error) {
      return { ok: false, error: `流式包解压失败：${String(error?.message || error)}` }
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
    }
  }
  // 2) silero VAD（流式前的切段/端点，2.2MB）。
  const dlVad = await download(STREAMING.vad, path.join(dir, STREAMING.vad.file))
  if (!dlVad.ok) return { ok: false, error: `silero VAD 下载失败：${dlVad.error}` }
  log(`✓ silero VAD → ${path.join(dir, STREAMING.vad.file)}`)
  return { ok: true }
}

function findFile(dir, name) {  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {    const full = path.join(dir, entry.name)
    if (entry.isFile() && entry.name.toLowerCase() === name.toLowerCase()) return full
    if (entry.isDirectory()) {
      const hit = findFile(full, name)
      if (hit) return hit
    }
  }
  return ''
}

function demucsWeights() {
  const torchHome = path.join(MODELS, 'torch')
  const marker = path.join(torchHome, 'hub', 'checkpoints', '955717e8-8726e21a.th')
  if (fileOk(marker)) { log('= Demucs htdemucs 权重已就绪'); return { ok: true } }
  if (!fileOk(PY)) return { ok: false, error: 'venv 不存在，无法下载 Demucs 权重' }
  log('… 拉取 Demucs htdemucs 权重（首次约 80MB）')
  const r = run(PY, ['-c', "from demucs.pretrained import get_model; get_model('htdemucs'); print('ok')"], {
    timeoutMs: 900000, env: { TORCH_HOME: torchHome }, quiet: false,
  })
  if (!r.ok) return { ok: false, error: `Demucs 权重失败：${(r.stderr || r.stdout || '').slice(-400)}` }
  if (!fileOk(marker)) {
    // 不同 demucs 版本的缓存文件名可能不同；只要 checkpoints 下有 .th 就算就绪
    const ckpt = path.join(torchHome, 'hub', 'checkpoints')
    const any = fs.existsSync(ckpt) && fs.readdirSync(ckpt).some((n) => n.endsWith('.th'))
    if (!any) return { ok: false, error: '没有找到 Demucs 权重文件' }
  }
  log('✓ Demucs 权重')
  return { ok: true }
}

function clapNativeDir() {
  return path.join(MODELS, CLAP_NATIVE.dir)
}

/** 原生 CLAP 权重是否齐全（文件清单在 CLAP_NATIVE.files）。 */
function clapNativeReady() {
  return CLAP_NATIVE.files.every((name) => fileOk(path.join(clapNativeDir(), name)))
}

function clapStatus() {
  if (!fileOk(PY)) return { ok: false, error: 'venv 不存在' }
  // P54-R14：优先 transformers 原生 ClapModel；laion-clap 只作为旧环境 fallback。
  const native = checkPythonPackage('import torch, transformers; from transformers import ClapModel, ClapProcessor; print(transformers.__version__)')
  if (native.ok) return { ok: true, runtime: 'native', version: (native.stdout || '').trim().split('\n').pop() || '' }
  const legacy = checkPythonPackage('import laion_clap; import torchvision; print("ok")')
  return {
    ok: false,
    runtime: 'none',
    error: native.stderr || legacy.stderr || 'transformers/torch 未装',
  }
}

/**
 * 下载 transformers 原生 CLAP（laion/clap-htsat-unfused）。
 * 先 hf-mirror，失败回退 huggingface 直连；成功后写 install-manifest.json（逐文件 sha256）。
 * 只下载到 models/clap-native，不动旧 models/clap 的 1.86GB 权重。
 */
async function installClapNative() {
  const dir = clapNativeDir()
  if (clapNativeReady()) { log('= CLAP（native）权重已就绪'); return { ok: true, cached: true } }
  if (!fileOk(PY)) return { ok: false, error: 'venv 不存在，无法下载 native CLAP' }
  ensureDir(dir)
  const cacheRoot = path.join(CACHE, 'hf-clap-native')
  ensureDir(cacheRoot)
  let lastError = ''
  for (const endpoint of CLAP_NATIVE.endpoints) {
    log(`… 下载 CLAP（native，约 586MB）← ${new URL(endpoint).host}`)
    const code = [
      'import json, os, sys, time',
      'from huggingface_hub import snapshot_download',
      'dest = sys.argv[1]',
      't0 = time.time()',
      "p = snapshot_download(repo_id='laion/clap-htsat-unfused', local_dir=dest)",
      "print(json.dumps({'ok': True, 'path': p, 'ms': int((time.time()-t0)*1000)}))",
    ].join('\n')
    const r = run(PY, ['-c', code, dir], {
      timeoutMs: 1800000,
      env: {
        HF_ENDPOINT: endpoint,
        HF_HOME: cacheRoot,
        HF_HUB_DISABLE_TELEMETRY: '1',
      },
      quiet: false,
    })
    if (!r.ok) {
      lastError = `snapshot_download 失败：${(r.stderr || r.stdout || '').slice(-400)}`
      log(`… ${new URL(endpoint).host} 失败，回退下一个 endpoint`)
      continue
    }
    const missing = CLAP_NATIVE.files.filter((name) => !fileOk(path.join(dir, name)))
    if (missing.length) {
      lastError = `下载后仍缺文件：${missing.join(', ')}`
      continue
    }
    const weight = path.join(dir, CLAP_NATIVE.weight.name)
    if (!fileOk(weight, CLAP_NATIVE.weight.size)) {
      lastError = `权重大小不符：${path.basename(weight)}`
      continue
    }
    const manifest = {
      version: 1,
      repo: CLAP_NATIVE.repo,
      endpoint,
      installedAt: new Date().toISOString(),
      totalBytes: 0,
      files: [],
    }
    for (const name of CLAP_NATIVE.files) {
      const file = path.join(dir, name)
      const bytes = fs.statSync(file).size
      manifest.totalBytes += bytes
      manifest.files.push({ name, bytes, sha256: sha256File(file) })
    }
    fs.writeFileSync(path.join(dir, 'install-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    log(`✓ CLAP（native）→ ${dir}（${manifest.files.length} 文件 / ${(manifest.totalBytes / 1048576).toFixed(1)}MB）`)
    return { ok: true, dir, bytes: manifest.totalBytes }
  }
  return { ok: false, error: lastError || 'CLAP native 下载失败' }
}

/** 兼容旧调用名（R14 前叫 installClapModel，只下 laion 1.86GB）。 */
async function installClapModel() {
  return installClapNative()
}

function writeVscodeSettings() {
  const dir = path.join(VIDEO_ROOT, '.vscode')
  ensureDir(dir)
  const file = path.join(dir, 'settings.json')
  const data = {
    'python.defaultInterpreterPath': PY,
    'python.terminal.activateEnvironment': true,
  }
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  log(`✓ VS Code 工作区设置 → ${file}`)
  return file
}

/** 把仓库里的 Python 边车复制到视频根（<本机路径> 自包含；仓库仍是源）。 */
function deployServer() {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const src = path.join(here, '..', 'server', 'video_sidecar.py')
  const dest = path.join(SERVER, 'video_sidecar.py')
  try {
    ensureDir(SERVER)
    if (fileOk(src)) {
      fs.copyFileSync(src, dest)
      log(`✓ 边车服务 → ${dest}`)
      return { ok: true }
    }
    return { ok: false, error: `仓库里没有 ${src}` }
  } catch (error) {
    return { ok: false, error: String(error?.message || error) }
  }
}

function pythonPathOnUserPath() {
  const r = run('reg.exe', ['query', 'HKCU\\Environment', '/v', 'Path'], { timeoutMs: 30000 })
  if (!r.ok) return { ok: false, value: '' }
  const m = /Path\s+REG_(?:EXPAND_)?SZ\s+(.*)/i.exec(r.stdout)
  return { ok: Boolean(m), value: m ? m[1].trim() : '' }
}

function pyLauncher() {
  const candidates = [
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Python', 'Launcher', 'py.exe'),
    path.join(PYTHON_HOME, 'py.exe'),
  ]
  return candidates.find((p) => fileOk(p)) || ''
}

function statusReport() {
  const items = []
  const push = (id, ok, detail = {}) => items.push({ id, ok: Boolean(ok), ...detail })
  push('python', fileOk(BASE_PY), { path: BASE_PY, version: fileOk(BASE_PY) ? pyVersion(BASE_PY) : '' })
  push('venv', fileOk(PY), { path: VENV, version: fileOk(PY) ? pyVersion(PY) : '' })
  const pkgCodes = {
    torch: 'import torch; print(torch.__version__)',
    transformers: 'import transformers; print(transformers.__version__)',
    qwen_asr: 'import qwen_asr; print("ok")',
    demucs: 'import demucs; print(demucs.__version__)',
    librosa: 'import librosa; print(librosa.__version__)',
    laion_clap: 'import laion_clap; print("ok")',
    clap_native: 'import torch, transformers; from transformers import ClapModel, ClapProcessor; print(transformers.__version__)',
  }
  const pkg = {}
  for (const [name, code] of Object.entries(pkgCodes)) {
    const r = fileOk(PY) ? checkPythonPackage(code) : { ok: false, stdout: '', stderr: '' }
    pkg[name] = { ok: r.ok, version: (r.stdout || '').trim().split('\n').pop() || '' }
  }
  push('packages', pkg.torch.ok && pkg.transformers.ok && pkg.qwen_asr.ok && pkg.demucs.ok && pkg.librosa.ok, { packages: pkg })
  push('sherpa', fileOk(path.join(SHERPA, 'sherpa-onnx-offline.exe')) && fileOk(path.join(SHERPA, 'sherpa-onnx-offline-websocket-server.exe')) && fileOk(path.join(SHERPA, 'sherpa-onnx-offline-speaker-diarization.exe')) && fileOk(path.join(SHERPA, 'onnxruntime.dll')), { path: SHERPA })
  // P54-R9：分离模型（可选；--diarization/--only diarization 时算必需）。
  const diarDir = path.join(MODELS, 'diarization')
  const diarSeg = path.join(diarDir, 'pyannote-segmentation-3-0', DIARIZATION.segmentationModel.name)
  const diarEmbed = path.join(diarDir, DIARIZATION.embedding.dest)
  push('diarization', fileOk(diarSeg, DIARIZATION.segmentationModel.size, DIARIZATION.segmentationModel.sha256) && fileOk(diarEmbed, DIARIZATION.embedding.size, DIARIZATION.embedding.sha256), { path: diarDir })
  // P54-R11：流式模型（可选；--streaming/--only streaming 时算必需）。
  const streamDir = path.join(MODELS, 'streaming')
  push('streaming', STREAMING.files.every((f) => fileOk(path.join(streamDir, f.name), f.size, f.sha256))
    && fileOk(path.join(streamDir, STREAMING.vad.file), STREAMING.vad.size, STREAMING.vad.sha256), { path: streamDir })
  push('sensevoice', SENSEVOICE.files.every((f) => fileOk(path.join(MODELS, 'sensevoice', f.name), f.size, f.sha256)), { path: path.join(MODELS, 'sensevoice') })
  push('qwen', QWEN_FILES.every((f) => fileOk(path.join(MODELS, 'qwen3-asr', f.name), f.size)), { path: path.join(MODELS, 'qwen3-asr') })
  push('fpcalc', fileOk(path.join(BIN, 'fpcalc.exe')), { path: path.join(BIN, 'fpcalc.exe') })
  const demucsCkpt = path.join(MODELS, 'torch', 'hub', 'checkpoints')
  const demucsOk = fs.existsSync(demucsCkpt) && fs.readdirSync(demucsCkpt).some((n) => n.endsWith('.th'))
  push('demucs_weights', demucsOk, { path: demucsCkpt })
  push('clap', pkg.clap_native.ok, { version: pkg.clap_native.version, legacy: pkg.laion_clap.ok })
  push('clap_ckpt', clapNativeReady(), {
    path: clapNativeDir(),
    native: clapNativeReady(),
    legacy: fileOk(path.join(MODELS, 'clap', CLAP_CKPT.file), CLAP_CKPT.size),
    optional: true,
  })
  const onlyDiarization = Boolean(opt.only && opt.only.size === 1 && opt.only.has('diarization'))
  const onlyStreaming = Boolean(opt.only && opt.only.size === 1 && opt.only.has('streaming'))
  let required = onlyDiarization
    ? ['sherpa', 'diarization']
    : onlyStreaming
      ? ['sherpa', 'streaming']
      : ['python', 'venv', 'packages', 'sherpa', 'sensevoice', 'qwen', 'fpcalc', 'demucs_weights']
  if (!onlyDiarization && !onlyStreaming) {
    if (!want('asr')) required.splice(required.indexOf('qwen'), 1)
    if (!want('demucs')) required.splice(required.indexOf('demucs_weights'), 1)
    if (!want('music')) required.splice(required.indexOf('fpcalc'), 1)
  }
  if (want('diarization')) required.push('diarization')
  if (want('streaming')) required.push('streaming')
  const failed = required.filter((id) => !items.find((x) => x.id === id)?.ok)
  return { ok: failed.length === 0, root: VIDEO_ROOT, pythonHome: PYTHON_HOME, required, failed, items }
}

function printStatus(status) {
  log(`视频根：${status.root}`)
  log(`基础 Python：${status.pythonHome}`)
  for (const item of status.items) {
    const mark = item.ok ? '✓' : '✗'
    let extra = ''
    if (item.version) extra = ` ${item.version}`
    if (item.packages) extra = ' ' + Object.entries(item.packages).map(([k, v]) => `${k}:${v.ok ? (v.version || 'ok') : '缺'}`).join(' ')
    log(`  ${mark} ${item.id}${extra}`)
  }
  log(status.ok ? '✓ 核心就绪' : `✗ 缺少：${status.failed.join(', ')}`)
}

async function main() {
  if (opt.check) {
    const status = statusReport()
    if (opt.json) console.log(JSON.stringify(status, null, 2))
    else printStatus(status)
    process.exit(status.ok ? 0 : 1)
  }
  ensureDir(VIDEO_ROOT)
  ensureDir(BIN)
  ensureDir(MODELS)
  ensureDir(LOGS)
  ensureDir(SERVER)
  ensureDir(CACHE)

  let result = { ok: true, steps: [] }
  const step = (name, r) => { result.steps.push({ name, ok: r.ok, error: r.error || '' }); if (!r.ok) result.ok = false; return r }
  const onlyDiarization = Boolean(opt.only && opt.only.size === 1 && opt.only.has('diarization'))
  const onlyStreaming = Boolean(opt.only && opt.only.size === 1 && opt.only.has('streaming'))

  // P54-R9/R11：分离/流式只需要 sherpa CLI + 模型，不依赖 Python/venv。
  if (want('diarization')) {
    step('sherpa', await installSherpa())
    step('diarization', await installDiarization())
  }
  if (want('streaming')) {
    step('sherpa', await installSherpa())
    step('streaming', await installStreaming())
  }

  const py = step('python', want('asr') || want('demucs') ? await installPython() : { ok: true, skipped: true })
  if (py.ok && !onlyDiarization && !onlyStreaming) {
    step('venv', createVenv())
    if (fileOk(PY)) {
      step('packages', ensurePackages())
      step('sherpa', want('asr') ? await installSherpa() : { ok: true, skipped: true })
      step('sensevoice', want('asr') ? await installSenseVoice() : { ok: true, skipped: true })
      step('qwen', want('asr') ? await installQwen() : { ok: true, skipped: true })
      step('fpcalc', want('music') ? await installFpcalc() : { ok: true, skipped: true })
      step('demucs_weights', want('demucs') ? demucsWeights() : { ok: true, skipped: true })
      if (want('music')) {
        const clap = clapStatus()
        result.steps.push({ name: 'clap', ok: clap.ok, optional: true, error: clap.error || '' })
        if (!clap.ok) log(`… CLAP 原生运行时未就绪（可选，不阻塞）：${clap.error || 'transformers/torch 未安装'}`)
        if (opt.withClapModel) {
          const model = await installClapModel()
          result.steps.push({ name: 'clap_model', ok: model.ok, optional: true, error: model.error || '' })
          if (!model.ok) log(`… CLAP 权重下载失败（可选，不阻塞）：${model.error || ''}`)
        }
      }
      step('server', deployServer())
      try { writeVscodeSettings() } catch (error) { step('vscode', { ok: false, error: String(error?.message || error) }) }
    }
  }
  const status = statusReport()
  result.status = status
  if (opt.json) console.log(JSON.stringify(result, null, 2))
  else {
    log('')
    printStatus(status)
    log(`用户 PATH ${pythonPathOnUserPath().ok ? '已包含' : '未包含'} Python；py 启动器：${pyLauncher() || '未找到'}`)
  }
  process.exit(result.ok && status.ok ? 0 : 1)
}

main().catch((error) => fail(String(error?.stack || error?.message || error), 1))
