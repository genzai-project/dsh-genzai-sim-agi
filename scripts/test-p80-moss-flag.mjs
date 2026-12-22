#!/usr/bin/env node
// @domain work
// @fast
/**
 * P80-S5 MOSS 分人「只有真验过才 ready」门禁（离线；不跑模型、不联网、不启动服务）
 *
 * 钉住的契约：
 *  1. VERIFICATION['moss-transcribe-diarize'].verified 是唯一开关：false 时能力列表/hook/直接调用都必须拒绝（CAPABILITY_NOT_CONFIGURED），
 *     绝不能因为「权重目录在、venv 依赖齐」就报 ready；
 *  2. verified=true 时必须同时留下 at（YYYY-MM-DD）与 evidence（工作区里真实存在的证据文件），否则本门禁红——
 *     防「翻 flag 不写证据」；
 *  3. diarizeFile 在开跑之前先查 flag（不先抽音轨/不先起 python），拒绝时零子进程；
 *  4. 侧车本身对「transformers 太旧」给出可诊断的失败码（SIDECAR_TRANSFORMERS_TOO_OLD），不是一句 MOSS_SIDECAR_FAILED。
 *
 * 本机现状（2026-12-22）：真实冒烟未通过（隔离 venv transformers 4.57.6 缺 torch_compilable_check），因此走 false 分支。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE = path.resolve(ROOT, '..');
let passed = 0; let failures = 0;
function ok(cond, label, extra = '') { if (cond) passed += 1; else { failures += 1; console.error(`✗ ${label}${extra ? ` ${extra}` : ''}`); } }
function eq(a, b, label) { ok(a === b, label, `(got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`); }
function tempDir(tag) { const d = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-s5-${tag}-`)); if (!path.basename(d).startsWith('genzai-')) throw new Error('tmp'); return d; }
function rmTemp(d) { try { if (d && path.basename(d).startsWith('genzai-')) fs.rmSync(d, { recursive: true, force: true }); } catch {} }

const ADAPTER = 'local.moss.diarize';
const MODEL = 'moss-transcribe-diarize';

async function main() {
  const audio = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/audio-local.js');
  const { createAudioHooks } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/audio-hooks.js');
  const { discoverBuiltinAdapters } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/loader.js');
  const { validateManifest } = await import('../src/capabilities/index.js');

  const v = audio.VERIFICATION[MODEL];
  const dataHome = tempDir('moss-gate');
  const workspaceRoot = WORKSPACE;

  console.log('## 1. 清单/发现：local.moss.diarize 仍合规、只声明 diarize');
  const found = await discoverBuiltinAdapters({ repoRoot: ROOT });
  const manifest = found.adapters.find((a) => a.manifest.id === ADAPTER)?.manifest;
  ok(Boolean(manifest), '生产发现包含 local.moss.diarize');
  eq(found.rejected.length, 0, '内置适配器零被拒');
  if (manifest) {
    const check = validateManifest(manifest, { adapterId: manifest.id });
    ok(check.ok === true, 'manifest 通过 v1 校验', JSON.stringify(check.errors || []));
    eq(manifest.capabilities.map((c) => c.id).join(','), 'understand_audio', '只声明 understand_audio');
    eq((manifest.capabilities[0].modes || []).join(','), 'diarize', '只开放 diarize 模式');
    eq(manifest.capabilities[0].models.map((m) => m.id).join(','), MODEL, '只声明 moss-transcribe-diarize 模型');
    eq(manifest.cost.billable, false, '本地免费');
    eq(manifest.access.network, 'none', '不出网');
  }

  console.log('## 2. VERIFICATION 与证据自洽（flip 必须带证据）');
  ok(v && typeof v === 'object', 'VERIFICATION 有 moss-transcribe-diarize 条目');
  if (v?.verified === true) {
    ok(/^\d{4}-\d{2}-\d{2}$/.test(String(v.at || '')), 'verified=true → at 是 YYYY-MM-DD', String(v.at));
    ok(typeof v.evidence === 'string' && v.evidence.trim().length > 0, 'verified=true → evidence 非空');
    const ev = path.resolve(WORKSPACE, String(v.evidence || ''));
    ok(ev.startsWith(WORKSPACE) && fs.existsSync(ev), 'verified=true → evidence 在工作区内且真实存在', ev);
  } else {
    eq(v.verified, false, '未通过 → verified 必须明确是 false（不是缺字段/undefined）');
  }
  ok(fs.existsSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'capabilities', 'audio-sidecar', 'moss_diarize.py')), '侧车脚本在位');
  const sidecarSrc = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'capabilities', 'audio-sidecar', 'moss_diarize.py'), 'utf8');
  ok(/SIDECAR_TRANSFORMERS_TOO_OLD/.test(sidecarSrc), '侧车对 transformers 过旧给出可诊断失败码（不吞成泛化错误）');

  console.log('## 3. 能力列表：verified 是唯一 ready 开关');
  const fakeRun = async () => ({ ok: false, exitCode: 0, stdout: '', stderr: '', elapsedMs: 0 });
  const depsReady = async () => ({ python: true, torch: true, transformers: true, onnxruntime: true, soundfile: true, ready: true, detail: '' });
  const fakeFetch = async () => ({ ok: false, json: async () => ({}) });
  const paths = audio.resolveAudioPaths({ repoRoot: ROOT, env: process.env });
  const st = await audio.readAudioStackStatus({ repoRoot: ROOT, paths, run: fakeRun, probeDeps: depsReady, fetchImpl: fakeFetch, now: Date.now });
  const model = st.models.diarize;
  eq(model.verified, v.verified === true, 'models.diarize.verified 跟 VERIFICATION 一致');
  ok(model.state !== 'ready' || v.verified === true, `未验过时绝不能 state=ready（当前 ${model.state}）`);
  ok(st.summary.diarize !== 'ready' || v.verified === true, 'summary.diarize ready 必须以 verified=true 为前提');

  console.log('## 4. hook health：verified 才 ready；未验过时必须 MOSS_NOT_VERIFIED');
  const hooks = createAudioHooks({ repoRoot: ROOT, dataHome, workspaceRoot, paths, run: fakeRun, probeDeps: depsReady, fetchImpl: fakeFetch, now: Date.now });
  const hs = await hooks[ADAPTER].health();
  if (v.verified === true) {
    ok(hs.state === 'ready' || hs.reasons?.length > 0, '已验证：健康 ready 或给出依赖原因');
  } else {
    eq(hs.state, 'unconfigured', '未验过 → unconfigured');
    ok(hs.reasons?.some((r) => r.code === 'MOSS_NOT_VERIFIED'), '未验过 → 原因 MOSS_NOT_VERIFIED', JSON.stringify(hs.reasons));
  }

  console.log('## 5. diarizeFile：flag 在最前面；侧车 PYTHONPATH 只影响子进程');
  const before = { venv: String(paths.venvPython) };
  let thrown = null;
  try {
    await audio.diarizeFile({ input: { kind: 'audio', path: 'nope.wav' }, dataHome, workspaceRoot, paths, run: fakeRun });
  } catch (error) { thrown = error; }
  if (v.verified === true) {
    ok(Boolean(thrown), '已验证：坏输入仍应被拒绝（不是假成功）');
  } else {
    ok(Boolean(thrown) && thrown.code === 'CAPABILITY_NOT_CONFIGURED', '未验过 → CAPABILITY_NOT_CONFIGURED', String(thrown?.code));
    ok(/还没|尚未|未验证|未通过/.test(String(thrown?.message || '')), '错误文案如实说「未验证」', String(thrown?.message || ''));
  }
  eq(String(paths.venvPython), before.venv, 'paths 未被就地修改');
  const fnSrc = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'capabilities', 'audio-local.js'), 'utf8');
  const diarizeFn = fnSrc.slice(fnSrc.indexOf('export async function diarizeFile'), fnSrc.indexOf('export async function musicFile'));
  const flagIdx = diarizeFn.indexOf("VERIFICATION['moss-transcribe-diarize']");
  const extractIdx = diarizeFn.indexOf('extractWav(');
  const runIdx = diarizeFn.indexOf('runSidecar(');
  ok(flagIdx >= 0 && flagIdx < extractIdx && flagIdx < runIdx, 'diarizeFile：先查 flag，再抽音轨/起侧车', JSON.stringify({ flagIdx, extractIdx, runIdx }));

  // 隔离 transformers 目录只通过子进程 PYTHONPATH 生效：不动 venv、不改全局。
  {
    const captured = [];
    const fakeRun = async (file, args, opts = {}) => {
      captured.push({ file, args, env: opts.env || {} });
      return { ok: true, exitCode: 0, stdout: '{"ok":true,"segments":[]}\n', stderr: '', elapsedMs: 1 };
    };
    const pathsWithPy = { ...paths, sidecarPythonPath: '<本机路径>' };
    const out = await audio.runSidecar({
      script: 'moss_diarize.py', args: ['--model', 'x', '--audio', 'y'], paths: pathsWithPy, run: fakeRun,
      env: { ...process.env, PYTHONPATH: 'inherited' },
    });
    ok(out && out.ok === true, 'runSidecar 正常返回 JSON');
    const childEnv = captured[0]?.env || {};
    eq(childEnv.PYTHONPATH, '<本机路径>;inherited', '子进程 PYTHONPATH = 隔离目录 + 继承值（Windows 分隔符）');
    eq(childEnv.HF_HUB_OFFLINE, '1', '子进程强制离线（不下载）');
    ok(childEnv.HF_HOME && !String(childEnv.HF_HOME).includes('.cache'), 'HF 缓存钉在工作区（不写用户主目录）');
    const pathsNoPy = { ...paths, sidecarPythonPath: '' };
    await audio.runSidecar({ script: 'moss_diarize.py', args: ['--model', 'x', '--audio', 'y'], paths: pathsNoPy, run: fakeRun, env: {} });
    const envNoPy = captured[1]?.env || {};
    ok(!envNoPy.PYTHONPATH, '没配隔离目录时不注入 PYTHONPATH（行为与 P76 一致）');
  }

  // 默认候选：耐久位置 <modelsRoot>/pydeps/moss-transformers-5.6 存在就自动用（重启不用带 env），env 显式设置优先。
  {
    const modelsRoot = tempDir('moss-models');
    const durable = path.join(modelsRoot, 'pydeps', 'moss-transformers-5.6');
    const baseEnv = { ...process.env, GENZAI_AUDIO_MODELS_ROOT: modelsRoot };
    delete baseEnv.GENZAI_AUDIO_SIDECAR_PYTHONPATH;
    eq(audio.resolveAudioPaths({ repoRoot: ROOT, env: baseEnv }).sidecarPythonPath, '', '耐久目录不存在 → 不注入（不猜路径）');
    fs.mkdirSync(durable, { recursive: true });
    eq(audio.resolveAudioPaths({ repoRoot: ROOT, env: baseEnv }).sidecarPythonPath, durable, '耐久目录存在 → 自动使用（DSH 重启无需额外 env）');
    eq(audio.resolveAudioPaths({ repoRoot: ROOT, env: { ...baseEnv, GENZAI_AUDIO_SIDECAR_PYTHONPATH: 'custom\\py' } }).sidecarPythonPath, path.join(ROOT, 'custom', 'py'), 'env 显式设置优先于默认候选');
    rmTemp(modelsRoot);
  }

  console.log('## 6. P80-S5 冒烟证据与 VERIFICATION 必须对得上（真跑通过才允许 verified=true）');
  const evidenceJson = v.evidence ? path.resolve(WORKSPACE, String(v.evidence)) : '';
  if (evidenceJson && fs.existsSync(evidenceJson)) {
    const ev = JSON.parse(fs.readFileSync(evidenceJson, 'utf8'));
    eq(ev.kind, 'p80-s5-moss-smoke', '证据 kind');
    ok(typeof ev.audio?.sha256 === 'string' && ev.audio.sha256.length === 64, '证据含样本 sha256');
    ok(/合成 2 人样本|合成双人/.test(String(ev.sampleNote || '')), '证据写明是合成双人样本（不是真人质量验收）');
    if (v.verified === true) {
      eq(ev.pass, true, 'verified=true → 证据必须 pass=true');
      ok(ev.speakerCount >= 2, 'verified=true → 证据 speakers≥2', String(ev.speakerCount));
      ok(ev.segmentCount >= 1, 'verified=true → 证据 segments≥1', String(ev.segmentCount));
      ok(Array.isArray(ev.speakers) && ev.speakers.length >= 2, 'verified=true → 证据里能看到具体 speaker 标签', JSON.stringify(ev.speakers));
    } else {
      eq(ev.pass, false, 'verified=false → 证据必须是失败记录（不编造通过）');
      eq(ev.speakerCount, 0, '未通过时 speakers 为 0');
    }
  } else if (v.verified === true) {
    failures += 1; console.error('✗ verified=true 但证据文件不存在：' + (evidenceJson || '(空)'));
  } else {
    console.log('（跳过：本机没有 P80-S5 冒烟 JSON 证据）');
  }

  rmTemp(dataHome);
}

try { await main(); } catch (error) { failures += 1; console.error('✗ 未捕获异常：', error?.stack || error); }
console.log(failures ? `\n✗ test-p80-moss-flag：${passed} passed, ${failures} failed` : `\n✓ test-p80-moss-flag 通过：${passed} 项断言`);
process.exit(failures ? 1 : 0);
