import { parseSessionKey, sessionKind } from '../../qq-key.js';
/**
 * @file src/bridge/routes/notifications.js
 * @role 旧控制台辅助端点：authorize/read、notify/owner、notice/timeout
 * @exports createNotificationRoutes
 * @note bot 晚初始化，必须 getBot() 注入。
 */
export function createNotificationRoutes(deps) {
  const {
    getCfg, getCurrentMode, readBody, agentTokenOk, modeAllowed,
    redactKnownTokensOnly, readLimitMutes, readBiliTimeoutMutes,
    LIMIT_MUTE_FILE, atomicWriteJson, gateEvents,
    getBot, withTimeout, text, escapeCqText, SEND_TIMEOUT_MS, log, SENSITIVE_RE,
  } = deps;
  for (const [name, value] of Object.entries({
    getCfg, getCurrentMode, readBody, agentTokenOk, modeAllowed,
    redactKnownTokensOnly, readLimitMutes, readBiliTimeoutMutes,
    LIMIT_MUTE_FILE, atomicWriteJson, gateEvents,
    getBot, withTimeout, text, escapeCqText, SEND_TIMEOUT_MS, log, SENSITIVE_RE,
  })) {
    if (!value) throw new Error(`createNotificationRoutes: 缺少依赖 ${name}`);
  }

  async function authorizeRead(req, res, url, sendJson) {
    const cfg = getCfg();
    const currentMode = getCurrentMode();
    const body = await readBody(req);
    const key = String(body.key ?? '').trim();
    const token = String(body.token ?? '').trim();
    const parsedKey = parseSessionKey(key);
    if (!parsedKey) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
    if (!token || !agentTokenOk(key, token)) {
      // 空 token 一律拒绝：该端点对 agent 流量开放（见 startConsoleServer 里的
      // agent 白名单），而 MCP 的 agentApi 总是带着真实控制台令牌，
      // 所以「不传 token 就跳过校验」等于把它变成免鉴权端点。
      sendJson({ ok: false, error: token ? 'agent token 无效' : '缺少会话令牌；旧只读工具在需要令牌的模式下不可用，请改用带会话令牌的 v2 读工具' }, 403);
      return;
    }
    const kind = parsedKey.kind;
    const id = Number(parsedKey.id);
    if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
      sendJson({ ok: false, error: '当前模式不允许读取该会话' }, 403);
      return;
    }
    sendJson({ ok: true, key });
  }

  async function notifyOwner(req, res, url, sendJson) {
    const cfg = getCfg();
    if (req.headers['x-agent-token']) {
      sendJson({ ok: false, code: 'NOTIFY_CONSOLE_ONLY', error: '管理员通知只允许控制台调用', hint: '在设置页测试，或由 B站 推送进程携带控制台令牌调用' }, 403);
      return;
    }
    const body = await readBody(req);
    const owner = String(cfg.ownerQQ ?? '').trim();
    if (!owner) {
      sendJson({ ok: false, code: 'NOTIFY_OWNER_MISSING', error: '未配置管理员 QQ（ownerQQ）', hint: '先到设置页填写管理员 QQ，再重试' }, 400);
      return;
    }
    const message = redactKnownTokensOnly(String(body.message ?? '').trim());
    const title = String(body.title ?? '').trim().slice(0, 80);
    if (!message) {
      sendJson({ ok: false, code: 'NOTIFY_EMPTY', error: '通知正文为空', hint: '发送前检查日记摘要；空内容不推送' }, 400);
      return;
    }
    if (message.length > 4000) {
      sendJson({ ok: false, code: 'NOTIFY_TOO_LONG', error: `通知正文过长（${message.length} 字，上限 4000）`, hint: '只推摘要，不要推整篇日记' }, 400);
      return;
    }
    if (SENSITIVE_RE.test(message)) {
      sendJson({ ok: false, code: 'NOTIFY_SENSITIVE', error: '通知正文疑似含敏感信息，已阻止发送', hint: '检查日记里是否带路径/令牌；去掉后再推' }, 403);
      return;
    }
    const fullText = title && title !== '通知' ? `【${title}】\n${message}` : message;
    try {
      const sent = await withTimeout(getBot().sendPrivateMessage(Number(owner), text(escapeCqText(fullText))), SEND_TIMEOUT_MS, 'QQ 管理员通知');
      log(`控制台：管理员通知已私聊 ${owner}`);
      sendJson({ ok: true, owner, messageId: sent?.message_id ?? null });
    } catch (error) {
      const detail = String(error?.message ?? error);
      log(`控制台：管理员通知发送失败：${detail}`);
      sendJson({
        ok: false,
        code: 'NOTIFY_SEND_FAILED',
        error: `QQ 推送失败：${detail}`,
        hint: '确认 SnowLuma/QQ 在线、管理员 QQ 未把机器人拉黑；QQ 桥接未运行时先启动桥接',
      }, 502);
    }
  }

  async function noticeTimeout(req, res, url, sendJson) {
    if (req.headers['x-agent-token']) {
      sendJson({ ok: false, code: 'TIMEOUT_NOTICE_CONSOLE_ONLY', error: '超时提醒只允许控制台调用', hint: '由 B站 notify 进程携带 x-console-token 调用；AI 不应使用该接口' }, 403);
      return;
    }
    const body = await readBody(req);
    const rawCode = String(body.code ?? '').trim();
    if (!rawCode) {
      sendJson({ ok: false, code: 'TIMEOUT_CODE_REQUIRED', error: '超时提醒缺少 code', hint: '调用方必须带具体错误码（如 QQ_NOTIFY_TIMEOUT），否则不同来源会共用一个静音键' }, 400);
      return;
    }
    const code = rawCode.slice(0, 80);
    const message = redactKnownTokensOnly(String(body.message ?? '操作超时').trim()).slice(0, 300);
    const hint = redactKnownTokensOnly(String(body.hint ?? '').trim()).slice(0, 300);
    const source = String(body.source ?? '').trim().slice(0, 120);
    const mutes = readLimitMutes();
    if (mutes.muted?.[code] || readBiliTimeoutMutes().includes(code)) {
      sendJson({ ok: true, muted: true, code });
      return;
    }
    const key = `timeout:${code}:${source}`;
    const nowMs = Date.now();
    if (nowMs - Number(mutes.lastAt?.[key] || 0) < 60 * 60 * 1000) {
      sendJson({ ok: true, skipped: 'throttled', code });
      return;
    }
    mutes.lastAt = { ...(mutes.lastAt || {}), [key]: nowMs };
    atomicWriteJson(LIMIT_MUTE_FILE, mutes);
    try {
      gateEvents.record({
        level: 'L1',
        gate: 'timeout',
        kind: 'fault',
        event: code,
        action: 'failed',
        subject: { source },
        reason: { code, message },
        impact: '这次操作没有完成；如果反复出现，可能是桥接/QQ/DSH 或外部服务响应慢。',
        recommendation: hint || '打开错误报告查看；确认桥接/QQ 在线；仍失败时重启对应进程。',
        confidence: 'confirmed',
        dedupeKey: key,
        evidence: { source },
      });
    } catch {}
    sendJson({ ok: true, reported: true, code });
  }

  return { authorizeRead, notifyOwner, noticeTimeout };
}
