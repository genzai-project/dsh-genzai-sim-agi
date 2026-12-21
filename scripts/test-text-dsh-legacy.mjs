// @domain bridge
// P76-S3 旧入口兼容与后台调用者：pet-chat / pet-vision / persona-classify / 记忆整理接线与 lib/index.js 静态收口检查。
// 全部离线：假 ctx.llm / 假 textRunner / 临时 stateDir；不弹窗、不启动服务、不发真实请求。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPetChatService } from '../plugins/dsh-genzai-sim-agi/lib/pet-chat.js';
import { createPetVisionService } from '../plugins/dsh-genzai-sim-agi/lib/pet-vision.js';
import { createPersonaClassifier } from '../plugins/dsh-genzai-sim-agi/lib/persona-classify.js';
import { createModelComplete } from '../plugins/dsh-genzai-sim-agi/lib/model-complete.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let checks = 0;
function ok(cond, msg) { checks += 1; assert.ok(cond, msg); }
function eq(a, b, msg) { checks += 1; assert.deepEqual(a, b, msg); }
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-text-legacy-'));
if (!tempRoot.startsWith(os.tmpdir()) || !path.basename(tempRoot).startsWith('genzai-text-legacy-')) throw new Error('临时目录越界');

try {
  // ── 1. pet-chat：有 textRunner 时任务/模型调用只走统一文字通道，不碰旧 localText ──
  const runnerCalls = [];
  let runnerReply = { text: '在的，桌宠在听。', usage: { inputTokens: 4, outputTokens: 3 }, model: 'kvmem-polystrata-qwen4' };
  const fakeRunner = {
    available: () => true,
    complete: async (args) => { runnerCalls.push(args); if (runnerReply instanceof Error) throw runnerReply; return runnerReply; },
  };
  let legacyLocalCalls = 0;
  let streamCalls = 0;
  const ctxNoStream = { get(name) { if (name === 'llm') return { stream: () => { streamCalls += 1; throw new Error('不应直连 ctx.llm.stream'); } }; return null; } };
  const chatDir = path.join(tempRoot, 'pet-chat'); fs.mkdirSync(chatDir, { recursive: true });
  const pet = createPetChatService({
    ctx: ctxNoStream, stateDir: chatDir, pluginLog: () => {}, textRunner: fakeRunner,
    localText: { complete: async () => { legacyLocalCalls += 1; throw new Error('不应调用旧 localText'); }, publicConfig: () => ({ fallbackToCloud: true }), resolveForTask: () => ({ model: 'old-ollama-model' }) },
  });
  const petOut = await pet.complete({ system: '系统提示', user: '你好呀', maxTokens: 700, temperature: 0.8 });
  eq(petOut.text, '在的，桌宠在听。', 'pet-chat 使用 textRunner 返回正文');
  eq(petOut.model, 'kvmem-polystrata-qwen4', 'pet-chat 返回统一模型来源');
  eq(runnerCalls.length, 1, 'pet-chat 只调一次 textRunner');
  eq(runnerCalls[0].task, 'petChat', 'pet-chat 任务键为 petChat');
  eq(runnerCalls[0].system, '系统提示', 'pet-chat system 透传');
  eq(runnerCalls[0].user, '你好呀', 'pet-chat user 透传');
  eq(runnerCalls[0].maxTokens, 700, 'pet-chat maxTokens 透传');
  eq(streamCalls, 0, 'pet-chat 不绕过统一通道直连 ctx.llm.stream');
  eq(legacyLocalCalls, 0, 'pet-chat 不调用旧 localText/Ollama');
  runnerReply = new Error('分配模型不可用');
  runnerReply.code = 'CAPABILITY_UNAVAILABLE';
  await assert.rejects(() => pet.complete({ system: 's', user: 'u' }), (e) => e.code === 'CAPABILITY_UNAVAILABLE' && e.message === '分配模型不可用');
  eq(legacyLocalCalls, 0, 'pet-chat 失败也不回退旧 localText');
  eq(streamCalls, 0, 'pet-chat 失败不直连流');

  // ── 2. persona-classify：生产路径经 modelComplete → textRunner，不再走自己的旧直连代码 ──
  runnerReply = { text: '{"core":"核心","tone":"语气","daily":"","scenes":{"qq-group":"","qq-private":"","bili":"","pet":""}}', usage: null, model: 'kvmem-polystrata-qwen4' };
  runnerCalls.length = 0;
  const mc = createModelComplete({ ctx: ctxNoStream, textRunner: fakeRunner });
  const classifier = createPersonaClassifier({ complete: (args) => mc.complete({ ...args, task: 'personaSplit' }), available: () => mc.available() });
  const draft = await classifier.classify('一张很长的人格卡');
  eq(draft.core, '核心', '人格拆分经统一文字通道返回结构化结果');
  eq(draft.tone, '语气', '人格拆分 tone 保留');
  eq(runnerCalls.length, 1, '人格拆分只调一次文字通道');
  eq(runnerCalls[0].task, 'personaSplit', '人格拆分带 personaSplit 任务键');

  // ── 3. pet-vision：读 petChat 分配；付费/不可用直接拦截；免费本地走图片 block；纯文字模型降级 OCR ──
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  function fakeDesktop() {
    const audit = [];
    return {
      audit,
      currentShot: () => ({ png, maskedCount: 2, ocrText: '屏幕上的文字 普通内容' }),
      visionAllowed: () => ({ ok: true }),
      noteVisionStart: () => {},
      recordVision: (entry) => { audit.push(entry); return { ok: true }; },
    };
  }
  function makeVision(textRunner, streamImpl) {
    const desktop = fakeDesktop();
    const captured = [];
    const service = createPetVisionService({
      ctx: { get: (name) => name === 'llm' ? { stream: (opts) => { captured.push(opts); return streamImpl ? streamImpl(opts) : (async function* () { yield { type: 'text-delta', text: '看到屏幕像是一个编辑器。' }; yield { type: 'finish', reason: { kind: 'stop' } }; })(); } } : null },
      petDesktop: desktop, textRunner, characterName: () => '小鲸鱼', pluginLog: () => {},
      resolveModel: () => { throw new Error('有 textRunner 时不应再读旧 DSH 默认选择'); },
    });
    return { service, desktop, captured };
  }
  const blockedDesktop = fakeDesktop();
  let blockedStream = 0;
  const blockedVision = createPetVisionService({
    ctx: { get: () => ({ stream: () => { blockedStream += 1; throw new Error('不应发流'); } }) }, petDesktop: blockedDesktop, characterName: () => '小鲸鱼',
    textRunner: { resolveDirectTarget: async ({ task, requireImage }) => { eq(task, 'petChat', '看图读取 petChat 分配槽位'); return { ok: false, code: 'CAPABILITY_PAID_NOT_ALLOWED', error: '付费云不能直连', hint: '切回本地' }; } },
  });
  const blocked = await blockedVision.run({});
  eq(blocked.ok, false, '付费云分配时看图拒绝');
  eq(blocked.code, 'CAPABILITY_PAID_NOT_ALLOWED', '看图付费错误码');
  eq(blockedStream, 0, '付费云看图零模型流');
  eq(blockedDesktop.audit.at(-1).sent, false, '被拦截的看图审计 sent=false');

  const localRun = makeVision({ resolveDirectTarget: async () => ({ ok: true, provider: 'qwen4-kvmem', model: 'kvmem-polystrata-qwen4' }), complete: async () => ({ ok: true, text: 'x', usage: null }) });
  const localOut = await localRun.service.run({});
  eq(localOut.ok, true, '本地 Qwen4 图片看图成功');
  eq(localOut.mode, 'image', '支持图片时先试图片模式');
  eq(localOut.sent, true, '图片确实发送给本地模型');
  eq(localOut.degraded, false, '图片模式未降级');
  eq(localRun.captured.length, 1, '图片模式一次流调用');
  eq(localRun.captured[0].provider, 'qwen4-kvmem', '看图使用 petChat 分配的 provider');
  eq(localRun.captured[0].model, 'kvmem-polystrata-qwen4', '看图使用分配的 model');
  ok(localRun.captured[0].messages[0].content.some((part) => part.type === 'image'), '图片以 image block 发出（仅已打码图）');
  eq(localRun.desktop.audit.at(-1).sent, true, '成功看图审计 sent=true');

  const ocrDesktop = fakeDesktop();
  let ocrStreamCalls = 0;
  let runnerCompletion = null;
  const ocrVision = createPetVisionService({
    ctx: { get: () => ({ stream: () => { ocrStreamCalls += 1; throw new Error('纯文字降级不应直连流'); } }) },
    petDesktop: ocrDesktop, characterName: () => '小鲸鱼',
    textRunner: {
      resolveDirectTarget: async ({ requireImage }) => requireImage
        ? { ok: false, code: 'PET_VISION_MODEL_NO_IMAGE', error: '不接受图片' }
        : { ok: true, provider: 'qwen4-kvmem', model: 'local-text-only' },
      complete: async (args) => { runnerCompletion = args; return { text: '这次只看了文字：像是一个编辑器。', usage: null }; },
    },
  });
  const ocrOut = await ocrVision.run({});
  eq(ocrOut.ok, true, '纯文字模型不假装看图，降级 OCR 成功');
  eq(ocrOut.mode, 'ocr-text', '模型不支持图片 → OCR 模式');
  eq(ocrOut.degraded, true, 'OCR 结果标 degraded');
  eq(ocrOut.sent, false, 'OCR 降级结果 sent=false');
  ok(String(ocrOut.notice).includes('只看了文字'), 'OCR 降级明确告知只看了文字');
  eq(ocrStreamCalls, 0, 'OCR 降级不直连流');
  ok(runnerCompletion && runnerCompletion.task === 'petChat', 'OCR 文字摘要走同一条 petChat 文字通道');
  ok(runnerCompletion.user.includes('屏幕上的文字'), 'OCR 摘要传给本地文字模型');
  eq(ocrDesktop.audit.at(-1).sent, false, 'OCR 降级审计 sent=false');

  // ── 4. 静态接线：生产走 textRunner/本地 Qwen4，旧 localText 只读兼容；不真实启动未知命令 ──
  const indexSrc = fs.readFileSync(path.join(ROOT, 'plugins/dsh-genzai-sim-agi/lib/index.js'), 'utf8');
  ok(/createModelComplete\(\{[^}]*textRunner\s*\}\)/.test(indexSrc), 'index.js：modelComplete 生产只注入 textRunner');
  ok(/createPetChatService\(\{[^}]*textRunner\s*\}\)/.test(indexSrc) && !/createPetChatService\(\{[^}]*localText/.test(indexSrc), 'index.js：petChat 生产不再注入旧 localText');
  ok(/createPetVisionService\(\{[\s\S]*?textRunner,[\s\S]*?\}\)/.test(indexSrc), 'index.js：petVision 注入 textRunner');
  ok(indexSrc.includes("import { createDshTextRunner } from './capabilities/text-runner.js'"), 'index.js：接入统一文字 runner');
  ok(indexSrc.includes('createDshTextHooks') && (indexSrc.includes('adapterHooks: textHooks') || /adapterHooks:\s*\{\s*\.\.\.textHooks,\s*\.\.\.audioHooks[^}]*\}/.test(indexSrc)), 'index.js：为 local.dsh.qwen4 注入真实 DSH ctx hooks');
  ok(indexSrc.includes('createDshTextSource') && indexSrc.includes('validateAssignmentsAgainstCatalog'), 'index.js：文字目录真源 + 分配目录校验接线');
  ok(indexSrc.includes('createQwen4Launcher') && indexSrc.includes('qwen4Launcher.ensureReady'), 'index.js：可选 Qwen4 launcher 只在受控调用前检查');
  ok(!indexSrc.includes('KNOWN_MANUAL_LAUNCHER') && !indexSrc.includes('start-qwen4-kvmem.bat') && indexSrc.includes('[QWEN4_ADAPTER_ID]: createDshTextHooks'), 'index.js：不再引用旧手动 .bat；Qwen4 只经项目受控启动器（直接 spawn 后端）');
  const delegateSrc = indexSrc.slice(indexSrc.indexOf('localText.setDelegate(async'), indexSrc.indexOf('const textCenter = createTextCenter'));
  ok(delegateSrc.includes('runTextInternal') && delegateSrc.includes("origin: 'external'") && delegateSrc.includes('QWEN4_PROVIDER') && delegateSrc.includes('QWEN4_MODEL'), 'index.js：旧 home_local_text 委托 Qwen4（external 来源，仅免费）');
  ok(indexSrc.includes('localText: textCompletionCompat'), 'index.js：记忆整理旧形状走 modelComplete 兼容层');
  ok(/else if \(task\)|textCompletionCompat/.test(indexSrc) && indexSrc.includes("task: task || 'memoryConsolidation'"), 'index.js：记忆整理任务键为 memoryConsolidation');
  ok(indexSrc.includes("if (context?.internalTask === true) { selfWorkActive = false; intentActive = false; }"), 'index.js：内部文字任务不受自选/意图标记误伤，但睡眠总闸仍保留');
  ok(/beforeRun:\s*async[\s\S]*?if \(!args \|\| args\.capability !== 'text'\) return null;[\s\S]*?const asksQwen4 = args\.adapter === QWEN4_ADAPTER_ID \|\| \(!args\.adapter && args\.model === QWEN4_MODEL\);[\s\S]*?qwen4Launcher\.ensureReady\(\{ trigger: 'auto' \}\)/.test(indexSrc), 'index.js：beforeRun 只对 Qwen4 文字调用生效，默认按需自动 ensureReady');
  ok(!indexSrc.includes('localText.startService(') && !indexSrc.includes('localText.ensureService('), 'index.js：不再启动旧 Ollama 服务');
  const oldServiceSrc = fs.readFileSync(path.join(ROOT, 'plugins/dsh-genzai-sim-agi/lib/local-text-service.js'), 'utf8');
  ok(!oldServiceSrc.includes('child_process') && !/spawn\s*\(/.test(oldServiceSrc), '旧 local-text-service 不再 spawn 任何进程');
  ok(oldServiceSrc.includes('setDelegate') && oldServiceSrc.includes('LOCAL_TEXT_MIGRATED'), '旧服务仅委托+可解释退役错误');
  const routeSrc = fs.readFileSync(path.join(ROOT, 'plugins/dsh-genzai-sim-agi/lib/routes/local-text.js'), 'utf8');
  ok(routeSrc.includes('isOwnerRequest') && routeSrc.includes('CONSOLE_ONLY'), '文字页写操作校验主人');
  ok(routeSrc.includes('LOCAL_TEXT_LEGACY_RETIRED') && !routeSrc.includes('setup-dsh-routes.mjs'), '文字页旧 sync/settings/start-service 退役且不再执行同步脚本');
  const mainLoopSrc = fs.readFileSync(path.join(ROOT, 'plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor/main-loop.js'), 'utf8');
  ok(mainLoopSrc.includes('localText.complete') && mainLoopSrc.includes('memoryConsolidation'), '记忆整理旧调用形状保留（由宿主兼容层承接）');
  const registrySrc = fs.readFileSync(path.join(ROOT, 'plugins/dsh-genzai-sim-agi/src-ui/16z-capability-text.js'), 'utf8');
  ok(registrySrc.includes('"text/refresh"') && registrySrc.includes('"text/assign"') && registrySrc.includes('"text/launcher-run"'), '文字页动作注册表提供 DSH 刷新/分配/启动器动作');
  ok(registrySrc.includes('capabilityTextPost') && registrySrc.includes('data-text-launcher-auto') && registrySrc.includes('data-text-launcher-stop') && registrySrc.includes('data-text-launcher-restart') && !registrySrc.includes('window.confirm'), '文字页提供 Qwen4 启动/停止/重启与自动启动开关，不调用原生 confirm');
  ok(!registrySrc.includes('data-text-legacy-config') && !registrySrc.includes('text-legacy-ollama') && !registrySrc.includes('qwen2.5:7b-instruct'), 'P76-S8：旧 Ollama 配置不再在文字页呈现（旧数据/旧配置只在后端只读兼容）');

  console.log(`✅ test-text-dsh-legacy 通过（${checks} 项断言）`);
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
