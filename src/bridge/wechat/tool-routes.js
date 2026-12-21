/**
 * @file src/bridge/wechat/tool-routes.js
 * @role P73-S4：`/api/wechat/tool` 桥接网关路由（会话令牌鉴权 + 回环限制 + 服务层分发）
 * @exports isLoopbackRemoteAddress, createWechatToolRoutes
 * @note 该路由**不需要**控制台管理员令牌（MCP 不持有 x-console-token）；
 *       它只接受回环来源、POST application/json，并用请求头 `x-wechat-session-token` 里的微信会话令牌鉴权。
 *       console-server 只对这一个 exact 路由提前放行；其它路由仍走原来的控制台令牌/智能体隔离中间件。
 */
import { isLifeSleeping } from '../../life-gate.js';
import { readCurrentCharacter as readStoredCurrentCharacter } from '../../character-persona.js';
import { createWechatToolService } from './tool-service.js';

export function isLoopbackRemoteAddress(address) {
  const addr = String(address ?? '').trim().toLowerCase();
  if (!addr) return false;
  if (addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1' || addr === '::ffff:7f00:1') return true;
  if (addr.startsWith('127.')) return true;
  if (addr.startsWith('::ffff:127.')) return true;
  return false;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {object} options
 * @param {string} options.dataRoot 数据根（运行态在 `<dataRoot>/wechat` 与 `<dataRoot>/state`）
 * @param {Function} options.getWechatConfig 返回配置的 wechat 块（每次调用时取最新）
 * @param {Function} options.readBody 读取 JSON body（通常 console-boot 的 readBodyCached）
 * @param {Function} [options.log]
 * 其余 now/sleep/random/limiter/helper/helperOptions/tokenStore/outbox/audit/maxEntries 透传 createWechatToolService（测试用）。
 */
export function createWechatToolRoutes(options = {}) {
  const { dataRoot, getWechatConfig, getConfig, readBody, log = () => {} } = options;
  if (!dataRoot) throw new Error('createWechatToolRoutes: 缺少 dataRoot');
  if (typeof readBody !== 'function') throw new Error('createWechatToolRoutes: 缺少 readBody');
  const service = createWechatToolService({
    dataRoot,
    getWechatConfig: typeof getWechatConfig === 'function'
      ? getWechatConfig
      : (typeof getConfig === 'function' ? () => (getConfig()?.wechat ?? {}) : () => ({})),
    now: options.now,
    sleep: options.sleep,
    random: options.random,
    limiter: options.limiter,
    helper: options.helper,
    helperOptions: options.helperOptions,
    tokenStore: options.tokenStore,
    outbox: options.outbox,
    audit: options.audit,
    maxEntries: options.maxEntries,
    // P74-S5 R14：统一聊天等待（长轮询）与微信运行时的未读/定向唤回钩子（console-boot 懒注入）。
    chatRuntime: options.chatRuntime || null,
    chatOps: options.chatOps || null,
    getPacingConfig: options.getPacingConfig || null,
    log,
  });

  async function tool(req, res, url, sendJson) {
  // P74-R8：life=sleeping 时 wx_*（发送/朋友圈/语音等所有微信工具动作）在真正执行前冻结（只读 life.json，不写）。
  try {
    const curLife = readStoredCurrentCharacter();
    if (curLife?.dir && isLifeSleeping(curLife.dir)) {
      sendJson({ ok: false, code: 'LIFE_SLEEPING', error: '角色正在睡眠：微信工具已冻结（没有执行、没有发送）', hint: '睡眠期间消息只入队/去重为未读；醒来后再处理，outbox 保留待发' }, 403);
      return;
    }
  } catch {}
    try {
      if (!isLoopbackRemoteAddress(req.socket?.remoteAddress)) {
        sendJson({ ok: false, code: 'WECHAT_UNAUTHORIZED', error: '微信工具网关只接受本机回环调用', hint: '通过本机 MCP 进程调用，不要从外部网络访问' }, 403);
        return;
      }
      let body;
      try {
        body = await readBody(req);
      } catch (error) {
        sendJson({ ok: false, code: 'WECHAT_INVALID_REQUEST', error: error?.statusCode === 413 ? '请求体过大' : '请求体不是合法 JSON 对象', hint: '请求体必须是 {"tool":"wx_*","args":{...}}' }, Number(error?.statusCode) || 400);
        return;
      }
      if (!isPlainObject(body) || typeof body.tool !== 'string' || !body.tool.trim() || (body.args !== undefined && !isPlainObject(body.args))) {
        sendJson({ ok: false, code: 'WECHAT_INVALID_REQUEST', error: '请求体必须是 {"tool":"wx_*","args":{...}}', hint: '只支持 19 个 wx_* 工具（含 wx_wait_for_messages）；args 必须是对象' }, 400);
        return;
      }
      const header = req.headers?.['x-wechat-session-token'];
      const token = typeof header === 'string' ? header.trim() : '';
      const result = await service.callTool({ name: body.tool.trim(), token, args: body.args || {} });
      const status = result.code === 'WECHAT_TOKEN_INVALID' || result.code === 'WECHAT_TOKEN_EXPIRED' ? 401 : 200;
      sendJson(result, status);
    } catch (error) {
      log(`[wechat] tool route failed: ${error?.name || 'Error'}`);
      sendJson({ ok: false, code: 'WECHAT_HELPER_ERROR', error: '微信工具请求处理失败', hint: '查看桥接日志；不要重复发送未确认消息' }, 200);
    }
  }

  return {
    tool,
    service,
    runtime: service,
  };
}
