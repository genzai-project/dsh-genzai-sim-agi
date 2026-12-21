/**
 * @file models.mjs
 * @role 「视频」模型/二进制清单：只读探测（存在/大小/sha256/就绪），**永不下载**。
 * @exports VIDEO_ROOT_DEFAULT, PYTHON_HOME_DEFAULT, videoRoot, pythonHome, MODEL_SPECS,
 *          modelSpecs, modelPath, formatBytes, sha256File, probeFile, listModels, missingHints
 * @note 安装/下载只在 `scripts/install-video-env.mjs`；本模块给 CLI/宿主/测试共用一份清单，
 *       避免“页面说已装、CLI 说没装”。路径可用 GENZAI_VIDEO_ROOT / GENZAI_PYTHON_HOME 覆盖（测试用）。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export const VIDEO_ROOT_DEFAULT = '<本机路径>'
export const PYTHON_HOME_DEFAULT = '<本机路径>'

/** 视频根（每次调用重算，测试/搬家可用环境变量）。 */
export function videoRoot(env = process.env) {
  return path.resolve(String(env?.GENZAI_VIDEO_ROOT || VIDEO_ROOT_DEFAULT))
}

export function pythonHome(env = process.env) {
  return path.resolve(String(env?.GENZAI_PYTHON_HOME || PYTHON_HOME_DEFAULT))
}

export function formatBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0)
  if (n >= 1024 * 1024 * 1024) return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  if (n >= 1024) return `${Math.round(n / 1024)} KB`
  return `${n} B`
}

/** 文件 sha256（流式；不存在返回空串，不抛）。 */
export function sha256File(file) {
  try {
    const h = crypto.createHash('sha256')
    const fd = fs.openSync(file, 'r')
    const buf = Buffer.alloc(1024 * 1024)
    try {
      let n
      while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n))
    } finally {
      fs.closeSync(fd)
    }
    return h.digest('hex')
  } catch {
    return ''
  }
}

/**
 * 模型/二进制清单。`size` 是已知的稳定字节数（下载校验用）；`optional` 失败不阻塞。
 * @returns {Array<object>}
 */
export function modelSpecs({ root = videoRoot(), pyHome = pythonHome() } = {}) {
  const venv = path.join(root, 'venv')
  const models = path.join(root, 'models')
  const bin = path.join(root, 'bin')
  return [
    {
      id: 'python', label: '基础 Python 3.12', kind: 'python', optional: false,
      path: path.join(pyHome, 'python.exe'),
      hint: '运行 scripts/install-video-env.mjs 安装官方 Python 3.12（用户级）',
    },
    {
      id: 'venv', label: '视频 venv', kind: 'python', optional: false,
      path: path.join(venv, 'Scripts', 'python.exe'),
      hint: '基础 Python 装好后运行 install-video-env.mjs 创建 venv',
    },
    {
      id: 'sherpa-offline', label: 'sherpa-onnx CLI', kind: 'binary', optional: false,
      path: path.join(bin, 'sherpa-onnx', 'sherpa-onnx-offline.exe'),
      hint: '运行 install-video-env.mjs 下载 sherpa-onnx v2.0.3 win-x64 shared MT',
    },
    {
      id: 'sherpa-server', label: 'sherpa-onnx 常驻 server', kind: 'binary', optional: false,
      path: path.join(bin, 'sherpa-onnx', 'sherpa-onnx-offline-websocket-server.exe'),
      hint: '同一安装包里的 websocket server；缺失时只能走 CLI 兜底（慢）',
    },
    {
      id: 'onnxruntime', label: 'onnxruntime.dll', kind: 'binary', optional: false,
      path: path.join(bin, 'sherpa-onnx', 'onnxruntime.dll'),
      hint: 'sherpa-onnx 依赖的同目录 DLL',
    },
    {
      id: 'sensevoice-model', label: 'SenseVoice int8', kind: 'model', optional: false,
      path: path.join(models, 'sensevoice', 'model.int8.onnx'), size: 239233841,
      hint: '运行 install-video-env.mjs 下载 SenseVoice int8（239,233,841 B）',
    },
    {
      id: 'sensevoice-tokens', label: 'SenseVoice tokens', kind: 'model', optional: false,
      path: path.join(models, 'sensevoice', 'tokens.txt'), size: 315894,
      hint: 'SenseVoice 分词表（315,894 B）',
    },
    {
      id: 'qwen-model', label: 'Qwen3-ASR 0.6B', kind: 'model', optional: true,
      path: path.join(models, 'qwen3-asr', 'model.safetensors'), size: 1876091704,
      hint: '可选主用；运行 install-video-env.mjs 下载（1.88GB）',
    },
    {
      id: 'qwen-config', label: 'Qwen3-ASR 配置', kind: 'model', optional: true,
      path: path.join(models, 'qwen3-asr', 'config.json'),
      hint: 'Qwen 权重旁的 config/tokenizer 文件',
    },
    {
      id: 'fpcalc', label: 'Chromaprint fpcalc', kind: 'binary', optional: false,
      path: path.join(bin, 'fpcalc.exe'),
      hint: '识曲指纹；运行 install-video-env.mjs 下载 fpcalc 1.5.1',
    },
    {
      id: 'demucs-weights', label: 'Demucs htdemucs 权重', kind: 'weights', optional: true,
      path: path.join(models, 'torch', 'hub', 'checkpoints'),
      hint: '按需；运行 install-video-env.mjs 或首次 demucs 时自动下载',
    },
    {
      id: 'clap-package', label: 'laion-clap（旧 fallback）', kind: 'package', optional: true,
      path: path.join(venv, 'Lib', 'site-packages', 'laion_clap'),
      hint: '可选；只在旧环境 fallback；native CLAP 用 transformers',
    },
    {
      // P54-R14：transformers 原生 CLAP（laion/clap-htsat-unfused，约 586MB）。
      // 目录里必须同时有权重/配置/分词器，否则 from_pretrained 会失败。
      id: 'clap-native', label: 'CLAP（transformers 原生）', kind: 'clap-native', optional: true,
      path: path.join(models, 'clap-native'),
      files: ['pytorch_model.bin', 'config.json', 'preprocessor_config.json', 'tokenizer.json'],
      size: 614525833,
      hint: '可选；约 586MB，运行 install-video-env.mjs --only music --with-clap-model 下载',
    },
    {
      id: 'clap-ckpt', label: 'CLAP 旧权重（fallback）', kind: 'model', optional: true,
      path: path.join(models, 'clap', '630k-audioset-best.pt'), size: 1863587645,
      hint: '可选；1.86GB，只给 laion-clap fallback；native 就绪时不参与',
    },
  ]
}

export function modelPath(id, opts = {}) {
  return modelSpecs(opts).find((m) => m.id === id)?.path || ''
}

/**
 * 探测一个文件/目录。
 * @returns {{ok:boolean, exists:boolean, isFile:boolean, isDir:boolean, bytes:number,
 *           sizeOk:boolean|null, sha256:string, error:string}}
 */
export function probeFile(file, { size = null, sha256 = '' } = {}) {
  const out = { ok: false, exists: false, isFile: false, isDir: false, bytes: 0, sizeOk: null, sha256: '', error: '' }
  try {
    const st = fs.statSync(file)
    out.exists = true
    out.isFile = st.isFile()
    out.isDir = st.isDirectory()
    out.bytes = st.size
    if (!st.isFile() && !st.isDirectory()) { out.error = '不是普通文件/目录'; return out }
    if (size != null) {
      out.sizeOk = st.isFile() && st.size === size
      if (!out.sizeOk) { out.error = `大小不符：${st.size} != ${size}`; return out }
    }
    if (sha256) {
      out.sha256 = sha256File(file)
      if (out.sha256 !== sha256) { out.error = 'sha256 不符'; return out }
    }
    out.ok = true
    return out
  } catch (error) {
    out.error = error?.code === 'ENOENT' ? '不存在' : String(error?.message || error)
    return out
  }
}

function demucsWeightFile(dir) {
  try {
    const files = fs.readdirSync(dir).filter((n) => n.endsWith('.th'))
    return files[0] ? path.join(dir, files[0]) : ''
  } catch {
    return ''
  }
}

/** 原生 CLAP 目录：必须有 files 清单里的每个文件（缺一个就当未就绪）。 */
function probeDirFiles(dir, files = []) {
  let bytes = 0
  for (const name of files) {
    try {
      const st = fs.statSync(path.join(dir, name))
      if (!st.isFile() || st.size <= 0) return { ok: false, exists: true, isFile: false, isDir: true, bytes: 0, sizeOk: null, sha256: '', error: `缺 ${name}` }
      bytes += st.size
    } catch {
      return { ok: false, exists: false, isFile: false, isDir: false, bytes: 0, sizeOk: null, sha256: '', error: `缺 ${name}` }
    }
  }
  return { ok: true, exists: true, isFile: false, isDir: true, bytes, sizeOk: null, sha256: '', error: '' }
}

/**
 * 清单 + 就绪状态（纯本地 IO；不 spawn、不联网）。
 * @returns {{root:string, pythonHome:string, models:Array<object>, ok:boolean, missing:string[]}}
 */
export function listModels(opts = {}) {
  const root = opts.root || videoRoot()
  const pyHome = opts.pyHome || pythonHome()
  const models = modelSpecs({ root, pyHome }).map((spec) => {
    let probe
    if (spec.kind === 'weights') {
      const hit = demucsWeightFile(spec.path)
      probe = hit
        ? { ok: true, exists: true, isFile: true, isDir: false, bytes: fs.statSync(hit).size, sizeOk: null, sha256: '', error: '', file: hit }
        : { ok: false, exists: false, isFile: false, isDir: false, bytes: 0, sizeOk: null, sha256: '', error: '没有 .th 权重' }
    } else if (spec.kind === 'package') {
      probe = probeFile(spec.path)
    } else if (spec.kind === 'clap-native') {
      probe = probeDirFiles(spec.path, spec.files)
    } else {
      probe = probeFile(spec.path, { size: spec.size ?? null })
    }
    return {
      ...spec,
      ready: probe.ok,
      exists: probe.exists,
      bytes: probe.bytes,
      sizeLabel: formatBytes(probe.bytes),
      error: probe.error,
      hint: probe.ok ? '' : spec.hint,
    }
  })
  const missing = models.filter((m) => !m.ready && !m.optional).map((m) => m.id)
  return { root, pythonHome: pyHome, models, ok: missing.length === 0, missing }
}

/** 缺失项的可读提示（给 CI/页面/CLI 用）。 */
export function missingHints(opts = {}) {
  return listModels(opts).models.filter((m) => !m.ready && !m.optional).map((m) => `${m.label}：${m.hint}`)
}
