/**
 * @file src/bridge/console-auth.js
 * @role 控制台鉴权：consoleToken 解析/校验、定长比较、二代会话 agentToken 校验。
 * @exports createConsoleAuth
 * @note 空令牌必须抛错（失败关闭）：控制台有改配置/发消息/读聊天记录的管理 API，
 *       不能因为写盘异常/配置缺失退化成无鉴权。
 */
import crypto from 'node:crypto';

export function createConsoleAuth({
  cfg,
  log = () => {},
  loadOrCreateConsoleToken,
  canonicalV2Key,
  getSocialV2,
  isSessionAllowedInCurrentMode,
}) {
  if (typeof loadOrCreateConsoleToken !== 'function') throw new Error('createConsoleAuth: 缺少 loadOrCreateConsoleToken');
  if (typeof canonicalV2Key !== 'function') throw new Error('createConsoleAuth: 缺少 canonicalV2Key');
  if (typeof getSocialV2 !== 'function') throw new Error('createConsoleAuth: 缺少 getSocialV2');
  if (typeof isSessionAllowedInCurrentMode !== 'function') throw new Error('createConsoleAuth: 缺少 isSessionAllowedInCurrentMode');

  const port = cfg?.consolePort ?? 3100;
  const configuredToken = String(cfg?.consoleToken ?? '').trim();
  const tokenValid = configuredToken.length >= 16
    && configuredToken.length <= 128
    && /^[A-Za-z0-9_-]+$/.test(configuredToken);
  let consoleToken = tokenValid ? configuredToken : loadOrCreateConsoleToken();
  if (!consoleToken) throw new Error('控制台令牌为空：拒绝以无鉴权方式启动控制台 API');
  if (!tokenValid && configuredToken) log('控制台 config.consoleToken 长度/字符不合法，已忽略并回退到自动生成令牌');
  if (!configuredToken) log('控制台未配置 consoleToken，已自动生成（完整值保存在 state/console-token）');

  // 定长比较：会话令牌同样是凭据，`===` 会在首个不同字符处短路。
  const tokenEq = (a, b) => {
    if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
    const x = Buffer.from(a, 'utf8');
    const y = Buffer.from(b, 'utf8');
    return x.length === y.length && crypto.timingSafeEqual(x, y);
  };

  const agentTokenOk = (key, token) => {
    const canonical = canonicalV2Key(key);
    const st = getSocialV2()?.conversations?.get(canonical ?? key);
    return !!st && !!st.agentToken && tokenEq(token, st.agentToken);
  };

  const isLiveAgentToken = (token) => {
    if (typeof token !== 'string' || !token) return false;
    for (const st of getSocialV2()?.conversations?.values?.() ?? []) {
      if (st?.agentToken && tokenEq(token, st.agentToken)) return true;
    }
    return false;
  };

  return {
    port,
    getConsoleToken: () => consoleToken,
    setConsoleToken: (value) => { consoleToken = value; },
    tokenEq,
    agentTokenOk,
    isLiveAgentToken,
    v2SessionAllowed: isSessionAllowedInCurrentMode,
  };
}
