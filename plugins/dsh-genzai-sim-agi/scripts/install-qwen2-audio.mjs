#!/usr/bin/env node
// P54-R10：Qwen2-Audio 7B 安装/体检器（独立 venv，不碰 Demucs/CLAP 的 torch）。
//
// 用法:
//   node install-qwen2-audio.mjs --check              # 只查 venv/CUDA/torch/transformers/bitsandbytes/模型；不下载、不建大目录
//   node install-qwen2-audio.mjs --apply              # 建 venv-qwen + 装 CUDA torch/torchaudio + 依赖 + 下载模型
//   node install-qwen2-audio.mjs --probe [--wav x]    # 加载一次 + 30s wav 推理 + 显存测量，跑完卸载
//   node install-qwen2-audio.mjs --check --json       # 机器可读
//
// 边界：不写系统 PATH；不碰 ComfyUI；权重/venv 只落 <本机路径>；模型不进仓库。
// 真实耗时：CUDA 轮子约 3GB、模型 bf16 约 15.7GB；--apply 建议放后台 job，55 分钟还没完成就停。
// 失败码：QWEN_INSTALL_BASE/PIP_TORCH/PIP_DEPS/QUANT/MODEL/VERIFY/PROBE，全部带 hint。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  QWEN_AUDIO_MODEL, QWEN_AUDIO_PORT, qwenAudioPaths, qwenAudioInstalled,
  startQwenAudio, stopQwenAudio, unloadQwenAudio, understandQwenAudio, qwenHealth,
} from '../tools/lib/video/qwen-audio.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VIDEO_ROOT = path.resolve(process.env.GENZAI_VIDEO_ROOT || '<本机路径>');
const PYTHON_HOME = path.resolve(process.env.GENZAI_PYTHON_HOME || '<本机路径>');
const BASE_PY = path.join(PYTHON_HOME, 'python.exe');
const VENV = path.join(VIDEO_ROOT, 'venv-qwen');
const VPY = path.join(VENV, 'Scripts', 'python.exe');
const MODEL_DIR = path.join(VIDEO_ROOT, 'models', 'qwen2-audio');
const TMP_DIR = path.join(VIDEO_ROOT, 'tmp');
const MANIFEST = path.join(MODEL_DIR, 'install-manifest.json');
const REPO = 'Qwen/Qwen2-Audio-7B-Instruct';
const HF_ENDPOINTS = ['https://hf-mirror.com', 'https://huggingface.co'];

const TORCH_INDEXES = [
  'https://download.pytorch.org/whl/cu128',
  'https://download.pytorch.org/whl/cu129',
  'https://download.pytorch.org/whl/cu130',
];
const PIP_MIRRORS = [
  'https://mirrors.aliyun.com/pypi/simple',
  'https://pypi.tuna.tsinghua.edu.cn/simple',
  'https://pypi.org/simple',
];
// transformers 5.x 会走 kernels 运行时（离线模式解析 kernels-community/activation 失败），
// Qwen2-Audio 用 4.57.x 已验证；这里锁 <5，避免下次重装又踩到。
const PIP_DEPS = ['transformers>=4.45,<5', 'accelerate', 'fastapi', 'uvicorn', 'soundfile', 'librosa', 'huggingface_hub', 'safetensors'];

const argv = process.argv.slice(2);
const opt = { check: false, apply: false, probe: false, json: false, wav: '', home: '', help: false };
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (a === '--check') opt.check = true;
  else if (a === '--apply') opt.apply = true;
  else if (a === '--probe') opt.probe = true;
  else if (a === '--json') opt.json = true;
  else if (a === '--help' || a === '-h') opt.help = true;
  else if (a === '--wav') {
    opt.wav = String(argv[i + 1] || '');
    if (!opt.wav) fail('QWEN_INSTALL_ARG', '--wav 需要文件路径');
    i += 1;
  } else if (a === '--home') {
    opt.home = String(argv[i + 1] || '');
    if (!opt.home) fail('QWEN_INSTALL_ARG', '--home 需要目录');
    i += 1;
  } else fail('QWEN_INSTALL_ARG', `未知参数：${a}`);
}
if (opt.help || (!opt.check && !opt.apply && !opt.probe)) {
  console.log('用法: node install-qwen2-audio.mjs --check | --apply | --probe [--wav x.wav] [--json] [--home 临时数据根]');
  console.log('说明: --check 只查不下载；--apply 建 venv-qwen + CUDA torch + 依赖 + 下载 Qwen2-Audio-7B-Instruct；');
  console.log('      --probe 加载一次、跑 30s wav、记录耗时/峰值显存，跑完卸载；装不下就记「未验」，CLAP 继续可用。');
  process.exit(opt.help ? 0 : 1);
}

function fail(code, error, hint = '', extra = {}) {
  const payload = { ok: false, code, error, hint, ...extra };
  if (opt.json) console.log(JSON.stringify(payload, null, 2));
  else {
    console.error(`✗ ${error}`);
    if (hint) console.error(`  → ${hint}`);
  }
  process.exit(1);
}

function human(line) {
  if (!opt.json) console.log(line);
}

function run(cmd, args, { env = process.env, timeout = 0, cwd = '' } = {}) {
  return spawnSync(cmd, args, {
    env, cwd: cwd || undefined, encoding: 'utf8', windowsHide: true,
    timeout: timeout || undefined, maxBuffer: 32 * 1024 * 1024,
  });
}

async function runStreaming(cmd, args, { env = process.env, cwd = '', label = '' } = {}) {
  human(`▶ ${label || `${path.basename(cmd)} ${args.slice(0, 3).join(' ')}`}`);
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env, cwd: cwd || undefined, windowsHide: true, stdio: 'inherit' });
    child.on('error', (error) => resolve({ ok: false, code: -1, error: String(error?.message || error) }));
    child.on('exit', (code, signal) => resolve({ ok: code === 0, code: code ?? -1, signal: signal || '' }));
  });
}

function pythonVersion(python) {
  const res = run(python, ['-c', 'import sys;print(sys.version.split()[0])'], { timeout: 15000 });
  if (res.status !== 0) return '';
  return String(res.stdout || '').trim();
}

function pythonJson(python, code, { env = process.env, timeout = 20000 } = {}) {
  const res = run(python, ['-c', code], { env, timeout });
  if (res.status !== 0) return { ok: false, error: String(res.stderr || res.stdout || 'python 执行失败').slice(0, 400) };
  try {
    return { ok: true, value: JSON.parse(String(res.stdout || '').trim().split(/\r?\n/).pop() || '{}') };
  } catch {
    return { ok: false, error: 'python 没有返回 JSON' };
  }
}

function gpuInfo() {
  const res = run('nvidia-smi', ['--query-gpu=name,memory.total,memory.free,compute_cap', '--format=csv,noheader,nounits'], { timeout: 15000 });
  if (res.status !== 0) return { ok: false, error: 'nvidia-smi 不可用' };
  const line = String(res.stdout || '').trim().split(/\r?\n/)[0] || '';
  const [name, total, free, cap] = line.split(',').map((item) => item.trim());
  return { ok: true, name, totalMiB: Number(total) || 0, freeMiB: Number(free) || 0, computeCap: cap };
}

function diskFreeGiB(dir) {
  try {
    const st = fs.statfsSync(dir);
    return Number(((st.bavail * st.bsize) / 1024 / 1024 / 1024).toFixed(1));
  } catch {
    return -1;
  }
}

function walkFiles(dir) {
  const out = [];
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && !/\.(lock|part|incomplete)$/i.test(entry.name)) out.push(full);
    }
  }
  return out;
}

function sha256File(file) {
  return new Promise((resolve) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', () => resolve(''));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function readManifest() {
  try { return JSON.parse(fs.readFileSync(MANIFEST, 'utf8')); } catch { return null; }
}

async function buildManifest({ verify = true } = {}) {
  const files = walkFiles(MODEL_DIR).sort();
  const rows = [];
  let totalBytes = 0;
  for (const file of files) {
    const st = fs.statSync(file);
    totalBytes += st.size;
    const row = { rel: path.relative(MODEL_DIR, file).split(path.sep).join('/'), bytes: st.size };
    if (verify) row.sha256 = await sha256File(file);
    rows.push(row);
  }
  return { version: 1, at: new Date().toISOString(), repo: REPO, totalBytes, files: rows };
}

// ── --check ────────────────────────────────────────────────────────────────
function check() {
  const paths = qwenAudioPaths({ root: VIDEO_ROOT });
  const install = qwenAudioInstalled({ root: VIDEO_ROOT });
  const checks = [];
  const add = (id, ok, label, detail = '', hint = '') => checks.push({ id, ok, label, detail, hint });

  const baseVersion = pythonVersion(BASE_PY);
  add('base-python', Boolean(baseVersion), '基础 Python 3.12', baseVersion || BASE_PY,
    '先运行 install-video-env.mjs 安装基础 Python');

  const venvVersion = pythonVersion(VPY);
  add('venv', Boolean(venvVersion), '独立 venv-qwen', venvVersion || VENV,
    '运行 install-qwen2-audio.mjs --apply 建 venv（不碰现有 venv）');

  let torch = null;
  let cuda = null;
  let packages = null;
  if (venvVersion) {
    const py = pythonJson(VPY, [
      'import json, importlib.util',
      'out = {}',
      'try:',
      '  import torch; out["torch"] = torch.__version__; out["cuda"] = bool(torch.cuda.is_available());',
      '  out["arch"] = list(torch.cuda.get_arch_list()) if torch.cuda.is_available() else []',
      'except Exception as e: out["torchError"] = str(e)',
      'for name in ["transformers","bitsandbytes","torchao","accelerate","fastapi","uvicorn","soundfile","librosa"]:',
      '  try:',
      '    mod = __import__(name); out[name] = getattr(mod, "__version__", "?")',
      '  except Exception: out[name] = None',
      'print(json.dumps(out, ensure_ascii=False))',
    ].join('\n'), { timeout: 60000 });
    if (py.ok) {
      packages = py.value;
      torch = packages.torch || '';
      cuda = packages.cuda === true;
    } else {
      packages = { error: py.error };
    }
  }
  add('torch', Boolean(torch), 'CUDA torch', torch ? `${torch}${cuda ? '（CUDA 可用）' : '（CUDA 不可用）'}` : '未装',
    '--apply 会按 sm_120 装 cu128/cu129 轮子；现有 venv 的 CPU torch 不动');
  add('cuda', cuda === true, 'torch.cuda.is_available()', cuda ? 'true' : 'false',
    cuda ? '' : '装的是 CPU 轮子或缺驱动；8GB 卡要 cu128 及以上');
  const quant = packages?.bitsandbytes ? `bitsandbytes ${packages.bitsandbytes}` : (packages?.torchao ? `torchao ${packages.torchao}` : '');
  add('quant', Boolean(quant), '4bit 量化后端', quant || '未装',
    '--apply 会装 bitsandbytes；装不上再试 torchao；都没有就只能记未验');
  add('transformers', Boolean(packages?.transformers), 'transformers', packages?.transformers || '未装', '--apply 会装 >=4.45');
  add('fastapi', Boolean(packages?.fastapi) && Boolean(packages?.uvicorn), 'FastAPI/uvicorn', [packages?.fastapi, packages?.uvicorn].filter(Boolean).join(' / ') || '未装', '--apply 会装');
  add('soundfile', Boolean(packages?.soundfile), 'soundfile/librosa', [packages?.soundfile, packages?.librosa].filter(Boolean).join(' / ') || '未装', '--apply 会装');

  let modelBytes = 0;
  let modelFiles = 0;
  try {
    const files = walkFiles(MODEL_DIR);
    modelFiles = files.length;
    modelBytes = files.reduce((sum, file) => sum + fs.statSync(file).size, 0);
  } catch {}
  add('model', install.installed, 'Qwen2-Audio 模型', install.installed
    ? `${modelFiles} 文件 / ${(modelBytes / 1024 / 1024 / 1024).toFixed(2)} GiB`
    : `缺 ${install.missing.join(' / ')}`,
  '--apply 用 hf-mirror 回退下载；bf16 约 15.7GB，4bit 在加载时量化');

  const manifest = readManifest();
  add('manifest', Boolean(manifest?.files?.length), '安装清单', manifest ? `${manifest.files.length} 文件 / ${manifest.totalBytes} B` : '未生成',
    '--apply 完成后写 install-manifest.json（大小 + sha256）');

  const gpu = gpuInfo();
  add('gpu', gpu.ok && gpu.freeMiB >= 6656, '空闲显存 ≥6.5GiB',
    gpu.ok ? `${gpu.name} · 空闲 ${gpu.freeMiB}/${gpu.totalMiB} MiB · sm_${String(gpu.computeCap).replace('.', '')}` : gpu.error,
    gpu.ok ? '加载前先关掉画画/本地文字；首次加载峰值可能到 6–7GB' : '先确认 NVIDIA 驱动/显卡可用');
  const disk = diskFreeGiB(VIDEO_ROOT);
  add('disk', disk < 0 || disk >= 8, '磁盘余量 ≥8GiB', disk < 0 ? '未知' : `${disk} GiB 可用`,
    'CUDA 轮子 + 模型约 20GB；空间不够会 QWEN_INSTALL_MODEL');

  const ready = checks.every((item) => item.ok);
  const payload = {
    ok: ready,
    checkedAt: new Date().toISOString(),
    root: VIDEO_ROOT,
    venv: VENV,
    python: VPY,
    modelDir: MODEL_DIR,
    torch,
    cuda,
    packages,
    gpu,
    diskFreeGiB: disk,
    model: { installed: install.installed, files: modelFiles, bytes: modelBytes },
    manifest: manifest ? { files: manifest.files.length, totalBytes: manifest.totalBytes, at: manifest.at } : null,
    checks,
  };
  if (opt.json) console.log(JSON.stringify(payload, null, 2));
  else {
    console.log(`Qwen2-Audio 体检：${ready ? '✓ 就绪' : '✗ 还差东西'}（根：${VIDEO_ROOT}）`);
    for (const item of checks) {
      console.log(`  ${item.ok ? '✓' : '✗'} ${item.label}：${item.detail}`);
      if (!item.ok && item.hint) console.log(`      → ${item.hint}`);
    }
    console.log('\nJSON:');
    console.log(JSON.stringify(payload, null, 2));
  }
  process.exit(ready ? 0 : 1);
}

// ── --apply ────────────────────────────────────────────────────────────────
async function apply() {
  if (!fs.existsSync(BASE_PY)) fail('QWEN_INSTALL_BASE', `基础 Python 不存在：${BASE_PY}`, '先运行 install-video-env.mjs');
  const stages = [];
  const stage = (name, ok, detail = '') => {
    stages.push({ stage: name, ok, detail });
    human(`${ok ? '✓' : '✗'} ${name}${detail ? `：${detail}` : ''}`);
  };

  const baseVersion = pythonVersion(BASE_PY);
  if (!baseVersion) fail('QWEN_INSTALL_BASE', '基础 Python 跑不起来', '先运行 install-video-env.mjs');
  stage('base-python', true, baseVersion);

  if (!fs.existsSync(VPY)) {
    const created = await runStreaming(BASE_PY, ['-m', 'venv', VENV], { label: '创建 venv-qwen（独立于现有 venv）' });
    if (!created.ok) fail('QWEN_INSTALL_VENV', 'venv-qwen 创建失败', '看上面的输出；磁盘/权限问题先处理', { stages });
  }
  const venvVersion = pythonVersion(VPY);
  if (!venvVersion) fail('QWEN_INSTALL_VENV', 'venv-qwen 的 python 跑不起来', '删掉 <本机路径> 重来（只删这个目录）', { stages });
  stage('venv-qwen', true, venvVersion);

  // CUDA torch：尝试 cu128 → cu129 → cu130（sm_120 需要 cu128+）。
  let torchOk = false;
  let torchIndex = '';
  for (const index of TORCH_INDEXES) {
    const res = await runStreaming(VPY, ['-m', 'pip', 'install', '--no-cache-dir', '--index-url', index, 'torch', 'torchaudio'],
      { label: `装 CUDA torch/torchaudio（${index}）` });
    if (res.ok) { torchOk = true; torchIndex = index; break; }
    human(`  该源失败，换下一个：${index}`);
  }
  if (!torchOk) fail('QWEN_INSTALL_PIP_TORCH', 'CUDA 版 torch/torchaudio 没装上',
    '检查网络/磁盘；也可手动用 cu128 轮子装进 venv-qwen；现有 venv 不要动', { stages });
  const cudaCheck = pythonJson(VPY, 'import json,torch;print(json.dumps([torch.__version__, bool(torch.cuda.is_available())]))', { timeout: 120000 });
  stage('torch', true, cudaCheck.ok ? cudaCheck.value.join(' / ') : torchIndex);

  // 其余依赖：先 aliyun，失败换清华/官方。
  let depsOk = false;
  let depsMirror = '';
  for (const mirror of PIP_MIRRORS) {
    const res = await runStreaming(VPY, ['-m', 'pip', 'install', '--no-cache-dir', '--index-url', mirror, ...PIP_DEPS],
      { label: `装依赖（${mirror}）` });
    if (res.ok) { depsOk = true; depsMirror = mirror; break; }
    human(`  该源失败，换下一个：${mirror}`);
  }
  if (!depsOk) fail('QWEN_INSTALL_PIP_DEPS', 'transformers/accelerate/fastapi 等依赖没装上', '换镜像或手动装进 venv-qwen', { stages });
  stage('deps', true, depsMirror);

  // 量化后端：bitsandbytes 优先，失败试 torchao；两个都不行就记明确失败（不下载 15.7GB 白费）。
  let quantBackend = '';
  for (const pkg of ['bitsandbytes', 'torchao']) {
    for (const mirror of PIP_MIRRORS) {
      const res = await runStreaming(VPY, ['-m', 'pip', 'install', '--no-cache-dir', '--index-url', mirror, pkg],
        { label: `装 4bit 量化后端（${pkg} @ ${mirror}）` });
      if (res.ok) { quantBackend = pkg; break; }
    }
    if (quantBackend) break;
  }
  if (!quantBackend) fail('QWEN_INSTALL_QUANT', 'bitsandbytes 与 torchao 都装不上',
    '4bit 跑不了就只能记「未验」；CLAP 路线继续可用，不硬撑', { stages });
  stage('quant', true, quantBackend);

  // 下载模型：先 hf-mirror，失败再官方源。
  let downloaded = false;
  for (const endpoint of HF_ENDPOINTS) {
    human(`▶ 下载 ${REPO}（${endpoint}，约 15.7GB；可断点续传）`);
    const code = [
      'import json, os',
      'from huggingface_hub import snapshot_download',
      `path = snapshot_download(${JSON.stringify(REPO)}, local_dir=${JSON.stringify(MODEL_DIR)},`,
      '    allow_patterns=["*.json", "*.safetensors", "*.txt", "*.model", "*.tiktoken", "*.py"],',
      '    max_workers=4, resume_download=True)',
      'print(json.dumps({"path": path}), flush=True)',
    ].join('\n');
    const res = await runStreaming(VPY, ['-c', code], {
      env: { ...process.env, HF_ENDPOINT: endpoint, HF_HUB_ENABLE_HF_TRANSFER: '0', PYTHONIOENCODING: 'utf-8' },
      label: `snapshot_download（${endpoint}）`,
    });
    if (res.ok) { downloaded = true; break; }
    human(`  下载源失败，换下一个：${endpoint}`);
  }
  if (!downloaded) fail('QWEN_INSTALL_MODEL', '模型下载失败', '网络/镜像问题；重跑 --apply 会续传；55 分钟内没完成就停，不阻塞计划', { stages });
  const install = qwenAudioInstalled({ root: VIDEO_ROOT });
  if (!install.installed) fail('QWEN_INSTALL_VERIFY', `下载完但文件不齐（缺 ${install.missing.join(' / ')}）`, '重跑 --apply 续传', { stages });

  // 大小 + sha256 清单：15.7GB 约 1–2 分钟。
  human('▶ 校验大小 + 计算 sha256（15.7GB，约 1–2 分钟）');
  const manifest = await buildManifest({ verify: true });
  if (!manifest.files.length) fail('QWEN_INSTALL_VERIFY', '模型目录里没有文件', '', { stages });
  fs.writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  stage('model', true, `${manifest.files.length} 文件 / ${(manifest.totalBytes / 1024 / 1024 / 1024).toFixed(2)} GiB`);
  const summary = {
    ok: true,
    code: 'QWEN_INSTALL_OK',
    root: VIDEO_ROOT,
    venv: VENV,
    modelDir: MODEL_DIR,
    quant: quantBackend,
    torchIndex,
    depsMirror,
    model: { files: manifest.files.length, totalBytes: manifest.totalBytes },
    manifest: MANIFEST,
    hint: '装好了；跑 --probe 做 30s 真跑，再打开音乐页深度听懂开关',
    stages,
  };
  if (opt.json) console.log(JSON.stringify(summary, null, 2));
  else {
    console.log('\nJSON:');
    console.log(JSON.stringify(summary, null, 2));
  }
}

// ── --probe ────────────────────────────────────────────────────────────────
function writeToneWav(file, { seconds = 30, sampleRate = 16000 } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const frames = Math.floor(seconds * sampleRate);
  const data = Buffer.alloc(frames * 2);
  // 一段简单的合成歌：C–Am–F–G 循环 + 泛音 + 强弱包络（只用于探针，不是产品数据）。
  const chords = [
    [261.63, 329.63, 392.0],
    [220.0, 261.63, 329.63],
    [174.61, 220.0, 261.63],
    [196.0, 246.94, 293.66],
  ];
  for (let i = 0; i < frames; i += 1) {
    const t = i / sampleRate;
    const bar = Math.floor(t / 2) % chords.length;
    const local = t % 2;
    const env = 0.35 * Math.min(1, local * 8) * Math.min(1, (2 - local) * 3);
    let sample = 0;
    for (const freq of chords[bar]) {
      sample += Math.sin(2 * Math.PI * freq * t) + 0.35 * Math.sin(2 * Math.PI * freq * 2 * t);
    }
    sample = (sample / 3) * env + 0.06 * Math.sin(2 * Math.PI * 110 * t);
    const value = Math.max(-32768, Math.min(32767, Math.round(sample * 32767)));
    data.writeInt16LE(value, i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([header, data]));
  return file;
}

async function probe() {
  const install = qwenAudioInstalled({ root: VIDEO_ROOT });
  if (!install.installed) fail('QWEN_INSTALL_VERIFY', '还没装模型，不能 probe', '先跑 --apply（或 --check 看缺什么）');
  const startedAt = Date.now();
  const tempHome = opt.home
    ? path.resolve(opt.home)
    : fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-qwen-probe-'));
  if (!opt.home && !tempHome.startsWith(path.join(os.tmpdir(), 'genzai-qwen-probe-'))) {
    fail('QWEN_INSTALL_ARG', `临时目录越界：${tempHome}`);
  }
  fs.mkdirSync(path.join(tempHome, 'state'), { recursive: true });
  let wav = '';
  let wavTemp = '';
  if (opt.wav) {
    wav = path.resolve(opt.wav);
    if (!fs.existsSync(wav)) fail('QWEN_INSTALL_ARG', `找不到 --wav：${wav}`);
  } else {
    wavTemp = path.join(TMP_DIR, `genzai-qwen-probe-${process.pid}-${Date.now()}.wav`);
    wav = writeToneWav(wavTemp, { seconds: 30 });
    human(`探针音频：合成 30s（${wavTemp}）`);
  }
  const port = QWEN_AUDIO_PORT;
  let started = null;
  try {
    human('▶ 启动边车并加载 4bit（首次可能 1–3 分钟）');
    started = await startQwenAudio({
      home: tempHome, root: VIDEO_ROOT, port, enabled: true, config: { quant: 'bnb4', maxMemoryGiB: 7, idleMs: 600000 },
      waitMs: 600000, intervalMs: 1000,
    });
    if (!started.ok) fail(started.code || 'QWEN_INSTALL_PROBE', started.error, started.hint, { stages: [started.code] });
    const health = await qwenHealth({ home: tempHome, root: VIDEO_ROOT, port });
    const loadMs = Number(health.body?.loadMs) || Math.max(0, Date.now() - startedAt);
    human(`✓ 加载完成：${loadMs}ms · 峰值 ${health.vramMiB} MiB`);
    human('▶ 推理 30s 音频（maxNewTokens=256）');
    const result = await understandQwenAudio({
      path: wav, question: '这段音乐的情绪、主要乐器、流派是什么？', fromSec: 0, toSec: 30,
      maxNewTokens: 256, home: tempHome, root: VIDEO_ROOT, port, timeoutMs: 300000,
    });
    if (!result.ok) fail(result.code || 'QWEN_INSTALL_PROBE', result.error, result.hint, { loadMs, vramMiB: health.vramMiB });
    const payload = {
      ok: true,
      code: 'QWEN_PROBE_OK',
      model: QWEN_AUDIO_MODEL,
      quant: health.quant || 'bnb4',
      device: health.device || 'cuda:0',
      audio: { seconds: 30, source: opt.wav ? 'user-wav' : 'synthetic-tone' },
      loadMs,
      inferMs: result.ms,
      vramMiB: result.vramMiB || health.vramMiB,
      emotion: result.emotion,
      instruments: result.instruments,
      genre: result.genre,
      description: result.description,
      hint: '真跑数字已记录；关深度听懂后 0 进程/0 显存',
    };
    if (opt.json) console.log(JSON.stringify(payload, null, 2));
    else {
      console.log(`\n✓ Qwen2-Audio 探针通过：加载 ${loadMs}ms · 推理 ${result.ms}ms · 显存约 ${payload.vramMiB} MiB`);
      console.log(`  情绪：${result.emotion?.label || '—'} · 乐器：${(result.instruments || []).join('/') || '—'} · 流派：${(result.genre || []).join('/') || '—'}`);
      console.log(`  描述：${result.description || '—'}`);
      console.log('\nJSON:');
      console.log(JSON.stringify(payload, null, 2));
    }
  } finally {
    try { await unloadQwenAudio({ home: tempHome, root: VIDEO_ROOT, port }); } catch {}
    try { await stopQwenAudio({ home: tempHome, root: VIDEO_ROOT, port }); } catch {}
    if (wavTemp) {
      try { fs.rmSync(wavTemp, { force: true }); } catch {}
    }
    if (!opt.home) {
      const target = path.resolve(tempHome);
      if (target.startsWith(path.join(os.tmpdir(), 'genzai-qwen-probe-'))) {
        human(`将删除：${target}`);
        try { fs.rmSync(target, { recursive: true, force: true }); } catch {}
      }
    }
  }
}

if (opt.check) check();
else if (opt.apply) await apply();
else if (opt.probe) await probe();
