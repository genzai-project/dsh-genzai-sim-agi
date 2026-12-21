/**
 * @file lib/routes/api.js
 * @role 设置页 API 的路由表（第一刀：只搬路径→handler 映射，handler 仍在 index.js 闭包）
 * @exports createApiRoutes
 * @depends ./table.js
 */
import { createRouteTable } from './table.js';

/**
 * @param {{API_PREFIX:string, json:Function, h:Record<string,Function>}} deps
 */
export function createApiRoutes({ API_PREFIX, json, h }) {
  const exact = (suffix, handler) => ({ path: `${API_PREFIX}/${suffix}`, handler });
  const prefix = (suffix, handler) => ({ path: `${API_PREFIX}/${suffix}`, exact: false, handler });
  return createRouteTable([
    exact('overview', async (req, res, url) => {
      json(res, 200, await h.overview({
        force: url?.searchParams?.get('refresh') === '1',
        timings: url?.searchParams?.get('timings') === '1',
      }));
    }),
    exact('bootstrap', h.bootstrap),
    exact('processes', h.processes),
    exact('subsystems', h.subsystems),
    // P58-R10：角色名册/启用（多角色）。
    exact('fleet', h.fleet),
    exact('console-chat', h.consoleChat),
    // P59-R15：群聊房间/设置/消息（手机网关 group.* 与这里共用 lib/mobile-groups.js）。
    exact('mobile-groups', h.mobileGroups),
    // P65-R12：作品分组/回收站最小卡（手机 works.* 与这里共用 lib/mobile-works.js）。
    exact('mobile-works', h.mobileWorks),
    exact('commands', h.commands),
    exact('prompt-modules', h.promptModules),
    exact('config', h.config),
    exact('characters', h.characters),
    exact('character-card', h.characterCard),
    // P59-R3：角色对外资料（昵称/签名/QQ/B站 归属）+ 头像字节（GET/HEAD/POST）。
    exact('character-profile', h.characterProfile),
    exact('character-avatar', h.characterAvatar),
    // P59-R9：多 QQ 通道运行态（只读；不含 token/明文 uin）。
    exact('qq-channels', h.qqChannels),
    exact('inner-state', h.innerState),
    // P58-R4：趋势接口的兼容别名（同一 handler；`?action=history`）。主路径仍是 inner-state。
    exact('character-home/inner', h.innerState),
    exact('skills', h.skills),
    exact('memory-v2', h.memoryV2),
    // P58-R8：记忆页三个数 / 索引体检（GET）+ 一键修（POST）/ 数字生命卡搜索 + 恢复。
    exact('memory-v2/inject-view', h.memoryInjectView),
    exact('memory-v2/index-check', h.memoryIndexCheck),
    exact('memory-v2/archive', h.memoryArchive),
    exact('memory-v2/archive/restore', h.memoryArchiveRestore),
    // P58-R9：整理草稿抽屉（GET 列表+全文；POST apply/reject，必须逐条收）。
    exact('memory-v2/consolidation', h.memoryConsolidation),
    prefix('preset', h.preset),
    exact('persona', h.persona),
    exact('persona/layers', h.personaLayers),
    exact('persona/template', h.personaTemplate),
    exact('limit-mute', h.limitMute),
    exact('persona/classify', h.personaClassify),
    exact('group-policy', h.groupPolicy),
    exact('memory', h.memory),
    exact('watch-history', (req, res, url) => h.watchHistory(req, res, url)),
    exact('fish-guard/qq', (req, res) => h.qqFishGuard(req, res)),
    exact('memory-card/full', h.memoryCardFull),
    exact('memory-card', h.memoryCard),
    exact('align', h.align),
    exact('mode', h.mode),
    exact('platforms', h.platforms),
    exact('diagnostics', h.diagnostics),
    exact('work', h.work),
    exact('about', h.about),
    exact('security', h.security),
    // P15-R3：「我的数据」清单/导出/归档/恢复 + 日志内容开关。
    exact('privacy/data', h.privacyData),
    // P16-R5：数据位置卡（状态/打开/清理可重建/自检/收尾/搬迁）。
    exact('data-home', h.dataHome),
    exact('bridge', h.bridge),
    prefix('voice', h.voice),
    prefix('pet', h.pet),
    exact('token-budget', h.tokenBudget),
    exact('token-budget-history', h.tokenBudgetHistory),
    exact('token-keys', h.tokenKeys),
    exact('updates', h.updates),
    // P77-S2：发行版自更新（开发工作区优先拒绝；无官方源时 unconfigured）。
    exact('release-update', h.releaseUpdate),
    exact('local-text', h.localText),
    // P53-R5：「视频」页状态/设置/测试/边车启停。
    exact('video', h.video),
    // P54-R8：「音乐」页状态/设置/测试（旧 /video 的 music 动作保留兼容）。
    exact('music', h.music),
    // P54-R11：TTS 缓存只读媒体（根守门在 music-media.js，只开音乐根 tts/）。
    exact('music/media', h.musicMedia),
  // P54-R5：片库列表单独读，不塞进 /video status。
  exact('video/library', h.videoLibrary),
  // P54-R7：高光封面/视频与问答关键帧只读媒体（根守门在 video-media.js）。
  exact('video/media', h.videoMedia),
    exact('tools', h.tools),
    exact('deliveries', h.deliveries),
    // P55-R6：控制台只读「本会话技巧」列表/正文（写走 QQ 会话的 home_qq_note）。
    exact('qq-notes', h.qqNotes),
    // P73-S7：微信页（读状态/小助手启停/朋友圈预览与手动动作）。同一 handler 按路径分发；
    // 真正的桥接代理与鉴权在 lib/services/wechat.js + 桥接 /api/wechat/*（控制台令牌）。
    exact('wechat/overview', h.wechat),
    exact('wechat/helper', h.wechat),
    exact('wechat/moments', h.wechat),
    exact('wechat/moments/refresh', h.wechat),
    exact('wechat/moments/like', h.wechat),
    exact('wechat/moments/comment', h.wechat),
    exact('wechat/moments/publish', h.wechat),
    exact('paint/media', h.paintMedia),
    exact('paint', h.paint),
    // P49-R6：B站 页媒体/本地视频（放在 prefix('bili/') 前面，exact 优先）。
    exact('bili/media', h.biliMedia),
    exact('bili/videos', h.biliVideos),
    exact('bili/videos/delete', h.biliVideosDelete),
    exact('bili/videos/restore', h.biliVideosRestore),
    exact('bili/cache', h.biliCache),
    exact('dsh/model', h.dshModel),
    exact('dsh/effort', h.dshEffort),
    exact('dsh/follow-default', h.dshFollowDefault),
    exact('dsh/repair', h.dshRepair),
    prefix('bili/', h.bili),
    exact('logs', (req, res, url) => h.logs(req, res, url)),
    exact('owner-audit', h.ownerAudit),
    exact('browse', h.browse),
  ]);
}
