#!/usr/bin/env node
// @domain work
// @fast
/**
 * P80-S5 歌曲适配器（local.comfyui.song · ACE-Step 1.5 走 ComfyUI）离线契约测试（不联网、不启动 ComfyUI、不出歌）
 *
 * 证明什么：
 *  - 清单合规：只声明 song（不冒充 sing）、本地免费、只 main、loopback、requiresLease、tests.offline 指向本文件；
 *  - 健康如实：画画服务未装配→unavailable；画画关着→PAINT_DISABLED；音乐关着→PAINT_MUSIC_DISABLED；
 *    网关/ComfyUI 不可达→unavailable；都在→ready（ready 只代表引擎可达，真出歌等 lead 的 GPU 窗口）；
 *  - 统一入口形状：hook execute 返回 pending，poll 出 MediaRef（audio/mpeg、sha256、durationMs、provenance）；
 *    参数在路由期 fail-closed（无歌词/超长/无 tags/时长越界/未知模型）且零 paint.generate 调用；
 *  - 失败映射：网关 song_workflow_missing → CAPABILITY_NOT_CONFIGURED + 人话；错误不带头部密钥/绝对路径；
 *  - 取消：排队中的任务真的走 paint.cancel；
 *  - 网关补丁（本机外部文件存在时才查）：/v1/audio/song 优先 ACE-Step（generateSong），engine=yue2 才走 YuE2，
 *    工作流文件名双候选；还原备份在位。外部补丁不在这台机器上时跳过并打印原因，不误红。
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ADAPTER = 'local.comfyui.song';
const MODEL = 'comfyui-ace-step-1.5';
const TAGS = '温柔女声 钢琴 夜空';
const LYRICS = '[intro]\n小船轻轻摇\n[chorus]\n星光在微笑';

function fakeSongBytes(size = 4096) {
  // 不是真音频：storeArtifact 只做复制/哈希/登记，本测试不解析音频。
  const buf = Buffer.alloc(size);
  buf.write('ID3', 0, 'ascii');
  for (let i = 3; i < size; i += 1) buf[i] = (i * 31) % 251;
  return buf;
}

function makePaint({ gatewayOk = true, comfyOk = true, gen = null, jobs = [], onCancel = null } = {}) {
  const calls = { generate: [], cancel: [] };
  const paint = {
    _gateway: {
      health: async () => (gatewayOk ? { ok: true, comfy: { ok: comfyOk === true } } : { ok: false }),
    },
    listJobs: () => jobs,
    cancel: (id) => { calls.cancel.push(id); if (onCancel) onCancel(id); },
    generate: async (job) => {
      calls.generate.push(job);
      if (gen) return gen(job, calls);
      return { ok: true, kind: 'music', mediaType: 'audio', model: 'ace-step-1.5', files: job.__files || [] };
    },
  };
  paint.__calls = calls;
  return paint;
}

async function main() {
  const { createSongHooks, COMFY_SONG_ADAPTER_ID, COMFY_SONG_MODEL_ID } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/song-hooks.js');
  const { discoverBuiltinAdapters } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/loader.js');
  const { validateManifest } = await import('../src/capabilities/index.js');

  const dataHome = tempDir('song-comfy');
  const sourceDir = path.join(dataHome, 'fake-song-source');
  fs.mkdirSync(sourceDir, { recursive: true });
  const songFile = path.join(sourceDir, 'song-0001.mp3');
  fs.writeFileSync(songFile, fakeSongBytes());

  console.log('## 1. 清单/发现：local.comfyui.song 只声明 song，本地免费');
  const found = await discoverBuiltinAdapters({ repoRoot: ROOT });
  const manifest = found.adapters.find((a) => a.manifest.id === ADAPTER)?.manifest;
  ok(Boolean(manifest), '生产发现包含 local.comfyui.song');
  eq(found.rejected.length, 0, '内置适配器全部合规（零被拒）', JSON.stringify(found.rejected));
  if (manifest) {
    const v = validateManifest(manifest, { adapterId: manifest.id });
    ok(v.ok === true, 'manifest 通过 v1 校验', JSON.stringify(v.errors || []));
    eq(manifest.capabilities.map((c) => c.id).join(','), 'song', '只声明 song（不声明 sing）');
    eq(manifest.kind, 'model', 'kind=model');
    eq(manifest.origin, 'local', 'origin=local');
    eq(manifest.cost.billable, false, '本地免费（billable=false）');
    eq(manifest.access.network, 'loopback', '只回环访问本机网关');
    eq(manifest.access.requiresLease, true, '声明需要 GPU 租约（复用画画队列）');
    ok(manifest.secrets.length === 0 && manifest.access.externalSend === false && manifest.access.callers.join(',') === 'main', '无密钥/不自动发送/只 main');
    const cap = manifest.capabilities[0];
    eq(cap.cancel, 'local', 'cancel=local');
    ok(cap.async === true && cap.streaming === false, 'async=true、streaming=false');
    const md = cap.models[0];
    eq(md.id, MODEL, '模型 id 与 hook 常量一致');
    eq(md.params.durationSec.min, 30, 'durationSec 下限 30');
    eq(md.params.durationSec.max, 120, 'durationSec 上限 120');
    eq(md.params.durationSec.default, 30, 'durationSec 默认 30');
    ok(md.params.prompt && md.params.prompt.type === 'string', '开放 prompt（风格标签，映射成 ACE-Step 的 tags）');
    ok(!md.params.tags && !md.params.seed, '参数面与内核 song 契约一致（不发明 tags/seed）');
    ok(fs.existsSync(path.join(ROOT, manifest.tests.offline[0])), 'tests.offline 指向本测试文件');
    ok(/ACE-Step/.test(manifest.notes) && /GPU 窗口|未真跑|真出歌/.test(manifest.notes), 'notes 如实写明「真出歌等 GPU 窗口」');
  }
  eq(COMFY_SONG_ADAPTER_ID, ADAPTER, 'hook 常量 adapter id 与清单一致');
  eq(COMFY_SONG_MODEL_ID, MODEL, 'hook 常量 model id 与清单一致');

  console.log('## 2. 健康：未装配/关着/不可达/都在');
  {
    const h0 = await createSongHooks({ dataHome, workspaceRoot: WORKSPACE, getPaint: () => null, getConfig: () => ({}) })[ADAPTER].health();
    ok(h0.state === 'unavailable' && h0.reasons.some((r) => r.code === 'PAINT_GATEWAY_MISSING'), '画画服务未装配 → unavailable');

    const paint = makePaint();
    const disabled = await createSongHooks({ dataHome, getPaint: () => paint, getConfig: () => ({ enabled: false, musicEnabled: true }) })[ADAPTER].health();
    eq(disabled.state, 'unconfigured', '画画关着 → unconfigured');
    ok(disabled.reasons.some((r) => r.code === 'PAINT_DISABLED'), '原因 PAINT_DISABLED');

    const musicOff = await createSongHooks({ dataHome, getPaint: () => paint, getConfig: () => ({ enabled: true, musicEnabled: false }) })[ADAPTER].health();
    eq(musicOff.state, 'unconfigured', '音乐关着 → unconfigured');
    ok(musicOff.reasons.some((r) => r.code === 'PAINT_MUSIC_DISABLED'), '原因 PAINT_MUSIC_DISABLED');

    const gwDown = await createSongHooks({ dataHome, getPaint: () => makePaint({ gatewayOk: false }), getConfig: () => ({ enabled: true, musicEnabled: true }) })[ADAPTER].health();
    eq(gwDown.state, 'unavailable', '网关不可达 → unavailable');

    const comfyDown = await createSongHooks({ dataHome, getPaint: () => makePaint({ comfyOk: false }), getConfig: () => ({ enabled: true, musicEnabled: true }) })[ADAPTER].health();
    eq(comfyDown.state, 'unavailable', 'ComfyUI 未就绪 → unavailable');

    const ready = await createSongHooks({ dataHome, getPaint: () => paint, getConfig: () => ({ enabled: true, musicEnabled: true }) })[ADAPTER].health();
    eq(ready.state, 'ready', '都在 → ready（只代表引擎可达）');
  }

  console.log('## 3. hook：参数 fail-closed（零 paint.generate）');
  {
    const paint = makePaint({ gen: async (job) => ({ ok: true, kind: 'music', model: 'ace-step-1.5', files: [{ path: songFile, mime: 'audio/mpeg', durationSec: 30 }] }) });
    const hooks = createSongHooks({ dataHome, workspaceRoot: WORKSPACE, getPaint: () => paint, getConfig: () => ({ enabled: true, musicEnabled: true }) })[ADAPTER];
    const cases = [
      ['没有歌词也不是纯音乐', {}, 'CAPABILITY_INVALID_ARGS'],
      ['歌词超 1200 字', { lyrics: '啦'.repeat(1201), prompt: TAGS }, 'CAPABILITY_INVALID_ARGS'],
      ['没有风格标签', { lyrics: LYRICS }, 'CAPABILITY_INVALID_ARGS'],
      ['genre 不支持（不静默丢弃）', { lyrics: LYRICS, prompt: TAGS, genre: 'pop' }, 'CAPABILITY_INVALID_ARGS'],
      ['时长低于 30 秒', { lyrics: LYRICS, prompt: TAGS, durationSec: 10 }, 'CAPABILITY_INVALID_ARGS'],
      ['时长超过 120 秒', { lyrics: LYRICS, prompt: TAGS, durationSec: 121 }, 'CAPABILITY_INVALID_ARGS'],
      ['时长不是数字', { lyrics: LYRICS, prompt: TAGS, durationSec: 'abc' }, 'CAPABILITY_INVALID_ARGS'],
    ];
    for (const [label, params, code] of cases) {
      const taskId = `cap_p80song_bad_${Math.random().toString(36).slice(2, 8)}`;
      const ex = await hooks.execute({ taskId, model: MODEL, capability: 'song', params });
      let res = ex;
      if (ex.status === 'pending') {
        for (let i = 0; i < 100; i += 1) { res = await hooks.poll({ task: { taskId } }); if (res.status !== 'pending') break; await sleep(5); }
      }
      ok(res.status === 'failed' && res.error?.code === code && res.charged === false && Boolean(res.error?.hint), `${label} → ${code} + hint`, JSON.stringify(res?.error || {}));
    }
    const exModel = await hooks.execute({ taskId: 'cap_p80song_bad_model', model: 'nope', capability: 'song', params: { lyrics: LYRICS, prompt: TAGS } });
    ok(exModel.status === 'failed' && exModel.error?.code === 'CAPABILITY_ADAPTER_NOT_FOUND', '未知模型 → CAPABILITY_ADAPTER_NOT_FOUND');
    eq(paint.__calls.generate.length, 0, '参数拒绝整节零 paint.generate 调用');
  }

  console.log('## 4. hook：成功路径 → pending → MediaRef（audio + sha256 + durationMs + provenance）');
  {
    const paint = makePaint({ gen: async () => ({ ok: true, kind: 'music', mediaType: 'audio', model: 'ace-step-1.5', seed: 7, files: [{ path: songFile, name: 'song-0001.mp3', bytes: fs.statSync(songFile).size, mime: 'audio/mpeg', durationSec: 30 }] }) });
    const hooks = createSongHooks({ dataHome, workspaceRoot: WORKSPACE, getPaint: () => paint, getConfig: () => ({ enabled: true, musicEnabled: true }), now: Date.now })[ADAPTER];
    const taskId = 'cap_p80song_ok01';
    const ex = await hooks.execute({ taskId, model: MODEL, capability: 'song', params: { prompt: TAGS, lyrics: LYRICS, durationSec: 30 } });
    ok(ex.status === 'pending' && ex.pending === true && ex.taskId === taskId, 'execute → pending + taskId');
    let res = null;
    for (let i = 0; i < 300; i += 1) { res = await hooks.poll({ task: { taskId, deadlineAt: Date.now() + 60000 } }); if (res.status !== 'pending') break; await sleep(10); }
    ok(res.status === 'succeeded' && Array.isArray(res.result?.media) && res.result.media.length === 1, 'poll → succeeded + 1 个 MediaRef', JSON.stringify(res?.error || {}));
    const m = res.result?.media?.[0] || {};
    ok(m.kind === 'audio' && m.mime === 'audio/mpeg' && m.bytes === fs.statSync(songFile).size && /^[0-9a-f]{64}$/.test(m.sha256) && m.durationMs === 30000, 'MediaRef：kind/mime/bytes/sha256/durationMs=30000');
    ok(typeof m.path === 'string' && m.path.startsWith(path.join(dataHome, 'capabilities', 'media')), '产物复制进 <DATA_HOME>/capabilities/media');
    ok(m.provenance && m.provenance.adapter === ADAPTER && m.provenance.model === 'ace-step-1.5' && m.provenance.taskId === taskId, 'MediaRef.provenance：adapter/model/taskId');
    ok(res.result.lyrics === LYRICS && res.result.instrumental === false && res.result.prompt === TAGS, '结果回带 lyrics/instrumental/prompt');
    eq(paint.__calls.generate.length, 1, 'paint.generate 只调用 1 次（单队列复用）');
    const job = paint.__calls.generate[0];
    ok(job.kind === 'music' && job.prompt === TAGS && job.lyrics === LYRICS && job.instrumental === false && job.duration === 30 && job.commandId === taskId, '委托形状：kind=music/prompt=tags/lyrics/instrumental/duration/commandId', JSON.stringify(job));
    const index = JSON.parse(fs.readFileSync(path.join(dataHome, 'capabilities', 'media', 'index.json'), 'utf8'));
    ok(index.items[m.mediaId] && index.items[m.mediaId].kind === 'audio' && index.items[m.mediaId].path === m.path, '媒体索引登记 mediaId/kind/path');
    const settle = await hooks.settle({ providerUsage: res.providerUsage });
    ok(settle.ok === true && settle.settledMicros === 0 && settle.unverified === false, '免费任务 settle：0 元、verified');
  }

  console.log('## 5. hook：纯音乐（instrumental）不传歌词、结果不含 lyrics');
  {
    const paint = makePaint({ gen: async () => ({ ok: true, kind: 'music', model: 'ace-step-1.5', files: [{ path: songFile, mime: 'audio/mpeg', durationSec: 30 }] }) });
    const hooks = createSongHooks({ dataHome, workspaceRoot: WORKSPACE, getPaint: () => paint, getConfig: () => ({ enabled: true, musicEnabled: true }) })[ADAPTER];
    const taskId = 'cap_p80song_inst01';
    await hooks.execute({ taskId, model: MODEL, capability: 'song', params: { prompt: TAGS, instrumental: true } });
    let res = null;
    for (let i = 0; i < 300; i += 1) { res = await hooks.poll({ task: { taskId } }); if (res.status !== 'pending') break; await sleep(10); }
    ok(res.status === 'succeeded' && res.result.instrumental === true && !('lyrics' in res.result), '纯音乐：instrumental=true 且结果不含 lyrics');
    const job = paint.__calls.generate[0];
    ok(job.lyrics === '' && job.instrumental === true && job.duration === 30, '纯音乐：委托 lyrics="" 且默认 durationSec=30');
  }

  console.log('## 6. hook：失败映射（song_workflow_missing → NOT_CONFIGURED）与脱敏');
  {
    const tricky = 'Authorization: Bearer sk-P80-UNIT-TEST-123\nat <本机路径>:1:2';
    const paint = makePaint({ gen: async () => { const e = new Error(tricky); e.code = 'PAINT_MUSIC_SONG_WORKFLOW_MISSING'; throw e; } });
    const hooks = createSongHooks({ dataHome, workspaceRoot: WORKSPACE, getPaint: () => paint, getConfig: () => ({ enabled: true, musicEnabled: true }) })[ADAPTER];
    const taskId = 'cap_p80song_missing01';
    await hooks.execute({ taskId, model: MODEL, capability: 'song', params: { prompt: TAGS, lyrics: LYRICS } });
    let res = null;
    for (let i = 0; i < 300; i += 1) { res = await hooks.poll({ task: { taskId } }); if (res.status !== 'pending') break; await sleep(10); }
    ok(res.status === 'failed' && res.error?.code === 'CAPABILITY_NOT_CONFIGURED', 'song_workflow_missing → CAPABILITY_NOT_CONFIGURED', JSON.stringify(res?.error || {}));
    ok(/ACE-Step/.test(String(res.error?.hint || '')), 'hint 说明要放 ACE-Step 工作流（不误导去装 YuE2）');
    ok(!res.charged, '免费失败不标记扣费');
    const all = JSON.stringify(res);
    ok(!all.includes('sk-P80-UNIT-TEST') && !all.includes('<本机路径>'), '错误不回显密钥/绝对路径');
  }

  console.log('## 7. hook：取消（排队中真的走 paint.cancel）');
  {
    let finished = false;
    const paint = makePaint({
      gen: async () => new Promise((resolve) => setTimeout(() => { finished = true; resolve({ ok: true, kind: 'music', model: 'ace-step-1.5', files: [{ path: songFile, mime: 'audio/mpeg', durationSec: 30 }] }); }, 200)),
      jobs: [],
    });
    const hooks = createSongHooks({ dataHome, workspaceRoot: WORKSPACE, getPaint: () => paint, getConfig: () => ({ enabled: true, musicEnabled: true }) })[ADAPTER];
    const taskId = 'cap_p80song_cancel01';
    const ex = await hooks.execute({ taskId, model: MODEL, capability: 'song', params: { prompt: TAGS, lyrics: LYRICS, durationSec: 30 } });
    ok(ex.status === 'pending', '挂起任务：execute 返回 pending');
    paint.listJobs = () => [{ id: 'paint-1', commandId: taskId, status: 'queued' }];
    const c = await hooks.cancel({ task: { taskId } });
    ok(c.ok === true && c.charged === false && paint.__calls.cancel[0] === 'paint-1', '取消：排队中 → paint.cancel(paint-1)，免费 charged:false');
    const c2 = await hooks.cancel({ task: { taskId } });
    ok(c2.ok === false && c2.error?.code === 'CAPABILITY_TASK_FINISHED', '已取消再取消 → CAPABILITY_TASK_FINISHED');
    await sleep(260);
    ok(finished === true, '底层 fake 生成仍在跑（取消是排队语义，不谎称运行中可中断）');
  }

  console.log('## 8. 网关补丁（外部文件存在时才查；不存在则跳过）');
  {
    const gatewayDir = '<本机路径>';
    const serverFile = path.join(gatewayDir, 'server.js');
    const audioLocalFile = path.join(gatewayDir, 'audio-local.js');
    const backupDir = path.join(WORKSPACE, '_work', 'P80', 's5', 'backup');
    const backupServer = path.join(backupDir, 'server.js');
    const backupAudio = path.join(backupDir, 'audio-local.js');
    ok(fs.existsSync(backupServer) && fs.existsSync(backupAudio), '备份在位：_work/P80/s5/backup/{server,audio-local}.js');
    if (!fs.existsSync(serverFile) || !fs.existsSync(audioLocalFile)) {
      console.log('（跳过：本机没有无界工作台网关源码，外部补丁检查不阻塞其他环境）');
    } else {
      const server = fs.readFileSync(serverFile, 'utf8');
      const audioLocal = fs.readFileSync(audioLocalFile, 'utf8');
      ok(/import \{[^}]*\bgenerateSong\b[^}]*\} from "\.\/audio-local\.js"/.test(server), 'server.js 从 audio-local 引入 generateSong');
      ok(/ACE_SONG_WORKFLOW_FILES/.test(server) && /ACE_SONG_WORKFLOW_FILES/.test(audioLocal), '工作流文件名双候选常量在两端一致');
      ok(/function tryAceStepSong\s*\(/.test(server), 'server.js 有 tryAceStepSong 适配函数');
      ok(/engine !== "yue2"/.test(server), 'engine=yue2 才强制旧路径');
      ok(/song_workflow_missing/.test(server), 'ACE 工作流缺席有明确错误码');
      const tryIdx = server.indexOf('tryAceStepSong({ req, body, reference');
      const yue2Idx = server.indexOf('runYue2ComfySong({');
      ok(tryIdx > 0 && yue2Idx > 0 && tryIdx < yue2Idx, '/v1/audio/song：ACE-Step 在 YuE2 之前（优先）', JSON.stringify({ tryIdx, yue2Idx }));
      ok(/"▶▶ACE-Step-音乐&歌曲生成流\.json"/.test(audioLocal) && /"ACE-Step-1\.5-文生音乐\.json"/.test(audioLocal), 'audio-local.js：随包名与原生名都在候选里');
      ok(/config\.comfyWorkflowsDir\s*\n?\s*\?/.test(audioLocal) && /find\(\(file\) => fs\.existsSync\(file\)\)/.test(audioLocal), 'audio-local.js：目录为空时不拼路径、按顺序取第一个存在的');
      // 回滚必须能一键还原：备份与当前文件都不是空文件。
      ok(fs.statSync(backupServer).size > 100000, '备份 server.js 是完整文件（可回滚）');
      ok(fs.statSync(backupAudio).size > 10000, '备份 audio-local.js 是完整文件（可回滚）');

      // 真跑一遍补丁后的 generateSong 的「工作流解析」段（不连 ComfyUI：objectInfo 前就该命中/报错）。
      {
        const { pathToFileURL } = await import('node:url');
        const mod = await import(pathToFileURL(audioLocalFile).href);
        eq(Array.isArray(mod.ACE_SONG_WORKFLOW_FILES) && mod.ACE_SONG_WORKFLOW_FILES.length === 2, true, 'audio-local.js 导出 ACE_SONG_WORKFLOW_FILES（2 个候选）');
        const wfDir = path.join(dataHome, 'job-wfs');
        fs.mkdirSync(wfDir, { recursive: true });
        const sentinel = { comfy: { objectInfo: async () => { throw new Error('P80_STOP_AFTER_WORKFLOW_LOOKUP'); } }, logger: { info() {}, warn() {}, error() {} } };
        const codeOf = async (config) => {
          try { await mod.generateSong({ ...sentinel, config, tags: 'pop', lyrics: 'la' }); return ''; }
          catch (e) { return String(e?.code || e?.message || ''); }
        };
        eq(await codeOf({ comfyWorkflowsDir: wfDir }), 'song_workflow_missing', '空目录 → song_workflow_missing');
        fs.writeFileSync(path.join(wfDir, 'ACE-Step-1.5-文生音乐.json'), '{}', 'utf8');
        eq(await codeOf({ comfyWorkflowsDir: wfDir }), 'P80_STOP_AFTER_WORKFLOW_LOOKUP', '只有原生名 ACE-Step-1.5-文生音乐.json → 也能找到工作流（越过 song_workflow_missing）');
        fs.writeFileSync(path.join(wfDir, '▶▶ACE-Step-音乐&歌曲生成流.json'), '{}', 'utf8');
        eq(await codeOf({ comfyWorkflowsDir: wfDir }), 'P80_STOP_AFTER_WORKFLOW_LOOKUP', '两个候选都在 → 仍能定位（随包名优先，不报错）');
        eq(await codeOf({ comfyWorkflowsDir: '' }), 'song_workflow_missing', '目录为空（未识别）→ song_workflow_missing，不拼出相对路径');
      }
    }
  }

  console.log('## 9. 装配：随 paintHooks 一起进 adapterHooks（不改 lib/index.js）');
  {
    const { createPaintHooks } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/paint-hooks.js');
    const paint = makePaint({ gen: async () => ({ ok: true, kind: 'music', model: 'ace-step-1.5', files: [{ path: songFile, mime: 'audio/mpeg', durationSec: 30 }] }) });
    const paintHooks = createPaintHooks({
      repoRoot: ROOT, dataHome, workspaceRoot: WORKSPACE, env: {},
      getConfig: () => ({ subsystems: { paint: { enabled: true, musicEnabled: true } } }),
      getPaint: () => paint, credentialPresence: async () => false, now: Date.now,
    });
    ok(Boolean(paintHooks[ADAPTER]) && typeof paintHooks[ADAPTER].execute === 'function', 'createPaintHooks 返回 local.comfyui.song 的完整钩子');
    const st = await paintHooks[ADAPTER].health();
    eq(st.state, 'ready', 'paintHooks 里 song 健康随画画配置/网关（此时 ready）');
    const ex = await paintHooks[ADAPTER].execute({ taskId: 'cap_p80song_wire01', model: MODEL, capability: 'song', params: { prompt: TAGS, lyrics: LYRICS } });
    ok(ex.status === 'pending', '从 paintHooks 拿到的 execute 可用（委托同一个画画服务）');
    const indexSrc = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'index.js'), 'utf8');
    ok(/adapterHooks:\s*\{[^}]*\.\.\.paintHooks[^}]*\}/.test(indexSrc), 'lib/index.js 的 adapterHooks 已展开 ...paintHooks → 本适配器零改动自动装配');
    ok(!/local\.comfyui\.song/.test(indexSrc), 'lib/index.js 里没有为本适配器写死分支（不需要 lead 再接线）');
  }

  console.log('## 10. 发声页聚合：注入 comfySongProbe 才显示 ComfyUI 引擎（未注入不冒充）');
  {
    const { createVoiceCenter } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/voice-center.js');
    const center = createVoiceCenter({
      repoRoot: ROOT, dataHome, env: {},
      credentialPresence: async () => false, readVolcSettings: () => ({ configured: false }),
      comfySongProbe: async () => ({ state: 'ready', reasons: [] }), now: Date.now,
    });
    const st = await center.status({ force: true });
    eq(st.song.state, 'ready', 'probe=ready → 发声页 song=ready');
    eq(st.song.engine, 'ace-step-1.5-comfyui', '引擎标为 comfyui');
    eq(st.song.adapters[0]?.id, ADAPTER, '适配器是 local.comfyui.song');
    eq(st.song.verified, false, 'ready 不等于「已验收」：verified 仍 false');
    ok(/尚未验收|GPU 窗口/.test(String(st.song.note || '')), '页面文案说明真出歌尚未验收');
    eq(st.routing.song?.adapter, ADAPTER, 'routing.song 指向新适配器');
    eq(st.songComfy?.state, 'ready', 'songComfy 状态块在');
    eq(st.sing.state, 'unconfigured', 'sing 仍 unconfigured（不用 song 冒充）');
    const compact = await center.compact({ force: true });
    eq(compact.songEngine, 'comfyui', 'compact.songEngine=comfyui');
    const plain = createVoiceCenter({ repoRoot: ROOT, dataHome, env: {}, credentialPresence: async () => false, readVolcSettings: () => ({ configured: false }), now: Date.now });
    const st2 = await plain.status({ force: true });
    eq(st2.songComfy, null, '未注入 probe → songComfy=null（不冒充新引擎）');
  }

  console.log('## 11. 统一入口：home_capability run capability=song 走 local.comfyui.song（真内核 + fake paint）');
  {
    const { createCapabilityService } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/service.js');
    const { createPaintHooks } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/paint-hooks.js');
    const paint = makePaint({ gen: async () => ({ ok: true, kind: 'music', mediaType: 'audio', model: 'ace-step-1.5', files: [{ path: songFile, mime: 'audio/mpeg', durationSec: 30 }] }) });
    const hooks = createPaintHooks({
      repoRoot: ROOT, dataHome, workspaceRoot: WORKSPACE, env: {},
      getConfig: () => ({ subsystems: { paint: { enabled: true, musicEnabled: true } } }),
      getPaint: () => paint, credentialPresence: async () => false, now: Date.now,
    });
    const svc = createCapabilityService({
      dataHome, adapters: [{ manifest, hooks: hooks[ADAPTER] }], rejected: [],
      autoTick: true, tickIntervalMs: 5, pollIntervalMs: 5, defaultTaskTimeoutMs: 60000, now: Date.now,
      pluginLog: () => {}, version: 'test-p80-song', resolveOrigin: () => 'owner', guardContext: () => ({ profile: 'main' }),
    });
    await svc.ensureReady();
    const CTX = { scope: 'main', session: 'sess-p80-song', origin: 'owner' };
    const list = await svc.invoke('list', { action: 'list', capability: 'song', includeUnavailable: true }, CTX);
    const lane = list.capabilities.find((c) => c.id === 'song');
    ok(Boolean(lane) && lane.adapters.some((a) => a.id === ADAPTER && a.health.state === 'ready'), 'list song：出现 local.comfyui.song 且健康 ready', JSON.stringify(lane?.adapters?.map((a) => [a.id, a.health?.state])));
    ok(lane?.default && lane.default.adapter === ADAPTER, 'list song：默认选中 local.comfyui.song');
    const r = await svc.invoke('run', { action: 'run', capability: 'song', params: { prompt: TAGS, lyrics: LYRICS, durationSec: 30 }, waitMs: 8000 }, CTX);
    ok(r.ok === true && Array.isArray(r.result?.media) && r.result.media.length === 1, 'run song：ok + 1 个 MediaRef', JSON.stringify(r.error || {}).slice(0, 300));
    ok(r.result?.media?.[0]?.kind === 'audio' && r.result.media[0].mime === 'audio/mpeg' && r.result.media[0].provenance?.adapter === ADAPTER, 'run song：MediaRef 归属 local.comfyui.song');
    ok(paint.__calls.generate.length === 1, 'run song：底层只调用一次 paint.generate');
    const denied = await svc.invoke('run', { action: 'run', capability: 'song', params: { prompt: TAGS, lyrics: LYRICS } }, { scope: 'qq', session: 'sess-qq' });
    ok(denied.ok === false && denied.error?.code === 'CAPABILITY_DENIED_SCOPE', 'QQ 作用域 → CAPABILITY_DENIED_SCOPE（歌曲只给主循环）');
    svc.close();
  }

  rmTemp(dataHome);
}

try { await main(); } catch (error) { failures += 1; console.error('✗ 未捕获异常：', error?.stack || error); }
console.log(failures ? `\n✗ test-p80-song-adapter：${passed} passed, ${failures} failed` : `\n✓ test-p80-song-adapter 通过：${passed} 项断言`);
process.exit(failures ? 1 : 0);
