/**
 * @file src/bridge/token-heal.js
 * @role SnowLuma token 自愈：发现连接、写回 config、重连 SDK
 * @exports createTokenHealService
 * @note P59-R10：每个通道一个 service 实例。主通道照旧写回 config.json（MCP 工具要用）；
 *       第二号只改内存里的通道端点/token，不写 config.json（否则会把主通道的 token 覆盖掉）。
 */
export function createTokenHealService(deps) {
  const {
    getCfg, getBot, persistSnowLumaEndpoint, persistToken, discoverSnowLumaConnection,
    discoverOneBotConnectionForUin = null, path, ROOT, CONFIG_FILE, log,
  } = deps;
  let tokenHealAt = 0;

  async function applyHealedTokens(r, channel = null) {
    const cfg = getCfg();
    const bot = getBot();
    const httpToken = r.token;
    const wsToken = r.wsToken || r.token;
    // ⚠️ 端点跟随是可关的（`snowluma.followDiscoveredEndpoint: false`），默认保持原行为。
    // 关掉之后**只自愈 token**（换账号仍然能恢复），但绝不动 URL、也不写回 URL。
    const followEndpoint = cfg.snowluma?.followDiscoveredEndpoint !== false;
    const configuredWsUrl = cfg.snowluma?.wsUrl || channel?.wsUrl || '';
    const wsUrl = followEndpoint ? (r.wsUrl || configuredWsUrl) : configuredWsUrl;
    const wsChanged = bot.accessToken !== wsToken || bot.url !== wsUrl;
    bot.accessToken = wsToken || undefined;
    // 端口也是 per-account 的（实测：换账号后 WS 从 3001 之类变到别的端口），
    // 只换 token 不换 URL 会一直 1006 重连。
    bot.url = wsUrl;
    if (channel && channel.isPrimary !== true) {
      // 第二号只改内存：config.json 那份 token/端点属于主通道（MCP 工具读它）。
      channel.wsUrl = wsUrl;
      channel.httpUrl = r.baseUrl || channel.httpUrl;
      channel.httpToken = httpToken || channel.httpToken;
      channel.lastError = '';
      if (wsChanged) {
        log(`🔄 通道 ${channel.uinMasked || ''} 的 SnowLuma WS 连接已更新（不写 config.json）`);
        try { bot.close(1000, 'token-refresh'); } catch {}
        try { bot.connect(); } catch {}
      }
      return wsChanged;
    }
    if (wsChanged) log(`🔄 SnowLuma WS 连接已更新：${wsUrl}`);
    if (cfg.snowluma.accessToken !== httpToken) {
      // 只记来源，不记 token 片段：日志会被贴进 issue / 截图，前 4 个字符同样是凭据（CWE-532）。
      log(`🔄 SnowLuma HTTP token 已更新（来源 ${r.source}）`);
      cfg.snowluma.accessToken = httpToken;
    }
    if (!followEndpoint && r.wsUrl && r.wsUrl !== cfg.snowluma.wsUrl) {
      log(`   （已按 snowluma.followDiscoveredEndpoint=false 忽略发现到的端点 ${r.wsUrl}，继续用配置值 ${cfg.snowluma.wsUrl}）`);
    }
    // 把确认可用的端点写回 config.json：下次启动直接就对了，不用再自愈一遍。
    // 关掉端点跟随时不写 URL：否则"我设了别处"这件事会被自愈持久化地抹掉。
    const previousWsUrl = cfg.snowluma.wsUrl;
    cfg.snowluma.wsUrl = wsUrl;
    try {
      const w = persistSnowLumaEndpoint(CONFIG_FILE, {
        accessToken: httpToken,
        ...(followEndpoint ? { wsUrl, httpUrl: r.baseUrl } : {})
      });
      if (w.updated) log(`   已写回 config.json：${Object.keys(w.changed).join(' / ')}`);
      else log('   config.json 端点已是最新，无需改写');
      if (!followEndpoint && previousWsUrl !== wsUrl) cfg.snowluma.wsUrl = previousWsUrl;
    } catch (error) {
      log(`   ⚠️ 写回 config.json 失败：${error?.message ?? error}`);
    }
    // 更新了就让 SDK 立刻用新参数重连（否则要等下一轮退避，最长要好几秒）
    if (wsChanged) {
      try { bot.close(1000, 'token-refresh'); } catch {}
      try { bot.connect(); } catch {}
    }
    return wsChanged;
  }

  /** 只写文件、不动物件（连接已成功时用；第二号不写 config.json）。 */
  async function syncTokenToFile(channel = null) {
    if (channel && channel.isPrimary !== true) return;
    const cfg = getCfg();
    try {
      const r = persistToken(CONFIG_FILE, cfg.snowluma.accessToken ?? '');
      if (r.updated) log('🔄 已把当前 token 写回 config.json');
    } catch {}
  }

  async function healTokenIfStale(reason, channel = null) {
    const cfg = getCfg();
    const now = Date.now();
    const lastAt = channel && channel.isPrimary !== true ? (Number(channel.tokenHealAt) || 0) : tokenHealAt;
    if (now - lastAt < 10000) return;   // 节流：close 事件会连续触发
    if (channel && channel.isPrimary !== true) channel.tokenHealAt = now;
    else tokenHealAt = now;
    try {
      // 第二号必须按 uin 找自己的连接；discoverSnowLumaConnection 会停在第一个能用的号上。
      const usePerUin = channel && channel.isPrimary !== true && typeof discoverOneBotConnectionForUin === 'function';
      const r = usePerUin
        ? await discoverOneBotConnectionForUin({ cfg, uin: channel.uin, timeoutMs: 4000 })
        : await discoverSnowLumaConnection({ cfg, timeoutMs: 4000 });
      if (!r.ok) {
        log(`⚠️ token 自愈失败（${reason}）${channel && channel.isPrimary !== true ? `：${channel.uinMasked || ''}` : ''}：${r.error}`);
        return;
      }
      if (channel && channel.isPrimary !== true && r.self?.user_id != null && String(r.self.user_id) !== String(channel.uin)) {
        log(`⚠️ token 自愈拿到的账号与通道不一致，已忽略（${channel.uinMasked || ''}）`);
        return;
      }
      await applyHealedTokens(r, channel);
      log(`   自愈完成：账号 ${r.self?.user_id ?? '?'}（${reason}）`);
    } catch (error) {
      log(`⚠️ token 自愈异常：${error?.message ?? error}`);
    }
  }

  return { applyHealedTokens, syncTokenToFile, healTokenIfStale };
}
