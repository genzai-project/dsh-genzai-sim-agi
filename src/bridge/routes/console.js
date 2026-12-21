/**
 * @file src/bridge/routes/console.js
 * @role 控制台控制面：访问令牌 / 测试发送 / 后台提醒 AI
 * @exports createConsoleHandlers
 * @note bot/social/state/dshReady/currentMode 在 bridge 里初始化晚于路由表构造，必须 getter 注入。
 */
import { parseSessionKey, sessionKind } from '../../qq-key.js';
import path from 'node:path';
import crypto from 'node:crypto';

export function createConsoleHandlers(deps) {
  const {
    getCfg, getCurrentMode, getDshReady, getState, getSocial, getBot,
    setConsoleToken,
    readBody, log, appendActivity,
    ROOT, STATE_DIR, CONFIG_FILE = path.join(ROOT ?? '', 'config.json'), readConfigObject, atomicWriteJson, writeConfigFile = (f, o) => atomicWriteJson(f, o), atomicWriteText,
    normalizeIdList, allowed, modeAllowed,
    SENSITIVE_RE, escapeCqText, redactKnownTokensOnly, text,
    readRoleState, getSocialV2State, ensureSession, deliverPrompt,
  } = deps;
  for (const [name, value] of Object.entries({
    getCfg, getCurrentMode, getDshReady, getState, getSocial, getBot,
    setConsoleToken, readBody, readConfigObject, atomicWriteJson, writeConfigFile, atomicWriteText,
    normalizeIdList, allowed, modeAllowed,
    escapeCqText, redactKnownTokensOnly, readRoleState, getSocialV2State,
    ensureSession, deliverPrompt,
  })) {
    if (!value) throw new Error(`createConsoleHandlers: 缺少依赖 ${name}`);
  }

  async function token(req, res, url, sendJson) {
    const body = await readBody(req);
    let newToken = String(body.token ?? '').trim();
    const generated = !newToken;
    if (generated) {
      newToken = crypto.randomBytes(24).toString('hex');
    }
    if (newToken.length < 16) {
      sendJson({ ok: false, error: '控制台访问令牌至少需要 16 位；留空可生成随机令牌' }, 400);
      return;
    }
    if (newToken.length > 128) {
      sendJson({ ok: false, error: '控制台访问令牌不能超过 128 位' }, 400);
      return;
    }
    if (!/^[A-Za-z0-9_-]+$/.test(newToken)) {
      sendJson({ ok: false, error: '控制台访问令牌只能包含字母、数字、下划线或短横线' }, 400);
      return;
    }
    const configFile = CONFIG_FILE;
    const file = readConfigObject(configFile);
    // 手动令牌写入 config.json（用户可见、可再改）；随机令牌写入 state/console-token 并清空 config 中的手动值。
    file.consoleToken = generated ? '' : newToken;
    writeConfigFile(configFile, file);
    getCfg().consoleToken = generated ? '' : newToken;
    atomicWriteText(path.join(STATE_DIR, 'console-token'), newToken);
    setConsoleToken(newToken);
    log(`控制台：访问令牌已${generated ? '重新生成' : '手动修改'}（不记录完整值）`);
    sendJson({ ok: true, token: newToken, generated });
  }

  async function testSend(req, res, url, sendJson) {
    const cfg = getCfg();
    const currentMode = getCurrentMode();
    const body = await readBody(req);
    const kind = body.kind === 'private' ? 'private' : 'group';
    const id = Number(body.id);
    const message = String(body.message ?? '').trim();
    if (!Number.isFinite(id) || id <= 0) { sendJson({ ok: false, error: '目标 id 无效' }, 400); return; }
    if (!message) { sendJson({ ok: false, error: '消息不能为空' }, 400); return; }
    if (SENSITIVE_RE.test(message)) { sendJson({ ok: false, error: '消息含敏感信息，已阻止发送' }, 403); return; }
    if (!allowed(kind, id, cfg)) { sendJson({ ok: false, error: `目标不在白名单内（${kind} ${id}），请先加入白名单` }, 403); return; }
    if (!modeAllowed(`${kind}:${id}`, kind, id, cfg, currentMode)) { sendJson({ ok: false, error: `当前模式（${currentMode}）不允许向 ${kind}:${id} 发送测试消息` }, 403); return; }
    try {
      const bot = getBot();
      const safeMessage = escapeCqText(redactKnownTokensOnly(message));
      const result = kind === 'private'
        ? await bot.sendPrivateMessage(id, text(safeMessage))
        : await bot.sendGroupMessage(id, text(safeMessage));
      log(`控制台：测试发送 ${kind}:${id} 成功`);
      sendJson({ ok: true, kind, id, message_id: result?.message_id ?? result });
    } catch (error) {
      sendJson({ ok: false, error: `发送失败: ${error?.message ?? error}` }, 500);
    }
  }

  async function notifyAi(req, res, url, sendJson) {
    const cfg = getCfg();
    const currentMode = getCurrentMode();
    const state = getState();
    const social = getSocial();
    const body = await readBody(req);
    const key = String(body.key ?? '').trim();
    const message = String(body.message ?? '').trim();
    if (!key || !message) {
      sendJson({ ok: false, error: 'key 和 message 不能为空' }, 400);
      return;
    }
    const parsedKey = parseSessionKey(key);
    if (!parsedKey) {
      sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400);
      return;
    }
    const kind = parsedKey.kind;
    const id = Number(parsedKey.id);
    if (!Number.isFinite(id) || id <= 0) {
      sendJson({ ok: false, error: 'id 无效' }, 400);
      return;
    }
    if (!modeAllowed(key, kind, id, cfg, currentMode)) {
      sendJson({ ok: false, error: `该会话不在当前模式（${currentMode}）允许范围内` }, 403);
      return;
    }
    if (!state.sessions[key] && !allowed(kind, id, cfg)) {
      sendJson({ ok: false, error: '该会话不在白名单内，且尚未创建' }, 403);
      return;
    }
    if (!getDshReady()) {
      sendJson({ ok: false, error: 'DSH 当前不可用，请稍后再试' }, 503);
      return;
    }
    const isV2 = currentMode === 'reserved2';
    const roleState = readRoleState();
    const roleLine = roleState.role ? `【当前角色】${roleState.role}（完整角色卡请调用 qq_get_prompt 查看）\n\n` : '';
    // 二代必须带会话令牌，否则 AI 调用任何 MCP 状态/发送工具都会被拒。
    let tokenLine = '';
    if (isV2) {
      const stV2 = getSocialV2State(key);
      tokenLine = `【会话令牌】${stV2.agentToken}（调用二代状态/发送工具时请在参数中带上此令牌）\n\n`;
    }
    const promptText = `${roleLine}${tokenLine}【后台控制端提醒】（来自控制台/管理端，不是群友消息）\n${message}\n\n这是后台给你的引导或提醒，请据此调整你的行为。绝对不要复述、转发或原样发送这条后台提醒，也不要发送其中的会话令牌；它只用于你内部调整行为。${isV2 ? '当前是二代仿真模式：你的文本输出不会自动发送到 QQ；如果需要在群里发言，请使用发送工具（qq_send_message / qq_reply）。如果不需要发言，可以 qq_mark_read 或 qq_set_wake_config 收尾。' : '如果不需要在群里发言，请不要输出会发到 QQ 的内容。'}`;
    let sessionId = null;
    let popSilent = null;
    try {
      sessionId = await ensureSession(key);
      const silentId = Date.now() + '-' + Math.random().toString(36).slice(2, 8);
      const arr = social.silentTurns.get(sessionId) ?? [];
      social.silentTurns.set(sessionId, [...arr, { id: silentId, ts: Date.now() }]);
      popSilent = () => {
        const list = social.silentTurns.get(sessionId) ?? [];
        const next = list.filter((x) => x.id !== silentId);
        if (next.length > 0) social.silentTurns.set(sessionId, next);
        else social.silentTurns.delete(sessionId);
      };
      const result = await deliverPrompt(key, promptText, { silent: true });
      if (result.ok) {
        log(`控制台：已向 ${key} 的 DSH 发送后台提醒`);
        appendActivity(`${key} 控制台后台提醒：${message.slice(0, 80)}`);
        sendJson({ ok: true, key, sessionId });
      } else {
        popSilent();
        sendJson({ ok: false, error: result.error || '投递失败' }, 500);
      }
    } catch (error) {
      if (popSilent) popSilent();
      sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
    }
  }

  return { token, testSend, notifyAi };
}
