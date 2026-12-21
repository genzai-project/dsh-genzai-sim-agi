#!/usr/bin/env node
/**
 * @file src/bridge/chat-support.js
 * @role QQ 群目录与引用解析（成员名片/成员集合/群资料/引用消息，都带 TTL 缓存）+ 反馈与工具调用日志
 *       （写入前脱敏、按日志内容开关裁剪）。`src/bridge.js` 只留 `createChatSupport({...})` 装配一次。
 * @exports createChatSupport
 * @note 引用解析的归属校验与失败缓存语义逐字不变（跨会话读取一律拒绝）。
 * @note 跨 realm：bot/cfg 用取值器；fs/logger/脱敏/群策略归一化全部注入。
 */
export function createChatSupport(deps) {
  const {
    fs, log, cfg, getBot, segmentsToText, parseSessionKey, fishGroupNames,
    FEEDBACK_FILE, TOOL_LOG_FILE, GROUP_POLICY_FILE, STATE_DIR,
    readJsonSafe, atomicWriteJson, redactSensitiveText, readLogContentMode, redactForLog,
    createCappedLogger, truncateText, normalizeGroupPolicy, groupTier,
  } = deps;

    // QQ 群成员名片/昵称缓存：@ 段解析用，避免每条消息都调一次 OneBot API。
    const groupMetaCache = new Map(); // groupId -> { memberCount, name, ts }
    const groupMemberNameCache = new Map(); // `groupId:userId` -> { name, ts }
    const GROUP_MEMBER_NAME_TTL_MS = 5 * 60 * 1000;
    function pruneGroupMemberNameCache() {
      const now = Date.now();
      for (const [k, v] of groupMemberNameCache) {
        if (now - v.ts > GROUP_MEMBER_NAME_TTL_MS) groupMemberNameCache.delete(k);
      }
      if (groupMemberNameCache.size > 2000) {
        const keys = [...groupMemberNameCache.keys()].slice(0, groupMemberNameCache.size - 2000);
        for (const k of keys) groupMemberNameCache.delete(k);
      }
    }
    // 群成员集合缓存：用于「拍一拍目标必须是本群成员」的校验。
    // 不校验的话，群友只要让 AI 传一个任意 QQ 号，桥接就会向网关发 group_poke，
    // 等于把机器人账号变成任意 QQ 号的探测/骚扰工具（工具描述里承诺了白名单约束）。
    const groupMemberIdsCache = new Map(); // groupId -> { ids:Set<string>, ts }
    const GROUP_MEMBER_IDS_TTL_MS = 60 * 1000;
    async function assertGroupMember(groupId, userId) {
      const gid = String(groupId);
      const uid = String(userId);
      let cached = groupMemberIdsCache.get(gid);
      if (!cached || Date.now() - cached.ts > GROUP_MEMBER_IDS_TTL_MS) {
        let list;
        try {
          list = await getBot().getGroupMemberList(Number(gid));
        } catch (error) {
          // 失败即拒绝（fail-closed）：宁可拍不出去，也不要绕过校验。
          return `无法获取群 ${gid} 的成员列表：${error?.message ?? error}`;
        }
        const members = Array.isArray(list) ? list : (list?.data ?? []);
        const ids = new Set(members.map((m) => String(m?.user_id ?? '')).filter(Boolean));
        if (!ids.size) return `群 ${gid} 的成员列表为空，无法校验拍一拍目标`;
        cached = { ids, ts: Date.now() };
        groupMemberIdsCache.set(gid, cached);
        if (groupMemberIdsCache.size > 50) {
          for (const [k, v] of groupMemberIdsCache) {
            if (Date.now() - v.ts > 10 * 60 * 1000) groupMemberIdsCache.delete(k);
          }
        }
      }
      return cached.ids.has(uid) ? null : `QQ ${uid} 不是群 ${gid} 的成员，已拒绝拍一拍`;
    }

    async function resolveGroupMemberName(groupId, userId, channel = null) {
      const key = `${String(groupId)}:${String(userId)}`;
      const hit = groupMemberNameCache.get(key);
      if (hit && Date.now() - hit.ts < GROUP_MEMBER_NAME_TTL_MS) return hit.name;
      const botClient = channel?.bot || getBot();
      if (!botClient) return null;
      try {
        // 优先精确查询单个成员（快，适合单条 @）
        let name = null;
        try {
          const info = await botClient.getGroupMemberInfo(Number(groupId), Number(userId));
          name = info?.card || info?.nickname || null;
        } catch {}
        if (name) {
          groupMemberNameCache.set(key, { name, ts: Date.now() });
          pruneGroupMemberNameCache();
          return name;
        }
        // 回退：拉一次整群成员列表并建立整组缓存（兼容未实现 get_group_member_info 的网关）
        const list = await botClient.getGroupMemberList(Number(groupId));
        const members = Array.isArray(list) ? list : (list?.data ?? []);
        const now = Date.now();
        for (const m of members) {
          const n = m?.card || m?.nickname || null;
          if (n) groupMemberNameCache.set(`${String(groupId)}:${String(m.user_id)}`, { name: n, ts: now });
        }
        pruneGroupMemberNameCache();
        name = groupMemberNameCache.get(key)?.name ?? null;
        return name;
      } catch {
        return null;
      }
    }

    // QQ 引用/回复解析缓存：messageId -> { sender, text, ts }，避免每条引用都调一次 OneBot API。
    const replyInfoCache = new Map(); // `kind:convId:messageId` -> { info, ts }
    const REPLY_INFO_TTL_MS = 10 * 60 * 1000;
    const REPLY_NEGATIVE_TTL_MS = 5 * 1000; // 失败/归属缺失只短缓存，避免一次瞬时抖动导致长时间解析失败
    function pruneReplyInfoCache() {
      if (replyInfoCache.size <= 1000) return;
      const now = Date.now();
      for (const [k, v] of replyInfoCache) {
        if (now - v.ts > REPLY_INFO_TTL_MS) replyInfoCache.delete(k);
      }
      if (replyInfoCache.size > 1000) {
        const oldestKey = replyInfoCache.keys().next().value;
        if (oldestKey !== undefined) replyInfoCache.delete(oldestKey);
      }
    }
    async function resolveReplyInfo(kind, convId, messageId, selfId = null, channel = null) {
      pruneReplyInfoCache();
      const cacheKey = `${channel?.uin || ''}:${kind}:${String(convId)}:${String(messageId)}`;
      const hit = replyInfoCache.get(cacheKey);
      if (hit && Date.now() - hit.ts < (hit.info ? REPLY_INFO_TTL_MS : REPLY_NEGATIVE_TTL_MS)) return hit.info;
      const botClient = channel?.bot || getBot();
      if (!botClient) return null;
      try {
        const numericId = Number(messageId);
        if (!Number.isSafeInteger(numericId)) {
          log(`引用消息 id 超出安全整数范围，拒绝解析: ${messageId}`);
          replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
          return null;
        }
        const raw = await botClient.getMessage(numericId);
        if (!raw) {
          replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
          return null;
        }
        // 消息归属校验：防止跨会话读取其他群/私聊消息。
        // 若网关返回的 raw 对象连归属字段都缺失，则视为无法确认归属，拒绝返回内容。
        if (kind === 'group') {
          const rawGroup = raw.group_id ?? raw.groupId;
          if (rawGroup == null) {
            replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
            return null;
          }
          if (String(rawGroup) !== String(convId)) {
            replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
            return null;
          }
        } else {
          const rawUser = raw.user_id ?? raw.userId ?? raw.sender?.user_id;
          const rawGroup = raw.group_id ?? raw.groupId;
          // 私聊消息必须同时满足：没有群归属，且发送者匹配。防止用群消息 id 跨会话读取。
          if (rawGroup != null) {
            replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
            return null;
          }
          if (rawUser == null) {
            replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
            return null;
          }
          if (String(rawUser) !== String(convId) && !(selfId != null && String(rawUser) === String(selfId))) {
            replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
            return null;
          }
        }
        const sender = raw.sender?.card || raw.sender?.nickname || String(raw.sender?.user_id ?? raw.user_id ?? '未知');
        const text = await segmentsToText(raw.message ?? [], {
          resolveAtName: kind === 'group' ? (qq) => resolveGroupMemberName(convId, qq) : null,
          includeReply: false
        });
        const senderUserId = raw.sender?.user_id ?? raw.user_id ?? null;
        const info = {
          sender: String(sender ?? ''),
          text: String(text ?? '').slice(0, 200),
          userId: senderUserId != null ? String(senderUserId) : null
        };
        replyInfoCache.set(cacheKey, { info, ts: Date.now() });
        return info;
      } catch (error) {
        log('解析引用消息失败:', error?.message ?? error);
        replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
        return null;
      }
    }

    // 发送引用时解析目标：支持真实 QQ message_id，也支持 recentMessages 里的 seq（自动映射到真实 messageId）。
    async function resolveReplyTargetV2(st, kind, convId, ref) {
      const refStr = String(ref ?? '').trim();
      if (!refStr) return null;
      const found = Array.isArray(st?.recentMessages) ? st.recentMessages.find((m) => m && String(m.seq) === refStr) : null;
      // 若 ref 命中本地 seq，且本地存有真实 messageId，优先按 seq 映射，避免与真实 id 冲突。
      if (found && found.messageId && String(found.messageId) !== refStr) {
        const realId = String(found.messageId);
        const realInfo = await resolveReplyInfo(kind, convId, realId);
        return {
          info: realInfo || {
            sender: String(found.sender || ''),
            text: String(found.text || found.plain || '').slice(0, 200),
            userId: null,
            messageId: realId,
            seq: found.seq
          },
          messageId: realId
        };
      }
      let info = await resolveReplyInfo(kind, convId, refStr);
      if (info) return { info, messageId: refStr };
      if (found && found.messageId) {
        const realId = String(found.messageId);
        const realInfo = await resolveReplyInfo(kind, convId, realId);
        return {
          info: realInfo || {
            sender: String(found.sender || ''),
            text: String(found.text || found.plain || '').slice(0, 200),
            userId: null,
            messageId: realId,
            seq: found.seq
          },
          messageId: realId
        };
      }
      return null;
    }

    // 判断当前消息是否“引用/回复了机器人自己”：若是，则桥接层也把它当作直接对 AI 说。
    async function isQuoteTargetSelf(message, kind, id, selfId) {
      if (!Array.isArray(message) || selfId == null) return false;
      for (const seg of message) {
        if (seg?.type === 'reply' && seg.data?.id != null) {
          const info = await resolveReplyInfo(kind, id, String(seg.data.id), selfId);
          if (info?.userId && String(info.userId) === String(selfId)) return true;
        }
      }
      return false;
    }

    // ── 二代仿真模式（reserved2）唤醒调度 ──────────────────────────────────
    function readFeedbackEntries() {
      const data = readJsonSafe(FEEDBACK_FILE, []);
      return Array.isArray(data) ? data : [];
    }

    function appendFeedbackEntry(entry) {
      const safeEntry = {
        ...entry,
        ...(typeof entry?.message === 'string' ? { message: redactSensitiveText(entry.message) } : {})
      };
      const list = readFeedbackEntries();
      list.push(safeEntry);
      if (list.length > 500) list.splice(0, list.length - 500);
      atomicWriteJson(FEEDBACK_FILE, list);
    }

    function readToolLog(limit = 200) {
      try {
        const raw = fs.readFileSync(TOOL_LOG_FILE, 'utf8');
        const lines = raw.split('\n').filter(Boolean);
        const parsed = [];
        for (const line of lines.slice(-Math.max(1, Math.min(1000, Number(limit) || 200)))) {
          try { parsed.push(JSON.parse(line)); } catch {}
        }
        return parsed;
      } catch {
        return [];
      }
    }

    const appendToolLogFile = createCappedLogger(TOOL_LOG_FILE, 2000);

    function appendToolLog(entry) {
      try {
        const safeEntry = { ...entry };
        if (typeof safeEntry.error === 'string') safeEntry.error = redactSensitiveText(safeEntry.error);
        if (typeof safeEntry.args === 'string') {
          let parsed = safeEntry.args;
          let parsedOk = false;
          for (let i = 0; i < 4; i++) {
            try {
              const next = JSON.parse(parsed);
              parsed = next;
              parsedOk = true;
              if (typeof next !== 'string') break;
            } catch {
              break;
            }
          }
          if (parsedOk) {
            safeEntry.args = JSON.stringify(redactSensitive(parsed));
          } else {
            safeEntry.args = redactSensitiveText(safeEntry.args);
          }
        }
        // P15-R3：日志内容开关（默认 off）。工具参数/结果是最容易落进聊天原文的地方，
        // 关掉后只留「哪个工具、成功没成功、多久」，长度仍保留，便于排错。
        const logMode = readLogContentMode(STATE_DIR);
        if (logMode !== 'full') {
          if (typeof safeEntry.args === 'string') safeEntry.args = redactForLog(safeEntry.args, logMode);
          if (typeof safeEntry.result === 'string') safeEntry.result = redactForLog(safeEntry.result, logMode);
          if (typeof safeEntry.output === 'string') safeEntry.output = redactForLog(safeEntry.output, logMode);
        }
        // 用内存计数上限的追加器：不再「append 完再读回整个文件数行数」——
        // 那个写法在 2000 行（约 650KB）时单次要 15ms，而每次工具调用要写两条。
        appendToolLogFile(`${JSON.stringify(safeEntry)}\n`);
      } catch (error) {
        log('写入工具调用日志失败:', error?.message ?? error);
      }
    }

    const SENSITIVE_ARG_KEYS = new Set(['token', 'authorization', 'password', 'passwd', 'secret', 'apikey', 'api_key', 'accesskey', 'access_key', 'accesstoken', 'access_token', 'cookie', 'session', 'privatekey', 'private_key', 'clientsecret', 'client_secret', 'refreshtoken', 'refresh_token', 'x-agent-token', 'x_agent_token']);
    function redactSensitive(obj) {
      if (Array.isArray(obj)) return obj.map(redactSensitive);
      if (obj && typeof obj === 'object') {
        // 用无原型对象承接，避免日志脱敏时被 __proto__ 等键触发原型链污染。
        const out = Object.create(null);
        for (const [k, v] of Object.entries(obj)) {
          const key = String(k).toLowerCase();
          if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
          out[k] = SENSITIVE_ARG_KEYS.has(key) ? '***' : redactSensitive(v);
        }
        return out;
      }
      if (typeof obj === 'string') return redactSensitiveText(obj);
      return obj;
    }

    function sanitizeToolArgs(args) {
      if (args === undefined || args === null) return null;
      let parsed = args;
      // DSH 的 tool/call arguments 经常是 JSON 字符串（甚至双层转义），逐层解析后再递归脱敏，避免 token 明文落盘。
      for (let i = 0; i < 4; i++) {
        if (typeof parsed !== 'string') break;
        try {
          const next = JSON.parse(parsed);
          parsed = next;
          if (typeof next !== 'string') break;
        } catch {
          break;
        }
      }
      const safe = redactSensitive(parsed);
      let text;
      try { text = JSON.stringify(safe); } catch { text = String(safe); }
      if (text.length > 2000) text = truncateText(text, 2000) + '…(truncated)';
      return text;
    }

    let groupPolicyCache = { key: '', value: normalizeGroupPolicy() };
    function readGroupPolicy() {
      try {
        const stat = fs.statSync(GROUP_POLICY_FILE);
        const key = `${stat.mtimeMs}:${stat.size}`;
        if (groupPolicyCache.key === key) return groupPolicyCache.value;
        const raw = JSON.parse(fs.readFileSync(GROUP_POLICY_FILE, 'utf8'));
        groupPolicyCache = { key, value: normalizeGroupPolicy(raw) };
        return groupPolicyCache.value;
      } catch {
        return normalizeGroupPolicy();
      }
    }

    async function ensureGroupMeta(groupId, channel = null) {
      const gid = String(groupId ?? '');
      if (!gid) return null;
      const hit = groupMetaCache.get(gid);
      if (hit && Date.now() - hit.ts < 10 * 60 * 1000) return hit;
      const botClient = channel?.bot || getBot();
      if (!botClient) return null;
      try {
        const info = await botClient.getGroupInfo(Number(gid));
        const meta = {
          memberCount: Number(info?.member_count ?? info?.memberCount ?? 0) || 0,
          name: String(info?.group_name ?? info?.groupName ?? '').trim(),
          ts: Date.now(),
        };
        groupMetaCache.set(gid, meta);
        if (groupMetaCache.size > 100) {
          for (const [k, v] of groupMetaCache) if (Date.now() - v.ts > 30 * 60 * 1000) groupMetaCache.delete(k);
        }
        return meta;
      } catch {
        groupMetaCache.set(gid, { memberCount: 0, name: '', ts: Date.now() });
        return null;
      }
    }

    function groupProfile(key, st) {
      const parsedGroup = parseSessionKey(key);
      if (parsedGroup?.kind !== 'group') return { tier: 'small', large: false, source: 'not-group', memberCount: 0, activityCount: 0 };
      const meta = groupMetaCache.get(parsedGroup.id) || null;
      const policy = readGroupPolicy();
      const activityCount = Array.isArray(st?.recentMessages)
        ? st.recentMessages.filter((msg) => msg && !msg.isSelf && Date.now() - Number(msg.time || 0) <= policy.activeWindowMs).length
        : 0;
      const tier = groupTier({ key, memberCount: meta?.memberCount || 0, activityCount, policy });
      return { ...tier, name: meta?.name || '', memberCount: meta?.memberCount || 0, activityCount };
    }

    function groupNameForMemory(key) {
      const parsed = parseSessionKey(key);
      if (parsed?.kind !== 'group') return '';
      return String(groupMetaCache.get(parsed.id)?.name || fishGroupNames.get(parsed.id) || '').trim();
    }
  return {
    pruneGroupMemberNameCache, assertGroupMember, resolveGroupMemberName, pruneReplyInfoCache,
    resolveReplyInfo, resolveReplyTargetV2, isQuoteTargetSelf,
    readFeedbackEntries, appendFeedbackEntry, readToolLog, appendToolLog, redactSensitive, sanitizeToolArgs,
    readGroupPolicy, ensureGroupMeta, groupProfile, groupNameForMemory,
    setGroupPolicyCache: (value) => { groupPolicyCache = value; },
  };
}
