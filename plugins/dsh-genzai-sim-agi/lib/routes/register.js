/**
 * @file lib/routes/register.js
 * @role 宿主 HTTP 路由装配：构造全部 handler、注册 API/EXT/桌宠/health
 * @exports createRouteRegistrar
 * @note handler 依赖按名字从 deps 透传；index 只负责把服务/仓储函数组成 deps。
 */
import { json, readBody, isLoopbackReq, sameOrigin } from '../http-guard.js';
import { API_PREFIX, PLUGIN_NAME, VERSION, pluginLog } from '../plugin-utils.js';
import { PRIVACY_POLICY_VERSION } from '../privacy.js';
import path from 'node:path';
// P15-R2：安全硬闸与本地限流。闸门只读内存结论（探测在 security-runtime 里定时跑）。
import { securityGate, recordEvent } from '../security-runtime.js';
import { createRouteLimiter } from '../rate-limit.js';
import { createRouteGuard, createEventThrottle } from '../route-guard.js';
import { createApiRoutes } from './api.js';
import { createCharacterHomeHandlers } from './character-home.js';
import { createConfigHandler } from './config.js';
import { createCharactersHandler } from './characters.js';
import { createPersonaHandlers } from './persona.js';
import { createMemoryHandlers } from './memory.js';
import { createBiliHandler } from './bili.js';
import { createBiliMediaHandlers } from './bili-media.js';
import { createVoicePetHandlers } from './voice-pet.js';
import { createPetHandlers } from './pet.js';
import { createSystemHandlers } from './system.js';
import { createOpsHandlers } from './ops.js';
import { createOps2Handlers } from './ops2.js';
import { createTokenKeysHandler } from './token-keys.js';
import { createDiagnosticsHandler } from './diagnostics.js';
import { createWorkHandler } from './work.js';
import { createDshHandlers } from './dsh.js';
import { createLocalTextHandler } from './local-text.js';
// P76-S2：主人能力控制面（状态/偏好/额度/账本/探活；仅主人鉴权，角色令牌 403 CONSOLE_ONLY）。
import { createCapabilitiesHandler } from '../capabilities/routes.js';
// P80-S4：「她的声音」音色档案（GET/POST/DELETE，仅主人；母带音频只落 <DATA_HOME>/characters/<id>/voice/）。
import { createVoiceProfileHandler } from './voice-profile.js';
// P80-S6：游戏面主人控制面（状态/探活/起停/切换/设置/复盘）；运行态由 supervisor 装配。
import { createGameHandler } from './game.js';
// P53-R5：「视频」页状态/设置/测试/边车启停。
import { createVideoHandler, createVideoLibraryHandler } from './video.js';
import { createVideoMediaHandler } from './video-media.js';
// P54-R8：「音乐」页状态/设置/测试（薄封装复用 video-service）。
import { createMusicHandler } from './music.js';
import { createMusicMediaHandler } from './music-media.js';
import { createToolsHandler } from './tools.js';
import { createDeliveriesHandler } from './deliveries.js';
import { createQqNotesHandler } from './qq-notes.js';
import { createPaintHandler } from './paint.js';
import { createPaintMediaHandler } from './paint-media.js';
import { createPaintLibraryService } from '../paint-library-service.js';
import { createBridgeHandler } from './bridge.js';
import { createOverviewHandler } from './overview.js';
import { createProcessesHandler } from './processes.js';
import { createBootstrapHandler } from './bootstrap.js';
import { createMiscHandlers } from './misc.js';
import { createSubsystemsHandler } from './subsystems.js';
// P58-R10：角色名册/启用（多角色运行时的唯一名单）。
import { createFleetHandler } from './fleet.js';
import { createConsoleChatHandlers } from './console-chat.js';
// P59-R15：群聊房间/设置/消息（数据在 lib/mobile-groups.js；手机网关动作共用同一服务）。
import { createMobileGroupsHandlers } from './mobile-groups.js';
// P65-R12：作品分组/回收站（数据在 lib/mobile-works.js；手机 works.* 共用同一服务）。
import { createMobileWorksHandlers } from './mobile-works.js';
// P56-R8：电脑端「系统 → 手机端」（网关开关/配对/设备/设置；服务实例由 index 装配）。
import { createMobileHandler } from './mobile.js';
import { createPromptModulesHandler } from './prompt-modules.js';
import { createPrivacyHandlers } from './privacy.js';
import { createDataHomeHandlers } from './data-home.js';
import { createDataHomeService } from '../data-home-service.js';
// P59-R3：角色「对外资料」+ 头像（磁盘仓由 index 装配，和手机网关共用同一实例）。
import { createCharacterProfileHandlers } from './character-profile.js';
// P59-R9：多 QQ 通道运行态（只读；不返回 token/明文 uin）。
import { createQqChannelsHandler } from './qq-channels.js';
// P73-S7：控制台「微信」页的宿主路由（状态/小助手控制/朋友圈只读与手动动作；代理桥接 /api/wechat/*）。
import { createWechatHandler } from './wechat.js';
// P74-S8 R25：主人控制台三接口（生命/逐群策略/记忆审批）到桥接的薄转发。
import { createOwnerConsoleProxy } from './owner-console.js';
import { createCharacterProfileStore } from '../character-profile-store.js';

export function createRouteRegistrar({ ctx, disposers }) {
  if (!ctx?.webServer) throw new Error('createRouteRegistrar: 缺少依赖 ctx.webServer');
  if (!Array.isArray(disposers)) throw new Error('createRouteRegistrar: 缺少依赖 disposers');

  // 进程内共享：同一个插件实例的所有路由用同一批计数与同一套阈值。
  const limiter = createRouteLimiter();
  const eventThrottle = createEventThrottle();
  const routeGuard = createRouteGuard({
    getGate: () => securityGate(),
    limiter,
    // 事件节流：被刷的请求不能把审计文件刷爆（每类每 60 秒最多一条）。
    noteEvent: (event, key) => {
      if (!eventThrottle.allow(key)) return;
      try { recordEvent(event); } catch {}
    },
    apiPrefix: API_PREFIX,
  });

  const route = (kind, pathname, handler) => {
    disposers.push(ctx.webServer.register({
      kind,
      path: pathname,
      // DSH 0.2.2-rc.2 起 WebServer 路由默认 auth:'required'；设置页/扩展 API 由 DSH 会话鉴权。
      // 这里显式写出来，免得以后宿主默认值变化时悄悄变成匿名。
      auth: 'required',
      handler: async (req, res) => {
        if (!isLoopbackReq(req)) { json(res, 403, { ok: false, error: '只接受本机回环访问' }); return; }
        if (req.method !== 'GET' && !sameOrigin(req)) { json(res, 403, { ok: false, error: '跨站请求被拒绝' }); return; }
        let reqPath = '';
        try { reqPath = new URL(req.url ?? '/', 'http://127.0.0.1').pathname; }
        catch { json(res, 400, { ok: false, code: 'BAD_URL', error: '请求地址无效' }); return; }
        // P49-R6：本地视频上传是**原始字节**（application/octet-stream + x-filename），
        // 不能强制 JSON。只放行这一条，且仍受回环 + 同源 + DSH connection 鉴权约束；
        // 扩展名/大小/落盘策略在 lib/routes/bili-media.js 里，上传内容从不执行。
        // P59-R3：头像上传同样是原始字节（content-type 就是 image/png|jpeg|webp），
        // 大小/魔数/固定文件名在 lib/routes/character-profile.js 与磁盘仓里。
        const rawUpload = req.method === 'POST'
          && (reqPath === `${API_PREFIX}/bili/videos` || reqPath === `${API_PREFIX}/character-avatar`);
        if (req.method !== 'GET' && !rawUpload && !String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
          json(res, 415, { ok: false, error: '写操作必须是 application/json' });
          return;
        }

        // P15-R2：硬闸（只有「外网可达」会拦）+ 本地限流；判定本身在 lib/route-guard.js。
        const denied = routeGuard.check(req.method, reqPath);
        if (denied) { json(res, denied.status, denied.body); return; }
        const startedAt = Date.now();
        try {
          const conn = ctx.get('connection');
          if (conn && typeof conn.requestRejection === 'function') {
            const code = conn.requestRejection(req);
            if (code !== undefined && code !== null && code !== false) {
              res.statusCode = typeof code === 'number' ? code : 403;
              res.end();
              return;
            }
          }
          await handler(req, res);
        } catch (error) {
          // NF-9：dispatch 兜底必须透传 handler 给的 statusCode（如 JSON 400），
          // 否则 400 会被统一打成 500、code/hint 也丢失。
          // 5xx 的细节只进日志；json() 会对 >=500 统一脱敏（expose:true 例外）。
          const status = Number(error?.statusCode) || 500;
          if (status >= 500) pluginLog('API 失败：', error?.stack ?? error?.message ?? error);
          try {
            json(res, status, {
              ok: false,
              ...(error?.code ? { code: String(error.code) } : {}),
              error: String(error?.message ?? error),
              ...(error?.hint ? { hint: String(error.hint) } : {}),
              ...(error?.expose === true ? { expose: true } : {}),
            });
          } catch {}
        } finally {
          // P36 诊断：慢请求只记一行，定位“页面为什么等”。阈值 1s，平时不刷日志。
          const elapsed = Date.now() - startedAt;
          if (elapsed >= 1000) pluginLog(`[http] ${req.method} ${reqPath} ${elapsed}ms`);
        }
      },
    }));
  };

  function registerRoutes(deps) {
    /** DSH 注册的 preset id 清单；服务不可用时返回 null（诊断标“无法确认”，不误报）。 */
    async function listAgentPresets() {
      try {
        const direct = ctx?.agentPresets;
        const service = direct && typeof direct.list === 'function' ? direct : ctx?.get?.('agentPresets');
        if (!service || typeof service.list !== 'function') return null;
        const rows = await service.list();
        const list = Array.isArray(rows) ? rows : (Array.isArray(rows?.presets) ? rows.presets : []);
        return list.map((item) => String(item?.id ?? item?.name ?? '').trim()).filter(Boolean);
      } catch {
        return null;
      }
    }
    const h = { ...deps, listAgentPresets, json, readBody, pluginLog, API_PREFIX, pluginName: PLUGIN_NAME, VERSION };
    const characterHomeHandlers = createCharacterHomeHandlers(h);
    const configHandler = createConfigHandler(h);
    const charactersHandler = createCharactersHandler(h);
    const personaHandlers = createPersonaHandlers(h);
    const memoryHandlers = createMemoryHandlers(h);
    const biliHandler = createBiliHandler(h);
    // P49-R6：B站 页媒体/本地视频（只读根守门 + 上传/回收站），数据根由 index 传入。
    const biliMediaHandlers = createBiliMediaHandlers({
      json, readBody, pluginLog, dataRoot: deps.DATA_HOME,
    });
    const voicePetHandlers = createVoicePetHandlers(h);
    // P66-R1：桌宠控制面从 voice-pet 拆到独立 handler（第三方安装器端点已退役）。
    const petHandlers = createPetHandlers(h);
    const systemHandlers = createSystemHandlers(h);
    const opsHandlers = createOpsHandlers(h);
    const ops2Handlers = createOps2Handlers(h);
    const tokenKeysHandler = createTokenKeysHandler(h);
    const diagnosticsHandler = createDiagnosticsHandler(h);
    const workHandler = createWorkHandler({ ...h, supervisor: deps.supervisor });
    const dshHandlers = createDshHandlers(h);
    const localTextHandler = createLocalTextHandler(h);
    const capabilitiesHandler = createCapabilitiesHandler({ json, readBody, service: deps.capabilityService || null, pluginLog });
    // P80-S4：音色档案控制面；角色/渠道令牌由 handler 再挡一层 403 CONSOLE_ONLY。
    const voiceProfileHandler = createVoiceProfileHandler({
      json, readBody,
      dataHome: deps.DATA_HOME,
      workspaceRoot: path.dirname(String(deps.QQBOT_ROOT || deps.DATA_HOME || '')),
      resolveCharacterId: () => String(deps.readCurrentCharacter?.()?.id || ''),
      pluginLog,
    });
    // P80-S6：游戏面；deps.supervisor 没挂 game* 时 handler 回 503 GAME_NOT_WIRED（不假成功）。
    const gameRuntime = deps.supervisor && typeof deps.supervisor.gameStatus === 'function'
      ? {
          status: () => deps.supervisor.gameStatus(),
          detect: (options = {}) => deps.supervisor.gameDetect(options),
          startSession: (gameId, options = {}) => deps.supervisor.gameStart(gameId, options),
          stop: (options = {}) => deps.supervisor.gameStop(options),
          switchTo: (gameId, options = {}) => deps.supervisor.gameSwitch(gameId, options),
          recap: (options = {}) => deps.supervisor.gameRecap(options),
        }
      : null;
    const gameHandler = createGameHandler({
      json, readBody,
      readQqConfig: deps.readQqConfig,
      saveQqConfig: deps.saveQqConfig,
      gameRuntime,
      pluginLog,
    });
    // P53-R5：视频页路由（服务在 index 里装配；缺服务时这里会明确报错，不静默 404）。
    const videoHandler = createVideoHandler({ json, readBody, pluginLog, video: deps.video });
    const videoLibraryHandler = createVideoLibraryHandler({ json, video: deps.video });
    const videoMediaHandler = createVideoMediaHandler({
      json, pluginLog, dataRoot: deps.DATA_HOME,
    });
    // P54-R8：音乐页路由（服务在 index 里装配；缺服务时明确报错，不静默 404）。
    const musicHandler = createMusicHandler({ json, readBody, pluginLog, music: deps.music });
    // P54-R11：TTS 缓存只读媒体（只开音乐根 tts/，不把整个 data/music 暴露出去）。
    const musicMediaHandler = createMusicMediaHandler({ json, pluginLog });
    const toolsHandler = createToolsHandler(h);
    const deliveriesHandler = createDeliveriesHandler(h);
    // P55-R6：「本会话技巧」卡只读代理（权限在桥接 /api/socialV2/qq-note）。
    const qqNotesHandler = createQqNotesHandler(h);
    // P43-R6：作品库索引/收藏/回收站/缩略图都落到 <数据根>/paint/；页面 API 与文件服务共用一个实例。
    const paintLibrary = createPaintLibraryService({
      stateDir: deps.STATE_DIR,
      getConfig: () => deps.readQqConfig?.().config ?? {},
      pluginLog,
    });
    const paintHandler = createPaintHandler({ ...h, library: paintLibrary });
    const paintMediaHandler = createPaintMediaHandler({ library: paintLibrary, json, pluginLog });
    const bridgeHandler = createBridgeHandler(h);
    const overviewHandler = createOverviewHandler(h);
    const processesHandler = createProcessesHandler(h);
    const bootstrapHandler = createBootstrapHandler({
      json,
      overview: overviewHandler.overview,
      configSnapshot: configHandler.snapshot,
      budgetSnapshot: ops2Handlers.budgetSnapshot,
      processesStatus: processesHandler.status,
      statusCache: h.statusCache,
    });
    const miscHandlers = createMiscHandlers({ ...h, preferenceScan: opsHandlers.preferenceScan });
    const subsystemsHandler = createSubsystemsHandler({ ...h, supervisor: deps.supervisor });
    // P58-R10：角色名册/启用。写成功后异步 reconcile（开/停主循环），接口不等的会话创建。
    const fleetHandler = createFleetHandler({
      json,
      readBody,
      fleet: deps.fleet,
      pluginLog,
      // P58-R13：切前台先停 QQ/B站、归档会话，再写 foregroundId；不切当前角色。
      setForeground: typeof deps.foregroundSwitch?.apply === 'function'
        ? (id) => deps.foregroundSwitch.apply(id)
        : null,
      onChange: async () => {
        try { await deps.supervisor?.reconcile?.(); } catch {}
      },
    });
    // P46-R4：控制台对话（读记录/主循环状态/主人发送）；service 在 index 里接总控。
    const consoleChatHandlers = createConsoleChatHandlers({
      ...h, consoleChat: deps.consoleChat, supervisor: deps.supervisor,
    });
    // P56-R8：手机端回环 API。gateway/chat/control 传 getter（rebuild 会替换实例）。
    const mobileHandler = createMobileHandler({
      json, readBody, pluginLog,
      readQqConfig: deps.readQqConfig, saveQqConfig: deps.saveQqConfig,
      readMobileConfigFromDisk: deps.readMobileConfigFromDisk,
      saveMobileConfig: deps.saveMobileConfig,
      mobileStore: deps.mobileStore,
      mobileGateway: deps.mobileGateway,
      mobileChat: deps.mobileChat,
      mobileControl: deps.mobileControl,
      // P65-R15：Tailscale 只读检测（index 注入；没注入时页面显示「读不到」）。
      tailscaleStatus: deps.tailscaleStatus,
      rebuildMobile: deps.rebuildMobile,
      connectTcpFn: deps.connectTcpFn,
    });
    // P59-R15：群聊房间/设置/消息（服务在 index 里建；没装配时给可读空态而不是 404）。
    const mobileGroupsHandlers = deps.mobileGroups
      ? createMobileGroupsHandlers({ json, readBody, groups: deps.mobileGroups })
      : { mobileGroups: async (req, res) => json(res, 503, { ok: false, code: 'GROUP_DATA', error: '群聊服务未装配', hint: '重启 DSH 后再看' }) };
    const mobileWorksHandlers = deps.mobileWorks
      ? createMobileWorksHandlers({ json, readBody, works: deps.mobileWorks })
      : { mobileWorks: async (req, res) => json(res, 503, { ok: false, code: 'WORKS_DATA', error: '作品分组服务未装配', hint: '重启 DSH 后再看' }) };
    const promptModulesHandler = createPromptModulesHandler(h);
    const privacyHandlers = createPrivacyHandlers(h);
    const dataHomeService = deps.dataHomeService || createDataHomeService({ log: pluginLog });
    const dataHomeHandlers = createDataHomeHandlers({ ...h, dataHomeService });
    // P59-R3：资料仓优先用 index 注入的那一个（手机网关 /m/avatar 与桌面 API 共用），
    // 没注入时按同一份 deps 现建一个，保证路由永远存在（单测/旧装配不炸）。
    const characterProfiles = deps.characterProfiles || createCharacterProfileStore({
      listCharacters: deps.listCharacters,
      characterPaths: deps.characterPaths,
      readJson: deps.readJson,
      log: (message) => pluginLog(message),
    });
    const characterProfileHandlers = createCharacterProfileHandlers({
      store: characterProfiles, json, readBody, pluginLog,
    });
    // 资料保存后异步刷新通道计划（不阻塞响应；refresh 内部 300ms 合并 + 单飞）。
    const characterProfileRoute = async (req, res, url) => {
      await characterProfileHandlers.profile(req, res, url);
      if (req.method === 'POST') {
        try { deps.onProfilesChanged?.(); } catch {}
        // P59-R13：B站 归属可能变了；原来在跑才停→按新主人重启。
        try { deps.onBiliControlChanged?.(); } catch {}
      }
    };
    const qqChannelsHandler = deps.qqChannels
      ? createQqChannelsHandler({ service: deps.qqChannels, json })
      : async (req, res) => {
        json(res, 200, {
          ok: true, version: 1, updatedAt: '', channels: [], issues: [],
          note: '通道服务未装配（旧宿主）；重启 DSH 后再看',
        });
      };
    // P73-S7：微信页宿主服务（callBridge 由 deps 注入；不读 data/、不吐 token）。未装配时给可读错误而不是 404。
    const wechatHandler = deps.callBridge
      ? createWechatHandler({ json, readBody: h.readBody, callBridge: deps.callBridge })
      : async (req, res) => {
        json(res, 503, {
          ok: false, code: 'WECHAT_BRIDGE_DOWN', expose: true,
          error: '微信宿主服务没接好（缺少桥接控制客户端）',
          hint: '重启 DSH 后再看；微信运行时由 QQ 桥接托管',
        });
      };
    const ownerConsoleProxy = typeof deps.callBridge === 'function'
      ? createOwnerConsoleProxy({ json, readBody: h.readBody, callBridge: deps.callBridge })
      : async (req, res) => {
        json(res, 503, {
          ok: false, expose: true, code: 'CONSOLE_BRIDGE_DOWN',
          error: '主人控制面没接好（缺少桥接控制客户端）',
          hint: '重启 DSH 后再看；桥接控制面负责生命/群策略/记忆审批',
        });
      };
    const commandsHandler = async (req, res) => {
      if (!deps.supervisor?.workCommands) { json(res, 503, { ok: false, error: '命令服务未接好' }); return; }
      if (req.method === 'GET') {
        json(res, 200, { ok: true, commands: deps.supervisor.workCommands() });
        return;
      }
      if (req.method !== 'POST') { json(res, 405, { ok: false, error: '只支持 GET/POST' }); return; }
      const raw = await h.readBody(req);
      let body = raw;
      if (typeof raw === 'string') {
        try { body = JSON.parse(raw || '{}'); } catch { json(res, 400, { ok: false, code: 'COMMAND_JSON', error: '请求体不是合法 JSON' }); return; }
      }
      const id = String(body?.id ?? '').trim();
      if (!id) { json(res, 400, { ok: false, code: 'COMMAND_ID', error: '缺少 id' }); return; }
      if (body?.action === 'approve') {
        const saved = deps.supervisor.ownerUpdateWorkCommand(id, 'owner_approved', '主人从工作卡批准');
        json(res, saved.ok === false ? (saved.status || 409) : 200, saved);
        return;
      }
      if (body?.action === 'cancel') {
        const saved = deps.supervisor.ownerUpdateWorkCommand(id, 'cancelled', '主人从工作卡取消');
        json(res, saved.ok === false ? (saved.status || 409) : 200, saved);
        return;
      }
      json(res, 400, { ok: false, code: 'COMMAND_ACTION', error: 'action 只支持 approve / cancel' });
    };

    const apiRoutes = createApiRoutes({      API_PREFIX,
      json,
      h: {
        overview: overviewHandler.overview,
        bootstrap: bootstrapHandler,
        processes: processesHandler,
        subsystems: subsystemsHandler,
        // P58-R10：角色名册（GET 列表 / POST enable|disable|set-foreground|set-max）。
        fleet: fleetHandler,
        consoleChat: consoleChatHandlers.consoleChat,
        // P59-R15：桌面对话页/群管理（GET 房间+状态；POST 建/改名/成员/设置/清空/发言/删）。
        mobileGroups: mobileGroupsHandlers.mobileGroups,
        // P65-R12：桌面作品库最小卡（GET 分组/回收站计数；POST 还原/全部还原/清空）。
        mobileWorks: mobileWorksHandlers.mobileWorks,
        commands: commandsHandler,
        promptModules: promptModulesHandler,
        config: configHandler,
        characters: charactersHandler,
        characterCard: characterHomeHandlers.characterCard,
        // P59-R3：对外资料（GET/POST）与头像字节（GET/HEAD + POST 原始字节）。
        characterProfile: characterProfileRoute,
        characterAvatar: characterProfileHandlers.avatar,
        // P59-R9：多 QQ 通道运行态（只读；?refresh=1 才重新探测）。
        qqChannels: qqChannelsHandler,
        // P73-S7：微信页（/wechat/overview|helper|moments|moments/refresh|like|comment|publish）。
        wechat: wechatHandler,
        innerState: characterHomeHandlers.innerState,
        skills: characterHomeHandlers.skills,
        memoryV2: characterHomeHandlers.memoryV2,
        // P58-R8：记忆页三个数 / 索引体检 / 数字生命卡搜索与恢复。
        memoryInjectView: characterHomeHandlers.memoryInjectView,
        memoryIndexCheck: characterHomeHandlers.memoryIndexCheck,
        memoryArchive: characterHomeHandlers.memoryArchive,
        memoryArchiveRestore: characterHomeHandlers.memoryArchiveRestore,
        memoryConsolidation: characterHomeHandlers.memoryConsolidation,
        preset: systemHandlers.preset,
        persona: personaHandlers.persona,
        personaLayers: personaHandlers.personaLayers,
        personaTemplate: personaHandlers.personaTemplate,
        limitMute: personaHandlers.limitMute,
        personaClassify: personaHandlers.personaClassify,
        groupPolicy: personaHandlers.groupPolicy,
        memory: memoryHandlers.memory,
        watchHistory: opsHandlers.watchHistory,
        qqFishGuard: opsHandlers.qqFishGuard,
        memoryCardFull: memoryHandlers.memoryCardFull,
        memoryCard: memoryHandlers.memoryCard,
        align: systemHandlers.align,
        mode: systemHandlers.mode,
        platforms: ops2Handlers.platforms,
        diagnostics: diagnosticsHandler,
        work: workHandler,
        about: systemHandlers.about,
        security: systemHandlers.security,
        privacyData: privacyHandlers.data,
        dataHome: dataHomeHandlers.dataHome,
        bridge: bridgeHandler,
        voice: voicePetHandlers.voice,
        pet: petHandlers.pet,
        tokenBudget: ops2Handlers.tokenBudget,
        tokenBudgetHistory: ops2Handlers.tokenBudgetHistory,
        tokenKeys: tokenKeysHandler,
        updates: ops2Handlers.updates,
        releaseUpdate: ops2Handlers.releaseUpdate,
        localText: localTextHandler,
        video: videoHandler,
        videoLibrary: videoLibraryHandler,
        videoMedia: videoMediaHandler,
        music: musicHandler,
        musicMedia: musicMediaHandler,
        tools: toolsHandler,
        deliveries: deliveriesHandler,
        qqNotes: qqNotesHandler,
        paint: paintHandler,
        paintMedia: paintMediaHandler,
        biliMedia: biliMediaHandlers.media,
        biliVideos: biliMediaHandlers.videos,
        biliVideosDelete: biliMediaHandlers.videosDelete,
        biliVideosRestore: biliMediaHandlers.videosRestore,
        biliCache: biliMediaHandlers.cache,
        dshModel: dshHandlers.dshModel,
        dshEffort: dshHandlers.dshEffort,
        dshFollowDefault: dshHandlers.dshFollowDefault,
        dshRepair: dshHandlers.dshRepair,
        bili: biliHandler,
        logs: opsHandlers.logs,
        ownerAudit: opsHandlers.ownerAudit,
        browse: voicePetHandlers.browse,
      },
    });

    route('prefix', API_PREFIX, async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const pathname = url.pathname;
      // P76-S2：主人能力控制面后端（沿用 API 前缀的 DSH 鉴权 + 回环 + 同源；角色/QQ/微信令牌在 handler 里 403）。
      if (pathname === `${API_PREFIX}/capabilities` || pathname.startsWith(`${API_PREFIX}/capabilities/`)) {
        await capabilitiesHandler(req, res, url);
        return;
      }
      // P80-S4：「她的声音」音色档案（上传/替换/删除参考音频与试听状态）。
      if (pathname === `${API_PREFIX}/voice/profile`) {
        await voiceProfileHandler(req, res, url);
        return;
      }
      // P80-S6：游戏页（第七子系统）状态/起停/切换/设置/复盘。
      if (pathname === `${API_PREFIX}/game` || pathname.startsWith(`${API_PREFIX}/game/`)) {
        await gameHandler(req, res, url);
        return;
      }
      // P80-S6：home_game 的令牌回环（MCP 子进程没有 DSH Cookie；只回环 + x-game-token）。
      if (pathname === `${API_PREFIX}/game-api` || pathname.startsWith(`${API_PREFIX}/game-api/`)) {
        if (!deps.gameApi || typeof deps.gameApi.handle !== 'function') {
          json(res, 503, { ok: false, code: 'GAME_NOT_WIRED', error: '游戏接口还没装配（重启 DSH 后再试）' });
          return;
        }
        await deps.gameApi.handle(req, res, url);
        return;
      }
      // P74-S8 R25：/life、/chat-policies、/memory-access 由桥接控制面实现；宿主只做鉴权内同源转发。
      if (pathname === `${API_PREFIX}/life` || pathname === `${API_PREFIX}/chat-policies` || pathname === `${API_PREFIX}/memory-access`) {
        await ownerConsoleProxy(req, res, url);
        return;
      }
      const hit = apiRoutes.match(pathname);
      if (hit) { await hit.handler(req, res, url); return; }
      // P56-R8：手机端（回环 + 同源 + JSON + DSH connection 鉴权由本包装负责）。
      if (pathname === `${API_PREFIX}/mobile`) { await mobileHandler(req, res, url); return; }
      if (pathname === `${API_PREFIX}/config/defaults`) { await miscHandlers.configDefaults(req, res, url); return; }
      if (pathname.startsWith(`${API_PREFIX}/preset`)) { await systemHandlers.preset(req, res, url); return; }
      if (pathname === `${API_PREFIX}/preferences/scan`) { await miscHandlers.preferencesScan(req, res, url); return; }
      if (pathname === `${API_PREFIX}/compat/scan`) { await miscHandlers.compatScan(req, res, url); return; }
      if (pathname === `${API_PREFIX}/gate-events`) { await miscHandlers.gateEvents(req, res, url); return; }
      // P60-R3：看护事件的只读别名（同一个 gate-events 存储，只 filter gate='health'；POST 只转发 ack）。
      if (pathname === `${API_PREFIX}/health-events`) { await miscHandlers.healthEvents(req, res, url); return; }
      if (pathname === `${API_PREFIX}/privacy/explain`) { await miscHandlers.privacyExplain(req, res, url); return; }
      json(res, 404, { ok: false, error: `未知接口：${pathname}` });
    });

    // P58-R10：任务书写的是 `/api/genzai/fleet`；保留一个同源别名，主路径仍是
    // `/dsh-genzai-sim-agi/api/fleet`（现有插件路由风格）。
    route('exact', '/api/genzai/fleet', async (req, res) => {
      await fleetHandler(req, res);
    });
    // P59-R3：计划书写的 `/api/genzai/character-profile` / `character-avatar` 同样是别名；
    // 主路径仍是 `/dsh-genzai-sim-agi/api/...`（前端 api() 用这个）。
    route('exact', '/api/genzai/character-profile', async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      await characterProfileRoute(req, res, url);
    });
    route('exact', '/api/genzai/character-avatar', async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      await characterProfileHandlers.avatar(req, res, url);
    });
    // P59-R9：计划书写的 `/api/genzai/qq-channels` 是同源别名；主路径仍走插件前缀。
    route('exact', '/api/genzai/qq-channels', async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      await qqChannelsHandler(req, res, url);
    });
    // P59-R15：计划书写的 `/api/genzai/mobile-groups` 是同源别名；主路径仍走插件前缀。
    route('exact', '/api/genzai/mobile-groups', async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      await mobileGroupsHandlers.mobileGroups(req, res, url);
    });
    // P65-R12：`/api/genzai/mobile-works` 同源别名；主路径仍是插件前缀。
    route('exact', '/api/genzai/mobile-works', async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      await mobileWorksHandlers.mobileWorks(req, res, url);
    });

    // 桌宠专用本地接口：独立前缀 + 自己的回环/令牌校验。
    // 不能塞进 /dsh-genzai-sim-agi/api：那里由 DSH WebServer 的 auth:'required' 把关（桌宠进程没有会话 Cookie，会 401）。
    // DSH 0.2.2-rc.2 起 webServer.register 默认 auth:'required'，所以这里必须显式 anonymous，
    // 由 pet-api 自己的 x-pet-token + 回环校验把关（P71-S1 实测：不写会连令牌正确也 401）。
    disposers.push(ctx.webServer.register({
      kind: 'prefix',
      path: deps.petApi.prefix,
      auth: 'anonymous',
      handler: async (req, res) => {
        try {
          const url = new URL(req.url, 'http://127.0.0.1');
          await deps.petApi.handle(req, res, url);
        } catch (error) {
          pluginLog('[pet-api] 请求失败：', String(error?.message ?? error));
          try { json(res, 500, { ok: false, error: String(error?.message ?? error) }); } catch {}
        }
      },
    }));

    // P37：本地文字模型给角色工具用的独立前缀（同样不吃 DSH 会话鉴权，只认自己的令牌）。
    disposers.push(ctx.webServer.register({
      kind: 'prefix',
      path: deps.localTextApi.prefix,
      auth: 'anonymous',
      handler: async (req, res) => {
        try {
          const url = new URL(req.url, 'http://127.0.0.1');
          await deps.localTextApi.handle(req, res, url);
        } catch (error) {
          pluginLog('[local-text-api] 请求失败：', String(error?.message ?? error));
          try { json(res, 500, { ok: false, error: String(error?.message ?? error) }); } catch {}
        }
      },
    }));

    // P76-S2：统一能力入口 home_capability 的宿主回环前缀（auth:'anonymous'，由 x-capability-token + 回环 + 同源把关）。
    if (deps.capabilityApi) {
      disposers.push(ctx.webServer.register({
        kind: 'prefix',
        path: deps.capabilityApi.prefix,
        auth: 'anonymous',
        handler: async (req, res) => {
          try {
            const url = new URL(req.url, 'http://127.0.0.1');
            await deps.capabilityApi.handle(req, res, url);
          } catch (error) {
            pluginLog('[capability-api] 请求失败：', String(error?.code || 'CAPABILITY_INTERNAL'));
            try { json(res, 500, { ok: false, error: '能力服务内部错误（已脱敏）' }); } catch {}
          }
        },
      }));
    }

    // P38：画画工具给角色 MCP 用的独立前缀（只认 x-paint-token）。
    disposers.push(ctx.webServer.register({
      kind: 'prefix',
      path: deps.paintApi.prefix,
      auth: 'anonymous',
      handler: async (req, res) => {
        try {
          const url = new URL(req.url, 'http://127.0.0.1');
          await deps.paintApi.handle(req, res, url);
        } catch (error) {
          pluginLog('[paint-api] 请求失败：', String(error?.message ?? error));
          try { json(res, 500, { ok: false, error: String(error?.message ?? error) }); } catch {}
        }
      },
    }));

    // P54-R14：音乐工具 home_music 的独立前缀（只认 x-music-token）。
    disposers.push(ctx.webServer.register({
      kind: 'prefix',
      path: deps.musicApi.prefix,
      auth: 'anonymous',
      handler: async (req, res) => {
        try {
          const url = new URL(req.url, 'http://127.0.0.1');
          await deps.musicApi.handle(req, res, url);
        } catch (error) {
          pluginLog('[music-api] 请求失败：', String(error?.message ?? error));
          try { json(res, 500, { ok: false, error: String(error?.message ?? error) }); } catch {}
        }
      },
    }));

    // P56-R6b：手机交付 home_mobile_send 的独立前缀（只认 x-mobile-token）。
    disposers.push(ctx.webServer.register({
      kind: 'prefix',
      path: deps.mobileApi.prefix,
      auth: 'anonymous',
      handler: async (req, res) => {
        try {
          const url = new URL(req.url, 'http://127.0.0.1');
          await deps.mobileApi.handle(req, res, url);
        } catch (error) {
          pluginLog('[mobile-api] 请求失败：', String(error?.message ?? error));
          try { json(res, 500, { ok: false, error: String(error?.message ?? error) }); } catch {}
        }
      },
    }));

    route('exact', '/dsh-genzai-sim-agi/health', async (req, res) => {
      json(res, 200, { ok: true, name: PLUGIN_NAME, version: VERSION, privacyPolicyVersion: PRIVACY_POLICY_VERSION });
    });
  }

  return { route, registerRoutes };
}
