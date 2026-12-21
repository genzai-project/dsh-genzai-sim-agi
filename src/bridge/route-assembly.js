/**
 * @file src/bridge/route-assembly.js
 * @role 控制台路由表装配：route group → createBridgeRouteTable
 * @exports createBridgeRouteMap
 */
import { createBridgeRouteTable } from './route-table.js';

export function createBridgeRouteMap(deps) {
  const { biliRoutes, biliAuthorizeRoutes, adminRoutes, roleRoutes, presetRoutes, planAlarmRoutes, dshModelRoutes, voiceRoutes, voiceSendRoutes, ownerDeliveryRoutes, consoleHandlers, socialV2InfoRoutes, socialV2AdminRoutes, socialV2SessionRoutes, socialV2ReadRoutes, socialV2GroupRoutes, socialV2SendRoutes, socialV2StickerTools, socialV2StickerSend, socialV2ObserveRoutes, socialV2WaitRoutes, socialV2HomeToolRoutes, socialV2QqNoteRoutes, socialV2TokenRoutes, subsystemRoutes, socialV2MemoryRoutes, lifecycleRoutes, notificationRoutes, imageRoutes, sendRoutes, memoryCardRoutes, stickerAdminRoutes, tokenHandler, wechatToolRoutes, wechatOverviewRoutes, wechatNoteRoutes, wechatControlRoutes, lifeRoutes, chatPolicyRoutes } = deps;
  if (!ownerDeliveryRoutes) throw new Error('createBridgeRouteMap: 缺少 ownerDeliveryRoutes');
  const __lifeGatedRoutes = [
    // P74-S6 R17：群聊策略主人控制面（仅 x-console-token；带 x-agent-token 的调用在 handler 内 403）。
    ...(chatPolicyRoutes?.status && chatPolicyRoutes?.action
      ? [{ method: 'GET', path: '/api/chat-policies', handler: chatPolicyRoutes.status }, { method: 'POST', path: '/api/chat-policies', handler: chatPolicyRoutes.action }]
      : []),
    // P74-R8：主人控制面生命路由（仅 x-console-token；带 x-agent-token 的智能体调用在 handler 内 403 CONSOLE_ONLY）。
    ...(lifeRoutes?.status && lifeRoutes?.action
      ? [{ method: 'GET', path: '/api/life', handler: lifeRoutes.status }, { method: 'POST', path: '/api/life', handler: lifeRoutes.action }]
      : []),
      { method: 'GET', path: '/api/bili/status', handler: biliRoutes.status },
      // P59-R13：B站 写命令先问「账号归谁」；读命令不走这里。
      // 旧测试/旧装配没有这个路由组时跳过，不崩（新装配一定注入）。
      ...(biliAuthorizeRoutes?.authorize
        ? [{ method: 'POST', path: '/api/socialV2/bili-authorize', handler: biliAuthorizeRoutes.authorize }]
        : []),
      { method: 'GET', path: '/api/bili/prompt-preview', handler: biliRoutes.promptPreview },
      { method: 'POST', path: '/api/bili/memory/refresh', handler: biliRoutes.memoryRefresh },
      { method: 'POST', path: '/api/bili/share-now', handler: biliRoutes.shareNow },
      { method: 'POST', path: '/api/bili/dynamics/poll', handler: biliRoutes.dynamicsPoll },
      { method: 'GET', path: '/api/presets', handler: adminRoutes.presets },
      { method: 'GET', path: '/api/sessions', handler: adminRoutes.sessions },
      { method: 'GET', path: '/api/pending', handler: adminRoutes.pending },
      { method: 'GET', path: '/api/whitelist', handler: adminRoutes.whitelistGet },
      { method: 'POST', path: '/api/whitelist', handler: adminRoutes.whitelistPost },
      { method: 'GET', path: '/api/security', handler: adminRoutes.securityGet },
      { method: 'POST', path: '/api/security', handler: adminRoutes.securityPost },
      { method: 'POST', path: '/api/role', handler: roleRoutes.role },
      { method: 'POST', path: '/api/role-mode', handler: roleRoutes.roleMode },
      { method: 'GET', path: '/api/roles', handler: roleRoutes.roles },
      { method: 'GET', path: '/api/roles/content', handler: roleRoutes.rolesContent },
      { method: 'POST', path: '/api/roles/limit', handler: roleRoutes.rolesLimit },
      { method: 'POST', path: '/api/roles/create', handler: roleRoutes.rolesCreate },
      { method: 'POST', path: '/api/roles/update', handler: roleRoutes.rolesUpdate },
      { method: 'POST', path: '/api/roles/rename', handler: roleRoutes.rolesRename },
      { method: 'POST', path: '/api/roles/delete', handler: roleRoutes.rolesDelete },
      { method: 'GET', path: '/api/preset/sim-prompt', handler: presetRoutes.getPrompt },
      { method: 'POST', path: '/api/preset/sim-prompt', handler: presetRoutes.savePrompt },
      { method: 'GET', path: '/api/preset/sim-prompt/backups', handler: presetRoutes.backups },
      { method: 'POST', path: '/api/preset/sim-prompt/restore', handler: presetRoutes.restore },
      { method: 'POST', path: '/api/plan-alarms/wake', handler: planAlarmRoutes.wake },
      { method: 'GET', path: '/api/dsh/model', handler: dshModelRoutes.get },
      { method: 'POST', path: '/api/dsh/model', handler: dshModelRoutes.save },
      { method: 'POST', path: '/api/dsh/effort', handler: dshModelRoutes.effort },
      { method: 'POST', path: '/api/dsh/follow-default', handler: dshModelRoutes.followDefault },
      { method: 'POST', path: '/api/voice/tts-check', handler: voiceRoutes.ttsCheck },
      // rules/packs 旧代码对任意方法都进 handler（405/404 由 handler 自己给），用 '*' 保留语义。
      { method: '*', path: '/api/voice/rules', handler: voiceRoutes.rules },
      { method: '*', pattern: /^\/api\/voice\/packs(?:\/.*)?$/, handler: voiceRoutes.packs },
      // 云端（火山引擎）配置/测试/启用/用量：凭据在独立文件，不走语音包。
      { method: '*', pattern: /^\/api\/voice\/cloud(?:\/.*)?$/, handler: voiceRoutes.cloud },
      { method: 'POST', path: '/api/voice/send', handler: voiceSendRoutes.operatorSend },
      { method: 'POST', path: '/api/send/voice', handler: voiceSendRoutes.operatorSend },
      { method: 'POST', path: '/api/socialV2/send-voice', handler: voiceSendRoutes.agentSend },
      { method: 'GET', path: '/api/socialV2/voices', handler: voiceSendRoutes.voices },
      { method: 'GET', path: '/api/voice/list', handler: voiceSendRoutes.voices },
      { method: 'POST', path: '/api/console/token', handler: consoleHandlers.token },
      { method: 'POST', path: '/api/test-send', handler: consoleHandlers.testSend },
      { method: 'POST', path: '/api/console/notify-ai', handler: consoleHandlers.notifyAi },
      { method: 'GET', path: '/api/socialV2/config', handler: socialV2InfoRoutes.config },
      { method: 'POST', path: '/api/socialV2/config', handler: socialV2InfoRoutes.config },
      { method: 'GET', path: '/api/socialV2/activity', handler: socialV2InfoRoutes.activity },
      { method: 'POST', path: '/api/socialV2/activity', handler: socialV2InfoRoutes.activity },
      { method: 'GET', path: '/api/socialV2/state', handler: socialV2InfoRoutes.state },
      { method: 'GET', path: '/api/socialV2/states', handler: socialV2InfoRoutes.states },
      { method: 'POST', path: '/api/socialV2/wake', handler: socialV2AdminRoutes.wake },
      { method: 'GET', path: '/api/socialV2/group-policy', handler: socialV2AdminRoutes.groupPolicy },
      { method: 'POST', path: '/api/socialV2/group-policy', handler: socialV2AdminRoutes.groupPolicy },
      { method: 'POST', path: '/api/socialV2/limit-mute', handler: socialV2AdminRoutes.limitMute },
      { method: 'POST', path: '/api/socialV2/history-catchup', handler: socialV2AdminRoutes.historyCatchup },
      { method: 'GET', path: '/api/socialV2/initial-prompt', handler: socialV2AdminRoutes.initialPrompt },
      { method: 'POST', path: '/api/socialV2/initial-prompt', handler: socialV2AdminRoutes.initialPrompt },
      { method: 'POST', path: '/api/socialV2/reset', handler: socialV2SessionRoutes.reset },
      { method: 'POST', path: '/api/socialV2/wake-config', handler: socialV2SessionRoutes.wakeConfig },
      { method: 'GET', path: '/api/socialV2/prompt', handler: socialV2ReadRoutes.prompt },
      { method: 'GET', path: '/api/socialV2/snapshot', handler: socialV2ReadRoutes.snapshot },
      { method: 'GET', path: '/api/socialV2/unread', handler: socialV2ReadRoutes.unread },
      { method: 'GET', path: '/api/socialV2/recent', handler: socialV2ReadRoutes.recent },
      { method: 'POST', path: '/api/socialV2/mark-read', handler: socialV2ReadRoutes.markRead },
      { method: 'POST', path: '/api/socialV2/close', handler: socialV2ReadRoutes.close },
      // P13-R2：群列表 / 成员 / 历史（只读；必须带会话令牌）
      { method: 'POST', path: '/api/socialV2/group-list', handler: socialV2GroupRoutes.groupList },
      { method: 'POST', path: '/api/socialV2/group-members', handler: socialV2GroupRoutes.groupMembers },
      { method: 'POST', path: '/api/socialV2/group-history', handler: socialV2GroupRoutes.groupHistory },
      { method: 'POST', path: '/api/socialV2/send-burst', handler: socialV2SendRoutes.sendBurst },
      // P41：QQ 交付（AI 通道走 agent token；控制台通道只认 x-console-token）。
      { method: 'POST', path: '/api/socialV2/deliver', handler: ownerDeliveryRoutes.agentDeliver },
      { method: '*', path: '/api/socialV2/deliveries', handler: ownerDeliveryRoutes.consoleDeliveries },
      // P73-S4：微信会话令牌鉴权工具网关（只在 console-server 的回环预放行分支里可达；不认控制台令牌）。
      ...(wechatToolRoutes?.tool ? [{ method: 'POST', path: '/api/wechat/tool', handler: wechatToolRoutes.tool }] : []),
      // P73-S5：桥接微信状态概览（控制台令牌鉴权；脱敏）与 home_wechat_note 的会话小抄端点（回环+令牌自查）。
      ...(wechatOverviewRoutes?.overview ? [{ method: 'GET', path: '/api/wechat/overview', handler: wechatOverviewRoutes.overview }] : []),
      // P73-S7：微信控制台受控端点（控制台令牌；智能体令牌会被 console-server 默认拒绝）。
      // 小助手启停/重启 → supervisor；朋友圈 → S6 同一 svc.moments（门控/上限/未知锁/审计同源）。
      ...(wechatControlRoutes?.helper ? [{ method: 'POST', path: '/api/wechat/helper', handler: wechatControlRoutes.helper }] : []),
      ...(wechatControlRoutes?.momentsList ? [{ method: 'GET', path: '/api/wechat/moments', handler: wechatControlRoutes.momentsList }] : []),
      ...(wechatControlRoutes?.momentsRefresh ? [{ method: 'POST', path: '/api/wechat/moments/refresh', handler: wechatControlRoutes.momentsRefresh }] : []),
      ...(wechatControlRoutes?.momentsLike ? [{ method: 'POST', path: '/api/wechat/moments/like', handler: wechatControlRoutes.momentsLike }] : []),
      ...(wechatControlRoutes?.momentsComment ? [{ method: 'POST', path: '/api/wechat/moments/comment', handler: wechatControlRoutes.momentsComment }] : []),
      ...(wechatControlRoutes?.momentsPublish ? [{ method: 'POST', path: '/api/wechat/moments/publish', handler: wechatControlRoutes.momentsPublish }] : []),
      ...(wechatNoteRoutes?.note ? [{ method: '*', path: '/api/wechat/note', handler: wechatNoteRoutes.note }] : []),
      { method: 'POST', path: '/api/socialV2/send-message', handler: socialV2SendRoutes.sendMessage },
      { method: 'POST', path: '/api/socialV2/send-poke', handler: socialV2SendRoutes.sendPoke },
      { method: 'GET', path: '/api/socialV2/sticker-image', handler: socialV2StickerTools.image },
      { method: 'GET', path: '/api/socialV2/self-image', handler: socialV2StickerTools.selfImage },
      { method: 'POST', path: '/api/socialV2/sticker-note', handler: socialV2StickerTools.note },
      { method: 'POST', path: '/api/socialV2/sticker-remark', handler: socialV2StickerTools.remark },
      { method: 'GET', path: '/api/socialV2/sticker-list', handler: socialV2StickerTools.list },
      { method: 'POST', path: '/api/socialV2/sticker-list', handler: socialV2StickerTools.list },
      { method: 'POST', path: '/api/socialV2/send-sticker', handler: socialV2StickerSend.sendSticker },
      { method: 'POST', path: '/api/socialV2/collect-sticker', handler: socialV2StickerSend.collectSticker },
      { method: 'POST', path: '/api/socialV2/check-send', handler: socialV2ObserveRoutes.checkSend },
      { method: 'GET', path: '/api/socialV2/tool-log', handler: socialV2ObserveRoutes.toolLog },
      { method: 'POST', path: '/api/socialV2/tool-log/clear', handler: socialV2ObserveRoutes.toolLogClear },
      { method: 'GET', path: '/api/socialV2/feedback', handler: socialV2ObserveRoutes.feedbackList },
      { method: 'POST', path: '/api/socialV2/feedback-clear', handler: socialV2ObserveRoutes.feedbackClear },
      { method: 'POST', path: '/api/socialV2/feedback', handler: socialV2ObserveRoutes.feedbackCreate },
      { method: 'GET', path: '/api/socialV2/my-recent', handler: socialV2ObserveRoutes.myRecent },
      { method: 'POST', path: '/api/socialV2/record-sent', handler: socialV2ObserveRoutes.recordSent },
      { method: 'GET', path: '/api/socialV2/message-detail', handler: socialV2ObserveRoutes.messageDetail },
      { method: 'GET', path: '/api/socialV2/forward-message', handler: socialV2ObserveRoutes.forwardMessage },
      { method: 'POST', path: '/api/socialV2/forward-media', handler: socialV2ObserveRoutes.forwardMedia },
      { method: 'GET', path: '/api/socialV2/active-members', handler: socialV2ObserveRoutes.activeMembers },
      { method: 'POST', path: '/api/socialV2/wait', handler: socialV2WaitRoutes.wait },
      // 角色之家四个 home_* 工具：旧内联块对任意方法都进 handler，用 '*' 保留语义。
      { method: '*', path: '/api/socialV2/character-card', handler: socialV2HomeToolRoutes.characterCard },
      { method: '*', path: '/api/socialV2/inner-state', handler: socialV2HomeToolRoutes.innerState },
      { method: '*', path: '/api/socialV2/skills', handler: socialV2HomeToolRoutes.skills },
      { method: '*', path: '/api/socialV2/memory-deep', handler: socialV2HomeToolRoutes.memoryDeep },
      { method: '*', path: '/api/socialV2/memory-access', handler: socialV2HomeToolRoutes.memoryAccess },
      // P74-R4：主人控制面（电脑 x-console-token / 手机配对设备信封）审批接口；不接受会话令牌（console-server 亦拒绝）。
      { method: '*', path: '/api/memory-access', handler: socialV2HomeToolRoutes.memoryAccessOwner },
      // P55-R5：每个群/私聊一份会话技巧文件（QQ 只能读自己 key；主循环可跨 key）。
      { method: 'GET', path: '/api/socialV2/qq-note', handler: socialV2QqNoteRoutes.qqNote },
      { method: 'POST', path: '/api/socialV2/qq-note', handler: socialV2QqNoteRoutes.qqNote },
  { method: '*', path: '/api/socialV2/work-fs', handler: socialV2HomeToolRoutes.workFs },
  { method: '*', path: '/api/socialV2/mailbox', handler: socialV2HomeToolRoutes.mailbox },
  // P46-R3：控制台发言只回执；正文由宿主在 tool/result 成功后落盘。
  { method: 'POST', path: '/api/socialV2/console-say', handler: socialV2HomeToolRoutes.consoleSay },
  { method: '*', path: '/api/socialV2/prompt', handler: socialV2HomeToolRoutes.prompt },
  // P6：插件把本轮类型 5 运行时快照写进桥接内存（console token；不落盘）。
  { method: 'POST', path: '/api/socialV2/prompt-runtime', handler: socialV2HomeToolRoutes.promptRuntime },
      { method: '*', path: '/api/socialV2/language-mode', handler: socialV2HomeToolRoutes.languageMode },
      { method: 'GET', path: '/api/socialV2/token-usage', handler: socialV2TokenRoutes.usage },
      { method: '*', path: '/api/socialV2/subsystem', handler: subsystemRoutes.subsystem },
      { method: '*', path: '/api/socialV2/command', handler: subsystemRoutes.command },
      // 宿主 supervisor → 桥接的内部派单（控制台令牌；不暴露给模型）。
      { method: 'POST', path: '/api/subsystems/dispatch', handler: subsystemRoutes.dispatch },
      { method: 'POST', path: '/api/socialV2/memory-append', handler: socialV2MemoryRoutes.append },
      { method: 'POST', path: '/api/socialV2/memory-update', handler: socialV2MemoryRoutes.update },
      { method: 'GET', path: '/api/socialV2/memory', handler: socialV2MemoryRoutes.query },
      { method: 'POST', path: '/api/socialV2/memory-remove', handler: socialV2MemoryRoutes.remove },
      { method: 'POST', path: '/api/socialV2/memory-clear', handler: socialV2MemoryRoutes.clear },
      // 第三十二刀：旧控制台/生命周期端点
      { method: 'POST', path: '/api/mode', handler: lifecycleRoutes.mode },
      { method: 'POST', path: '/api/authorize/read', handler: notificationRoutes.authorizeRead },
      { method: 'GET', path: '/api/images/message', handler: imageRoutes.message },
      { method: 'POST', path: '/api/notice/timeout', handler: notificationRoutes.noticeTimeout },
      { method: 'POST', path: '/api/notify/owner', handler: notificationRoutes.notifyOwner },
      { method: 'POST', path: '/api/send/group', handler: sendRoutes.send },
      { method: 'POST', path: '/api/send/private', handler: sendRoutes.send },
      { method: 'POST', path: '/api/send/reply', handler: sendRoutes.send },
      { method: 'POST', path: '/api/session/reset', handler: lifecycleRoutes.sessionReset },
      { method: 'POST', path: '/api/workspace/reset', handler: lifecycleRoutes.workspaceReset },
      { method: 'POST', path: '/api/restart', handler: lifecycleRoutes.restart },
      { method: 'POST', path: '/api/memory-card/notify', handler: memoryCardRoutes.notify },
      { method: 'GET', path: '/api/stickers', handler: stickerAdminRoutes.list },
      { method: 'POST', path: '/api/stickers/sync', handler: stickerAdminRoutes.sync },
      { method: 'POST', path: '/api/stickers/note', handler: stickerAdminRoutes.note },
      { method: 'POST', path: '/api/stickers/remark', handler: stickerAdminRoutes.remark },
      // 动态路由放最后：exact 条目先命中。
      // Token 账本：summary 精确 + 其余 /api/tokens/* 通配；任意方法由 handler 判 404。
      // 不用 `/^\/api\/tokens(?:\/.*)?$/`：旧代码不认 `/api/tokens`（无斜杠），会落到通用 404。
      { method: '*', path: '/api/tokens/summary', handler: tokenHandler },
      { method: '*', pattern: /^\/api\/tokens\//, handler: tokenHandler },
  ];
const __OUTBOUND_RE = /^\/api\/(?:send\/(?:group|private|reply|voice)|socialV2\/send-(?:message|burst|poke|sticker|voice)|voice\/send|subsystems\/dispatch|bili\/(?:share-now|dynamics\/poll)|test-send|plan-alarms\/wake)$/;
  const __gated = typeof deps.lifeGate === 'function'
    ? (handler) => async (req, res, url, sendJson) => {
      let denial = null;
      try { denial = await deps.lifeGate(req, url); } catch {}
      if (denial) { sendJson(denial, denial.status || 403); return; }
      return handler(req, res, url, sendJson);
    }
    : (handler) => handler;
  // P74-R9：睡眠旁路关闭——所有 QQ/微信/语音/sticker 发送、子系统派单、B站分享/动态轮询、测试发送、计划唤醒在共同路由层先过 life gate（403 LIFE_SLEEPING，不落副作用）。
  return createBridgeRouteTable(__lifeGatedRoutes.map((r) => (r.method === 'POST' && __OUTBOUND_RE.test(r.path) ? { ...r, handler: __gated(r.handler) } : r)));
}
