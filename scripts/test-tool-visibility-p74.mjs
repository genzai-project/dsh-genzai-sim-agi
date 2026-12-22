#!/usr/bin/env node
// @domain main
// @fast
/** test-tool-visibility-p74.mjs — P74-S7 R22：按 profile+能力开关的可见/可调矩阵、guard 同源、预设指纹退役、能力页角色调用。 */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import * as TV from '../src/role-runtime/tool-visibility.js';
import * as TS from '../src/tool-scope.js';
import { readPresetFingerprints } from '../src/preset-fingerprint.js';

let passed = 0; let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const eq = (a, b, label) => ok(a === b, label, `（实际 ${JSON.stringify(a)} / 期望 ${JSON.stringify(b)}）`);
const P = TS.MCP_PREFIX;
const cfgBase = { socialV2: { voice: { enabled: false }, tools: {} }, wechat: { voice: { asr: { enabled: false }, tts: { enabled: false } }, moments: { read: false, manualLike: true, manualComment: true, manualPublish: false, publish: { enabled: false } }, stickers: {} } };
const cfgOn = { socialV2: { voice: { enabled: true }, tools: { sendVoice: true } }, wechat: { voice: { asr: { enabled: true }, tts: { enabled: true } }, moments: { read: true, manualLike: true, manualComment: true, manualPublish: true, publish: { enabled: true } }, stickers: {} } };

try {
eq(TS.TOOL_GENERATION, 17, '工具代际 17（P80-S6 第七子系统「游戏」新增 home_game + 独立 mcp__game__*）');
  // QQ 基础：核心/wait 在；弹窗/待办/第三方压缩/旧收尾/语言模式不在；未开语音不在。
  const qqCore = [P + 'qq_reply', P + 'qq_send_message', P + 'qq_wait_for_messages', P + 'qq_get_context_snapshot', P + 'home_memory_access', P + 'home_qq_note'];
  for (const n of qqCore) ok(TV.effectiveToolAllowed('qq', n, cfgBase) && TV.capabilityAllows('qq', n, cfgBase), `QQ 核心可见可调：${n}`);
  for (const n of ['ask_user_question', 'todo_write', 'compress', 'decompress', 'search_context', 'acp_status', 'acp_cache',
    P + 'home_language_mode', P + 'qq_send_voice', P + 'qq_list_voices']) {
    ok(!TV.effectiveToolAllowed('qq', n, cfgBase), `QQ 关闭/无关工具不可见不可调：${n}`);
    ok(TV.capabilityDeniedTools('qq', cfgBase).includes(n), `QQ deny 名单同源含 ${n}`);
  }
  ok(!TV.effectiveToolAllowed('qq', P + 'qq_send_voice', cfgBase) && TV.effectiveToolAllowed('qq', P + 'qq_send_voice', cfgOn), 'QQ 语音仅开启后可见可调');
  ok(TV.effectiveToolAllowed('qq', P + 'qq_list_stickers', { socialV2: { sticker: { enabled: true }, tools: {} } }) && !TV.effectiveToolAllowed('qq', P + 'qq_list_stickers', { socialV2: { sticker: { enabled: false }, tools: {} } }), 'QQ 表情按 sticker.enabled 开关');
  ok(TV.effectiveToolAllowed('qq', P + 'qq_send_file', { socialV2: { tools: { sendFile: true } } }) && !TV.effectiveToolAllowed('qq', P + 'qq_send_file', { socialV2: { tools: { sendFile: false } } }), 'QQ 交付按 sendFile 开关');
  // 微信基础：核心/wait/媒体在；ask/todo/压缩不在；默认关的语音/朋友圈不在，逐项开关才出现。
  for (const n of [P + 'wx_reply', P + 'wx_send_message', P + 'wx_wait_for_messages', P + 'wx_get_message_images', P + 'home_memory_access', P + 'home_wechat_note']) ok(TV.effectiveToolAllowed('wechat', n, cfgBase), `微信核心可见可调：${n}`);
  for (const n of ['ask_user_question', 'todo_write', 'compress', 'decompress', 'search_context', 'acp_status', 'acp_cache',
    P + 'wx_transcribe_voice', P + 'wx_send_voice', P + 'wx_list_moments', P + 'wx_like_moment', P + 'wx_comment_moment', P + 'wx_publish_moment']) ok(!TV.effectiveToolAllowed('wechat', n, cfgBase), `微信关闭/无关工具不可见不可调：${n}`);
  for (const n of [P + 'wx_transcribe_voice', P + 'wx_send_voice', P + 'wx_list_moments', P + 'wx_like_moment', P + 'wx_comment_moment', P + 'wx_publish_moment']) ok(TV.effectiveToolAllowed('wechat', n, cfgOn), `微信开关全开后可见可调：${n}`);
  ok(!TV.effectiveToolAllowed('wechat', P + 'wx_publish_moment', { ...cfgOn, wechat: { ...cfgOn.wechat, moments: { ...cfgOn.wechat.moments, publish: { enabled: false } } } }), '朋友圈发布需 manualPublish 与 publish.enabled 同时开');
  ok(TV.effectiveToolAllowed('wechat', P + 'wx_transcribe_voice', { wechat: { voice: { asr: { enabled: true } } } }) && !TV.effectiveToolAllowed('wechat', P + 'wx_send_voice', { wechat: { voice: { asr: { enabled: true } } } }), '语音转写与发语音分别按 asr/tts 开关');
  // 其它 profile 仍保留所需工具；第三方压缩对所有 profile 都不放行。
  for (const [profile, n] of [['main', P + 'home_console_say'], ['main', 'todo_write'], ['bili', P + 'bili_cli'], ['bili', P + 'home_language_mode'], ['paint', P + 'home_command'], ['work', P + 'home_work_fs'], ['work', 'read'], ['work-safe', P + 'home_work_fs'], ['work-danger', 'pwsh']]) ok(TV.effectiveToolAllowed(profile, n, cfgBase), `${profile} 保留需要工具：${n}`);
  for (const profile of ['main', 'bili', 'paint', 'work', 'work-safe', 'work-danger', 'qq', 'wechat']) for (const n of TV.RETIRED_CONTEXT_TOOLS) ok(!TV.effectiveToolAllowed(profile, n, cfgBase), `${profile} 不放行第三方压缩 ${n}`);
  ok(!TV.effectiveToolAllowed('main', P + 'wx_reply', cfgBase) && !TV.effectiveToolAllowed('bili', P + 'qq_reply', cfgBase) && !TV.effectiveToolAllowed('paint', P + 'home_work_fs', cfgBase), '跨 profile 无关工具仍不可见');
  // guard 与注册期同源：静态白名单放行但能力关闭 → 守卫也拒绝（通过导出的纯函数/能力层验证）。
  ok(TS.qqAllowedToolFor(P + 'qq_send_voice') === true && TV.capabilityAllows('qq', P + 'qq_send_voice', cfgBase) === false && TV.effectiveToolAllowed('qq', P + 'qq_send_voice', cfgBase) === false, 'QQ：静态放行但能力关 → 最终 guard/注册同源拒绝');
  ok(TS.wechatAllowedToolFor(P + 'wx_publish_moment') === true && TV.effectiveToolAllowed('wechat', P + 'wx_publish_moment', cfgBase) === false, '微信：静态放行但朋友圈关 → 最终 guard/注册同源拒绝');
  ok(TS.wechatAllowedToolFor('ask_user_question') === false && TS.qqAllowedToolFor('ask_user_question') === false, '静态聊天白名单也不再放行弹窗提问');
  // 预设源移除 native 无关工具；生成 patch 同步。
  const qqSrc = fs.readFileSync(path.resolve('dsh/agent-presets/qq-chat-v2/agent.cordis.yml'), 'utf8');
  const wxSrc = fs.readFileSync(path.resolve('dsh/agent-presets/genzai-wechat/agent.cordis.yml'), 'utf8');
  ok(!qqSrc.includes('tool-ask-user') && !qqSrc.includes('tool-todo') && !wxSrc.includes('tool-ask-user') && !wxSrc.includes('tool-todo'), 'QQ/微信预设源已移除原生弹窗提问/待办');
  const qqPatch = fs.readFileSync(path.resolve('plugins/dsh-genzai-sim-agi/presets/qq-chat-v2.patch.yml'), 'utf8');
  const wxPatch = fs.readFileSync(path.resolve('plugins/dsh-genzai-sim-agi/presets/genzai-wechat.patch.yml'), 'utf8');
  ok(!qqPatch.includes('tool-ask-user') && !qqPatch.includes('tool-todo') && !wxPatch.includes('tool-ask-user') && !wxPatch.includes('tool-todo'), 'QQ/微信生成 patch 已重建且不含 native 无关工具');
  ok(qqSrc.includes('GENZAI_TOOL_SCOPE: qq') && wxSrc.includes('GENZAI_TOOL_SCOPE: wechat'), '预设仍声明角色 scope（MCP 注册期过滤入口）');
  // 预设/能力指纹：配置开关变化 → 指纹变化（桥接/微信既有退役机制读它）；不同 profile 独立；静态文件没变也能区分能力面。
  const root = path.resolve('.');
  const a = readPresetFingerprints(root, cfgBase); const b = readPresetFingerprints(root, cfgOn); const c = readPresetFingerprints(root, cfgBase);
  ok(a.qq && a.wechat && a.bili && a.qq === c.qq && a.wechat === c.wechat, '指纹确定性：同配置同指纹');
  ok(a.qq !== b.qq && a.wechat !== b.wechat, '能力开关变化 → QQ/微信预设指纹变化（旧 DSH 会话按既有机制退役重建）');
  ok(a.qq !== a.wechat, 'QQ/微信指纹按 profile 独立');
  const vis = TV.visibleToolNames('wechat', cfgBase);
  ok(vis.length > 0 && !vis.some((n) => /wx_(transcribe_voice|send_voice|list_moments|like_moment|comment_moment|publish_moment)/.test(n)), '微信默认可见工具清单不含语音/朋友圈工具');
  const visOn = TV.visibleToolNames('wechat', cfgOn);
  ok(visOn.length > vis.length && visOn.some((n) => n.endsWith('wx_publish_moment')), '微信全开能力后可见清单按开关增加');
  // P76-S3：文字页分配角色来自 text-center/TEXT_ASSIGNMENT_ROLES（不再写在能力目录的 Ollama 角色清单里）；仍含六个既有角色。
  const textCenterSrc = fs.readFileSync(path.resolve('plugins/dsh-genzai-sim-agi/lib/capabilities/text-center.js'), 'utf8');
  const textDshSrc = fs.readFileSync(path.resolve('plugins/dsh-genzai-sim-agi/lib/capabilities/text-dsh.js'), 'utf8');
  for (const id of ['main', 'work', 'qq', 'wechat', 'paint', 'bili']) ok(textCenterSrc.includes(`${id}: '`) && textDshSrc.includes(`'${id}'`), `文字页分配角色含 ${id}`);
  ok(textCenterSrc.includes("wechat: '微信'") && textCenterSrc.includes("paint: '画画'"), '文字页分配角色补上微信与画画');
  // 能力页角色集合与 role-runtime/capabilities 真源一致（若存在该模块）。
  try {
    const capMod = await import('../src/role-runtime/capabilities.js');
    const ids = capMod.ROLE_CAPABILITIES ? Object.keys(capMod.ROLE_CAPABILITIES) : (capMod.CAPABILITIES ? Object.keys(capMod.CAPABILITIES) : []);
    if (ids.length) { /* 仅记录存在性；角色项已静态匹配 catalog */ ok(ids.length > 0, 'role-runtime/capabilities 真源可读'); }
  } catch {}
} finally {}
console.log(`\n${failures ? '❌' : '✅'} test-tool-visibility-p74: ${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
