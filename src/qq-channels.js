/**
 * @file src/qq-channels.js
 * @role P59-R9：多 QQ 通道的纯逻辑（不读盘、不发网络、不打印 token）
 *       角色 profile.qq.account + SnowLuma per-account token/端口 → 通道计划 + 可读 issues。
 * @exports QQ_CHANNEL_CODES, maskUin, normalizeUin, qqAccountOf, buildChannelPlan,
 *          channelOfCharacter, channelOfUin, buildChannelSnapshot, isCompletePort
 * @note 输出给三处共用：宿主 lib/services/qq-channels.js（运行态快照/API）、
 *       src/bridge.js（按通道建 WS/HTTP）、以及测试。
 * @ai 改这里前：① 任何对外形状都不许带明文 uin 或 token（只有 uinMasked/端口）；
 *     ② 没有 profile / 没有 qq.account = 不挂通道、不报错；
 *     ③ 两个号同端口必须是 QQ_CHANNEL_PORT_CONFLICT，不能让第二个静默连到第一个；
 *     ④ 老用户（全都没有 qq.account）只有一个 SnowLuma 号时，在内存里映射给当前角色，
 *        不写 profile —— 单号用户行为不变。
 */

export const QQ_CHANNEL_CODES = Object.freeze({
  ACCOUNT_INVALID: 'QQ_ACCOUNT_INVALID',
  ACCOUNT_DUPLICATE: 'QQ_ACCOUNT_DUPLICATE',
  PORT_CONFLICT: 'QQ_CHANNEL_PORT_CONFLICT',
  NOT_FOUND: 'QQ_CHANNEL_NOT_FOUND',
  INCOMPLETE: 'QQ_CHANNEL_INCOMPLETE',
  NOT_SET: 'QQ_CHANNEL_NOT_SET',
});

const UIN_RE = /^[1-9]\d{4,11}$/;

/** 打码：前 4 后 2（不足 8 位时前 2 后 2）。永不返回完整 uin。 */
export function maskUin(raw) {
  const digits = String(raw ?? '').replace(/[^\d]/g, '');
  if (digits.length < 4) return '****';
  if (digits.length <= 6) return `${digits.slice(0, 2)}****${digits.slice(-2)}`;
  return `${digits.slice(0, 4)}****${digits.slice(-2)}`;
}

/** 归一化 QQ 号：5–12 位、首位非 0；数字/字符串都收；非法返回 ''。 */
export function normalizeUin(raw) {
  const text = String(raw ?? '')
    .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFF10 + 48))
    .replace(/[\s\u3000]/g, '')
    .trim();
  return UIN_RE.test(text) ? text : '';
}

export function isCompletePort(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

/** 从 profile（归一化后的 / 原始 JSON 都行）取 QQ 号原文。 */
export function qqAccountOf(profile) {
  if (!profile || typeof profile !== 'object') return '';
  const raw = profile.qq && typeof profile.qq === 'object' ? profile.qq.account : profile.account;
  return raw === undefined || raw === null ? '' : String(raw).trim();
}

function normalizeCharacters(characters) {
  const out = [];
  const seen = new Set();
  const rows = Array.isArray(characters)
    ? characters
    : (characters && typeof characters === 'object' ? Object.entries(characters).map(([id, value]) => ({ id, ...(value && typeof value === 'object' ? value : {}) })) : []);
  for (const row of rows) {
    const id = String(row?.id ?? row?.characterId ?? '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name: String(row?.name ?? row?.characterName ?? id), dir: String(row?.dir ?? '') });
  }
  return out;
}

function normalizeTokens(tokens) {
  const rows = Array.isArray(tokens)
    ? tokens
    : (tokens && typeof tokens === 'object' ? Object.values(tokens) : []);
  const byUin = new Map();
  for (const row of rows) {
    const uin = normalizeUin(row?.uin);
    if (!uin || byUin.has(uin)) continue;
    const http = row?.http && typeof row.http === 'object' ? row.http : null;
    const ws = row?.ws && typeof row.ws === 'object' ? row.ws : null;
    byUin.set(uin, {
      uin,
      file: String(row?.file ?? ''),
      http: http ? {
        host: String(http.host || '127.0.0.1'),
        port: Number(http.port),
        token: String(http.token ?? ''),
      } : null,
      ws: ws ? {
        host: String(ws.host || '127.0.0.1'),
        port: Number(ws.port),
        token: String(ws.token ?? ''),
      } : null,
    });
  }
  return byUin;
}

function profileOf(profiles, id) {
  if (!profiles) return null;
  if (profiles instanceof Map) return profiles.get(id) ?? null;
  return profiles[id] ?? null;
}

function endpointKey(host, port) {
  return `${String(host || '127.0.0.1').toLowerCase()}:${Number(port)}`;
}

function issue(code, { characterId = '', uinMasked = '', error = '', hint = '' } = {}) {
  return { code, characterId: String(characterId || ''), uinMasked: String(uinMasked || ''), error: String(error || ''), hint: String(hint || '') };
}

/**
 * 由角色清单 + profiles + SnowLuma per-account tokens 生成通道计划。
 *
 * @param {object} input
 * @param {Array|object} input.characters `[{id,name,dir?}]` 或 `{id:{name}}`
 * @param {object|Map} input.profiles `{ [characterId]: profile }`（取 profile.qq.account）
 * @param {Array} input.tokens `readOneBotTokens()` 的返回（uin/http/ws 端口与 token）
 * @param {string} [input.currentCharacterId] 老用户唯一号映射给哪个角色（不写 profile）
 * @param {object} [input.legacy] `{uin,wsUrl,wsToken,httpUrl,httpToken,httpPort,wsPort}` 旧 config 兜底
 * @param {Function|number} [input.now]
 */
export function buildChannelPlan({
  characters = [],
  profiles = {},
  tokens = [],
  currentCharacterId = '',
  legacy = null,
  now = Date.now,
} = {}) {
  const at = typeof now === 'function' ? Number(now()) || Date.now() : (Number(now) || Date.now());
  const chars = normalizeCharacters(characters);
  const tokenByUin = normalizeTokens(tokens);
  const issues = [];
  const claims = [];

  // ① profile.qq.account → claim（非法/重复都不挂通道）
  for (const ch of chars) {
    const raw = qqAccountOf(profileOf(profiles, ch.id));
    if (!raw) continue; // 没有 profile / 没填 QQ = 不挂通道（不报错）
    const uin = normalizeUin(raw);
    if (!uin) {
      issues.push(issue(QQ_CHANNEL_CODES.ACCOUNT_INVALID, {
        characterId: ch.id,
        uinMasked: maskUin(raw),
        error: `角色「${ch.name}」填的 QQ 号不是 5–12 位数字`,
        hint: '在角色卡「对外资料」里只填数字；这个角色暂时不挂 QQ 就留空',
      }));
      continue;
    }
    claims.push({ characterId: ch.id, characterName: ch.name, uin, raw });
  }

  const byUin = new Map();
  for (const claim of claims) {
    const list = byUin.get(claim.uin) || [];
    list.push(claim);
    byUin.set(claim.uin, list);
  }
  const duplicateUins = new Set();
  for (const [uin, list] of byUin) {
    if (list.length < 2) continue;
    duplicateUins.add(uin);
    const names = list.map((item) => item.characterName);
    issues.push(issue(QQ_CHANNEL_CODES.ACCOUNT_DUPLICATE, {
      characterId: list[1].characterId,
      uinMasked: maskUin(uin),
      error: `QQ 号 ${maskUin(uin)} 同时被 ${list.length} 个角色占用：${names.join('、')}`,
      hint: '一个 QQ 号只能挂一个角色；先在角色卡里把其中一个改成别的号或留空',
    }));
  }

  const candidates = [];
  for (const claim of claims) {
    if (duplicateUins.has(claim.uin)) continue;
    const token = tokenByUin.get(claim.uin) || null;
    if (!token) {
      issues.push(issue(QQ_CHANNEL_CODES.NOT_FOUND, {
        characterId: claim.characterId,
        uinMasked: maskUin(claim.uin),
        error: `SnowLuma 里找不到 QQ ${maskUin(claim.uin)} 的 OneBot 配置`,
        hint: '先在 SnowLuma 登录这个 QQ 号（会生成 config/onebot_<QQ号>.json），再确认设置页的「SnowLuma 安装目录」正确',
      }));
      continue;
    }
    const httpOk = token.http && isCompletePort(token.http.port) && Boolean(token.http.token);
    const wsOk = token.ws && isCompletePort(token.ws.port) && Boolean(token.ws.token);
    if (!httpOk || !wsOk) {
      issues.push(issue(QQ_CHANNEL_CODES.INCOMPLETE, {
        characterId: claim.characterId,
        uinMasked: maskUin(claim.uin),
        error: `QQ ${maskUin(claim.uin)} 的 OneBot HTTP/WS 配置不完整（端口或 token 缺失）`,
        hint: '在 SnowLuma 里打开这个账号的 OneBot HTTP 与 WebSocket 服务并确认 accessToken 已生成',
      }));
      continue;
    }
    candidates.push({
      characterId: claim.characterId,
      characterName: claim.characterName,
      uin: claim.uin,
      uinMasked: maskUin(claim.uin),
      wsUrl: `ws://${token.ws.host}:${token.ws.port}`,
      wsToken: token.ws.token,
      httpUrl: `http://${token.http.host}:${token.http.port}`,
      httpToken: token.http.token,
      ports: { http: token.http.port, ws: token.ws.port },
      host: token.http.host,
      source: 'profile',
    });
  }

  // ② 端口冲突：任何两个通道（含同一号的 http/ws）抢同一 host:port 都不许起。
  const endpoints = new Map();
  const noteEndpoint = (key, uin) => {
    const list = endpoints.get(key) || [];
    list.push(uin);
    endpoints.set(key, list);
  };
  for (const c of candidates) {
    noteEndpoint(endpointKey(c.host, c.ports.http), c.uin);
    noteEndpoint(endpointKey(c.host, c.ports.ws), c.uin);
  }
  const conflictUins = new Set();
  for (const [key, uins] of endpoints) {
    if (uins.length < 2) continue;
    for (const uin of uins) conflictUins.add(uin);
    const masked = [...new Set(uins.map(maskUin))].join('、');
    for (const uin of new Set(uins)) {
      const c = candidates.find((item) => item.uin === uin);
      issues.push(issue(QQ_CHANNEL_CODES.PORT_CONFLICT, {
        characterId: c?.characterId || '',
        uinMasked: maskUin(uin),
        error: `OneBot 端口冲突：${key.replace(/^.*:/, '')} 被 ${masked} 共用（${key}）`,
        hint: 'SnowLuma 每个号要各写一套端口（如第一号 3000/3001、第二号 3002/3003）；改完 onebot_<QQ号>.json 后重启 SnowLuma',
      }));
    }
  }

  let channels = candidates.filter((c) => !conflictUins.has(c.uin));

  // ③ 老用户：没有任何角色填过 QQ 号时，唯一号只在内存里映射给当前角色。
  if (claims.length === 0) {
    const tokenRows = [...tokenByUin.values()];
    if (tokenRows.length === 1) {
      const token = tokenRows[0];
      const httpOk = token.http && isCompletePort(token.http.port) && Boolean(token.http.token);
      const wsOk = token.ws && isCompletePort(token.ws.port) && Boolean(token.ws.token);
      if (!httpOk || !wsOk) {
        issues.push(issue(QQ_CHANNEL_CODES.INCOMPLETE, {
          uinMasked: maskUin(token.uin),
          error: `SnowLuma 唯一账号 ${maskUin(token.uin)} 的 OneBot 端口/token 不完整`,
          hint: '在 SnowLuma 里确认 OneBot HTTP 与 WebSocket 服务已开启',
        }));
      } else {
        const target = chars.find((c) => c.id === String(currentCharacterId || '').trim()) || chars[0] || null;
        channels.push({
          characterId: target?.id || String(currentCharacterId || '').trim(),
          characterName: target?.name || '',
          uin: token.uin,
          uinMasked: maskUin(token.uin),
          wsUrl: `ws://${token.ws.host}:${token.ws.port}`,
          wsToken: token.ws.token,
          httpUrl: `http://${token.http.host}:${token.http.port}`,
          httpToken: token.http.token,
          ports: { http: token.http.port, ws: token.ws.port },
          host: token.http.host,
          source: 'legacy',
        });
      }
    } else if (tokenRows.length > 1) {
      issues.push(issue(QQ_CHANNEL_CODES.NOT_SET, {
        error: `SnowLuma 有 ${tokenRows.length} 个 QQ 号，但还没有角色在角色卡里填 QQ 号`,
        hint: '打开角色卡 →「对外资料」→ 填「这个角色用的 QQ 号」；每个角色只填一个号',
      }));
    }
  }

  // ④ 旧 config 兜底（没有 onebot_*.json 但 config 里还有 wsUrl/token）。
  if (claims.length === 0 && channels.length === 0 && tokenByUin.size === 0 && legacy) {
    const legacyUin = normalizeUin(legacy.uin);
    const wsUrl = String(legacy.wsUrl ?? '').trim();
    if (wsUrl) {
      const httpUrl = String(legacy.httpUrl ?? '').trim();
      const httpPort = Number(legacy.httpPort) || Number((/^https?:\/\/[^:]+:(\d+)/.exec(httpUrl) || [])[1]) || 0;
      const wsPort = Number(legacy.wsPort) || Number((/^wss?:\/\/[^:]+:(\d+)/.exec(wsUrl) || [])[1]) || 0;
      channels.push({
        characterId: String(currentCharacterId || '').trim(),
        characterName: chars.find((c) => c.id === String(currentCharacterId || '').trim())?.name || '',
        uin: legacyUin,
        uinMasked: legacyUin ? maskUin(legacyUin) : '',
        wsUrl,
        wsToken: String(legacy.wsToken ?? ''),
        httpUrl,
        httpToken: String(legacy.httpToken ?? ''),
        ports: { http: httpPort, ws: wsPort },
        host: '127.0.0.1',
        source: 'legacy',
      });
    }
  }

  // 稳定顺序：有 profile 映射的按 characterId 排前面；legacy 兜底排后面。
  channels = channels.slice().sort((a, b) => {
    if (a.source !== b.source) return a.source === 'profile' ? -1 : 1;
    return String(a.characterId).localeCompare(String(b.characterId));
  });
  const profileChannels = channels.filter((c) => c.source === 'profile');
  const primary = profileChannels[0] || channels[0] || null;
  const primaryUin = primary?.uin || normalizeUin(legacy?.uin) || '';

  return {
    version: 1,
    generatedAt: new Date(at).toISOString(),
    channels,
    issues,
    primaryUin: String(primaryUin || ''),
  };
}

export function channelOfCharacter(plan, characterId) {
  const id = String(characterId ?? '').trim();
  if (!id) return null;
  return (plan?.channels || []).find((c) => String(c.characterId) === id) || null;
}

export function channelOfUin(plan, uin) {
  const wanted = normalizeUin(uin);
  if (!wanted) return null;
  return (plan?.channels || []).find((c) => c.uin === wanted) || null;
}

/**
 * 运行态快照（写 data/state/qq-channels.json / GET 接口）：
 * **不包含 token、wsUrl、明文 uin**；只保留阶段五页面需要的字段。
 */
export function buildChannelSnapshot(plan, { now = Date.now, onlineByUin = null, errorsByUin = null, issues = null } = {}) {
  const at = typeof now === 'function' ? Number(now()) || Date.now() : (Number(now) || Date.now());
  const online = onlineByUin instanceof Map ? onlineByUin : new Map(Object.entries(onlineByUin || {}));
  const errors = errorsByUin instanceof Map ? errorsByUin : new Map(Object.entries(errorsByUin || {}));
  return {
    version: 1,
    updatedAt: new Date(at).toISOString(),
    channels: (plan?.channels || []).map((c) => ({
      characterId: String(c.characterId || ''),
      characterName: String(c.characterName || ''),
      uinMasked: String(c.uinMasked || maskUin(c.uin)),
      online: online.has(c.uin) ? online.get(c.uin) === true : false,
      httpPort: Number(c.ports?.http) || 0,
      wsPort: Number(c.ports?.ws) || 0,
      lastError: String(errors.get(c.uin) ?? c.lastError ?? '').slice(0, 300),
      source: c.source === 'legacy' ? 'legacy' : 'profile',
      primary: Boolean(plan?.primaryUin && c.uin === plan.primaryUin),
    })),
    issues: (Array.isArray(issues) ? issues : plan?.issues || []).map((item) => ({
      code: String(item?.code || ''),
      characterId: String(item?.characterId || ''),
      uinMasked: String(item?.uinMasked || ''),
      error: String(item?.error || ''),
      hint: String(item?.hint || ''),
    })),
  };
}
