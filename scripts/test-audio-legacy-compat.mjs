#!/usr/bin/env node
// @domain work
// @fast
/**
 * P76-S4 R10 旧入口兼容测试（全离线 stub，零真实模型/网络/付费）：
 *  - video_cli listen：旧 provider 归一/可见面不变；--provider audiocpp 显式走新栈；auto 先新栈、失败回退旧 SenseVoice/Qwen；显式新栈失败不回退、不上云；
 *  - home_music deep：音频/音乐新栈就绪且注入委托时走 understand_audio(mode=music) 并保持旧响应字段；未就绪/委托失败回退旧 Qwen2-Audio 深听；
 *  - 旧数据/旧配置只读，不删除不迁移（静态+行为）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0; let failures = 0;
function ok(cond, label, extra = '') { if (cond) passed += 1; else { failures += 1; console.error(`✗ ${label}${extra ? ` ${extra}` : ''}`); } }
function tempDir(tag) { const d = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-s4-${tag}-`)); if (!path.basename(d).startsWith('genzai-')) throw new Error('tmp'); return d; }
function rmTemp(d) { try { if (d && path.basename(d).startsWith('genzai-')) fs.rmSync(d, { recursive: true, force: true }); } catch {} }

try {
  const listen = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/listen.mjs');
  const asr = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/asr.mjs');
  const bridge = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/asr-audiocpp.mjs');
  const { createMusicService } = await import('../plugins/dsh-genzai-sim-agi/lib/music-service.js');
  const musicTool = await import('../src/music-tool.js');

  console.log('## 1. video_cli listen 参数/可见面（旧命令不破坏）');
  ok(asr.ASR_PROVIDERS.join(',') === 'auto,local-sensevoice,local-qwen,cloud-dashscope', '旧 ASR_PROVIDERS 列表原样保留（未删未改名）');
  ok(asr.normalizeProvider('sensevoice').provider === 'local-sensevoice' && asr.normalizeProvider('qwen').provider === 'local-qwen' && asr.normalizeProvider('bad').ok === false, '旧 provider 短名/非法名行为不变');
  ok(asr.chooseProviders({ provider: 'auto', contentKind: 'speech', qwenReady: false }).join(',') === 'local-sensevoice,local-qwen', '旧 chooseProviders 纯函数不变（新栈在 listen 层优先，不改旧 ASR 内核）');
  ok(asr.providerMeta('local-audiocpp').label.includes('Fun-ASR-Nano'), '新 provider 展示名：Fun-ASR-Nano（本地·audio.cpp）');
  ok(listen.LISTEN_USAGE.includes('--provider') && listen.LISTEN_USAGE.includes('--speakers') && listen.LISTEN_USAGE.includes('--json'), 'listen 用法保留旧参数可见面');
  const pa = listen.parseListenArgs(['--local', 'demo.mp4', '--provider', 'audiocpp', '--language', 'zh', '--json']);
  ok(pa.ok === true && pa.provider === 'local-audiocpp' && pa.json === true && pa.local === 'demo.mp4', 'parseListenArgs：--provider audiocpp → local-audiocpp');
  for (const alias of ['local-audiocpp', 'funasr', 'fun-asr-nano']) ok(listen.parseListenArgs(['--local', 'a.wav', '--provider', alias]).provider === 'local-audiocpp', `新 provider 别名 ${alias}`);
  ok(listen.parseListenArgs(['BV1xx', '--provider', 'auto']).provider === 'auto' && listen.parseListenArgs(['BV1xx', '--provider', 'cloud']).provider === 'cloud-dashscope', 'auto/cloud 等旧参数归一不变');
  ok(listen.parseListenArgs(['--local', 'a.wav', '--kind', 'music', '--speakers', '--no-cache']).speakers === true, '--kind/--speakers/--no-cache 旧参数照常解析');

  console.log('## 2. video_cli listen 自动委托新栈 / 旧栈回退');
  const tmp = tempDir('legacy');
  const mkSrc = (title = '演示视频') => ({ ok: true, src: { id: 'local-demo', title, owner: '测试', duration: 12, video: { path: path.join(tmp, 'demo.mp4') } } });
  const mkDeps = (over = {}) => {
    const calls = { new: 0, old: 0 };
    const deps = {
      ffmpeg: 'ffmpeg-stub',
      resolveSource: async () => mkSrc(),
      extractWav: ({ outPath }) => { fs.mkdirSync(path.dirname(outPath), { recursive: true }); fs.writeFileSync(outPath, Buffer.alloc(64)); return { ok: true, outPath, bytes: 64, ms: 1 }; },
      makeTempDir: ({ prefix } = {}) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'genzai-listen-')); return d; },
      cleanupTempDir: (d) => { try { if (d && path.basename(d).startsWith('genzai-')) fs.rmSync(d, { recursive: true, force: true }); } catch {} },
      readMusicConfig: () => ({ config: { speakers: { enabled: false, maxSpeakers: 0 } } }),
      transcribeAudiocpp: async ({ language }) => { calls.new += 1; if (over.newOk === false) return { ok: false, provider: 'local-audiocpp', code: over.newCode || 'ASR_AUDIOCPP_TIMEOUT', error: '本地 Fun-ASR-Nano 超时', hint: '回退旧栈' }; return { ok: true, provider: 'local-audiocpp', model: 'Fun-ASR-Nano-2512', text: `新栈文本(${language})`, segments: [], lang: language, ms: 5, cached: false, cost: null }; },
      transcribe: async (args) => { calls.old += 1; if (over.oldOk === false) return { ok: false, code: 'ASR_LOCAL_FAILED', error: '旧栈也没起来', hint: '检查 SenseVoice' }; return { ok: true, provider: 'local-sensevoice', model: 'SenseVoiceSmall-int8', text: '旧栈文本', segments: [{ from: 0.1, to: 0.8, text: '旧栈文本' }], lang: 'zh', ms: 8, cached: false }; },
    };
    return { deps, calls };
  };
  {
    const { deps, calls } = mkDeps(); const r = await listen.runListen({ argv: ['--local', 'demo.mp4'], deps });
    const out = r.text.join('\n');
    ok(r.ok === true && calls.new === 1 && calls.old === 0, 'auto：新栈可用 → 只调 Fun-ASR-Nano，不调旧 SenseVoice（本地优先）', out.slice(0, 300));
    ok(out.includes('新栈文本(zh)') && out.includes('Fun-ASR-Nano') && out.includes('Fun-ASR-Nano-2512'), 'auto 成功输出：台词 + 来源标注 Fun-ASR-Nano');
  }
  {
    const { deps, calls } = mkDeps({ newOk: false }); const r = await listen.runListen({ argv: ['--local', 'demo.mp4', '--provider', 'auto'], deps });
    const out = r.text.join('\n');
    ok(r.ok === true && calls.new === 1 && calls.old === 1, 'auto：新栈失败 → 回退旧栈一次（不自动上云）', out.slice(0, 300));
    ok(out.includes('旧栈文本') && out.includes('回退旧栈') && out.includes('ASR_AUDIOCPP_TIMEOUT'), '回退输出：旧栈台词 + 明确回退说明（带失败 code，不假成功）');
  }
  {
    const { deps, calls } = mkDeps({ newOk: false }); const r = await listen.runListen({ argv: ['--local', 'demo.mp4', '--provider', 'audiocpp'], deps });
    const out = r.text.join('\n');
    ok(r.ok === false && r.exitCode === 4 && calls.new === 1 && calls.old === 0, '显式 --provider audiocpp 失败 → exit 4，不回退旧栈/不上云');
    ok(r.errors.join(' ').includes('ASR_AUDIOCPP_TIMEOUT'), '显式新栈失败：错误列表带可解释错误码');
  }
  {
    const { deps, calls } = mkDeps({ newOk: false, oldOk: false }); const r = await listen.runListen({ argv: ['--local', 'demo.mp4'], deps });
    ok(r.ok === false && r.exitCode === 4 && calls.new === 1 && calls.old === 1 && r.errors.join(' ').includes('ASR_LOCAL_FAILED'), 'auto：新旧都失败 → 旧栈错误 exit 4，不转云');
  }
  {
    let saw = null; const { deps } = mkDeps();
    deps.transcribeAudiocpp = async (a) => { saw = a; return { ok: true, provider: 'local-audiocpp', model: 'Fun-ASR-Nano-2512', text: 'x', segments: [], ms: 1 }; };
    await listen.runListen({ argv: ['--local', 'demo.mp4'], deps });
    ok(saw && saw.language === 'zh' && saw.wavPath.endsWith('window.wav') && !fs.existsSync(path.dirname(saw.wavPath)), '窗口抽取交给新栈后清理临时目录（不残留 genzai-* 临时文件）');
  }
  {
    const avail = bridge.audiocppAsrAvailability({ paths: { cliPath: path.join(tmp, 'no-cli.exe'), asrModel: path.join(tmp, 'no.gguf') } });
    ok(avail.ready === false && avail.cli === false && avail.model === false, '未安装时 audiocppAsrAvailability.ready=false');
    const r = await bridge.transcribeWithAudiocpp({ wavPath: path.join(tmp, 'none.wav'), paths: { cliPath: path.join(tmp, 'no-cli.exe'), asrModel: path.join(tmp, 'no.gguf'), asrTimeoutMs: 1000 } });
    ok(r.ok === false && r.code === 'ASR_AUDIOCPP_NOT_READY' && !/D:\\AI/.test(JSON.stringify(r)), '未安装 → ASR_AUDIOCPP_NOT_READY，不泄露本机路径细节');
  }

  console.log('## 3. home_music deep：新栈委托 + 旧栈回退（旧形状字段保留）');
  const stateDir = path.join(tmp, 'state'); fs.mkdirSync(stateDir, { recursive: true });
  const videoRoot = path.join(tmp, 'video-root'); fs.mkdirSync(path.join(videoRoot, 'tmp'), { recursive: true });
  const mkMusic = ({ modeMusic = 'local.hearttranscriptor.music', delegate = null, deepApi = null, audioCenter = undefined } = {}) => {
    let unified = { music: { deepListen: { enabled: true, port: 8767, idleMs: 600000, maxMemoryGiB: 7 } } };
    let sourceReads = 0; let extracts = 0; let delegateCalls = 0;
    const center = audioCenter === undefined ? { status: async () => ({ routing: { modeDefaults: { music: modeMusic } } }) } : audioCenter;
    const svc = createMusicService({
      stateDir, unifiedFile: path.join(stateDir, 'config.json'),
      readUnified: () => ({ config: unified }), saveUnified: (next) => { unified = next; }, fileStamp: () => '1', isStale: () => false, pluginLog: () => {},
      video: { sharedStatus: async () => ({ paths: { videoRoot, ffmpeg: 'ffmpeg-stub' } }), testMusic: async () => ({ ok: true }) },
      gpuLease: null,
      audioCenter: center,
      understandAudioMusic: delegate === null ? undefined : async (args) => { delegateCalls += 1; return delegate(args); },
      sourceApi: {
        resolveSource: async () => { sourceReads += 1; return { ok: true, src: { id: 'local-demo', title: '演示歌曲', duration: 120, video: { path: path.join(tmp, 'song.wav') } } }; },
        extractWav: ({ outPath }) => { extracts += 1; fs.writeFileSync(outPath, Buffer.alloc(64)); return { ok: true, outPath }; },
      },
      deepListenApi: deepApi || {
        qwenAudioStatus: async () => ({ installed: true, running: true, loaded: true, vramMiB: 100, model: 'Qwen2-Audio-7B-Instruct' }),
        startQwenAudio: async () => ({ ok: true }),
        stopQwenAudio: async () => ({ ok: true }),
        understandQwenAudio: async () => ({ ok: true, ms: 12, vramMiB: 100, description: '旧栈深度描述', emotion: { label: '平静' }, instruments: [{ label: '钢琴' }], genre: [{ label: '流行' }], scene: [], segments: [{ text: '旧分段' }] }),
      },
      now: Date.now,
    });
    return { svc, counters: () => ({ sourceReads, extracts, delegateCalls }) };
  };
  {
    const argsSeen = [];
    const { svc, counters } = mkMusic({ delegate: (a) => { argsSeen.push(a); return { ok: true, taskId: 'cap_deepmusic1', model: 'hearttranscriptor', adapter: 'local.hearttranscriptor.music', result: { text: '啦啦啦', music: { lyrics: '啦啦啦 一首歌', tags: ['流行', '女声'], summary: '一首轻快的流行歌', segments: [{ startMs: 0, endMs: 900, text: '啦啦啦' }] } } }; } });
    const r = await svc.deepFromSource({ source: 'demo.wav', kind: 'local', from: 0, to: 30, question: '这首歌在唱什么' });
    ok(r.ok === true && r.engine === 'local.hearttranscriptor.music' && r.model === 'hearttranscriptor' && r.taskId === 'cap_deepmusic1', 'deep 新栈就绪 → 委托 understand_audio(mode=music) 并标注 engine/model/taskId', JSON.stringify(r).slice(0, 200));
    ok(counters().delegateCalls === 1 && argsSeen[0]?.question === '这首歌在唱什么' && typeof argsSeen[0]?.path === 'string', '委托只调一次，question 透传，path 指向抽取的临时 wav');
    ok(r.music && r.music.lyrics === '啦啦啦 一首歌' && r.music.tags.length === 2 && r.music.summary === '一首轻快的流行歌', '新结果带 music.lyrics/tags/summary（未识别项不编造）');
    ok(Array.isArray(r.segments) && r.segments[0] && r.segments[0].text === '啦啦啦' && Array.isArray(r.instruments) && r.instruments.length === 0 && r.emotion === null, '旧形状字段保留（segments/emotion/instruments/genre/scene/description/source/window），未验证维度留空不编造');
    ok(r.verified && r.verified.lyrics === true && r.unverified && r.unverified.emotion === true, '新栈结果标注 verified/unverified（不把未测的音乐情绪/乐器当已验证）');
    ok(r.description.includes('一首轻快的流行歌') && r.source.title === '演示歌曲' && r.window.from === 0 && r.window.to === 30, 'description/source/window 与旧格式一致');
  }
  {
    const { svc, counters } = mkMusic({ modeMusic: null, delegate: () => ({ ok: true, result: { text: 'SHOULD NOT CALL', music: { lyrics: 'x' } } }) });
    const r = await svc.deepFromSource({ source: 'demo.wav', kind: 'local', from: 0, to: 30 });
    ok(r.ok === true && r.fallbackEngine === 'legacy.qwen2-audio' && r.description === '旧栈深度描述' && r.emotion?.label === '平静' && counters().delegateCalls === 0, '音乐新栈未就绪 → 不调委托，回退旧 Qwen2-Audio 深度听懂（旧字段原样）');
    ok(r.source.title === '演示歌曲' && Array.isArray(r.segments) && r.segments[0].text === '旧分段', '旧栈回退输出仍含 source/window/segments');
  }
  {
    const { svc, counters } = mkMusic({ delegate: () => ({ ok: false, error: { code: 'CAPABILITY_PROVIDER_ERROR', error: '新栈失败' } }) });
    const r = await svc.deepFromSource({ source: 'demo.wav', kind: 'local', from: 0, to: 30 });
    ok(r.ok === true && r.fallbackEngine === 'legacy.qwen2-audio' && r.description === '旧栈深度描述' && counters().delegateCalls === 1, '新栈委托返回错误 → 不报假成功，回退旧栈一次');
  }
  {
    const { svc, counters } = mkMusic({ delegate: () => { throw new Error('boom'); } });
    const r = await svc.deepFromSource({ source: 'demo.wav', kind: 'local', from: 0, to: 30 });
    ok(r.ok === true && r.fallbackEngine === 'legacy.qwen2-audio' && r.description === '旧栈深度描述' && counters().delegateCalls === 1, '新栈委托抛异常 → 静默回退旧栈，不把原始异常外抛');
  }
  {
    // 旧栈也不可用时如实失败（旧 code/形状不变）
    const { svc } = mkMusic({ modeMusic: null, deepApi: { qwenAudioStatus: async () => ({ installed: false, running: false, loaded: false }), startQwenAudio: async () => ({ ok: false, code: 'QWEN_AUDIO_MODEL', error: '未安装' }), stopQwenAudio: async () => ({ ok: true }), understandQwenAudio: async () => ({ ok: false }) } });
    const r = await svc.deepFromSource({ source: 'demo.wav', kind: 'local', from: 0, to: 30 });
    ok(r.ok === false && r.fallbackEngine === 'legacy.qwen2-audio' && typeof r.code === 'string' && r.code.length > 0, '新/旧栈都不可用 → 如实失败（旧错误码/形状保留，带回退标注）');
  }
  {
    const { svc } = mkMusic({ audioCenter: null });
    const r = await svc.deepFromSource({ source: 'demo.wav', kind: 'local', from: 0, to: 30 });
    ok(r.ok === true && r.description === '旧栈深度描述' && !('fallbackEngine' in r), '未接入 audioCenter 的旧单测/旧装配路径保持原样（不出现新字段）');
    rmTemp(tmp);
  }

  console.log('## 4. 旧数据只读兼容（不删不迁）+ 旧状态形状');
  const toolStatus = musicTool.formatMusicStatus({ deepListen: { enabled: true, installed: true, running: false, model: 'Qwen2-Audio-7B-Instruct' }, clap: { ready: true }, tts: { enabled: false }, library: { songs: 2, notes: 3, tagged: 1 }, latestNote: { sourceId: 'x', title: 't' }, hear: { local: { defaultModel: 'fun-asr-nano-2512', summary: { transcribe: 'ready', track: 'ready', separate: 'ready', diarize: 'unconfigured', music: 'unconfigured' } } } });
  ok(typeof toolStatus === 'string' && toolStatus.includes('深度听懂：已装未跑') && toolStatus.includes('CLAP：就绪') && toolStatus.includes('曲库：2 首 / 笔记 3 条 / 已标签 1'), 'formatMusicStatus 旧行原样保留');
  ok(toolStatus.includes('听音新栈：转写 ready') && toolStatus.includes('分人 unconfigured') && toolStatus.includes('音乐 unconfigured'), 'formatMusicStatus 新增听音新栈摘要（如实状态、不报假就绪）');
  const oldDeep = musicTool.formatMusicDeep({ ms: 10, vramMiB: 20, source: { title: '旧歌' }, emotion: { label: '开心' }, instruments: [{ label: '吉他' }], genre: [{ label: '民谣' }], scene: [], description: '旧描述', segments: [{ text: '旧分段' }] });
  ok(oldDeep.includes('听懂了（10ms') && oldDeep.includes('情绪：开心') && oldDeep.includes('乐器：吉他') && oldDeep.includes('旧描述'), 'formatMusicDeep 旧结果格式不变');
  const newDeep = musicTool.formatMusicDeep({ engine: 'local.hearttranscriptor.music', model: 'hearttranscriptor', ms: 0, vramMiB: 0, source: { title: '新歌' }, music: { lyrics: '啦', tags: ['流行'] }, description: '新描述' });
  ok(newDeep.includes('引擎 local.hearttranscriptor.music / hearttranscriptor') && newDeep.includes('歌词：啦') && newDeep.includes('标签：流行') && !newDeep.includes('情绪：—'), 'formatMusicDeep 新引擎输出歌词/标签/引擎，不输出空的情绪/乐器占位');
  const svcSrc = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'music-service.js'), 'utf8');
  ok(svcSrc.includes('audioCenter &&') || svcSrc.includes('audioCenter ?'), 'music-service 静态：状态含 hear、新栈委托只在注入时启用');
  const indexSrc = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'index.js'), 'utf8');
  ok(indexSrc.includes('createAudioHooks') && indexSrc.includes('createAudioCenter') && indexSrc.includes('understandAudioMusic'), 'index.js 静态装配：audioHooks 注入 adapterHooks、audioCenter 注入 music、旧 home_music deep 有新栈委托');
  // P80：adapterHooks 现在不止 text/audio/paint（还有 tela 观影、mirli 发声；以后还会加），
  // 所以按「展开形态 + 文字 hooks 仍在首位」判，而不是钉死一份手写键序列：
  // ① 仍然是 `adapterHooks: { ...a, ...b, ... }` 的合并形态（不是被某一组 hooks 整体替换）；
  // ② textHooks（Qwen4/Ollama 文字真源）仍在，且是第一个展开的（不会被后面的 hooks 覆盖掉）；
  // ③ 听音/发声、画画、观影三组都在同一个对象里合并注入。
  const adapterHooksBody = (indexSrc.match(/adapterHooks:\s*\{[^}]*\}/) || [''])[0];
  const spreadIds = [...adapterHooksBody.matchAll(/\.\.\.\s*([A-Za-z_$][\w$]*)/g)].map((m) => m[1]);
  // 对象体里除展开项之外不应再出现 `键: 值`（那会绕过合并、直接覆盖某组 hooks）。
  const literalKeys = adapterHooksBody.replace(/^adapterHooks\s*:\s*/, '').replace(/\.\.\.\s*[A-Za-z_$][\w$]*/g, '').replace(/[{}\s,]/g, '');
  ok(spreadIds.length >= 4 && spreadIds[0] === 'textHooks'
    && ['audioHooks', 'paintHooks', 'telaHooks'].every((id) => spreadIds.includes(id))
    && literalKeys === '',
  `index.js 静态装配：文字/听音/发声/画画/观影 hooks 合并注入同一 adapterHooks、文字 hooks 在前（不覆盖 Qwen4；实际展开 ${spreadIds.join(' + ') || '（没找到）'}）`);
  ok(indexSrc.includes('createPaintHooks') && indexSrc.includes('createPaintCenter'), 'P76-S6：index.js 装配画画 hooks 与只读状态 paintCenter');
} catch (error) {
  failures += 1;
  console.error('✗ 未捕获异常：', error?.stack || error);
}
console.log(failures ? `\n✗ test-audio-legacy-compat：${passed} passed, ${failures} failed` : `\n✓ test-audio-legacy-compat 通过：${passed} 项断言`);
process.exit(failures ? 1 : 0);
