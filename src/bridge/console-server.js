/**
 * @file src/bridge/console-server.js
 * @role 控制台 HTTP 请求入口：鉴权、Host/Origin 检查、路由 dispatch
 * @exports createConsoleRequestHandler
 */
import { redactServerErrorMessage } from './http-kit.js';
import { createAuthThrottle } from './auth-throttle.js';
import { appendSecurityEvent } from '../security-events.js';

export function createConsoleRequestHandler(deps) {
  const {
    getConsoleToken, getPort, getServer, getCfg, getSocialV2, getCurrentMode, getDshReady,
    getOwnerAudit, getStickerStoreWritable, closureStatus, agentTokenOk, isLiveAgentToken, isSubsystemToken = null, isAllowedHost, isSameOrigin, tokenMatches,
    sendJsonResponse, readJsonBody, log, SECURITY_HEADERS, fs, path, ROOT, bridgeRoutes,
    getSocialV2State, assessClosureV2, closureConfigV2, readActivityTail, readRoleState,
    snowlumaHealthSnapshot, wakeGuardSnapshot,
    getQueues,
    requestChannelGate = null,
    stateDir = '',
  } = deps;
  // P15-R2：控制台令牌失败节流（本机进程逐字节猜令牌时临时锁定）。进程内共享。
  const authThrottle = createAuthThrottle();
  return async (req, res) => {
      const cfg = getCfg();
      const socialV2 = getSocialV2();
      const currentMode = getCurrentMode();
      const dshReady = getDshReady();
      const ownerAudit = getOwnerAudit();
      const stickerStoreWritable = getStickerStoreWritable();
      let url;
      try { url = new URL(req.url ?? '/', `http://127.0.0.1:${getPort()}`); }
      catch {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'Connection': 'close' });
        res.end(JSON.stringify({ ok: false, error: '无效的请求地址' }));
        return;
      }
      // NF-10：控制台唯一的 JSON 响应出口。路由级 catch（约 40 处）常把
      // `error.message`（含 fs 完整路径/依赖细节）以 5xx 回给客户端；在出口统一脱敏，
      // 细节只进桥接日志。需要给操作者看的安全文案（如只读降级说明）显式传 expose:true。
      const sendJson = (obj, status = 200) => {
        let body = obj;
        if (body && typeof body === 'object' && 'expose' in body) {
          const { expose: _expose, ...rest } = body;
          body = rest;
        }
        if (status >= 500 && body && typeof body === 'object' && body.ok === false && obj?.expose !== true) {
          const detail = body.error ?? body.code ?? 'unknown';
          log(`[console] ${req.method} ${url.pathname} 返回 ${status}：${detail}`);
          // 保留业务原因（gateway down / 频率超限），只清路径、堆栈与内部模块名；
          // 原文已在上一条日志里。清完没剩下可读内容时才回通用文案。
          const safeDetail = redactServerErrorMessage(body.error);
          return sendJsonResponse(res, {
            ...body,
            code: body.code || 'INTERNAL',
            error: safeDetail || '服务器内部错误',
            hint: body.hint || '详情已写入桥接日志（state/bridge.log）',
          }, status);
        }
        return sendJsonResponse(res, body, status);
      };
      // P59-R11：qq_* 工具的通道闸门需要在 dispatch 前读到 body.key；这里把 body 缓存一次，
      // 路由 handler 仍然照旧 `await readBody(req)`（拿到同一个对象，不会二次读流）。
      let preReadBody = null;
      let preReadBodyDone = false;
      const readBody = () => (preReadBodyDone ? Promise.resolve(preReadBody) : readJsonBody(req));
      // 浏览器会自动请求 /favicon.ico，且**不带控制台令牌**。若让它落到下面的鉴权分支，
      // 每次打开控制台都会在 DevTools 里留一条 401 噪音（离线预览 fixture 早已用 204 处理，
      // 真实服务端此前与自己的 fixture 行为不一致）。这里在任何鉴权之前直接 204 收掉。
      if (req.method === 'GET' && (url.pathname === '/favicon.ico' || url.pathname === '/apple-touch-icon.png')) {
        res.writeHead(204, SECURITY_HEADERS);
        res.end();
        return;
      }
      // Host 头校验（DNS rebinding 硬化）：控制台只监听 127.0.0.1，因此合法请求的 Host
      // 只可能是 127.0.0.1 / localhost / [::1] 加本端口。攻击者用一个 TTL=0 的域名解析到
      // 127.0.0.1 时，浏览器会把 evil.com:3100 当作同源，Origin 校验随之失效；卡住 Host
      // 这一层后，这类请求在进入任何业务分支之前就被拒掉。
      // 反代/端口转发场景会被一并拒绝——这是有意的（要远程访问请用 SSH 隧道并自行承担）。
      const hostHeader = String(req.headers.host ?? '');
      // 用**实际绑定端口**而不是配置值：测试夹具用 consolePort: 0 让系统分配端口，
      // 配置里那个 0 不是请求里的 Host 端口。请求必然发生在 listen 之后，所以这里拿得到。
      const boundPort = getServer().address()?.port ?? getPort();
      if (!isAllowedHost(hostHeader, boundPort)) {
        sendJson({ ok: false, error: `Host 头不被允许（${hostHeader || '缺失'}）：控制台只接受本机回环访问` }, 403);
        return;
      }
      // P73-S4：微信工具网关只信微信会话令牌，不信/不需要控制台管理员令牌；
      // 只对这一个 exact 路由提前放行，并额外限制回环来源、JSON Content-Type 与同源 Origin。
      // 其它所有路由仍走下面的控制台令牌 + 智能体调用隔离中间件，行为不变。
      if (req.method === 'POST' && url.pathname === '/api/wechat/tool') {
        const remote = String(req.socket?.remoteAddress ?? '').trim().toLowerCase();
        const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
          || remote === '::ffff:7f00:1' || remote.startsWith('127.') || remote.startsWith('::ffff:127.');
        if (!loopback) {
          sendJson({ ok: false, code: 'WECHAT_UNAUTHORIZED', error: '微信工具网关只接受本机回环调用' }, 403);
          return;
        }
        const wechatCtype = String(req.headers['content-type'] ?? '');
        if (!wechatCtype.toLowerCase().includes('application/json')) {
          sendJson({ ok: false, code: 'WECHAT_INVALID_REQUEST', error: '请求必须是 application/json' }, 415);
          return;
        }
        const wechatOrigin = req.headers['origin'];
        if (wechatOrigin && !isSameOrigin(wechatOrigin, boundPort)) {
          sendJson({ ok: false, code: 'WECHAT_UNAUTHORIZED', error: '跨站请求被拒绝' }, 403);
          return;
        }
        const wechatHit = bridgeRoutes.match('POST', url.pathname);
        if (!wechatHit) {
          sendJson({ ok: false, code: 'WECHAT_BRIDGE_UNAVAILABLE', error: '微信工具网关未装配' }, 404);
          return;
        }
        try {
          await wechatHit.handler(req, res, url, sendJson, wechatHit.params);
        } catch (error) {
          log(`[console] POST /api/wechat/tool 失败（${error?.name || 'Error'}）`);
          sendJson({ ok: false, code: 'WECHAT_HELPER_ERROR', error: '微信工具请求处理失败', hint: '查看桥接日志' }, 200);
        }
        return;
      }
      // P15-R2：令牌失败节流。锁定期间**连正确令牌也拒绝**——否则「猜 9 次、中 1 次」可以无限续命。
      // 只监听回环，所以这里防的是同一台机器上的其他进程，不是互联网。
      const lockedMs = authThrottle.lockedFor();
      if (lockedMs > 0) {
        sendJson({
          ok: false,
          code: 'AUTH_THROTTLED',
          error: `控制台令牌连续错误，已临时锁定 ${Math.ceil(lockedMs / 1000)} 秒`,
          hint: '等锁定结束后用正确的 x-console-token 重试；如果是你自己在调试，重启桥接可立即清零计数。',
          retryAfterMs: lockedMs,
        }, 429);
        return;
      }
      // 控制台鉴权：所有请求需带 x-console-token 头。
      // S4：不再接受 ?token= —— URL 里的令牌会进浏览器历史/服务端日志/Referer，
      // 且旧 ?token= 入口曾是“免 header”的旁路。旧网页控制台已退役，只保留头鉴权。
      // 定长比较：`!==` 会在第一个不同的字符处短路，理论上可被本机进程用响应时延逐字节试探。
      // 令牌是 192 bit 随机值且只监听回环，所以这是纵深防御而非在野漏洞。
      const suppliedToken = String(req.headers['x-console-token'] ?? '');
      const consoleToken = getConsoleToken();
      const tokenOk = tokenMatches(suppliedToken, consoleToken);
      if (consoleToken && !tokenOk) {
        // 记一次失败；刚好触发锁定时回 429（并写一条安全事件，便于在「安全与隐私」里看到）。
        const failState = authThrottle.fail();
        log(`[console] 令牌校验失败（${req.method} ${url.pathname}）；窗口内失败 ${authThrottle.status().fails}/${authThrottle.status().maxFails}`);
        if (failState.locked) {
          try {
            appendSecurityEvent(stateDir, {
              action: 'auth-throttled',
              note: `控制台令牌连续错误 ${authThrottle.status().maxFails} 次，已锁定 ${Math.round(failState.remainingMs / 1000)} 秒`,
              meta: { windowMs: authThrottle.status().windowMs, lockMs: failState.remainingMs },
            });
          } catch {}
          sendJson({
            ok: false,
            code: 'AUTH_THROTTLED',
            error: '控制台令牌连续错误太多次，已临时锁定',
            hint: '等锁定结束后重试；重启桥接可立即清零计数。',
            retryAfterMs: failState.remainingMs,
          }, 429);
          return;
        }
        if (req.method === 'GET' && url.pathname === '/') {
          res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
          res.end('需要令牌：控制台只接受 x-console-token 请求头；旧 ?token= 入口已停用。日常请用 DSH 左侧栏的 GENZAI 控制台。');
        } else {
          sendJson({ ok: false, error: '未授权：请提供控制台访问令牌' }, 401);
        }
        return;
      }
      if (tokenOk) authThrottle.succeed();
      // 智能体调用隔离（集中关卡）。
      //
      // 背景：控制台令牌是「管理端全权」，会话令牌是「只能动自己这个会话」。MCP 工具进程
      // 两者都持有，所以「这次请求到底是智能体发的还是管理端发的」必须由请求自己声明。
      // 各端点用 `if (x-agent-token && !agentTokenOk(...))` 做会话绑定校验，但那个写法在
      // **头缺失时整条跳过** —— 而头缺失恰恰是模型没传 token 时的自然结果
      // （旧版 mcp-snowluma-safe.js 用 `...(token ? {...} : {})` 直接省略了这个头）。
      // 于是「漏传令牌」不是被拒绝，而是**升级成控制台全权**：典型的 confused deputy。
      //
      // 现在 MCP 端一律带上 x-agent-call: 1；带了令牌就必须命中某个活跃会话，
      // 端点自己漏写校验也不会退回管理端。
      //
      // 但「没带令牌」的智能体调用不能一律拒绝：只读状态探测 /api/status 对智能体调用
      // 回最小对象（不含 ownerQQ / 白名单 / activity），这是旧只读工具用过、也必须保留的探测面。
      // P55-R3 起 closed-agent 已退役：模型在任何模式下的发送都带会话令牌，所以发送/图片/
      // 二代会话面不再接受无令牌调用（放进来就等于退化成管理端全权，confused deputy）。
      if (req.headers['x-agent-call'] !== undefined) {
        const agentToken = req.headers['x-agent-token'];
        const hasToken = typeof agentToken === 'string' && agentToken !== '';
        if (hasToken) {
          // QQ 会话令牌走 isLiveAgentToken；主循环/工作/B站 用的是角色目录里的
          // subsystem principals 令牌，不是 QQ 活跃会话令牌，必须单独认可，
          // 否则 home_* 全部会在控制台前置关卡被误杀成“会话令牌无效”。
          // 但只放行 home_* 真正使用的路径，不能拿子系统令牌去打发送/管理端点。
          // P73-S5：/api/wechat/note 是 home_wechat_note（微信会话令牌/角色令牌）的落点，同样只放行到端点内自查。
          const subsystemToolPath = /^\/api\/(?:socialV2\/(character-card|inner-state|skills|memory-deep|subsystem|command|work-fs|mailbox|prompt|language-mode|token-usage|console-say|qq-note|bili-authorize)|wechat\/note)$/.test(url.pathname);
          let subsystemToken = false;
          try { subsystemToken = subsystemToolPath && typeof isSubsystemToken === 'function' && isSubsystemToken(agentToken) === true; } catch {}
          if (!isLiveAgentToken(agentToken) && !subsystemToken) {
            sendJson({ ok: false, error: '未授权：智能体调用携带的会话令牌无效' }, 403);
            return;
          }
        }
        if (!hasToken) {
          // P59-R13-fix2：bili_cli 读命令可能没有会话令牌，但要问「账号主人」来落本地状态目录。
          // 只放行只读 ownerOnly 摘要（回角色 id/名字，不含 token/QQ，不写盘）。
          const tokenlessAgentAllowed = url.pathname === '/api/status'
            || (req.method === 'GET'
              && url.pathname === '/api/socialV2/bili-authorize'
              && String(url.searchParams?.get('ownerOnly') ?? '') === '1');
          if (!tokenlessAgentAllowed) {
            sendJson({ ok: false, error: '未授权：该接口的智能体调用必须携带有效的会话令牌' }, 403);
            return;
          }
        }
      }
      // CSRF 防护：所有写操作必须是 application/json，且（若带 Origin）必须来自本机页面。
      // 默认未配 consoleToken 时，这可阻止任意网页用表单/跨站请求触发
      // /api/restart、/api/workspace/reset、/api/role 等破坏性接口。
      if (req.method !== 'GET') {
        const ctype = String(req.headers['content-type'] ?? '');
        if (!ctype.toLowerCase().includes('application/json')) {
          sendJson({ ok: false, error: '请求必须是 application/json' }, 415);
          return;
        }
        const origin = req.headers['origin'];
        if (origin && !isSameOrigin(origin, boundPort)) {
          sendJson({ ok: false, error: '跨站请求被拒绝' }, 403);
          return;
        }
      }
      try {
        // P59-R11：qq_* 工具的通道闸门。只对「活跃 QQ 会话令牌 + qq 会话 key」生效；
        // 多通道下 key 的号没有通道 → QQ_CHANNEL_NOT_SET，通道不在线 → QQ_CHANNEL_OFFLINE，
        // 绝不静默改用主通道。POST 先在 dispatch 前把 body 读一次并缓存给 handler。
        if (typeof requestChannelGate === 'function') {
          if (req.method === 'GET') {
            const gate = requestChannelGate({ url, headers: req.headers, body: null, method: 'GET' });
            if (gate && gate.ok === false) {
              sendJson({ ok: false, code: gate.code, error: gate.error, hint: gate.hint }, gate.status || 409);
              return;
            }
          } else if (String(url.pathname).startsWith('/api/socialV2/')) {
            const earlyBody = await readJsonBody(req);
            preReadBody = earlyBody;
            preReadBodyDone = true;
            const gate = requestChannelGate({ url, headers: req.headers, body: earlyBody, method: req.method });
            if (gate && gate.ok === false) {
              sendJson({ ok: false, code: gate.code, error: gate.error, hint: gate.hint }, gate.status || 409);
              return;
            }
          }
        }
        // 空 agent token 一律拒绝，防止 MCP 传入空字符串时被当作“管理端/无 token”绕过校验
        if (req.headers['x-agent-token'] === '') {
          sendJson({ ok: false, error: 'agent token 不能为空' }, 403);
          return;
        }
        // 暂停二代 AI 时，所有带 agent token 的 v2 工具调用一律拒绝
        if (socialV2.paused && req.headers['x-agent-token'] && (url.pathname.startsWith('/api/socialV2/') || url.pathname.startsWith('/api/send/') || url.pathname.startsWith('/api/images/'))) {
          sendJson({ ok: false, error: 'AI 已暂停，当前不允许执行 v2 工具' }, 403);
          return;
        }
        // 二代模式总开关：关闭后 agent token 调用的 v2 工具全部拒绝（控制台仍可管理）
        if (cfg.socialV2?.enabled === false && req.headers['x-agent-token'] && (url.pathname.startsWith('/api/socialV2/') || url.pathname.startsWith('/api/send/') || url.pathname.startsWith('/api/images/'))) {
          sendJson({ ok: false, error: '二代模式已关闭，当前不允许执行 v2 工具' }, 403);
          return;
        }
        // 模式隔离：带 agent token 的 v2 接口只允许在 reserved2 模式下使用
        if (req.headers['x-agent-token'] && url.pathname.startsWith('/api/socialV2/') && currentMode !== 'reserved2') {
          sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403);
          return;
        }
        // 管理端专用 v2 接口：带 agent token 的请求一律拒绝，防止 MCP 工具越权访问控制台功能
        // /api/socialV2/initial-prompt 也在这里：它是操作者写给 AI 的"环境背景"，
        // 让 AI 自己读/改等于把控制台的管理输入（以及未来可能写入的其它群信息）交给会话主体。
        const adminOnlyV2Paths = ['/api/socialV2/config', '/api/socialV2/activity', '/api/socialV2/reset', '/api/socialV2/states', '/api/socialV2/wake', '/api/socialV2/initial-prompt', '/api/socialV2/history-catchup', '/api/socialV2/deliveries'];
        if (req.headers['x-agent-token'] && (adminOnlyV2Paths.includes(url.pathname) || (url.pathname === '/api/socialV2/feedback' && req.method === 'GET') || (url.pathname === '/api/socialV2/tool-log' && req.method === 'GET'))) {
          sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
          return;
        }
        // 表情库管理接口只允许控制台（带 agent token 的 v2 工具一律拒绝，防止越权改库）
        if (req.headers['x-agent-token'] && (url.pathname === '/api/stickers' || url.pathname.startsWith('/api/stickers/'))) {
          sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
          return;
        }
        // agent token 默认拒绝：MCP 的 v2 工具同时携带 x-console-token 与 x-agent-token，
        // 因此仅靠控制台令牌挡不住 AI。这里改成白名单：只有 AI 真正需要的面放行，
        // 其余（人格/提示词/思考强度/白名单/重启…）一律 403——避免以后新增管理端点时忘记拉黑。
        if (req.headers['x-agent-token']) {
          // 审计读取只给控制台：agent token 明确拒绝（即使以后白名单改宽也不放行）。
          if (url.pathname === '/api/owner-audit') {
            sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
            return;
          }
          const agentAllowed = url.pathname === '/api/status'
            || url.pathname === '/api/wechat/note'
            || url.pathname.startsWith('/api/socialV2/')
            || url.pathname.startsWith('/api/send/')
            || url.pathname.startsWith('/api/images/')
            || url.pathname === '/api/authorize/read'
            // 放行到端点内判断：返回 NOTIFY_CONSOLE_ONLY / TIMEOUT_NOTICE_CONSOLE_ONLY（带 code+hint），
            // 不能用外层通用 403 把结构化错误吞掉（2026-11-01 验收报告 A）。
            || url.pathname === '/api/notify/owner'
            || url.pathname === '/api/notice/timeout';
          if (!agentAllowed) {
            sendJson({ ok: false, code: 'CONSOLE_ONLY', error: '该接口仅控制台可用', hint: '请用设置页/控制台（x-console-token）；AI 请走对应的 v2 工具面' }, 403);
            return;
          }
        }
        // 只读降级：表情库在启动时加载失败时，写接口必须**明确失败**。
        // 旧行为是 save 函数里只打一行日志就 return，而接口照样回 {ok:true}：
        // 控制台显示"✅ 已保存"，实际只改在内存里，重启后全部消失。
        if (req.method !== 'GET') {
          const readonlyStore = (!stickerStoreWritable && (url.pathname === '/api/stickers/sync'
              || url.pathname === '/api/stickers/note'
              || url.pathname === '/api/stickers/remark'
              || url.pathname === '/api/socialV2/sticker-note'
              || url.pathname === '/api/socialV2/sticker-remark'
              || url.pathname === '/api/socialV2/collect-sticker')) ? '表情库'
              : '';
          if (readonlyStore) {
            sendJson({ ok: false, error: `${readonlyStore}处于只读降级状态（启动时加载失败，未覆盖原文件），本次修改不会落盘；请修复 state/ 下的对应文件后重启桥接`, expose: true }, 503);
            return;
          }
        }
        if (req.method === 'GET' && url.pathname === '/') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...SECURITY_HEADERS });
          try {
            res.end(fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8'));
          } catch {
            res.end('GENZAI 控制台已迁移到 DSH 左侧栏；旧页面 public/index.html 缺失。');
          }
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/owner-audit') {
          const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit')) || 50));
          sendJson({ ok: true, entries: ownerAudit.readTail(limit), health: ownerAudit.health, path: ownerAudit.path });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/status') {
          const rs = readRoleState();
          // 带 agent token 的调用来自 QQ 群里的 AI：只能拿到它自己该知道的运行状态。
          // activity 是**全局**收发摘要（含其它群的发言片段与告警），ownerQQ/白名单属于管理信息，
          // 都不能给到会话级主体，否则 A 群的 AI 能读到 B 群的内容。
          // 判定「是不是智能体调用」必须同时看 x-agent-call：无令牌的智能体调用
          // （旧只读工具的模式探测）不带 x-agent-token，但它同样**绝不能**拿到管理端字段
          // —— ownerQQ / 白名单 / activity（含其它群的发言片段）是跨群管理信息。
          // 只认 token 会让这类请求落到下面的完整对象上，等于把 A 群的 AI 变成管理端。
          if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
            sendJson({
              mode: currentMode,
              role: rs.role ?? null,
              roleMode: rs.mode ?? 'active',
              dshReady,
              socialV2Paused: socialV2.paused,
            });
            return;
          }
          sendJson({
            mode: currentMode,
            root: ROOT,
            dshBaseUrl: cfg.dsh.baseUrl,
            role: rs.role ?? null,
            roleMode: rs.mode ?? 'active',
            dshReady,
            ownerQQ: cfg.ownerQQ ?? null,
            ownerAudit: ownerAudit.health,
            allowGroups: cfg.allow?.groups ?? [],
            allowPrivate: cfg.allow?.private ?? [],
            socialV2Paused: socialV2.paused,
            // 对话收尾：给设置页卡片看「最近一次收在哪 / 下次怎么接 / 当前判断」。
            // 只放管理端状态（含会话 key），不进 agent 的受限视图。
            closure: (() => {
              const config = closureConfigV2();
              let latest = null;
              for (const [key, st] of socialV2.conversations) {
                if (!st?.closure?.at) continue;
                if (!latest || Number(st.closure.at) > Number(latest.record.at)) {
                  latest = { key, record: st.closure };
                }
              }
              const assessment = latest ? assessClosureV2(latest.key, getSocialV2State(latest.key)) : null;
              return {
                enabled: config.enabled,
                config,
                active: latest ? {
                  key: latest.key,
                  ...closureStatus(latest.record, Date.now()),
                  verdict: assessment?.verdict ?? null,
                  score: assessment?.score ?? null,
                  reasons: assessment?.reasons ?? [],
                } : null,
                recentlyClosed: [...socialV2.conversations.entries()]
                  .filter(([, st]) => st?.closure?.at)
                  .sort((a, b) => Number(b[1].closure.at) - Number(a[1].closure.at))
                  .slice(0, 3)
                  .map(([key, st]) => ({ key, ...closureStatus(st.closure, Date.now()) })),
              };
            })(),
            // 上游健康只给操作者看：它包含网关诊断信息（good/hint），
            // 属于管理侧观测，不该进 QQ 会话里那个受限的智能体视图。
            snowluma: snowlumaHealthSnapshot(),
            // 今日唤醒额度：设置页靠它显示「今天还能叫醒它几次」，体检靠它给出可执行提示。
            wakeGuard: wakeGuardSnapshot(),
            // 队列/延迟只读快照（C2）：管理端可见，agent 视图不带。
            ...(typeof getQueues === 'function' ? { queues: getQueues() } : {}),
            activity: readActivityTail(100)
          });
          return;
        }
        const routeHit = bridgeRoutes.match(req.method, url.pathname);
        if (routeHit) { await routeHit.handler(req, res, url, sendJson, routeHit.params); return; }

        sendJson({ ok: false, error: 'not found' }, 404);
      } catch (error) {
        const status = Number(error?.statusCode) || 500;
        if (status >= 500) {
          // S8：5xx 不把内部错误原文回给调用方（可能含路径/依赖细节），完整信息只进日志。
          log(`[console] ${req.method} ${url.pathname} 失败（HTTP ${status}）：${error?.stack ?? error?.message ?? error}`);
          // 已在这里记过完整 stack；expose 让 sendJson 不再重复记/再脱敏一次。
          sendJson({ ok: false, code: 'INTERNAL', error: '服务器内部错误', hint: '详情已写入桥接日志（state/bridge.log）', expose: true }, status);
          return;
        }
        sendJson({
          ok: false,
          code: error?.code ?? 'REQUEST_FAILED',
          error: error?.message ?? String(error),
          ...(error?.hint ? { hint: error.hint } : {}),
        }, status);
      }
  };
}
