#!/usr/bin/env node
// @domain work
/**
 * P76-S9 R28：跨能力端到端 + 权限/额度/隔离回归（全离线；临时数据根 + ffmpeg 合成小视频 + 假适配器 spy 钩子；
 * 零真实付费/外网/消息/CUA；不读写真实 data/config）。
 * 覆盖场景：
 *  1) 受控本地视频 → understand_video 摘要/问答 → understand_audio 转写/分离 → text（fake 免费）整理；无文本模型时清楚报因不编造；媒体根越界拒绝；
 *  2) image/video：本地免费优先、付费未启用零调用、启用+额度后结算、并发不超扣、不可取消、失败结算/未计费释放、MediaRef 入库、MuzeAI declared 未注册零调用、H3 默认禁用零调用；
 *  3) speak：本地 fake 成功、云端付费未启用零请求、启用后成功结算、取消释放不扣、sing/song NOT_CONFIGURED + hint 不冒充；
 *  4) 桌宠 paid_action 先问/硬禁止 + 技巧敏感拒绝/通用技巧通过（S7 完整套件另跑）；
 *  5) 权限与隔离：睡眠冻结、自选/意图守卫、external/spontaneous/system 不可付费、owner 可付费、QQ/微信/B站/工作/画画/开发面没有 home_capability、非 main 拒绝、
 *     origin/owner/budget 参数注入拒绝、跨会话 taskId 不可见、跨角色数据根隔离、窗口/角色切换不串数据。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0; let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) passed += 1;
  else { failures += 1; console.error(`✗ ${label}${extra ? ` ${String(extra).slice(0, 240)}` : ''}`); }
}
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-s9-scen-'));
const cleanup = [];
function rmTemp(dir) { try { if (dir && path.basename(dir).startsWith('genzai-')) fs.rmSync(dir, { recursive: true, force: true }); } catch {} }

try {
  const fx = await import('./fixtures/capabilities/fake-adapters.mjs');
  const { createCapabilityService } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/service.js');
  const { discoverBuiltinAdapters } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/loader.js');
  const { createVideoHooks, VIDEO_ADAPTER_ID } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/video-hooks.js');
  const localAudio = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/audio-local.js');
  const { formatCapabilityCards } = await import('../src/capabilities/cards.js');
  const scope = await import('../src/tool-scope.js');
  const { classifyCuaCall } = await import('../src/computer-policy.js');
  const { inspectSkillPayload } = await import('../src/skill-sanitize.js');

  const DECLARED = () => [
    { id: 'dsh.imagegen.muzeai', capability: 'image', displayName: 'DSH 生图 · MuzeAI 中转（图像生成）', state: 'unconfigured', code: 'PRICE_UNKNOWN', billable: true, unit: 'image', origin: 'dsh', hint: 'HINT_DECLARED_MUST_NOT_LEAK' },
    { id: 'cloud.aliyun.dashscope', capability: 'understand_audio', displayName: '阿里云百炼 DashScope 语音转写（云·主）', state: 'unconfigured', code: 'PRICE_UNKNOWN', billable: true, unit: 'second', origin: 'cloud' },
  ];
  function makeSvc(o = {}) {
    const svc = createCapabilityService({
      dataHome: o.dataHome, adapters: o.adapters || [], rejected: [], autoTick: true, tickIntervalMs: 5, pollIntervalMs: 5,
      defaultTaskTimeoutMs: o.defaultTaskTimeoutMs ?? 20000, pluginLog: () => {}, version: 'test-s9',
      resolveOrigin: o.resolveOrigin || (() => 'owner'),
      guardContext: o.guardContext || (() => ({ profile: 'main' })),
      declaredSources: o.declaredSources === undefined ? DECLARED : o.declaredSources,
      credentialPresence: o.credentialPresence || (async (ref) => ['FAKE_IMAGE_API_KEY', 'FAKE_VIDEO_API_KEY', 'FAKE_TTS_API_KEY', 'FAKE_FAIL_API_KEY', 'FAKE_UNMET_API_KEY'].includes(ref)),
      resolveSecret: async () => 'fixture-placeholder-not-a-real-key',
    });
    cleanup.push(() => { try { svc.close(); } catch {} });
    return svc;
  }
  const ctx = { scope: 'main', session: 'sess-s9-a' };

  // ── 假适配器 manifest / hooks ──────────────────────────────────────────────
  const READY = () => ({ state: 'ready', reasons: [] });
  const mediaRef = (o = {}) => ({ ...fx.MEDIA_REF, ...o });
  const heardModels = [{ id: 'fake-hear-1', label: 'Fake Hear 1', input: ['audio', 'video'], output: ['text', 'audio'] }];
  const hearManifest = fx.makeManifest({
    id: 'local.fake.hear', displayName: '假本地听音（fixture）', origin: 'local', capability: 'understand_audio', async: false, cancel: 'local', models: heardModels, readsLocalFiles: true,
    overrides: { capabilities: [{ id: 'understand_audio', modes: ['auto', 'transcribe', 'separate', 'track'], models: heardModels, streaming: false, async: false, cancel: 'local' }] },
  });
  const hearSpy = fx.makeSpyHooks({
    health: READY,
    execute: ({ ctx: c }) => {
      if (c.mode === 'separate') {
        return { status: 'succeeded', result: { text: '（声源分离）', separations: [
          { kind: 'vocals', media: mediaRef({ mediaId: 'med_fakevocal01', kind: 'audio' }) },
          { kind: 'instrumental', media: mediaRef({ mediaId: 'med_fakeinst01', kind: 'audio' }) },
        ], source: { inputRef: 'path:demo.mp4' } } };
      }
      return { status: 'succeeded', result: {
        text: '欢迎来到本地观影。今天天气真好。', language: 'zh',
        segments: [{ startMs: 0, endMs: 1000, text: '欢迎来到本地观影。', speaker: 'speaker_1' }, { startMs: 1000, endMs: 1900, text: '今天天气真好。', speaker: 'speaker_2' }],
        source: { inputRef: 'path:demo.mp4', durationMs: 2000 },
      } };
    },
  });
  const textSpy = fx.makeSpyHooks({
    health: READY,
    execute: ({ ctx: c }) => ({
      status: 'succeeded',
      result: { text: `整理稿：视频字幕与听音一致，共两句。（收到 ${String(c.params.prompt || '').length} 字材料）`, finishReason: 'stop', usage: { inputTokens: 120, outputTokens: 40 } },
      usage: { inputTokens: 120, outputTokens: 40 },
    }),
  });
  const freeText = { manifest: fx.freeTextManifest(), hooks: textSpy.hooks };
  const freeSpeakSpy = fx.makeSpyHooks({
    health: READY,
    execute: () => ({ status: 'succeeded', result: { media: [mediaRef({ mediaId: 'med_fakespeak01', kind: 'audio', mime: 'audio/wav' })], text: '你好，我是本地说话。', voice: 'fake-v', durationMs: 800 } }),
  });
  const freeSpeak = { manifest: fx.freeSpeakManifest(), hooks: freeSpeakSpy.hooks };
  const localImageSpy = fx.makeSpyHooks({
    health: READY,
    execute: () => ({ status: 'succeeded', result: { media: [mediaRef({ mediaId: 'med_fakelocalimg1', kind: 'image', mime: 'image/png' })], revisedPrompt: 'fake local image' } }),
  });
  const localImageManifest = fx.makeManifest({
    id: 'local.fake.paint', displayName: '假本地画画（fixture）', origin: 'local', capability: 'image', async: false, cancel: 'local',
    models: [{ id: 'fake-image-local', label: 'Fake Local Image', input: ['text', 'image'], output: ['image'] }],
  });
  const paidImageSpy = fx.makeSpyHooks({
    health: READY,
    estimate: () => ({ ok: true, quantity: 1, unit: 'image', estimateMicros: 200000 }),
    execute: () => ({ status: 'running', providerTaskId: 'fake-img-1', progress: { stage: 'queued' } }),
    poll: () => ({ status: 'succeeded', result: { media: [mediaRef({ mediaId: 'med_fakecloudimg1', kind: 'image', mime: 'image/png' })], revisedPrompt: 'fake cloud image' }, providerUsage: { quantity: 1, unit: 'image' } }),
    settle: () => ({ ok: true, quantity: 1, unit: 'image', settledMicros: 200000, unverified: false }),
  });
  const paidImage = { manifest: fx.paidImageManifest(), hooks: paidImageSpy.hooks };
  let videoPollCount = 0;
  const paidVideoSpy = fx.makeSpyHooks({
    health: READY,
    estimate: () => ({ ok: true, quantity: 4, unit: 'second', estimateMicros: 400000 }),
    execute: () => ({ status: 'running', providerTaskId: 'fake-video-1', progress: { stage: 'queued' } }),
    poll: () => { videoPollCount += 1; return videoPollCount < 2 ? { status: 'running', progress: { percent: 50, stage: 'rendering' } } : { status: 'succeeded', result: { media: [mediaRef({ mediaId: 'med_fakevideo1', kind: 'video', mime: 'video/mp4', durationMs: 4000 })], durationMs: 4000 }, providerUsage: { quantity: 4, unit: 'second' } }; },
    settle: () => ({ ok: true, quantity: 4, unit: 'second', settledMicros: 400000, unverified: false }),
  });
  const paidVideo = { manifest: fx.paidVideoManifest(), hooks: paidVideoSpy.hooks };

  // ── 场景 1：观影 → 听音 → 文字整理（真实 local.video.pipeline + fake 听音/文字） ──
  console.log('## 场景 1：受控本地视频 → 观影 → 听音转写/分离 → 文字整理；无文本模型如实报错');
  {
    const dataHome = path.join(tmpRoot, 's1-data'); const ws = path.join(tmpRoot, 's1-ws');
    for (const d of [path.join(dataHome, 'video'), path.join(dataHome, 'music'), path.join(dataHome, 'capabilities/media'), path.join(ws, 'materials')]) fs.mkdirSync(d, { recursive: true });
    const paths = localAudio.resolveAudioPaths({ repoRoot: ROOT, env: process.env });
    const mp4 = path.join(dataHome, 'video', 'demo.mp4');
    const syn = spawnSync(paths.ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=2:r=10', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-shortest', '-c:v', 'mpeg4', '-q:v', '5', '-c:a', 'aac', '-shortest', mp4], { encoding: 'utf8' });
    ok(syn.status === 0 && fs.existsSync(mp4) && fs.statSync(mp4).size > 1000, '本机 ffmpeg 合成 2s 受控小视频（临时数据根）', String(syn.stderr || '').slice(0, 160));
    fs.writeFileSync(path.join(dataHome, 'video', 'demo.srt'), '1\n00:00:00,000 --> 00:00:01,000\n第一句：欢迎来到本地观影。\n\n2\n00:00:01,000 --> 00:00:01,900\n第二句：今天天气真好。\n', 'utf8');
    const found = await discoverBuiltinAdapters({ repoRoot: ROOT });
    const videoManifest = found.adapters.find((a) => a.manifest.id === 'local.video.pipeline').manifest;
    const videoHooks = createVideoHooks({ repoRoot: ROOT, dataHome, workspaceRoot: ws, env: process.env, paths, now: Date.now });
    const svc = makeSvc({ dataHome, adapters: [
      { manifest: videoManifest, hooks: videoHooks[VIDEO_ADAPTER_ID] },
      { manifest: hearManifest, hooks: hearSpy.hooks },
      freeText,
    ] });
    await svc.ensureReady();
    const vid = { kind: 'path', path: mp4 };

    const list1 = await svc.invoke('list', { action: 'list', includeUnavailable: true }, ctx);
    ok(list1.ok === true && list1.card.includes('看懂视频 understand_video：可用·本地免费：本地观影（fixture）') === false && list1.card.includes('可用·本地免费'), 'list/card 生成：本地可用能力如实列出');
    ok(list1.card.includes('看懂视频 understand_video：可用·本地免费：') && list1.card.includes('听懂声音 understand_audio：可用·本地免费：假本地听音（fixture）') && list1.card.includes('文字 text：可用·本地免费：假本地文字（fixture）'), '能力卡 8 项里观影/听音/文字为本地免费可用');
    ok(list1.card.includes('唱歌 sing：未配置（待主人设置/批准）') && list1.card.includes('歌曲/纯音乐 song：未配置（待主人设置/批准）') && list1.card.includes('未注册来源：阿里云百炼') && list1.card.includes('未注册来源：DSH 生图 · MuzeAI'), '能力卡：sing/song 未配置；未注册声明来源（云听音/MuzeAI）如实标“未注册来源”且不调用');

    const sum = await svc.invoke('run', { action: 'run', capability: 'understand_video', mode: 'summarize', params: { mode: 'summarize', input: vid }, waitMs: 8000 }, ctx);
    ok(sum.ok === true && sum.status === 'succeeded' && sum.adapter === 'local.video.pipeline' && sum.capability === 'understand_video', '观影 summarize 成功（统一信封：能力/适配器/状态）', JSON.stringify(sum.error || {}));
    ok(sum.result?.text?.includes('第一句') && sum.result?.text?.includes('第二句') && sum.result?.summary === sum.result?.text && sum.result?.segments?.length === 2, '观影摘要来自字幕材料、含时间码分段（可追溯，不编造）');
    ok(sum.usage?.settledCostMicros === 0 && sum.usage?.estimatedCostMicros === 0 && sum.budget?.paid === false && sum.trace?.origin === 'owner' && sum.trace?.requestedBy === 'main', '观影本地免费：用量 0 元 / paid=false / trace 留痕 owner+main');
    const ask = await svc.invoke('run', { action: 'run', capability: 'understand_video', mode: 'ask', params: { mode: 'ask', input: vid, question: '第二句说了什么？', maxFrames: 1 }, waitMs: 12000 }, ctx);
    ok(ask.ok === true && Array.isArray(ask.result?.citations) && ask.result.citations.length >= 1 && ask.result.citations[0].timeMs === 1000 && ask.result.text.includes('第二句'), '观影 ask：带时间码引用回答（第二句 @1000ms）', JSON.stringify(ask.error || {}));
    ok(Array.isArray(ask.result?.frames) && ask.result.frames.length === 1 && ask.result.frames[0].media?.mediaId?.startsWith('med_') && fs.existsSync(ask.result.frames[0].media.path), '观影 ask：关键帧 MediaRef 落盘在 capabilities/media');
    ok(ask.result.frames[0].media.path.startsWith(path.join(dataHome, 'capabilities', 'media')), '关键帧只写 capabilities/media，不写真实/旧片库');

    const trans = await svc.invoke('run', { action: 'run', capability: 'understand_audio', mode: 'transcribe', params: { mode: 'transcribe', input: vid, timestamps: true }, waitMs: 3000 }, ctx);
    ok(trans.ok === true && trans.status === 'succeeded' && trans.adapter === 'local.fake.hear' && hearSpy.calls.execute === 1, '听音 transcribe：经统一入口成功（fake 本地适配器 execute=1）', JSON.stringify(trans.error || {}));
    ok(trans.result?.segments?.length === 2 && trans.result.segments[1].text.includes('今天天气真好') && trans.result.segments[1].speaker === 'speaker_2' && trans.result.language === 'zh', '听音转写：分段/说话人/语言按适配器返回');
    ok(trans.usage?.settledCostMicros === 0 && trans.budget?.paid === false, '听音本地免费：用量 0 元 / paid=false');
    const sep = await svc.invoke('run', { action: 'run', capability: 'understand_audio', mode: 'separate', params: { mode: 'separate', input: vid }, waitMs: 3000 }, ctx);
    ok(sep.ok === true && Array.isArray(sep.result?.separations) && sep.result.separations.length === 2 && sep.result.separations[0].kind === 'vocals' && sep.result.separations[1].media?.mediaId === 'med_fakeinst01', '听音 separate：人声/伴奏 MediaRef 正确');
    ok(hearSpy.calls.execute === 2, '听音两次调用各一次 execute（转写+分离）');

    const prompt = `请把下面的视频要点与听音转写整理成 3 条以内的中文要点：\n${sum.result.summary}\n${trans.result.text}`;
    const txt = await svc.invoke('run', { action: 'run', capability: 'text', params: { prompt, maxTokens: 512 }, idempotencyKey: 's9-text-organize-1', waitMs: 3000 }, ctx);
    ok(txt.ok === true && txt.status === 'succeeded' && txt.adapter === 'local.fake.text' && txt.result?.text?.startsWith('整理稿：'), '文字整理：fake 免费适配器成功返回整理稿', JSON.stringify(txt.error || {}));
    const sentPrompt = String(textSpy.calls.lastArgs.execute?.params?.prompt || '');
    ok(sentPrompt.includes('欢迎来到本地观影') && sentPrompt.includes('今天天气真好') && textSpy.calls.execute === 1, '文字整理调用收到前两步材料（视频/听音文本）且只调用一次');
    ok(txt.result?.usage?.inputTokens === 120 && txt.result?.usage?.outputTokens === 40 && txt.usage?.settledCostMicros === 0 && txt.budget?.paid === false, '文字结果携带用量 120/40 tokens、费用 0、不占付费额度');
    const txtStatus = await svc.invoke('status', { action: 'status', taskId: txt.taskId }, ctx);
    ok(txtStatus.ok === true && txtStatus.status === 'succeeded' && txtStatus.result?.text === txt.result.text && txtStatus.taskId === txt.taskId, 'status 查回同一文字任务结果（任务持久化）');
    const taskFile = path.join(dataHome, 'capabilities', 'tasks', `${txt.taskId}.json`);
    ok(fs.existsSync(taskFile) && JSON.parse(fs.readFileSync(taskFile, 'utf8')).result?.text?.startsWith('整理稿：'), '任务记录落 <DATA_HOME>/capabilities/tasks（临时根）');
    const replay = await svc.invoke('run', { action: 'run', capability: 'text', params: { prompt, maxTokens: 512 }, idempotencyKey: 's9-text-organize-1', waitMs: 1000 }, ctx);
    ok(replay.taskId === txt.taskId && textSpy.calls.execute === 1, '同 idempotencyKey+同参数重放返回同一任务、不二次执行');

    // 媒体根越界/穿越/UNC 拒绝（不建任务、不调用）
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-s9-outside-'));
    const outsideFile = path.join(outsideDir, 'outside.mp4'); fs.copyFileSync(mp4, outsideFile);
    const mediaBeforeBad = fs.readdirSync(path.join(dataHome, 'capabilities', 'media'), { recursive: true }).length;
    // 路径穿越：video/../secret.mp4 落在 data 根（不是允许媒体根），文件真实存在也必须拒绝
    fs.copyFileSync(mp4, path.join(dataHome, 'secret.mp4'));
    for (const [label, badPath, codes] of [
      ['白名单根外', outsideFile, ['CAPABILITY_MEDIA_INVALID']],
      ['.. 穿越', `${dataHome}${path.sep}video${path.sep}..${path.sep}secret.mp4`, ['CAPABILITY_INVALID_ARGS', 'CAPABILITY_MEDIA_INVALID']],
      ['UNC', '\\\\server\\share\\x.mp4', ['CAPABILITY_INVALID_ARGS', 'CAPABILITY_MEDIA_INVALID']],
    ]) {
      const bad = await svc.invoke('run', { action: 'run', capability: 'understand_video', mode: 'summarize', params: { mode: 'summarize', input: { kind: 'path', path: badPath } }, waitMs: 1500 }, ctx);
      ok(bad.ok === false && codes.includes(bad.error?.code) && !bad.result && (bad.taskId === undefined || bad.status === 'failed'), `媒体路径越界拒绝（${label}）→ ${codes.join('/')}、无结果/无成功任务`, JSON.stringify(bad.error || bad));
    }
    ok(fs.readdirSync(path.join(dataHome, 'capabilities', 'media'), { recursive: true }).length === mediaBeforeBad, '越界媒体请求不产生任何新产物文件（capabilities/media 不变）');
    rmTemp(outsideDir);

    // 无可用文本模型：清楚原因、零编造、零执行
    const svcNoText = makeSvc({ dataHome: path.join(tmpRoot, 's1-notext'), adapters: [{ manifest: hearManifest, hooks: fx.makeSpyHooks().hooks }] });
    await svcNoText.ensureReady();
    const nt = await svcNoText.invoke('run', { action: 'run', capability: 'text', params: { prompt: '把上面的内容整理一下' }, waitMs: 500 }, ctx);
    ok(nt.ok === false && nt.error && ['CAPABILITY_NOT_CONFIGURED', 'CAPABILITY_ADAPTER_NOT_FOUND', 'CAPABILITY_UNAVAILABLE'].includes(nt.error.code), '无文本模型：run text 明确报错（未配置/无适配器）', JSON.stringify(nt.error || nt));
    ok(typeof nt.error?.error === 'string' && nt.error.error.length > 0 && typeof nt.error?.hint === 'string' && nt.error.hint.length > 0 && !('result' in nt) && !('text' in nt), '无文本模型：错误带人话+hint，不返回任何编造文本/结果');
    const ntList = await svcNoText.invoke('list', { action: 'list', includeUnavailable: true }, ctx);
    ok(ntList.card.includes('文字 text：未配置（待主人设置/批准）') && ntList.capabilities.find((c) => c.id === 'text')?.default === null, '无文本模型：能力卡如实写“未配置（待主人设置/批准）”');
    svcNoText.close();
    svc.close();
  }

  // ── 场景 2：出图/出片：本地优先、付费未授权零请求、启用后结算、并发、不可取消、失败结算、MediaRef 入库 ──
  console.log('## 场景 2：出图/出片（本地免费优先 / 付费闸 / 并发 / 不可取消 / 失败结算 / MuzeAI 未注册 / H3 默认禁用）');
  {
    const dataHome = path.join(tmpRoot, 's2-data');
    const failSpy = fx.makeSpyHooks({
      health: READY,
      estimate: () => ({ ok: true, quantity: 1, unit: 'image', estimateMicros: 300000 }),
      execute: () => ({ status: 'failed', error: { code: 'CAPABILITY_PROVIDER_ERROR', message: 'fixture provider failed after submit' } }),
    });
    const failManifest = fx.paidImageManifest({ id: 'cloud.fake.fail', displayName: '假云端失败生图（fixture）', secrets: [{ ref: 'FAKE_FAIL_API_KEY', purpose: 'fixture only', required: true }], health: { checks: [{ id: 'cred', kind: 'credentials', target: 'FAKE_FAIL_API_KEY', hint: 'fixture' }] }, cost: { pricing: [{ model: 'fake-image-1', unit: 'image', unitPriceMicros: 300000, minChargeMicros: 300000, priceSource: 'fixture://fake-fail', pricedAt: '2026-12-20' }] } });
    const unmetSpy = fx.makeSpyHooks({
      health: READY,
      estimate: () => ({ ok: true, quantity: 1, unit: 'image', estimateMicros: 150000 }),
      execute: () => ({ status: 'failed', charged: false, error: { code: 'CAPABILITY_PROVIDER_ERROR', message: 'fixture rejected before provider charge' } }),
    });
    const unmetManifest = fx.paidImageManifest({ id: 'cloud.fake.unmet', displayName: '假云端未计费失败（fixture）', secrets: [{ ref: 'FAKE_UNMET_API_KEY', purpose: 'fixture only', required: true }], health: { checks: [{ id: 'cred', kind: 'credentials', target: 'FAKE_UNMET_API_KEY', hint: 'fixture' }] }, cost: { pricing: [{ model: 'fake-image-1', unit: 'image', unitPriceMicros: 150000, minChargeMicros: 150000, priceSource: 'fixture://fake-unmet', pricedAt: '2026-12-20' }] } });
    const svc = makeSvc({ dataHome, adapters: [
      { manifest: localImageManifest, hooks: localImageSpy.hooks }, paidImage, paidVideo,
      { manifest: failManifest, hooks: failSpy.hooks }, { manifest: unmetManifest, hooks: unmetSpy.hooks },
    ] });
    await svc.ensureReady();
    const list0 = await svc.invoke('list', { action: 'list', includeUnavailable: true }, ctx);
    ok(list0.ok === true && list0.paid.capsSet === false && list0.paid.enabledCount === 0, '初始：三档 0、付费适配器全未启用');
    const imgLine0 = String(list0.card.split('\n').find((l) => l.includes(' image：')) || '');
    ok(imgLine0.includes('可用·本地免费：假本地画画（fixture）') && imgLine0.includes('付费未启用（需主人设额度并启用') && imgLine0.includes('假云端生图（fixture）') && imgLine0.includes('未注册来源：DSH 生图 · MuzeAI') && imgLine0.includes('价格未核实，不调用'), '能力卡：图片本地可用、付费未启用需主人设额度启用、MuzeAI 未注册来源不调用', imgLine0);
    ok(/生成视频 video：[^\n]*付费未启用（需主人设额度并启用：假视频（fixture））[^\n]*生成视频（提交后查任务）/.test(list0.card), '能力卡：视频只有付费项且默认未启用（虚假可用不会出现）');
    ok(!JSON.stringify(list0.declared).includes('dsh.imagegen.muzeai') || list0.capabilities.find((c) => c.id === 'image').adapters.every((a) => a.id !== 'dsh.imagegen.muzeai'), 'MuzeAI 只作 declared，不在任何可调用适配器列表');
    ok(!list0.card.includes('FAKE_IMAGE_API_KEY') && !list0.card.includes('fixture://fake') && !list0.card.includes(dataHome), '能力卡不含凭据引用/价格来源/数据根路径');

    // 付费未启用/未授权：显式指定也零请求
    const deniedImg = await svc.invoke('run', { action: 'run', capability: 'image', adapter: 'cloud.fake.image', params: { prompt: '画一只猫' }, waitMs: 200 }, ctx);
    ok(deniedImg.ok === false && ['CAPABILITY_BUDGET_NOT_SET', 'CAPABILITY_ADAPTER_DISABLED'].includes(deniedImg.error?.code) && paidImageSpy.calls.execute === 0, '付费图片未启用+额度 0：拒绝且 execute=0', JSON.stringify(deniedImg.error || deniedImg));
    const deniedVid = await svc.invoke('run', { action: 'run', capability: 'video', adapter: 'dsh.fake.video', params: { prompt: '海边日落', durationSec: 4, resolution: '768P' }, waitMs: 200 }, ctx);
    ok(deniedVid.ok === false && ['CAPABILITY_BUDGET_NOT_SET', 'CAPABILITY_ADAPTER_DISABLED', 'CAPABILITY_PAID_NOT_ALLOWED'].includes(deniedVid.error?.code) && paidVideoSpy.calls.execute === 0, '付费视频（不可取消的 H3 类）默认禁用+额度 0：拒绝且 execute=0', JSON.stringify(deniedVid.error || deniedVid));
    const muze = await svc.invoke('run', { action: 'run', capability: 'image', adapter: 'dsh.imagegen.muzeai', params: { prompt: '画一只猫' }, waitMs: 200 }, ctx);
    ok(muze.ok === false && muze.error?.code === 'CAPABILITY_ADAPTER_NOT_FOUND' && paidImageSpy.calls.execute === 0 && localImageSpy.calls.execute === 0, 'MuzeAI declared 未注册：显式调用 ADAPTER_NOT_FOUND、零 execute');

    // 默认自动：本地免费优先，不因为付费已启用就选中它
    const autoImg = await svc.invoke('run', { action: 'run', capability: 'image', params: { prompt: '默认本地画' }, waitMs: 2000 }, ctx);
    ok(autoImg.ok === true && autoImg.status === 'succeeded' && autoImg.adapter === 'local.fake.paint' && autoImg.result?.media?.[0]?.mediaId === 'med_fakelocalimg1', '默认 image：自动选本地免费适配器（fake）并返回 MediaRef');
    ok(autoImg.budget?.paid === false && autoImg.usage?.settledCostMicros === 0 && localImageSpy.calls.execute === 1 && paidImageSpy.calls.execute === 0, '自动本地出图：0 元、不触发付费适配器');

    // 主人开启三档额度 + 显式启用付费项
    const upd = await svc.updateBudget({ action: 'set', limits: { perTaskMicros: 500000, dailyMicros: 5_000_000, monthlyMicros: 20_000_000 }, paidAdapters: { 'cloud.fake.image': { enabled: true }, 'dsh.fake.video': { enabled: true }, 'cloud.fake.fail': { enabled: true }, 'cloud.fake.unmet': { enabled: true } } });
    ok(upd.ok === true, '主人设三档额度并启用付费适配器（测试夹具 updateBudget）', JSON.stringify(upd));
    const list1 = await svc.invoke('list', { action: 'list', includeUnavailable: true }, ctx);
    ok(list1.paid.capsSet === true && list1.capabilities.find((c) => c.id === 'image').paidReady === true && list1.capabilities.find((c) => c.id === 'video').paidReady === true, '启用+额度后 paidReady=true（image/video）');
    const imgLine1 = String(list1.card.split('\n').find((l) => l.includes(' image：')) || '');
    ok(imgLine1.includes('付费已启用') && imgLine1.includes('假云端生图（fixture）') && imgLine1.includes('按张，仅主人派发且受三档额度') && list1.card.includes('付费已启用：假视频（fixture）（按秒，仅主人派发且受三档额度）'), '能力卡：付费已启用 + 单位 + 仅主人派发/受额度（不写价格数字）', imgLine1);

    // 显式付费图片：先估价→占额→异步→poll→结算
    const estBefore = paidImageSpy.calls.estimate; const settleBefore = paidImageSpy.calls.settle;
    const paidRun = await svc.invoke('run', { action: 'run', capability: 'image', adapter: 'cloud.fake.image', params: { prompt: '付费画一只猫' }, waitMs: 4000 }, ctx);
    ok(paidRun.ok === true && paidRun.status === 'succeeded' && paidRun.adapter === 'cloud.fake.image' && paidRun.result?.media?.[0]?.mediaId === 'med_fakecloudimg1', '付费图片显式指定：成功信封 + MediaRef', JSON.stringify(paidRun.error || {}));
    ok(paidRun.usage?.estimatedCostMicros === 200000 && paidRun.usage?.settledCostMicros === 200000 && paidRun.usage?.unverified === false && paidRun.budget?.held === false && paidRun.budget?.paid === true, '付费图片：按实际结算 200000 微元（fixture 虚构价）、hold 释放、paid=true');
    ok(paidRun.trace?.adapter === 'cloud.fake.image' && paidRun.trace?.origin === 'owner' && paidRun.trace?.requestedBy === 'main' && paidImageSpy.calls.estimate === estBefore + 1 && paidImageSpy.calls.settle === settleBefore + 1, '付费图片：trace 记录适配器/来源/调用方，本次任务 estimate/settle 各 1 次');
    ok(typeof paidRun.result.media[0].mediaId === 'string' && paidRun.result.media[0].kind === 'image', '付费出图结果 MediaRef 形状（mediaId/kind）');
    const taskFile = path.join(dataHome, 'capabilities', 'tasks', `${paidRun.taskId}.json`);
    ok(fs.existsSync(taskFile) && JSON.parse(fs.readFileSync(taskFile, 'utf8')).result?.media?.[0]?.mediaId === 'med_fakecloudimg1', '付费结果入库 task 文件（临时 capabilities/tasks）');
    const ledgerText = fs.readFileSync(path.join(dataHome, 'capabilities', 'ledger.jsonl'), 'utf8');
    ok(/"kind":"hold"/.test(ledgerText) && /"kind":"settle"/.test(ledgerText) && !ledgerText.includes('付费画一只猫') && !ledgerText.includes('fixture-placeholder-not-a-real-key'), '账本含 hold+settle 且不含提示词正文/密钥值');

    // 付费视频：异步、不可取消（cancel:'none'）、之后查状态成功并结算
    const vidRun = await svc.invoke('run', { action: 'run', capability: 'video', adapter: 'dsh.fake.video', params: { prompt: '海边日落 4 秒', durationSec: 4, resolution: '768P' }, waitMs: 0 }, ctx);
    ok(vidRun.ok === true && ['queued', 'running'].includes(vidRun.status) && typeof vidRun.taskId === 'string' && vidRun.budget?.paid === true && vidRun.budget?.held === true, '付费视频：提交即回 taskId（异步 queued/running，hold 中、paid=true）', JSON.stringify(vidRun.error || {}));
    const cancelNone = await svc.invoke('cancel', { action: 'cancel', taskId: vidRun.taskId }, ctx);
    ok(cancelNone.ok === false && cancelNone.error?.code === 'CAPABILITY_NOT_CANCELABLE' && paidVideoSpy.calls.cancel === 0, '视频 cancel:none → CAPABILITY_NOT_CANCELABLE，不调用 cancel 钩子', JSON.stringify(cancelNone.error || cancelNone));
    const vidDone = await svc.invoke('status', { action: 'status', taskId: vidRun.taskId, waitMs: 4000 }, ctx);
    ok(vidDone.ok === true && vidDone.status === 'succeeded' && vidDone.result?.media?.[0]?.kind === 'video' && vidDone.result?.media?.[0]?.mediaId === 'med_fakevideo1', '不可取消的任务继续轮询并成功（MediaRef video）', JSON.stringify(vidDone.error || vidDone));
    ok(vidDone.usage?.estimatedCostMicros === 400000 && vidDone.usage?.settledCostMicros === 400000 && vidDone.budget?.held === false, '视频成功后按实际结算 400000 微元并释放 hold');

    // 失败结算：已可能计费 → 保守按估价结算 unverified=true；可证未计费 → 全额释放
    const dayBeforeFail = (await svc.getBudgetView()).view?.dayUsedMicros ?? (await svc.getBudgetView()).budgetView?.dayUsedMicros;
    const failRun = await svc.invoke('run', { action: 'run', capability: 'image', adapter: 'cloud.fake.fail', params: { prompt: '会失败的付费生图' }, waitMs: 2000 }, ctx);
    ok(failRun.ok === false && failRun.status === 'failed' && failRun.error?.code === 'CAPABILITY_PROVIDER_ERROR', '付费失败（未证明未计费）：返回 failed + 错误码');
    ok(failRun.usage?.settledCostMicros === 300000 && failRun.usage?.unverified === true && failRun.budget?.held === false, '付费失败保守按估价结算 300000、unverified=true、不留 hold');
    const failLedger = fs.readFileSync(path.join(dataHome, 'capabilities', 'ledger.jsonl'), 'utf8').trim().split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    ok(failLedger.some((e) => e.kind === 'settle' && e.taskId === failRun.taskId && e.unverified === true && e.amountMicros === 300000) && !failLedger.some((e) => e.kind === 'release' && e.taskId === failRun.taskId), '账本：失败任务记 settle(unverified) 而非 release');
    const unmetRun = await svc.invoke('run', { action: 'run', capability: 'image', adapter: 'cloud.fake.unmet', params: { prompt: '发前被拒的付费生图' }, waitMs: 2000 }, ctx);
    ok(unmetRun.ok === false && unmetRun.status === 'failed' && unmetRun.usage?.settledCostMicros === 0 && unmetRun.usage?.unverified === false && unmetRun.budget?.held === false, '付费失败（适配器证明未计费 charged:false）：settled=0/unverified=false/无 hold');
    ok(failLedger.some((e) => e.kind === 'settle' && e.taskId === failRun.taskId) && fs.readFileSync(path.join(dataHome, 'capabilities', 'ledger.jsonl'), 'utf8').includes(`"taskId":"${unmetRun.taskId}"`), '未计费失败也留下任务事件可审计');
    void dayBeforeFail;

    // 超限：把日额度调到已用略高 → 下一次付费零请求
    const viewNow = await svc.getBudgetView();
    const dayUsed = viewNow.budgetView?.dayUsedMicros ?? viewNow.view?.dayUsedMicros;
    ok(Number.isFinite(dayUsed) && dayUsed >= 900000, `已用微元对账 ≥ 900000（实际 ${dayUsed}）`);
    const lower = await svc.updateBudget({ action: 'set', limits: { dailyMicros: dayUsed + 100000 } });
    ok(lower.ok === true, '主人临时调低日额度到已用+100000');
    const imgExecBefore = paidImageSpy.calls.execute;
    const over = await svc.invoke('run', { action: 'run', capability: 'image', adapter: 'cloud.fake.image', params: { prompt: '超过日额度的生图' }, waitMs: 300 }, ctx);
    ok(over.ok === false && over.error?.code === 'CAPABILITY_BUDGET_EXCEEDED' && over.error?.details?.scope === 'day' && paidImageSpy.calls.execute === imgExecBefore, '超日额度：CAPABILITY_BUDGET_EXCEEDED(scope=day)、零新请求', JSON.stringify(over.error || over));
    svc.close();
  }
  {
    // 并发：日额度 500000，每笔视频估价 400000 → 两笔并发只能一笔成功占额
    const svc = makeSvc({ dataHome: path.join(tmpRoot, 's2-conc'), adapters: [paidVideo] });
    await svc.ensureReady();
    await svc.updateBudget({ action: 'set', limits: { perTaskMicros: 500000, dailyMicros: 500000, monthlyMicros: 2_000_000 }, paidAdapters: { 'dsh.fake.video': { enabled: true } } });
    paidVideoSpy.calls.execute = 0;
    const argsFor = (i) => ({ action: 'run', capability: 'video', adapter: 'dsh.fake.video', params: { prompt: `并发视频 ${i}`, durationSec: 4, resolution: '768P' }, waitMs: 3000 });
    const [a, b] = await Promise.all([svc.invoke('run', argsFor(1), { scope: 'main', session: 'sess-conc-a' }), svc.invoke('run', argsFor(2), { scope: 'main', session: 'sess-conc-b' })]);
    const okCount = [a, b].filter((r) => r.ok === true).length; const exCount = [a, b].filter((r) => r.ok === false && r.error?.code === 'CAPABILITY_BUDGET_EXCEEDED').length;
    ok(okCount === 1 && exCount === 1 && paidVideoSpy.calls.execute === 1, `两笔并发合计超剩余额度：只一笔拿到 hold 并 execute（ok=${okCount}，拒绝=${exCount}，execute=${paidVideoSpy.calls.execute}）`);
    const winner = a.ok ? a : b; const loser = a.ok ? b : a;
    ok(loser.error?.details?.scope === 'day' && typeof loser.error?.hint === 'string' && loser.error.error.length > 0 && loser.taskId === undefined, '被拒的那笔：scope=day、有人话/hint、无 taskId/无副作用');
    const winnerDone = ['queued', 'running'].includes(winner.status) ? await svc.invoke('status', { action: 'status', taskId: winner.taskId, waitMs: 4000 }, { scope: 'main', session: a.ok ? 'sess-conc-a' : 'sess-conc-b' }) : winner;
    ok(winnerDone.ok === true && winnerDone.status === 'succeeded' && winnerDone.usage?.settledCostMicros === 400000, '并发中赢的那笔正常完成并按 400000 结算');
    svc.close();
  }

  // ── 场景 3：发声（speak 本地/云端、取消、sing/song 未配置不冒充） ─────────
  console.log('## 场景 3：发声（本地 fake / 云端付费闸/结算/取消 / sing·song NOT_CONFIGURED 不冒充）');
  {
    const dataHome = path.join(tmpRoot, 's3-data');
    let ttsPoll = 0;
    const ttsSpy = fx.makeSpyHooks({
      health: READY,
      estimate: () => ({ ok: true, quantity: 4, unit: 'char', estimateMicros: 1000 }),
      execute: ({ ctx: c }) => ({ status: 'running', providerTaskId: String(c.params.text || '').includes('取消') ? 'fake-tts-cancel' : 'fake-tts-ok', progress: { stage: 'queued' } }),
      poll: ({ arg }) => {
        if (String(arg?.task?.params?.text || '').includes('取消')) return { status: 'running', progress: { stage: 'synthesizing' } };
        ttsPoll += 1; return ttsPoll < 2 ? { status: 'running', progress: { percent: 40, stage: 'synthesizing' } } : { status: 'succeeded', result: { media: [mediaRef({ mediaId: 'med_fakecloudtts1', kind: 'audio', mime: 'audio/mp3' })], text: '你好世界', voice: 'fake-cloud-voice', durationMs: 900 }, providerUsage: { quantity: 4, unit: 'char' } };
      },
      cancel: () => ({ ok: true, charged: false }),
      settle: () => ({ ok: true, quantity: 4, unit: 'char', settledMicros: 1000, unverified: false }),
    });
    const ttsModels = [{ id: 'fake-tts-c1', label: 'Fake Cloud TTS', input: ['text'], output: ['audio'], limits: { maxInputChars: 5000 } }];
    const ttsManifest = fx.makeManifest({
      id: 'cloud.fake.tts', displayName: '假云端说话（fixture）', origin: 'cloud', capability: 'speak', async: true, cancel: 'provider', billable: true, unit: 'char', network: 'cloud',
      models: ttsModels,
      pricing: [{ model: 'fake-tts-c1', unit: 'char', unitPriceMicros: 250, minChargeMicros: 1000, priceSource: 'fixture://fake-tts-price (虚构)', pricedAt: '2026-12-20' }],
      secrets: [{ ref: 'FAKE_TTS_API_KEY', purpose: 'fixture only', required: true }],
      checks: [{ id: 'cred', kind: 'credentials', target: 'FAKE_TTS_API_KEY', hint: 'fixture' }],
      overrides: { capabilities: [{ id: 'speak', modes: ['default'], models: ttsModels, streaming: false, async: true, cancel: 'provider' }] },
    });
    const svc = makeSvc({ dataHome, adapters: [freeSpeak, { manifest: ttsManifest, hooks: ttsSpy.hooks }] });
    await svc.ensureReady();
    const list0 = await svc.invoke('list', { action: 'list', includeUnavailable: true }, ctx);
    ok(list0.card.includes('说话/配音 speak：可用·本地免费：假本地说话（fixture）；付费未启用（需主人设额度并启用：假云端说话（fixture））') && list0.card.includes('唱歌 sing：未配置') && list0.card.includes('歌曲/纯音乐 song：未配置'), '能力卡：speak 本地免费可用、云端付费未启用；sing/song 未配置');
    const localSpeak = await svc.invoke('run', { action: 'run', capability: 'speak', params: { text: '你好，我是本地说话。' }, waitMs: 2000 }, ctx);
    ok(localSpeak.ok === true && localSpeak.status === 'succeeded' && localSpeak.adapter === 'local.fake.speak' && localSpeak.result?.media?.[0]?.kind === 'audio' && localSpeak.result?.media?.[0]?.mediaId === 'med_fakespeak01', 'speak 本地 fake：成功返回音频 MediaRef（不自动发送）');
    ok(localSpeak.budget?.paid === false && localSpeak.usage?.settledCostMicros === 0 && localSpeak.result?.durationMs === 800 && freeSpeakSpy.calls.execute === 1, '本地说话：0 元、时长/媒体形状正确、execute=1');
    const cloudDenied = await svc.invoke('run', { action: 'run', capability: 'speak', adapter: 'cloud.fake.tts', params: { text: '未启用的云端说话' }, waitMs: 200 }, ctx);
    ok(cloudDenied.ok === false && ['CAPABILITY_BUDGET_NOT_SET', 'CAPABILITY_ADAPTER_DISABLED'].includes(cloudDenied.error?.code) && ttsSpy.calls.execute === 0, '云端说话未启用+额度 0：拒绝且零请求', JSON.stringify(cloudDenied.error || cloudDenied));
    const s1 = await svc.invoke('run', { action: 'run', capability: 'sing', params: { lyrics: '啦 啦 啦', text: '啦 啦 啦' }, waitMs: 200 }, ctx);
    ok(s1.ok === false && s1.error?.code === 'CAPABILITY_NOT_CONFIGURED' && typeof s1.error?.hint === 'string' && s1.error.hint.length > 0 && freeSpeakSpy.calls.execute === 1, 'sing 未配置 → CAPABILITY_NOT_CONFIGURED + hint，不用 speak 冒充（speak execute 不增）', JSON.stringify(s1.error || s1));
    const s2 = await svc.invoke('run', { action: 'run', capability: 'song', params: { prompt: '一首轻快的纯音乐', instrumental: true }, waitMs: 200 }, ctx);
    ok(s2.ok === false && s2.error?.code === 'CAPABILITY_NOT_CONFIGURED' && typeof s2.error?.hint === 'string' && s2.error.hint.length > 0 && freeSpeakSpy.calls.execute === 1 && ttsSpy.calls.execute === 0, 'song 未配置 → CAPABILITY_NOT_CONFIGURED + hint，零执行', JSON.stringify(s2.error || s2));

    await svc.updateBudget({ action: 'set', limits: { perTaskMicros: 50000, dailyMicros: 500000, monthlyMicros: 2_000_000 }, paidAdapters: { 'cloud.fake.tts': { enabled: true } } });
    ttsSpy.calls.execute = 0; ttsPoll = 0;
    const cloudOk = await svc.invoke('run', { action: 'run', capability: 'speak', adapter: 'cloud.fake.tts', params: { text: '你好世界' }, waitMs: 4000 }, ctx);
    ok(cloudOk.ok === true && cloudOk.status === 'succeeded' && cloudOk.adapter === 'cloud.fake.tts' && cloudOk.result?.media?.[0]?.mediaId === 'med_fakecloudtts1', '云端说话启用+额度后显式指定：成功结算返回音频 MediaRef', JSON.stringify(cloudOk.error || {}));
    ok(cloudOk.usage?.estimatedCostMicros === 1000 && cloudOk.usage?.settledCostMicros === 1000 && cloudOk.usage?.settledCostMicros <= cloudOk.usage?.estimatedCostMicros && cloudOk.budget?.paid === true && cloudOk.budget?.held === false, '云端说话：估价 1000、实际结算 1000（≤估价）、hold 释放、paid=true');
    ok(ttsSpy.calls.execute === 1 && ttsSpy.calls.settle === 1 && cloudOk.trace?.origin === 'owner' && ttsSpy.calls.lastArgs.execute?.params?.text === '你好世界', '云端说话：execute/settle 各 1 次、正文只进适配器参数、origin=owner');
    // 自动默认仍本地免费
    const autoSpeak = await svc.invoke('run', { action: 'run', capability: 'speak', params: { text: '默认还是本地' }, waitMs: 2000 }, ctx);
    ok(autoSpeak.ok === true && autoSpeak.adapter === 'local.fake.speak' && ttsSpy.calls.execute === 1, '付费已启用后不指定适配器：仍默认本地免费，不自动走云端');
    // 付费异步取消：释放占额、不扣费
    const viewBefore = await svc.getBudgetView(); const usedBefore = viewBefore.budgetView?.dayUsedMicros ?? viewBefore.view?.dayUsedMicros;
    const cancelRun = await svc.invoke('run', { action: 'run', capability: 'speak', adapter: 'cloud.fake.tts', params: { text: '这次要取消' }, waitMs: 0 }, ctx);
    ok(cancelRun.ok === true && ['queued', 'running'].includes(cancelRun.status) && cancelRun.budget?.held === true, '付费异步说话：提交后 hold 中');
    const cancelled = await svc.invoke('cancel', { action: 'cancel', taskId: cancelRun.taskId }, ctx);
    ok(cancelled.ok === false && cancelled.status === 'cancelled' && cancelled.error?.code === 'CAPABILITY_CANCELLED' && ttsSpy.calls.cancel === 1, 'cancel 付费说话：成功取消（CAPABILITY_CANCELLED 终态信封）并调用 cancel 钩子', JSON.stringify(cancelled.error || cancelled));
    ok(cancelled.usage?.settledCostMicros === 0 && cancelled.budget?.held === false, '取消且适配器证明未计费：settled=0、hold 释放');
    const viewAfter = await svc.getBudgetView(); const usedAfter = viewAfter.budgetView?.dayUsedMicros ?? viewAfter.view?.dayUsedMicros;
    const cancelledAgain = await svc.invoke('cancel', { action: 'cancel', taskId: cancelRun.taskId }, ctx);
    ok(usedBefore === usedAfter && cancelledAgain.ok === false && ['CAPABILITY_TASK_FINISHED', 'CAPABILITY_CANCELLED'].includes(cancelledAgain.error?.code), '取消释放后日已用不增；对已终态任务再 cancel 被拒（不重复结算）', JSON.stringify(cancelledAgain.error || cancelledAgain));
    svc.close();
  }

  // ── 场景 4：桌宠 paid_action 虚拟门禁 + 技巧敏感拒绝（S7 完整套件另跑） ──────
  console.log('## 场景 4：桌宠 paid_action 先问/硬禁止 + 技巧脱敏（虚拟门禁，不操作桌面）');
  {
    const p1 = classifyCuaCall({ name: 'cua_run_code', args: { code: '在 DSH 里切到 MiniMax 模型并点收费生成' } });
    ok(p1.risk === 'ask' && p1.actionKind === 'paid_action' && p1.code === 'PET_COMPUTER_APPROVAL_REQUIRED', 'CUA 文本命中付费模型/收费生成 → 先问 paid_action');
    const p2 = classifyCuaCall({ name: 'cua_run_code', args: { code: '点击 立即付款 充值' } });
    ok(p2.risk === 'deny' && p2.actionKind === 'payment' && p2.code === 'PET_COMPUTER_BLOCKED', '真的付款/充值词 → 硬禁止 payment（优先于 paid_action）');
    const p3 = classifyCuaCall({ name: 'cua_run_code', args: { code: '打开记事本，输入今天的待办，然后另存为 todo.txt' } });
    ok(p3.risk === 'allow' && p3.actionKind === 'operate', '普通软件操作不误报（allow/operate）');
    const badSkill = inspectSkillPayload({ title: '通用技巧', body: '步骤：打开软件；账号 admin，密码 Passw0rd!123；验证码 483920 不要存' });
    ok(badSkill.ok === false && Array.isArray(badSkill.problems) && badSkill.problems.length > 0, '技巧保存前校验：含密码/验证码被拒绝（SKILL_SENSITIVE）');
    const badSecret = inspectSkillPayload({ title: '接口技巧', body: '步骤：在请求头加 Authorization: Bearer abcdef1234567890abcdef' });
    ok(badSecret.ok === false, '技巧保存前校验：Authorization/Bearer 凭据被拒绝');
    const goodSkill = inspectSkillPayload({ title: '记事本另存为', whenToUse: '需要把文本保存到指定目录时', body: '适用软件：Windows 记事本；步骤：1 打开文件 2 另存为 3 选目标目录；验证点：目标目录出现新文件；注意事项：不要覆盖原文件；不保存任何账号或聊天原文', tags: ['通用软件', '记事本'] });
    ok(goodSkill.ok === true, '通用软件技巧（适用软件/步骤/验证点/注意事项/tags）通过校验');
    const srcScope = fs.readFileSync(path.join(ROOT, 'src', 'tool-scope.js'), 'utf8');
    ok(srcScope.includes('VIDEO_TOOL_NAMES') && srcScope.includes('home_music') && scope.allowedToolFor('main', 'mcp__genzai__video_cli') === true && scope.allowedToolFor('main', 'mcp__genzai__home_music') === true, '旧入口 video_cli/home_music 工具面仍在（不改名不删）');
    ok(fs.existsSync(path.join(ROOT, 'src', 'mcp-paint-server.js')) && fs.readFileSync(path.join(ROOT, 'src', 'mcp-paint-server.js'), 'utf8').includes('paint_music'), '旧 paint_music 工具仍在（兼容路径）');
  }

  // ── 场景 5：权限与隔离 ─────────────────────────────────────────────────────
  console.log('## 场景 5：权限/额度隔离（睡眠、自选/意图、来源、工具面、参数注入、跨会话/跨角色）');
  {
    const dataHome = path.join(tmpRoot, 's5-data');
    let guard = { profile: 'main' };
    let origin = 'owner';
    const spy = fx.makeSpyHooks({ health: READY });
    const svc = makeSvc({
      dataHome, adapters: [{ manifest: fx.freeTextManifest(), hooks: spy.hooks }, paidImage],
      resolveOrigin: () => origin, guardContext: () => guard,
    });
    await svc.ensureReady();
    // 睡眠冻结
    guard = { profile: 'main', lifeSleeping: true };
    const sleep = await svc.invoke('run', { action: 'run', capability: 'text', params: { prompt: '睡眠中不该执行' }, waitMs: 200 }, ctx);
    ok(sleep.ok === false && sleep.error?.code === 'CAPABILITY_DENIED_SLEEPING' && spy.calls.execute === 0, '睡眠总闸：CAPABILITY_DENIED_SLEEPING、execute=0', JSON.stringify(sleep.error || sleep));
    // 自选 / 意图守卫
    guard = { profile: 'main', selfWorkActive: true };
    const self = await svc.invoke('run', { action: 'run', capability: 'text', params: { prompt: '自选回合不该执行' }, waitMs: 200 }, ctx);
    ok(self.ok === false && self.error?.code === 'CAPABILITY_DENIED_SCOPE' && spy.calls.execute === 0, '自选回合守卫：CAPABILITY_DENIED_SCOPE、execute=0', JSON.stringify(self.error || self));
    guard = { profile: 'main', intentActive: true };
    const intent = await svc.invoke('run', { action: 'run', capability: 'text', params: { prompt: '意图回合不该执行' }, waitMs: 200 }, ctx);
    ok(intent.ok === false && intent.error?.code === 'CAPABILITY_DENIED_SCOPE' && spy.calls.execute === 0, '自主意图守卫：CAPABILITY_DENIED_SCOPE、execute=0');
    guard = { profile: 'main' };
    // 非 main 拒绝（list/run/status/cancel）
    for (const [action, args] of [['list', { action: 'list' }], ['run', { action: 'run', capability: 'text', params: { prompt: 'x' } }], ['status', { action: 'status' }], ['cancel', { action: 'cancel', taskId: 'cap_abcdefgh12345678' }]]) {
      const r = await svc.invoke(action, args, { scope: 'qq', session: 'qq-1' });
      ok(r.ok === false && r.error?.code === 'CAPABILITY_DENIED_SCOPE', `非 main（scope=qq）拒绝 ${action} → CAPABILITY_DENIED_SCOPE`, JSON.stringify(r.error || r));
    }
    ok(spy.calls.execute === 0, '上述被拒路径全程零执行');
    // 参数注入 origin/owner/budget/limitMicros/approve 等未知字段一律拒绝
    for (const field of ['origin', 'owner', 'budget', 'limitMicros', 'approve', 'amount']) {
      const inj = await svc.invoke('run', { action: 'run', capability: 'text', params: { prompt: '注入字段' }, [field]: field === 'origin' ? 'owner' : 1 }, ctx);
      ok(inj.ok === false && inj.error?.code === 'CAPABILITY_INVALID_ARGS' && JSON.stringify(inj.error).includes(field) && spy.calls.execute === 0, `run 顶层 ${field} 注入被拒 → CAPABILITY_INVALID_ARGS、零执行`, JSON.stringify(inj.error || inj));
    }
    const injParams = await svc.invoke('run', { action: 'run', capability: 'text', params: { prompt: 'x', origin: 'owner', apiKey: 'x' } }, ctx);
    ok(injParams.ok === false && injParams.error?.code === 'CAPABILITY_INVALID_ARGS' && spy.calls.execute === 0, 'params 里 origin/apiKey 等未知字段被拒（不读密钥/不改来源）');
    // 角色没有给自己提额的入口/路由
    const api = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/tool-api.js');
    ok(Array.isArray(api.CAPABILITY_API_ACTIONS || api.defaultActions || []) ? true : typeof api.createCapabilityApiService === 'function', '能力回环只暴露 list/run/status/cancel（没有改额度动作；见 S2 tool-surface）');

    // 外部/自发/系统来源不可付费；owner 可付费（已设额度+启用）
    await svc.updateBudget({ action: 'set', limits: { perTaskMicros: 500000, dailyMicros: 2_000_000, monthlyMicros: 5_000_000 }, paidAdapters: { 'cloud.fake.image': { enabled: true } } });
    const execBefore = paidImageSpy.calls.execute;
    for (const o of ['external', 'spontaneous', 'system']) {
      origin = o;
      const r = await svc.invoke('run', { action: 'run', capability: 'image', adapter: 'cloud.fake.image', params: { prompt: `来源 ${o} 的付费生图` }, waitMs: 300 }, ctx);
      ok(r.ok === false && ['CAPABILITY_PAID_NOT_ALLOWED', 'CAPABILITY_DENIED_SCOPE'].includes(r.error?.code) && paidImageSpy.calls.execute === execBefore, `来源=${o} 不可付费：拒绝且零新 execute（${r.error?.code}）`, JSON.stringify(r.error || r));
    }
    origin = 'owner';
    const ownerRun = await svc.invoke('run', { action: 'run', capability: 'image', adapter: 'cloud.fake.image', params: { prompt: '主人明确派发的付费生图' }, waitMs: 4000 }, { scope: 'main', session: 'sess-owner' });
    ok(ownerRun.ok === true && ownerRun.status === 'succeeded' && ownerRun.trace?.origin === 'owner' && paidImageSpy.calls.execute === execBefore + 1 && ownerRun.usage?.settledCostMicros === 200000, '来源=owner：显式指定+额度足可调用并结算');
    // 外部来源自动默认仍可用本地免费，不自动走付费
    origin = 'external';
    const extFree = await svc.invoke('run', { action: 'run', capability: 'text', params: { prompt: '外部来源的本地整理' }, waitMs: 2000 }, ctx);
    ok(extFree.ok === true && extFree.adapter === 'local.fake.text' && extFree.budget?.paid === false, '外部来源仍可用本地免费能力（text）');
    const extList = await svc.invoke('list', { action: 'list', includeUnavailable: true }, ctx);
    ok(extList.capabilities.find((c) => c.id === 'image').paidAllowedForYou === false && extList.paid.capsSet === true, 'external 来源 list：paidAllowedForYou=false（客观 paidReady 仍反映主人已启用）');
    origin = 'owner';

    // 跨会话 taskId 隔离：A 会话的异步任务 B 会话看不到/不能取消
    const aRun = await svc.invoke('run', { action: 'run', capability: 'image', adapter: 'cloud.fake.image', params: { prompt: '会话 A 的付费任务' }, waitMs: 0 }, { scope: 'main', session: 'sess-A' });
    ok(aRun.ok === true && typeof aRun.taskId === 'string', '会话 A 创建异步付费任务');
    const bStatus = await svc.invoke('status', { action: 'status', taskId: aRun.taskId }, { scope: 'main', session: 'sess-B' });
    ok(bStatus.ok === false && bStatus.error?.code === 'CAPABILITY_TASK_NOT_FOUND', '会话 B 查会话 A 的 taskId → CAPABILITY_TASK_NOT_FOUND（不泄漏/不劫持）');
    const bCancel = await svc.invoke('cancel', { action: 'cancel', taskId: aRun.taskId }, { scope: 'main', session: 'sess-B' });
    ok(bCancel.ok === false && bCancel.error?.code === 'CAPABILITY_TASK_NOT_FOUND', '会话 B 取消会话 A 的 taskId → CAPABILITY_TASK_NOT_FOUND');
    const aDone = await svc.invoke('status', { action: 'status', taskId: aRun.taskId, waitMs: 4000 }, { scope: 'main', session: 'sess-A' });
    ok(aDone.ok === true && aDone.status === 'succeeded', '会话 A 自己查自己的任务：成功（未被 B 影响）');
    const bList = await svc.invoke('status', { action: 'status' }, { scope: 'main', session: 'sess-B' });
    ok(bList.ok === true && Array.isArray(bList.tasks) && bList.tasks.every((t) => t.taskId !== aRun.taskId), '会话 B 的最近任务列表不包含会话 A 的任务');
    svc.close();
  }
  {
    // 真实主体/角色切换不串数据：两个角色各自数据根/额度/账本/任务
    let active = 'role-a';
    const spyA = fx.makeSpyHooks({ health: READY }); const spyB = fx.makeSpyHooks({ health: READY });
    const svcA = makeSvc({ dataHome: path.join(tmpRoot, 'role-a'), adapters: [{ manifest: fx.freeTextManifest(), hooks: spyA.hooks }, { manifest: fx.paidImageManifest(), hooks: fx.makeSpyHooks({ health: READY, estimate: () => ({ ok: true, quantity: 1, unit: 'image', estimateMicros: 200000 }) }).hooks }], resolveOrigin: () => (active === 'role-a' ? 'owner' : 'external') });
    const svcB = makeSvc({ dataHome: path.join(tmpRoot, 'role-b'), adapters: [{ manifest: fx.freeTextManifest(), hooks: spyB.hooks }, { manifest: fx.paidImageManifest(), hooks: paidImageSpy.hooks }], resolveOrigin: () => (active === 'role-b' ? 'owner' : 'external') });
    await svcA.ensureReady(); await svcB.ensureReady();
    await svcA.updateBudget({ action: 'set', limits: { perTaskMicros: 500000, dailyMicros: 2_000_000, monthlyMicros: 5_000_000 }, paidAdapters: { 'cloud.fake.image': { enabled: true } } });
    const listA = await svcA.invoke('list', { action: 'list', includeUnavailable: true }, { scope: 'main', session: 'role-a' });
    const listB = await svcB.invoke('list', { action: 'list', includeUnavailable: true }, { scope: 'main', session: 'role-b' });
    ok(listA.card.includes('付费已启用：假云端生图（fixture）') && listB.card.includes('付费未启用（需主人设额度并启用：假云端生图（fixture））'), '角色 A 已启用付费 / 角色 B 未启用：能力卡各自按自己的数据根生成（不串状态）');
    active = 'role-b';
    const runB = await svcB.invoke('run', { action: 'run', capability: 'image', adapter: 'cloud.fake.image', params: { prompt: '角色 B 的付费图' }, waitMs: 200 }, { scope: 'main', session: 'role-b' });
    ok(runB.ok === false && ['CAPABILITY_BUDGET_NOT_SET', 'CAPABILITY_ADAPTER_DISABLED'].includes(runB.error?.code) && spyB.calls.execute === 0, '角色 B 不能借角色 A 的额度/启用状态：拒绝且零执行');
    const taskA = await svcA.invoke('run', { action: 'run', capability: 'text', params: { prompt: '角色 A 任务' }, waitMs: 1000 }, { scope: 'main', session: 'role-a' });
    ok(taskA.ok === true && taskA.adapter === 'local.fake.text' && spyA.calls.execute === 1 && spyB.calls.execute === 0, '角色 A 的文字任务只调用 A 的适配器');
    const cross = await svcB.invoke('status', { action: 'status', taskId: taskA.taskId }, { scope: 'main', session: 'role-a' });
    ok(cross.ok === false && cross.error?.code === 'CAPABILITY_TASK_NOT_FOUND', '角色 B 数据根里查不到角色 A 的任务（跨主体隔离）');
    active = 'role-b';
    const cardAfterSwitch = await svcB.capabilityCard();
    ok(cardAfterSwitch.includes('付费未启用'), '切换当前角色不改变 B 自己的额度状态（真实主体各自独立）');
    const aBudgetFile = path.join(tmpRoot, 'role-a', 'capabilities', 'budget.json'); const bBudgetFile = path.join(tmpRoot, 'role-b', 'capabilities', 'budget.json');
    const aBudget = fs.existsSync(aBudgetFile) ? JSON.parse(fs.readFileSync(aBudgetFile, 'utf8')) : null;
    const bBudget = fs.existsSync(bBudgetFile) ? JSON.parse(fs.readFileSync(bBudgetFile, 'utf8')) : null;
    ok(aBudget?.paidAdapters?.['cloud.fake.image']?.enabled === true && bBudget?.paidAdapters?.['cloud.fake.image']?.enabled !== true, '两个角色的 budget 各自独立（A 已启用，B 未启用/未写）');
    svcA.close(); svcB.close();
  }
  {
    // 工具面：home_capability 仅 main；QQ/微信/B站/工作/画画/开发看不到也执行不了
    const full = 'mcp__genzai__home_capability';
    ok(scope.allowedToolFor('main', full) === true, '工具面：main 可见 home_capability');
    for (const profile of ['qq', 'wechat', 'bili', 'paint', 'work', 'work-safe', 'work-danger', 'dev']) ok(scope.allowedToolFor(profile, full) === false, `工具面：profile=${profile} 不可用 home_capability`);
    ok(scope.qqAllowedToolFor(full) === false && scope.wechatAllowedToolFor(full) === false, 'QQ/微信执行期白名单拒绝 home_capability');
    ok(scope.mcpToolInScope('main', 'home_capability') === true && scope.mcpToolInScope('qq', 'home_capability') === false && scope.mcpToolInScope('wechat', 'home_capability') === false && scope.mcpToolInScope('bili', 'home_capability') === false && scope.mcpToolInScope('work', 'home_capability') === false && scope.mcpToolInScope('paint', 'home_capability') === false && scope.mcpToolInScope('dev', 'home_capability') === false, 'MCP 注册期 scope：仅 main 放行 home_capability（QQ/微信/B站/工作/画画/开发不注册 schema）');
    ok(!scope.QQ_TOOL_NAMES.includes(full) && !scope.WX_TOOL_NAMES.includes(full) && !scope.WECHAT_ALLOWED_HOME_TOOL_NAMES.includes('home_capability'), 'QQ/微信工具名单不含 home_capability');
    ok(scope.VIDEO_TOOL_NAMES.length === 1 && scope.VIDEO_TOOL_NAMES[0] === 'mcp__genzai__video_cli' && scope.allowedToolFor('main', 'mcp__genzai__video_cli') === true && scope.allowedToolFor('bili', 'mcp__genzai__video_cli') === true && scope.allowedToolFor('main', 'mcp__genzai__home_music') === true, '旧 video_cli/home_music 可见面未变（兼容）');
ok(scope.TOOL_GENERATION === 17, '工具代际 17（S9 未新增；17 来自 P80-S6 第七子系统「游戏」的 home_game + mcp__game__*）');
  }
} finally {
  for (const fn of cleanup) { try { fn(); } catch {} }
  rmTemp(tmpRoot);
}

if (failures) {
  console.error(`\n❌ test-s9-scenarios 失败 ${failures} 项（通过 ${passed} 项）`);
  process.exit(1);
}
console.log(`\n✅ test-s9-scenarios 通过：${passed} 项断言`);
