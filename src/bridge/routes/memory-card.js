import { readJsonObject } from '../json-body.js';

/**
 * @file src/bridge/routes/memory-card.js
 * @role /api/memory-card/notify：记忆卡容量告警只私聊管理员
 * @exports createMemoryCardRoutes
 * @note bot 晚初始化，必须 getBot() 注入。
 */
export function createMemoryCardRoutes(deps) {
  const {
    getCfg, readBody, memoryCardNotifyAt, getBot,
    withTimeout, text, escapeCqText, SEND_TIMEOUT_MS, log, auditOwner,
  } = deps;
  for (const [name, value] of Object.entries({
    getCfg, readBody, memoryCardNotifyAt, getBot,
    withTimeout, text, escapeCqText, SEND_TIMEOUT_MS, log, auditOwner,
  })) {
    if (!value) throw new Error(`createMemoryCardRoutes: 缺少依赖 ${name}`);
  }

  async function notify(req, res, url, sendJson) {
    const cfg = getCfg();
    // 桥接的 readBody 已经返回解析后的对象；插件侧则返回字符串——统一入口兼容两者（S7）。
    const body = await readJsonObject(readBody, req);
    if (!cfg.ownerQQ) { sendJson({ ok: false, error: '未配置管理员 QQ（ownerQQ）' }, 400); return; }
    const level = Math.max(1, Math.min(3, Number(body.level) || 1));
    const now = Date.now();
    if ((memoryCardNotifyAt.get(level) ?? 0) + 10 * 60 * 1000 > now) {
      sendJson({ ok: true, skipped: 'cooldown' });
      return;
    }
    const percent = Math.max(0, Math.min(999, Number(body.percent) || 0));
    const chars = Math.max(0, Math.min(10_000_000, Number(body.chars) || 0));
    const maxChars = Math.max(0, Math.min(10_000_000, Number(body.maxChars) || 0));
    const message = `【记忆卡】容量已到 ${percent}%（${chars}/${maxChars} 字）。该压缩了：打开 GENZAI 控制台 → 角色之家 → 记忆。`;
    try {
      await withTimeout(getBot().sendPrivateMessage(Number(cfg.ownerQQ), text(escapeCqText(message))), SEND_TIMEOUT_MS, '记忆卡告警私聊');
      memoryCardNotifyAt.set(level, now);
      log(`已私聊管理员记忆卡容量告警（${percent}%）`);
      auditOwner('memory.alert', {
        actor: { id: String(cfg.ownerQQ), isOwner: true },
        rule: 'ownerQQ',
        decision: 'allow',
        ref: { level, percent },
      });
      sendJson({ ok: true });
    } catch (error) {
      sendJson({ ok: false, error: `发送失败：${error?.message ?? error}` }, 502);
    }
  }

  return { notify };
}
