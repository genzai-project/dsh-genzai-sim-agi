/**
 * @file src/bridge/routes/owner-delivery.js
 * @role QQ 交付路由（P41-R3）：AI 通道 /api/socialV2/deliver + 控制台 /api/socialV2/deliveries
 * @exports createOwnerDeliveryRoutes
 * @depends ../../owner-delivery.js（纯规则）；IO 与发送全部由 bridge 注入
 * @note 四道锁（P41-PLAN §3.3）：只 QQ 身份、只主人私聊、只清单产物、路径/类型写死。
 *       控制台手动发是唯一“任意路径”入口，但只认控制台令牌（console-server 已拦 agent token）。
 */
import {
  normalizeDeliveryConfig, deliveryError,
  formatPendingList, formatReceipt, formatBytes, parseItemRef,
} from '../../owner-delivery.js';
import { legacySessionKey } from '../../qq-key.js';

const STATUS_BY_CODE = Object.freeze({
  DELIVERY_DISABLED: 403,
  DELIVERY_OWNER_ONLY: 403,
  DELIVERY_NO_OWNER: 400,
  DELIVERY_NO_CHARACTER: 409,
  DELIVERY_ITEM_REQUIRED: 400,
  DELIVERY_ITEM_NOT_FOUND: 400,
  DELIVERY_FILE_MISSING: 400,
  DELIVERY_TYPE_DENIED: 400,
  DELIVERY_TOO_LARGE: 400,
  DELIVERY_PATH_DENIED: 403,
  DELIVERY_SENSITIVE: 403,
  DELIVERY_ALREADY_SENT: 409,
  DELIVERY_RATE_LIMITED: 429,
  DELIVERY_QQ_OFFLINE: 502,
  DELIVERY_SEND_FAILED: 502,
  DELIVERY_URL_DENIED: 400,
  DELIVERY_NOT_IMAGE: 400,
});

function statusFor(error) {
  return STATUS_BY_CODE[String(error?.code ?? '')] || 400;
}

export function createOwnerDeliveryRoutes(deps) {
  const {
    getCfg, readBody, log, appendActivity,
    principalFor, requireCapability, toolEnabled = () => true,
    currentCharacterDir, characterDirForKey = null, workspaceRoot = () => process.cwd(),
    listPending, inspectItem, recordDelivery, recordFailure, findDelivered,
    rateCheck, commitSendTime, recentRecords,
    fetchWebImage, deleteTempFile,
    sendAttachment, isConnectionError = () => false,
    // P75-R4（D5-BP74-02）：生命闸门（可选；console-boot 注入共享 routeLifeGate）。只对发送动作调用。
    lifeGate = null,
  } = deps;
  for (const [name, value] of Object.entries({
    getCfg, readBody, principalFor, requireCapability, currentCharacterDir,
    listPending, inspectItem, recordDelivery, recordFailure, findDelivered,
    rateCheck, commitSendTime, recentRecords, fetchWebImage, deleteTempFile,
    sendAttachment,
  })) {
    if (!value) throw new Error(`createOwnerDeliveryRoutes: 缺少依赖 ${name}`);
  }

  function deliveryCfg() {
    return normalizeDeliveryConfig(getCfg()?.socialV2?.delivery ?? {});
  }

  function ownerQQ() {
    return String(getCfg()?.ownerQQ ?? '').trim();
  }

  function fail(sendJson, error, status = 0) {
    sendJson({ ok: false, code: error.code || 'DELIVERY_FAILED', error: error.error || '交付失败', hint: error.hint || '', ...(error.retryAfterMs ? { retryAfterMs: error.retryAfterMs } : {}) }, status || statusFor(error));
  }

  /** 发送一件已校验的文件；失败按连接/非连接分类记录。 */
  async function sendRecord(chDir, cfg, record, by) {
    const now = Date.now();
    try {
      const result = await sendAttachment({ kind: record.kind, filePath: record.path, name: record.name });
      commitSendTime(chDir, now);
      recordDelivery(chDir, { ...record, messageId: result?.messageId ?? '', via: result?.via ?? 'file', by, sentAt: now });
      try {
        appendActivity(`${record.itemId || record.name} [交付] 发送${record.kind || '文件'} ${record.name}（${formatBytes(record.bytes)}）by ${by}`);
      } catch {}
      return { ok: true, result, record: { ...record, messageId: result?.messageId ?? '', via: result?.via ?? 'file', by, sentAt: now } };
    } catch (error) {
      const message = String(error?.message ?? error).slice(0, 300);
      try { log(`[交付] 发送失败 ${record.name}：${message}`); } catch {}
      const connection = isConnectionError(error);
      try { recordFailure(chDir, record.itemId || record.name, message); } catch {}
      return {
        ok: false,
        error: deliveryError(connection ? 'DELIVERY_QQ_OFFLINE' : 'DELIVERY_SEND_FAILED', message),
        connection,
      };
    }
  }

  async function listForModel(chDir, cfg, sendJson) {
    const pending = listPending({ characterDir: chDir, cfg, now: Date.now(), workspaceRoot: workspaceRoot() });
    const config = deliveryCfg();
    sendJson({
      ok: true,
      action: 'list',
      count: pending.items.length,
      text: formatPendingList(pending.items, config),
      items: pending.items.map((item) => ({
        item: item.itemId, kind: item.kind, name: item.name, bytes: item.bytes, source: item.source, at: item.at,
      })),
      skipped: pending.skipped,
    });
  }

  async function parseBody(req) {
    const raw = await readBody(req);
    if (typeof raw === 'string') {
      try { return JSON.parse(raw || '{}'); } catch { return null; }
    }
    return raw && typeof raw === 'object' ? raw : {};
  }

  /** AI 通道：QQ 角色在主人私聊里调用。 */
  async function agentDeliver(req, res, url, sendJson) {
    const cfg = getCfg();
    const body = await parseBody(req);
    if (!body) { sendJson({ ok: false, code: 'DELIVERY_JSON', error: '请求体不是合法 JSON' }, 400); return; }
    const action = String(body.action ?? 'list').trim().toLowerCase();
    const key = String(body.key ?? '').trim();
    const token = String(req.headers['x-agent-token'] ?? '').trim();
    const config = deliveryCfg();
    if (!config.enabled) { fail(sendJson, deliveryError('DELIVERY_DISABLED', '交付总闸关着')); return; }
    if (!toolEnabled('sendFile')) { fail(sendJson, deliveryError('DELIVERY_DISABLED', '交付工具开关关着')); return; }
    const owner = ownerQQ();
    if (!owner) { fail(sendJson, deliveryError('DELIVERY_NO_OWNER', '没有配置管理员 QQ（ownerQQ）')); return; }
    if (!key) { sendJson({ ok: false, code: 'DELIVERY_KEY_REQUIRED', error: '缺少 key' }, 400); return; }
    // P59-R11：新键 `qq:<uin>:private:<ownerQQ>` 也算主人私聊（只按 kind+id 比较，不认前缀）。
    const ownerPrivateKey = `private:${owner}`;
    if (legacySessionKey(key) !== ownerPrivateKey) {
      fail(sendJson, deliveryError('DELIVERY_OWNER_ONLY', `只能发给主人私聊（${ownerPrivateKey}），当前是 ${key}`));
      return;
    }
    if (!token) { sendJson({ ok: false, code: 'DELIVERY_TOKEN_REQUIRED', error: '缺少会话令牌' }, 403); return; }
    let principal = null;
    try { principal = principalFor(key, token); } catch { principal = null; }
    if (!principal || principal.id !== 'qq') {
      sendJson({ ok: false, code: 'DELIVERY_PRINCIPAL', error: '会话令牌无效或不是 QQ 会话' }, 403);
      return;
    }
    const cap = requireCapability(principal, 'qq.send');
    if (!cap.ok) { sendJson(cap, cap.status || 403); return; }
    // P59-R11：交付取「这个会话所属通道的角色」目录（单号/无映射回落当前角色）。
    const chDir = String(
      (typeof characterDirForKey === 'function' ? characterDirForKey(key) : '') || currentCharacterDir() || '',
    ).trim();
    if (!chDir) { fail(sendJson, deliveryError('DELIVERY_NO_CHARACTER', '还没有当前角色')); return; }

    // P75-R4（D5-BP74-02）：睡眠冻结只拦发送动作（send/resend/image），不拦 list/未知 action；
    // 放在鉴权/总闸/角色校验之后、限频/取图/发送/落交付记录之前：原鉴权顺序不变，拒绝时无任何副作用。
    if ((action === 'send' || action === 'resend' || action === 'image') && typeof lifeGate === 'function') {
      let denial = null;
      try { denial = await lifeGate(req, url); } catch { denial = null; }
      if (denial) { sendJson(denial, Number(denial.status) || 403); return; }
    }

    try {
      if (action === 'list') { await listForModel(chDir, cfg, sendJson); return; }
      if (action === 'send' || action === 'resend') {
        if (action === 'send') {
          // 先看“是不是已经发过”：已发的条目不会再出现在清单里，先查历史才能给出 ALREADY_SENT 而不是 NOT_FOUND。
          const already = findDelivered(chDir, String(body.item ?? '').trim());
          if (already) {
            fail(sendJson, deliveryError('DELIVERY_ALREADY_SENT', `这件的条目 ${already.itemId} 已经发过`));
            return;
          }
          const pending = listPending({ characterDir: chDir, cfg, now: Date.now(), workspaceRoot: workspaceRoot() });
          const parsed = parseItemRef(body.item, pending.items);
          if (!parsed.ok) { fail(sendJson, parsed); return; }
          return await sendExisting(chDir, cfg, parsed.item, 'qq', sendJson);
        }
        const wanted = String(body.item ?? '').trim();
        const history = findDelivered(chDir, wanted);
        if (!history) {
          fail(sendJson, deliveryError('DELIVERY_ITEM_NOT_FOUND', `发件记录里没有 ${wanted.slice(0, 60)}`));
          return;
        }
        return await sendExisting(chDir, cfg, {
          itemId: history.itemId, path: history.path, name: history.name,
          kind: history.kind, bytes: history.bytes, source: history.source,
          commandId: history.commandId, at: history.sentAt,
        }, 'resend', sendJson);
      }
      if (action === 'image') {
        if (!config.webImageEnabled) { fail(sendJson, deliveryError('DELIVERY_DISABLED', '网图发送关着')); return; }
        const web = await fetchWebImage(String(body.url ?? '').trim(), { maxBytes: config.maxImageBytes });
        if (!web.ok) { fail(sendJson, web); return; }
        try {
          const rate = rateCheck(chDir, cfg, Date.now());
          if (!rate.ok) { fail(sendJson, rate); return; }
          const record = {
            itemId: `web:${Date.now()}`,
            path: web.path, name: `网图${web.ext}`, kind: 'image', bytes: web.bytes,
            source: 'web', commandId: '', at: Date.now(),
          };
          const sent = await sendRecord(chDir, cfg, record, 'qq');
          if (!sent.ok) { fail(sendJson, sent.error); return; }
          sendJson({ ok: true, action: 'image', text: formatReceipt(sent.record), item: { item: sent.record.itemId, kind: 'image', bytes: web.bytes }, messageId: sent.record.messageId || null, via: sent.record.via });
          return;
        } finally {
          try { deleteTempFile(web.path); } catch {}
        }
      }
      sendJson({ ok: false, code: 'DELIVERY_ACTION', error: `未知 action：${action}`, hint: '支持 list / send / resend / image' }, 400);
    } catch (error) {
      try { log(`[交付] agentDeliver 异常：${String(error?.message ?? error)}`); } catch {}
      fail(sendJson, deliveryError('DELIVERY_SEND_FAILED', String(error?.message ?? error)));
    }
  }

  async function sendExisting(chDir, cfg, item, by, sendJson) {
    const rate = rateCheck(chDir, cfg, Date.now());
    if (!rate.ok) { fail(sendJson, rate); return; }
    const checked = inspectItem({ characterDir: chDir, cfg, item, workspaceRoot: workspaceRoot() });
    if (!checked.ok) { fail(sendJson, checked); return; }
    const sent = await sendRecord(chDir, cfg, checked.record, by);
    if (!sent.ok) { fail(sendJson, sent.error); return; }
    sendJson({
      ok: true,
      action: by === 'resend' ? 'resend' : 'send',
      text: formatReceipt(sent.record),
      item: {
        item: sent.record.itemId, kind: sent.record.kind, name: sent.record.name,
        bytes: sent.record.bytes, source: sent.record.source,
      },
      messageId: sent.record.messageId || null,
      via: sent.record.via,
    });
  }

  /** 控制台：GET 看清单/最近；POST 手动发（主人操作，唯一任意路径入口）。 */
  async function consoleDeliveries(req, res, url, sendJson) {
    const cfg = getCfg();
    const config = deliveryCfg();
    const chDir = String(currentCharacterDir() || '').trim();
    if (!chDir) { fail(sendJson, deliveryError('DELIVERY_NO_CHARACTER', '还没有当前角色')); return; }
    try {
      if (req.method === 'GET') {
        const pending = listPending({ characterDir: chDir, cfg, now: Date.now(), workspaceRoot: workspaceRoot() });
        sendJson({
          ok: true,
          enabled: config.enabled,
          owner: ownerQQ(),
          pending: pending.items.map((item, index) => ({
            index: index + 1, item: item.itemId, kind: item.kind, name: item.name,
            bytes: item.bytes, source: item.source, at: item.at,
          })),
          recent: recentRecords(chDir, cfg).map((item) => ({
            item: item.itemId, name: item.name, kind: item.kind, bytes: item.bytes,
            by: item.by, at: item.sentAt, messageId: item.messageId,
          })),
          failed: Object.keys(pending.state?.failures ?? {}).length,
          limits: config,
          skipped: pending.skipped,
        });
        return;
      }
      const body = await parseBody(req);
      if (!body) { sendJson({ ok: false, code: 'DELIVERY_JSON', error: '请求体不是合法 JSON' }, 400); return; }
      const action = String(body.action ?? '').trim().toLowerCase();
      if (!config.enabled) { fail(sendJson, deliveryError('DELIVERY_DISABLED', '交付总闸关着')); return; }
      if (action === 'send' || action === 'resend') {
        if (action === 'send') {
          const pending = listPending({ characterDir: chDir, cfg, now: Date.now(), workspaceRoot: workspaceRoot() });
          const parsed = parseItemRef(body.item, pending.items);
          if (!parsed.ok) { fail(sendJson, parsed); return; }
          return await sendExisting(chDir, cfg, parsed.item, 'operator', sendJson);
        }
        const history = findDelivered(chDir, String(body.item ?? '').trim());
        if (!history) { fail(sendJson, deliveryError('DELIVERY_ITEM_NOT_FOUND', '发件记录里没有这一条')); return; }
        return await sendExisting(chDir, cfg, {
          itemId: history.itemId, path: history.path, name: history.name,
          kind: history.kind, bytes: history.bytes, source: history.source,
          commandId: history.commandId, at: history.sentAt,
        }, 'operator', sendJson);
      }
      if (action === 'operator-send') {
        const rawPath = String(body.path ?? '').trim();
        if (!rawPath) { sendJson({ ok: false, code: 'DELIVERY_ITEM_REQUIRED', error: '缺少 path' }, 400); return; }
        const item = { itemId: `op:${Date.now()}`, path: rawPath, name: '', kind: '', source: 'operator', at: Date.now() };
        // 先走统一的 inspect（敏感位置 → 类型 → 大小 → 魔数）；配置/凭据优先报 PATH_DENIED。
        const checked = inspectItem({ characterDir: chDir, cfg, item, workspaceRoot: workspaceRoot(), allowAnyRoot: true });
        if (!checked.ok) { fail(sendJson, checked); return; }
        const rate = rateCheck(chDir, cfg, Date.now());
        if (!rate.ok) { fail(sendJson, rate); return; }
        const sent = await sendRecord(chDir, cfg, checked.record, 'operator');
        if (!sent.ok) { fail(sendJson, sent.error); return; }
        sendJson({ ok: true, action: 'operator-send', text: formatReceipt(sent.record), item: { item: sent.record.itemId, kind: sent.record.kind, name: sent.record.name, bytes: sent.record.bytes }, messageId: sent.record.messageId || null });
        return;
      }
      sendJson({ ok: false, code: 'DELIVERY_ACTION', error: `未知 action：${action}`, hint: '支持 send / resend / operator-send' }, 400);
    } catch (error) {
      try { log(`[交付] consoleDeliveries 异常：${String(error?.message ?? error)}`); } catch {}
      fail(sendJson, deliveryError('DELIVERY_SEND_FAILED', String(error?.message ?? error)));
    }
  }

  return { agentDeliver, consoleDeliveries };
}
