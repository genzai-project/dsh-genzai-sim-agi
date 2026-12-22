// GENZAI 主 MCP 服务（stdio，serverName=genzai）。由 DSH 的 MCP 客户端 spawn。
//
// P40：原 snowluma / snowluma-host / web-search-safe 三套服务收成这一套：
//   QQ 动作面（qq_*）、角色之家（home_*）、B站 CLI（bili_cli）、联网（web_search / web_fetch）、
//   网关探活（qq_gateway_status）。画画工具仍独立在 src/mcp-paint-server.js（serverName=paint）。
//   工具名规矩见 docs/TOOL-NAMING.md；名单真源是 src/tool-scope.js。
//
// 安全设计：
// - 只暴露聊天所需的**安全动作子集**（查状态/查群/查消息/发消息），
//   不暴露任何管理类动作（禁言、踢人、改群设置、文件上传下载等）。
// - 发送类工具强制校验白名单：目标群/私聊必须命中 config.json 的
//   allow.groups / allow.private，否则拒绝 —— agent 只能往被允许的地方发消息。
// - 所有调用走 OneBot HTTP API（httpUrl + accessToken）。
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
// 出站文本的敏感信息拦截**统一由桥接负责**（bridge.js 的 auditAndSend / 各发送端点的
// SENSITIVE_RE 校验）：所有 QQ 发送都经由桥接 HTTP API，因此 MCP 侧不再重复实现一遍。
// 这里 import 只用于「出站审计口径一致」的说明，不在 MCP 内做拦截——
// 在 MCP 里拦会连「安全拒绝理由」都拿不到，反而让模型无法把话说清楚。
import { SENSITIVE_RE } from './sensitive.js';
import { serializeModelData } from './qq-model-view.js';
import { EMOTION_LABELS } from './sticker-semantics.js';
import { readConfigFile } from './config-cache.js';
import { bridgeConfigFile, dataPaths } from './data-home.js';
import { planVisionImage, shrinkForVision, VISION_BASE64_MAX } from './vision-image.js';
import { readLocalTextHost, requestLocalText } from './local-text-tool.js';
import { readCapabilityHost, requestCapability } from './capability-tool.js';
import { readPetHost, requestPet } from './pet-tool.js';
import { requestEye } from './pet-eye-tool.js';
import { readMobileDeliveryHost, requestMobileDelivery } from './mobile-delivery-tool.js';
import { readMusicToolHost, requestMusicTool, formatMusicStatus, formatMusicDeep, formatMusicSpeak, formatMusicStop, formatMusicError } from './music-tool.js';
import { runBiliCli, resolveBiliShotsRoots, isBiliWriteCommand, BILI_CLI_COMMANDS } from './bili-cli.js';
import { authorizeBiliWrite } from './bili-account.js';
import { createBiliOwnerLookup } from './bili-owner-lookup.js';
import { runVideoCli, resolveVideoShotsRoots } from './video-cli.js';
import { collectWatchImages } from './bili-cli-images.js';
import { collectCommandImages, sanitizeCommandForModel } from './command-images.js';
import { DEFAULT_PAINT_OUTPUT_DIR } from './paint-defaults.js';
import { safeFetch } from './safe-fetch.js';
import { webSearch } from './web-search.js';
import { TOOL_RESULT_BUDGETS, truncateText } from './tool-result.js';
// P34-R2：MCP 工具是“按 preset 挂载的 scoped 工具”，DSH 的 tools.restrict 只作用于
// 继承的全局工具（见 @deepseek-ai/dsh-tools README：「作用域注册保持可见」）。
// 所以用不到的 MCP 工具必须在**注册期**就不注册；每个 preset 用 GENZAI_TOOL_SCOPE 告诉本进程
// 它属于哪个子系统，schema 与执行期白名单共用同一份 tool-surface 判断（单一来源）。
// P77-S6：注册期过滤的唯一求值函数与规则真源（TOOL_CONFIG_FLAGS / PROFILE_HIDDEN / 默认值从本文件抽出，
// 注册包装器 / 守卫 / 页面 / API 共用一份；见 src/tool-surface-runtime.js、src/tool-surface-rules.js）。
// P74-S7 R22 的能力层（tool-visibility.js）由 tool-surface-runtime.js 统一调用。
import { mcpRegistrationDecision, registrationReasons } from './tool-surface-runtime.js';
import { resolveToolProfile } from './tool-surface-rules.js';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function loadConfig() {
  try {
    return readConfigFile(bridgeConfigFile()).config;
  } catch {
    return {};
  }
}

/** 模型常把数组字段写成单个字符串；这里统一成字符串数组，避免 MCP schema 直接拒。 */
function asStringList(value) {
  if (Array.isArray(value)) return value.map((item) => String(item ?? '').trim()).filter(Boolean);
  const single = String(value ?? '').trim();
  return single ? [single] : [];
}

/** 发送内容：兼容字符串、字符串数组、以及 [{text:"..."}] 这种结构化元素。 */
function normalizeMessage(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    return String(value.text ?? value.message ?? value.content ?? '').trim();
  }
  return String(value ?? '').trim();
}

function normalizeMessages(value) {
  if (Array.isArray(value)) return value.map(normalizeMessage).filter(Boolean);
  return normalizeMessage(value);
}

// 模块加载时读一次：既是工具注册（TOOL_PROFILE / 开关）的依据，也是**预热点**——
// 把首次 DPAPI 解密的约 2.6 s 留在 MCP 进程启动阶段，避免第一次工具调用干等。
const cfg = loadConfig();

function getConfig() {
  return loadConfig();
}

function getOneBotConfig() {
  const c = getConfig();
  return {
    httpUrl: (c.snowluma?.httpUrl ?? 'http://127.0.0.1:3000').replace(/\/+$/, ''),
    token: c.snowluma?.accessToken ?? ''
  };
}

// 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
function unquoteJsonString(value) {
  if (typeof value !== 'string') return value;
  const t = value.trim();
  if (t.startsWith('"')) {
    try {
      const parsed = JSON.parse(t);
      if (typeof parsed === 'string') return parsed;
    } catch {}
  }
  return value;
}

// 发送一律走桥接的 /api/send/*：桥接统一构造文本段并做 CQ 转义（bridge.js 的 onebotSend）。
// MCP 侧不构造消息段，也不要在这层加"看起来在防护"的转义 —— 那会让人误以为桥接那层可以放松。

async function onebot(action, params = {}) {
  const { httpUrl, token } = getOneBotConfig();
  const res = await fetch(`${httpUrl}/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) {
    const hint = res.status === 426 ? '；HTTP 426 通常表示 httpUrl 指向了 WebSocket 端口，请检查 config.json 的 snowluma.httpUrl 是否为 OneBot HTTP API 地址' : '';
    throw new Error(`HTTP ${res.status}${hint}`);
  }
  const body = await res.json();
  if (body.status !== 'ok' || body.retcode !== 0) {
    throw new Error(`OneBot ${action} 失败: retcode=${body.retcode} ${body.wording ?? ''}`);
  }
  return body.data;
}

// 桥接控制台/内部 Agent API 访问：二代仿真模式的状态工具都通过这里读写桥接内存态。
function agentApiBase() {
  const port = Number(getConfig().consolePort) || 3100;
  return `http://127.0.0.1:${port}`;
}
function readConsoleToken() {
  // 每次请求都重新读取，优先 config.json 里的 consoleToken，其次 state/console-token，
  // 避免 token 变化后 MCP 仍使用启动时缓存的旧值导致一直 401。
  //
  // 必须与桥接的校验口径**完全一致**（bridge.js 的 startConsoleServer：长度 16~128、
  // 只允许 [A-Za-z0-9_-]，不合法就忽略并回退 state/console-token）。否则用户手填一个
  // 短令牌时桥接会正常运行，而 MCP 拿着这个桥接根本不认的值去请求 —— 每个工具都 401，
  // 且错误信息里看不出原因是"config.json 里的令牌格式不合法"。
  try {
    const c = getConfig();
    const configured = String(c.consoleToken ?? '').trim();
    if (/^[A-Za-z0-9_-]{16,128}$/.test(configured)) return configured;
  } catch {}
  try {
    const tokenFile = path.join(ROOT, 'state', 'console-token');
    return fs.readFileSync(tokenFile, 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * 把桥接返回的 `error` 变成可读文本。
 *
 * 为什么必须有：桥接个别分支会回一个**对象**（例如 `{code, message}`），直接
 * `new Error(obj)` 会把它 String 成 "[object Object]" —— 模型和运维都读不到任何信息。
 * r3 的已知未修项里就记着 `qq_wait_for_messages` 出现过 `error: "\"Error: [object Object]\""`。
 */
function errorText(value, fallback) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (value && typeof value === 'object') {
    try {
      const text = JSON.stringify(value);
      if (text && text !== '{}') return text.slice(0, 500);
    } catch {}
    const message = value.message ?? value.msg ?? value.error;
    if (typeof message === 'string' && message.trim()) return message.trim().slice(0, 500);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return fallback;
}

/** 工具错误文本里带上桥接返回的 code，模型才能按 code 决定重试/放弃。 */
function codeSuffix(error) {
  const code = String(error?.code ?? '').trim();
  return code ? `（${code}）` : '';
}

// ── P56-R6a：手机图片进主循环 ─────────────────────────────────────────────
// main 没有 read_image 工具，所以 wait 收到手机图片时，必须由这里把文件读成
// `{type:'image', mimeType, data}` 内容块追加到工具结果里。
// 安全：只读 `<数据根>/mobile/uploads`（realpath 必须落在里面）、≤24MB（默认 20MB 由网关先挡）、
// magic 与 mime 一致；路径/base64 不进给模型看的正文，读不出来只加一行说明（不中断 wait）。
const CONSOLE_IMAGE_MAX_BYTES = 24 * 1024 * 1024;
const CONSOLE_IMAGE_MIMES = Object.freeze(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

function detectConsoleImageMagic(bytes) {
  const b = bytes;
  if (!b || b.length < 12) return '';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
    && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38
    && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return 'image/gif';
  return '';
}

/** `<数据根>/mobile/uploads`（数据根只由 data-home 解析；拿不到就返回空）。 */
function consoleUploadsRoot() {
  try {
    const home = String(dataPaths()?.home ?? '').trim();
    return home ? path.join(home, 'mobile', 'uploads') : '';
  } catch {
    return '';
  }
}

/** 文件 realpath 必须等于/落在 root 内；不在就返回空串（符号链接/越界一并挡住）。 */
function realPathInside(root, file) {
  try {
    const realRoot = fs.realpathSync(root);
    const realFile = fs.realpathSync(file);
    if (realFile === realRoot) return '';
    return realFile.startsWith(realRoot + path.sep) ? realFile : '';
  } catch {
    return '';
  }
}

/** 预览缓存根：`<数据根>/cache/mobile-vision`（只放缩图，可随时删）。 */
function visionCacheRoot() {
  try {
    const home = String(dataPaths()?.home ?? '').trim();
    return home ? path.join(home, 'cache', 'mobile-vision') : '';
  } catch {
    return '';
  }
}

/** 读一张手机上传图 → `{ok:true, mimeType, data}`（base64）或 `{ok:false, reason}`（无路径）。 */
function readConsoleImageAttachment(image) {
  if (!image || typeof image !== 'object' || Array.isArray(image)) return { ok: false, reason: '图片信息不完整' };
  const mime = String(image.mime ?? '').trim().toLowerCase();
  if (!CONSOLE_IMAGE_MIMES.includes(mime)) return { ok: false, reason: '图片类型不支持' };
  const declared = Math.round(Number(image.bytes));
  if (!Number.isFinite(declared) || declared <= 0 || declared > CONSOLE_IMAGE_MAX_BYTES) {
    return { ok: false, reason: '图片太大或大小不对' };
  }
  const root = consoleUploadsRoot();
  if (!root) return { ok: false, reason: '图片目录不可用' };
  const real = realPathInside(root, String(image.path ?? ''));
  if (!real) return { ok: false, reason: '图片不在允许的目录里' };
  let stat;
  try { stat = fs.statSync(real); } catch { return { ok: false, reason: '图片文件不在了' }; }
  if (!stat.isFile() || stat.size <= 0) return { ok: false, reason: '图片文件不可读' };
  if (stat.size > CONSOLE_IMAGE_MAX_BYTES) return { ok: false, reason: '图片太大' };
  let buffer;
  try { buffer = fs.readFileSync(real); } catch { return { ok: false, reason: '图片读取失败' }; }
  if (detectConsoleImageMagic(buffer) !== mime) return { ok: false, reason: '图片内容类型不对' };
  let outMime = mime;
  let data = buffer.toString('base64');
  let preview = false;
  // P57-R18-fix2：DSH 的 MCP 图片准入正则对 >~2.7MB base64 会栈溢出，原图会被标成
  // 「image unavailable」。大图先缩成 JPEG 预览（长边 ≤1600）再给模型；原图不动。
  if (planVisionImage({ bytes: buffer.length }).shrink) {
    const shrunk = shrinkForVision(buffer, { cacheDir: visionCacheRoot() });
    if (shrunk.ok && shrunk.data.length > 0) {
      data = shrunk.data.toString('base64');
      outMime = 'image/jpeg';
      preview = true;
    } else if (data.length > VISION_BASE64_MAX) {
      return { ok: false, reason: '这张图太大，我这边暂时看不全（可以发小一点或先压一下）' };
    }
  }
  return { ok: true, mimeType: outMime, data, preview };
}

/**
 * wait 的 console 事件：把图片从“给模型看的 JSON 正文”里摘掉（绝不泄漏路径），
 * 读得出来的追加 image 内容块；读不出来的只留一行说明。不是 console 事件原样返回。
 */
function attachConsoleImages(data) {
  const messages = Array.isArray(data?.messages) ? data.messages : [];
  if (!messages.some((item) => item && item.image)) return null;
  const images = [];
  const notes = [];
  const cleaned = messages.map((item) => {
    if (!item || !item.image) return item;
    const { image, ...rest } = item;
    const attachment = readConsoleImageAttachment(image);
    if (attachment.ok) {
      images.push({ type: 'image', mimeType: attachment.mimeType, data: attachment.data });
      notes.push(`（消息 ${String(item.id ?? '')} 另附一张图片，已作为图片内容给出${attachment.preview ? '；原图较大，给的是压缩预览' : ''}）`);
    } else {
      notes.push(`（消息 ${String(item.id ?? '')} 的图片没能读出来：${attachment.reason}；先按文字回就好）`);
    }
    return rest;
  });
  return { payload: { ...data, messages: cleaned }, images, notes };
}

/**
 * P57-R14：画画命令回图。只在 **main** 面生效；paint/bili 子会话行为不变。
 * 读 `home_command status/wait` 里 `command.result.artifacts` 的图片（最多 2 张、每张 ≤2MB），
 * 正文里的绝对路径先洗掉，再追加 image 内容块。任何失败都不抛，退回纯文本。
 */
function attachCommandImages(data) {
  const scope = TOOL_SCOPE;
  if (scope && scope !== 'main') return null;
  const command = data && typeof data === 'object' ? data.command : null;
  if (!command || typeof command !== 'object') return null;
  if (String(command.target ?? '') !== 'paint') return null;
  const artifacts = command.result && Array.isArray(command.result.artifacts) ? command.result.artifacts : [];
  if (!artifacts.length) return null;
  const roots = [];
  try {
    const home = String(dataPaths()?.home ?? '').trim();
    if (home) roots.push(path.join(home, 'paint'));
  } catch {}
  try {
    const dir = String(getConfig()?.subsystems?.paint?.outputDir ?? '').trim();
    if (dir) roots.push(dir);
  } catch {}
  roots.push(DEFAULT_PAINT_OUTPUT_DIR);
  let collected;
  try {
    collected = collectCommandImages(command, { roots: [...new Set(roots)] });
  } catch {
    return null;
  }
  if (!collected?.ok) return null;
  const sanitized = { ...data, command: sanitizeCommandForModel(command, { attached: collected.attached }) };
  const notes = collected.notes.length ? `\n\n${collected.notes.join('')}` : '';
  const tail = collected.images.length
    ? `\n\n（ta 的成片画面已作为图片内容给出：${collected.images.length} 张；不用 read_image，也不要把本机路径写进回复。）`
    : '';
  return { payload: sanitized, images: collected.images, noteText: `${notes}${tail}` };
}

async function agentApi(path, init = {}) {
  const timeoutMs = init.timeoutMs || 15000;
  const { timeoutMs: _omit, ...rest } = init;
  const headers = agentHeaders(rest.headers);
  const res = await fetch(`${agentApiBase()}${path}`, { ...rest, headers, signal: AbortSignal.timeout(timeoutMs) });
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  if (!res.ok) {
    const err = new Error(errorText(body?.error, `桥接 API HTTP ${res.status}`) + (body?.hint ? `；建议：${body.hint}` : ''));
    if (body?.code) err.code = String(body.code);
    if (body?.hint) err.hint = String(body.hint);
    throw err;
  }
  // 桥接的部分端点会用 200 + {ok:false,error} 表达业务失败（例如发送被审计拦截）。
  // 不检查 body.ok 会把「被拦截」当成「发送成功」上报给模型 —— 模型据此认为消息已发出，
  // 于是不再重试也不告诉用户，是典型的静默错误。
  if (body && typeof body === 'object' && body.ok === false) {
    const err = new Error(errorText(body.error, '桥接 API 返回 ok:false（未说明原因）') + (body?.hint ? `；建议：${body.hint}` : ''));
    if (body?.code) err.code = String(body.code);
    if (body?.hint) err.hint = String(body.hint);
    throw err;
  }
  return body;
}

/**
 * 桥接 API 请求头（含控制台令牌、x-agent-call 与调用方附加头）。
 * 拆出来是为了长轮询通道复用同一套鉴权，避免两条通路口径漂移。
 */
function agentHeaders(extra = {}) {
  const consoleToken = readConsoleToken();
  const headers = {
    'content-type': 'application/json',
    ...(consoleToken ? { 'x-console-token': consoleToken } : {}),
    ...(extra ?? {})
  };
  // 声明「这是一次智能体调用」。桥接据此把「没带会话令牌」判定为**拒绝**，而不是
  // 退化成「管理端全权」——所以这个头绝不能随 token 一起被省略。历史上 331/355/379/877
  // 行用 `...(token ? {headers:{...}} : {})` 把整个头省掉了，于是「模型漏传 token」
  // 不是被拒绝，反而提权成控制台权限（confused deputy）。
  // 令牌本身仍然只在真有时才发：/api/status 对「无令牌智能体调用」单独放行并按最小对象返回。
  headers['x-agent-call'] = '1';
  return headers;
}

/**
 * 长轮询专用 POST（`node:http`，不经过 undici）。
 *
 * 为什么必须单独一条：Node 的全局 `fetch` 是 undici，自带 300 秒 `headersTimeout`。
 * 而 `qq_wait_for_messages` 的常规用法就是 `timeoutMs=300000` 的沉睡前观察 ——
 * 客户端会在第 301 秒以 `fetch failed / Headers Timeout Error` 断掉，桥接侧的
 * 长轮询却还在跑满自己的预算：AI 拿不到结果只能重试，而 `activeWaits` 仍占着会话
 * （重新等待被 429），于是空转烧 token（见 issue #24）。`node:http` 没有默认响应超时，
 * 超时完全由这里的计时器按调用方预算控制。
 */
function agentApiLongPoll(path, init = {}) {
  const timeoutMs = Math.max(1000, Number(init.timeoutMs) || 15000);
  const url = new URL(`${agentApiBase()}${path}`);
  const body = init.body == null ? '' : String(init.body);
  const headers = agentHeaders(init.headers);
  const signal = init.signal;
  headers['content-length'] = Buffer.byteLength(body);
  return new Promise((resolve, reject) => {
    let settled = false;
    let req;
    let res;
    const onAbort = () => {
      const error = new Error('等待已取消（工具调用被中止）');
      finish(error);
      try { req?.destroy(error); } catch {}
      try { res?.destroy(); } catch {}
    };
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { signal?.removeEventListener?.('abort', onAbort); } catch {}
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      const error = new Error(`等待超时（${Math.round(timeoutMs / 1000)}s）`);
      finish(error);
      req?.destroy(error);
      res?.destroy();
    }, timeoutMs);
    timer.unref?.();
    if (signal?.aborted) {
      finish(new Error('等待已取消（工具调用被中止）'));
      return;
    }
    try { signal?.addEventListener?.('abort', onAbort, { once: true }); } catch {}
    try {
      req = http.request({
        hostname: url.hostname,
        port: url.port || 80,
        path: url.pathname + url.search,
        method: init.method || 'GET',
        headers,
        timeout: 0
      }, (response) => {
        res = response;
        const chunks = [];
        let size = 0;
        response.on('data', (chunk) => {
          if (settled) return;
          size += chunk.length;
          // 桥接的 wait 响应本来就是小 JSON；超过 4MB 说明对端异常，别把内存吃光。
          if (size > 4 * 1024 * 1024) {
            finish(new Error('等待响应体过大，已中止'));
            response.destroy();
            return;
          }
          chunks.push(chunk);
        });
        response.on('error', (error) => finish(error));
        response.on('aborted', () => finish(new Error('等待响应中断')));
        response.on('close', () => { if (!response.complete) finish(new Error('等待响应中断')); });
        response.on('end', () => {
          if (settled) return;
          let parsed = null;
          try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { parsed = null; }
          const status = response.statusCode || 0;
          if (status < 200 || status >= 300) {
            finish(new Error(errorText(parsed?.error, `桥接 API HTTP ${status}`)));
            return;
          }
          if (parsed && typeof parsed === 'object' && parsed.ok === false) {
            finish(new Error(errorText(parsed.error, '桥接 API 返回 ok:false（未说明原因）')));
            return;
          }
          finish(null, parsed);
        });
      });
      req.on('error', (error) => finish(error));
      req.end(body);
    } catch (error) {
      finish(error);
      req?.destroy();
    }
  });
}

/**
 * 群只读工具（qq_list_groups / qq_get_group_members / qq_get_group_history）的旧式入口。
 *
 * 旧式 = 不带 key+token、靠「桥接当前是 closed-agent（管理员私聊）」放行。P55-R3 起
 * closed-agent 已从运行时删除，这条通道没有可放行的模式；无令牌一律 fail-closed。
 * 不再探测 /api/status（那个往返本身就会把白名单群名/成员名单带进上下文）。
 */
function legacyReadToolDisabled() {
  return {
    content: [{ type: 'text', text: '群只读工具必须带 key + token（旧式管理员私聊通道已随 closed-agent 退役；请从当前 QQ 会话带 key + token 调用）' }],
    isError: true,
  };
}

/** P13-R2：群工具的二代鉴权参数——要么都不给（旧式），要么 key+token 都给。 */
function groupV2Auth(key, token) {
  const k = String(key ?? '').trim();
  const t = String(token ?? '').trim();
  if (!k && !t) return { v2: false, key: '', token: '' };
  if (!k || !t) {
    return {
      v2: false,
      key: k,
      token: t,
      error: 'key 和 token 要一起给（二代仿真）。',
    };
  }
  return { v2: true, key: k, token: t };
}

const server = new McpServer({ name: 'genzai', version: '0.3.0-r1' });

// ── 工具开关必须在**注册期**生效，而不是只在校验期 ──────────────────────────
//
// 为什么：每个工具的描述 + 参数 schema 都会随 system prompt 在**每一次**请求里重发
// （实测 41 个工具约 8.8k token）。只在校验时 403 的话，被关掉的工具依然占着上下文、
// 依然会让模型看见并调用它（然后拿到一个错误），等于「关了个寂寞」。
//
// 这里用一个注册过滤器统一处理：开关关闭 ⇒ 该工具根本不注册 ⇒ 既省 token 又不给模型误调的机会。
// DSH 在启动时读取工具清单，所以关掉/打开后需要重启 DSH 才会刷新（控制台面板已注明）。
//
// 只列**各模式共用的工具不在其中**：qq_send_group_message / qq_send_private_message / qq_reply
// 由桥接在调用时按会话令牌/白名单校验（工具开关打开时仍然注册），用 v2 的开关去决定是否注册
// 会让「开关关掉后旧发送面也消失」的语义变得不可预期，所以这三个只在调用时校验。
//
// 值可以是数组：列出的开关必须**全开**才注册（复合工具用，例如 qq_reply_and_finish 同时依赖
// 发送与收尾两个开关；只要缺一个，这个工具的描述就不该出现在模型的 schema 里）。
// P77-S6：TOOL_CONFIG_FLAGS / PROFILE_HIDDEN / 工具档位解析已抽到共享真源（src/tool-surface-rules.js），
// 注册期过滤只调同一个纯函数 mcpRegistrationDecision（tool-surface-runtime.js）——这里不再保留第二份表。
const TOOL_PROFILE = typeof resolveToolProfile === 'function'
  ? resolveToolProfile(cfg)
  : String(cfg.socialV2?.toolProfile || (cfg.socialV2?.tools?.getSnapshot === false ? 'full' : 'balanced'));
const disabledTools = [];
// P34-R2：preset 通过 env 告诉本 MCP 进程它属于哪个子系统；空 = 不按 scope 过滤（测试/兼容）。
const TOOL_SCOPE = String(process.env.GENZAI_TOOL_SCOPE ?? '').trim().toLowerCase();
// P52-R10：整理草稿只给主循环/工作；QQ/B站/画画的 schema 里不出现 consolidate 参数。
const MEMORY_CONSOLIDATION_SCOPE = !TOOL_SCOPE || TOOL_SCOPE === 'main' || TOOL_SCOPE.startsWith('work');
const MEMORY_DEEP_ACTIONS = MEMORY_CONSOLIDATION_SCOPE
  ? ['read', 'search', 'add-long', 'add-key', 'add-comment', 'name-short', 'review-forget', 'search-archive', 'recall-archive', 'consolidate']
  : ['read', 'search', 'add-long', 'add-key', 'add-comment', 'name-short', 'review-forget', 'search-archive', 'recall-archive'];
function toolInScope(name) {
  // 真源：tool-surface-runtime.js 的 registrationReasons（静态 profile 名单 + 能力层）；toolProfile 传 full 只问 scope。
  // （VM 夹具整段删掉 import、只注入旧全局；未注入 registrationReasons 时退回“无 scope = 不过滤”的旧夹具口径。）
  if (typeof registrationReasons !== 'function') return !TOOL_SCOPE;
  return registrationReasons({ scope: TOOL_SCOPE, rawName: name, config: getConfig(), toolProfile: 'full' }).length === 0;
}
{
  const registerTool = server.tool.bind(server);
  server.tool = (name, ...rest) => {
    // P77-S6：注册期唯一判断（PROFILE_HIDDEN → scope/能力层 → tools.* flag → localText.roles），与页面/守卫同源。
    const decision = typeof mcpRegistrationDecision === 'function'
      ? mcpRegistrationDecision({ scope: TOOL_SCOPE, rawName: name, config: cfg, toolProfile: TOOL_PROFILE })
      : { registered: true, reasons: [] };
    if (!decision.registered) {
      disabledTools.push(`${name}(${decision.reasons[0]?.code || 'filtered'})`);
      return undefined;
    }
    // 模型偶尔忘传 token；如果 schema 直接判 required，MCP 只回
    // 「expected string, received undefined at token」，既不行动也看不出怎么修。
    // 把 token 改成可选，并在进入 handler 前给一条能照着做的错误（不静默放行）。
    const shape = rest.find((item) => item && typeof item === 'object' && !Array.isArray(item) && item.token) ?? null;
    const tokenWasRequired = Boolean(shape?.token && typeof shape.token.isOptional === 'function' && !shape.token.isOptional());
    if (shape?.token?.optional) {
      try {
        if (typeof shape.token.isOptional === 'function' && !shape.token.isOptional()) shape.token = shape.token.optional();
      } catch {}
    }
    const cbIndex = rest.findLastIndex((item) => typeof item === 'function');
    if (tokenWasRequired && shape?.token && cbIndex >= 0) {
      const original = rest[cbIndex];
      rest[cbIndex] = async (args, extra) => {
        if (!args || args.token === undefined || args.token === null || String(args.token).trim() === '') {
          return {
            content: [{
              type: 'text',
              text: '缺少【会话令牌】：把唤醒提示里的【会话令牌】原样传给 token；令牌只属于当前会话，不要跨会话用。',
            }],
            isError: true,
          };
        }
        return original(args, extra);
      };
    }
    return registerTool(name, ...rest);
  };
}

server.tool(
  'qq_status',
  '查询机器人登录状态与账号（只读）。',
  {},
  async () => {
    try {
      const login = await onebot('get_login_info');
      let status = {};
      try { status = await onebot('get_status'); } catch {}
      return { content: [{ type: 'text', text: serializeModelData({ ...login, online: status.online, good: status.good }) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查询失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

// SnowLuma（QQ 网关）探活：只读 get_login_info。
// P40：原来独立的网关探活服务已并进主服务，工具改名 `qq_gateway_status`；
// 仍只给 B站（主循环/QQ/画画/工作都不注册），QQ 用 qq_status。
//
// ── 为什么这里**没有**启停 SnowLuma 的工具（2026-09-20 移除，不要加回来）────────────
// 曾经有 `start_snowluma` / `stop_snowluma`（`spawn launcher.bat` / `taskkill`）。
// 移除理由不是"危险"，而是**许可**：SnowLuma EULA §5.4 禁止通过自动化脚本部署其专有组件；
// 设计不变量 L6：**只探测、不部署**——永不安装、复制、打包或自动部署 SnowLuma 及其原生组件，
// 也不程序化启停其进程。QQ 侧不可用时给可操作提示（"请自行启动 SnowLuma"），而不是代劳。
async function gatewayInfo() {
  const { httpUrl, token } = getOneBotConfig();
  // P59-R10：多通道运行态快照（宿主服务/桥接写 data/state/qq-channels.json）。
  // 只读打码结果；文件不存在/坏了就回空数组，不影响主通道探活。
  const snapshotChannels = (() => {
    try {
      const stateDir = String(dataPaths()?.state ?? '').trim();
      if (!stateDir) return [];
      const raw = JSON.parse(fs.readFileSync(path.join(stateDir, 'qq-channels.json'), 'utf8'));
      return Array.isArray(raw?.channels)
        ? raw.channels.map((item) => ({
          characterId: String(item?.characterId ?? ''),
          characterName: String(item?.characterName ?? ''),
          uinMasked: String(item?.uinMasked ?? ''),
          online: item?.online === true,
          httpPort: Number(item?.httpPort) || 0,
          wsPort: Number(item?.wsPort) || 0,
          lastError: String(item?.lastError ?? '').slice(0, 200),
          primary: item?.primary === true,
        }))
        : [];
    } catch { return []; }
  })();
  // P59-R11：实时连接态来自桥接 `/api/status` 的 `snowluma.channels`（每通道 WS 的 connected /
  // accountOnline / lastError）；静态快照只作兜底。桥接没跑时退回快照，绝不把快照当实时。
  const live = await (async () => {
    try {
      const base = agentApiBase();
      const consoleToken = readConsoleToken();
      const res = await fetch(`${base}/api/status`, {
        headers: consoleToken ? { 'x-console-token': consoleToken } : {},
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) return null;
      const body = await res.json();
      const rows = Array.isArray(body?.snowluma?.channels) ? body.snowluma.channels : null;
      if (!rows || !rows.length) return null;
      return rows.map((item) => ({
        characterId: String(item?.characterId ?? ''),
        characterName: String(item?.characterName ?? ''),
        uinMasked: String(item?.uinMasked ?? ''),
        online: item?.connected === true,
        httpPort: Number(item?.httpPort) || 0,
        wsPort: Number(item?.wsPort) || 0,
        lastError: String(item?.lastError ?? '').slice(0, 200),
        primary: item?.primary === true,
      }));
    } catch { return null; }
  })();
  const channels = live || snapshotChannels;
  const channelsSource = live ? 'live' : 'snapshot';
  try {
    const res = await fetch(`${httpUrl}/get_login_info`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      const hint = res.status === 426 ? '（HTTP 426：snowluma.httpUrl 可能指向了 WebSocket 端口，请改为 OneBot HTTP API 地址）' : '';
      return { reachable: false, httpStatus: res.status, channels, channelsSource, ...(hint ? { hint } : {}) };
    }
    const body = await res.json();
    if (body?.status === 'ok' && body?.retcode === 0) {
      return { reachable: true, online: true, user_id: body.data?.user_id, nickname: body.data?.nickname, channels, channelsSource };
    }
    return { reachable: true, online: false, retcode: body?.retcode, wording: body?.wording, channels, channelsSource };
  } catch (error) {
    return { reachable: false, error: String(error?.message ?? error), channels, channelsSource };
  }
}

server.tool(
  'qq_gateway_status',
  '检查 SnowLuma（QQ 网关）是否在线（只读探活 get_login_info），并返回多 QQ 通道列表（打码 uin / 角色 / 在线 / 端口 / 最近错误；不含 token）。不可达时给可操作提示（本程序不代启动 SnowLuma）。',
  {},
  async () => {
    const info = await gatewayInfo();
    const payload = { ...info };
    if (info.reachable === false) {
      const homeDir = getConfig().snowluma?.homeDir ?? '';
      payload.hint = 'SnowLuma 网关不可达。请自行启动 SnowLuma（本程序不代装、不代启，原因见项目文档的合规说明 L6）。'
        + (homeDir ? '' : ' 若 config.json 的 snowluma.httpUrl 与实际端口不一致，也请一并检查。');
    }
    return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
  }
);

// 联网查询词清洗（并入主服务前由独立联网服务提供）：
// 去 CQ 码/控制字符、压缩空白、最多 120 字；不把整段群聊原文发给搜索引擎。
function sanitizeQuery(query) {
  return String(query ?? '')
    .replace(/\[CQ:[^\]]*\]/gi, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

server.tool(
  'web_search',
  '只读联网搜索：优先使用与 DSH 相同的 DeepSeek 联网搜索（结果更准、不把群里的词发给搜索引擎广告网络），不可用时自动回退 Bing。返回标题/URL/摘要，不执行任何本地操作。适合查网络用语、梗、事实性问题和热点。',
  { query: z.string().describe('要搜索确认的网络用语/黑话/梗/事实性问题') },
  async ({ query }) => {
    const clean = sanitizeQuery(query);
    if (!clean) {
      return { content: [{ type: 'text', text: '查询词为空，已拒绝。' }], isError: true };
    }
    try {
      const result = await webSearch(clean, { root: ROOT });
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    } catch (error) {
      return {
        content: [{ type: 'text', text: `搜索失败：${error?.message ?? error}` }],
        isError: true,
      };
    }
  }
);

server.tool(
  'web_fetch',
  '只读抓取 HTTP(S) 网页正文，默认返回前 8000 字符；禁止访问内网/本机地址，不执行任何本地操作。',
  {
    url: z.string().describe('要抓取的 http(s) URL'),
    maxChars: z.number().int().min(200).max(50000).optional().describe('正文最多字符，默认 8000；要更多可传最大 50000'),
  },
  async ({ url, maxChars = 8000 }) => {
    try {
      const result = await safeFetch(url, maxChars);
      const payload = result?.truncated
        ? { ...result, note: '正文已截断；要更多把 maxChars 调大（最多 50000）' }
        : result;
      return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
    } catch (error) {
      return {
        content: [{ type: 'text', text: `抓取失败：${error?.message ?? error}` }],
        isError: true,
      };
    }
  }
);

// P59-R13-fix2：bili_cli 的本地记录目录要跟「B站 账号主人」，不是 QQ 前台/当前角色。
// 进程内 60 秒缓存；拿不到就不注入（bili.mjs 回退 characters/current.json）。
const biliOwnerLookup = createBiliOwnerLookup({
  request: agentApi,
  log: (message) => { try { console.error(message); } catch {} },
});

server.tool(
  'bili_cli',
  'B站 唯一执行入口：只跑 bili.mjs 已知命令，不过 shell。看视频默认分镜图+字幕条+文字清单；写操作必须带 token（会话令牌），账号不归你管会被拒。参数见 help。',
  {
    command: z.string().describe('bili.mjs 命令：help / session / video / subtitles / watch-video / debrief / feed / search / comment / dynamic / share-dynamic / daily / selftest / deps 等'),
    args: z.array(z.string()).optional().describe('命令参数数组（最多 30 个，单个最多 500 字）'),
    timeoutMs: z.number().optional().describe('超时毫秒，默认 120000（看视频命令默认 240000），最大 300000'),
    withImages: z.boolean().optional().describe('watch-video / debrief 是否把分镜图（或旧九宫格）、字幕条直接返回为图片，默认 true；只要文字时传 false'),
    token: z.string().optional().describe('【会话令牌】写操作必填（唤醒提示里原样取）；读操作不用带。B站 账号只归一个角色管，不是它会被拒'),
  },
  async ({ command, args = [], timeoutMs, withImages, token }) => {
    const cmd = String(command ?? '').trim();
    const argList = Array.isArray(args) ? args : [];
    // P59-R13-fix2：B站 面本地记录（watch-history/diary/fav/额度）按账号主人落目录。
    // 查不到主人就不注入（bili.mjs 回退 current.json，单角色行为不变）。
    let ownerCharacterId = '';
    try { ownerCharacterId = await biliOwnerLookup.get(); } catch { ownerCharacterId = ''; }
    // P59-R13：写命令先问桥接「账号归谁」；没带令牌的直接回可读错误，不 spawn bili.mjs。
    let authNote = '';
    if (BILI_CLI_COMMANDS.includes(cmd) && isBiliWriteCommand(cmd, argList)) {
      const auth = await authorizeBiliWrite({ token, command: cmd, args: argList, request: agentApi });
      if (!auth.ok) {
        return { content: [{ type: 'text', text: JSON.stringify(auth.body, null, 2) }], isError: true };
      }
      // 授权回执里的角色比 60 秒缓存更准（刚换过主人时尤其重要）。
      const authorizedId = String(auth.body?.character?.id ?? '').trim();
      if (authorizedId) ownerCharacterId = authorizedId;
      if (auth.body?.hint) authNote = `\n\n【B站 归属】${auth.body.hint}`;
    }
    // P42-R3：看视频命令走两条路 ——
    //   ① 原文多留（SHEET/SUBS/STRIP 可能打在字幕/评论之后，3000 字会截掉）；
    //   ② 解析产物行 → 校验（缓存根内/真 jpg-png/体积）→ 变成 MCP image 块，模型直接看见。
    // 展示给模型的文本仍按 TOOL_RESULT_BUDGETS.biliCli 截断，图片不占文本预算。
    const isWatchCommand = command === 'watch-video' || command === 'debrief';
    const wantsImages = withImages !== false && isWatchCommand;
    const maxOutput = wantsImages ? 120000 : Math.max(1500, Math.floor(TOOL_RESULT_BUDGETS.biliCli / 2));
    // 长视频 debrief 实测 ~65s；模型不传 timeoutMs 时给看视频命令留 240s（runBiliCli 内部上限 300s）。
    const effectiveTimeout = timeoutMs ?? (isWatchCommand ? 240000 : undefined);
    const result = await runBiliCli(command, args, { timeoutMs: effectiveTimeout, maxOutput, characterId: ownerCharacterId });
    const collected = wantsImages && result.ok
      ? collectWatchImages({ stdout: result.stdout, roots: await resolveBiliShotsRoots() })
      : { images: [], notes: [], rejected: [] };
    const imageNote = collected.images.length
      ? `\n\n[图] 已附 ${collected.images.length} 张：${collected.images.map((img) => `${img.kind} ${Math.round(img.bytes / 1024)}KB`).join('、')}（已在上下文里，不用 read_image）`
      : '';
    const notes = collected.notes.length ? `\n（${collected.notes.join('；')}）` : '';
    const text = JSON.stringify(result, null, 2);
    let body;
    if (text.length <= TOOL_RESULT_BUDGETS.biliCli) body = text;
    else {
      const compact = {
        ok: result.ok,
        command: result.command,
        exitCode: result.exitCode,
        truncated: true,
        stdout: truncateText(result.stdout ?? '', Math.floor(TOOL_RESULT_BUDGETS.biliCli * 0.65), { marker: (n) => `\n…[已省略 ${n} 字；缩小命令范围或分页]…\n` }),
        stderr: truncateText(result.stderr ?? '', Math.floor(TOOL_RESULT_BUDGETS.biliCli * 0.2), { marker: (n) => `\n…[已省略 ${n} 字]…\n` }),
        note: '输出已截断；要看更多请缩小命令范围或分页',
      };
      body = JSON.stringify(compact, null, 2);
    }
    const content = [{ type: 'text', text: body + imageNote + notes + authNote }];
    for (const img of collected.images) content.push({ type: 'image', mimeType: img.mimeType, data: img.data });
    return { content, isError: result.ok !== true };
  }
);

server.tool(
  'video_cli',
  '视频唯一执行入口：只跑 video.mjs 已知命令，不过 shell。watch 默认分镜图+字幕条+清单；ask 只取证据+关键帧（自己回答）；listen --speakers 可给台词标说话人（CPU、0 显存）；小字用 --at/--cell；本地片 --local。参数见 help。',
  {
    command: z.string().describe('video.mjs 命令：help / status / watch / listen / ask / clips / music / identify / library'),
    args: z.array(z.string()).optional().describe('命令参数数组（最多 30 个，单个最多 500 字）'),
    timeoutMs: z.number().optional().describe('超时毫秒，默认 watch 240000、listen 360000、ask 180000、music 240000、identify 180000、其它 60000，最大 420000'),
    withImages: z.boolean().optional().describe('watch / ask 是否把分镜图、字幕条或问答关键帧直接返回为图片，默认 true；只要文字时传 false'),
  },
  async ({ command, args = [], timeoutMs, withImages }) => {
    // 与 bili_cli 同一条回图链路：认 SHEET/SUBS/STRIP/FRAME，校验缓存根/魔数/体积后再变成 MCP image 块。
    // P54-R4：ask 只产证据；FRAME 行回图后由模型自己回答（不重复烧一次模型）。
    const isWatchCommand = command === 'watch' || command === 'ask';
    const wantsImages = withImages !== false && isWatchCommand;
    const maxOutput = wantsImages ? 120000 : Math.max(1500, Math.floor(TOOL_RESULT_BUDGETS.biliCli / 2));
    const effectiveTimeout = timeoutMs ?? (command === 'ask' ? 180000 : isWatchCommand ? 240000 : command === 'listen' ? 360000 : undefined);
    const result = await runVideoCli(command, args, { timeoutMs: effectiveTimeout, maxOutput });
    const collected = wantsImages && result.ok
      ? collectWatchImages({ stdout: result.stdout, roots: await resolveVideoShotsRoots() })
      : { images: [], notes: [], rejected: [] };
    const imageNote = collected.images.length
      ? `\n\n[图] 已附 ${collected.images.length} 张：${collected.images.map((img) => `${img.kind} ${Math.round(img.bytes / 1024)}KB`).join('、')}（已在上下文里，不用 read_image）`
      : '';
    const notes = collected.notes.length ? `\n（${collected.notes.join('；')}）` : '';
    const text = JSON.stringify(result, null, 2);
    let body;
    if (text.length <= TOOL_RESULT_BUDGETS.biliCli) body = text;
    else {
      const compact = {
        ok: result.ok,
        command: result.command,
        exitCode: result.exitCode,
        truncated: true,
        stdout: truncateText(result.stdout ?? '', Math.floor(TOOL_RESULT_BUDGETS.biliCli * 0.65), { marker: (n) => `\n…[已省略 ${n} 字；缩小命令范围或分页]…\n` }),
        stderr: truncateText(result.stderr ?? '', Math.floor(TOOL_RESULT_BUDGETS.biliCli * 0.2), { marker: (n) => `\n…[已省略 ${n} 字]…\n` }),
        note: '输出已截断；要看更多请缩小命令范围或分页',
      };
      body = JSON.stringify(compact, null, 2);
    }
    const content = [{ type: 'text', text: body + imageNote + notes }];
    for (const img of collected.images) content.push({ type: 'image', mimeType: img.mimeType, data: img.data });
    return { content, isError: result.ok !== true };
  }
);

server.tool(
  'qq_list_groups',
  '列出机器人所在的群（只读）；带 key+token。',
  {
    key: z.string().optional().describe('会话 key'),
    token: z.string().optional().describe('会话令牌'),
    limit: z.number().optional().describe('最多返回多少个群，默认 200'),
  },
  async ({ key, token, limit }) => {
    const auth = groupV2Auth(key, token);
    if (auth.error) return { content: [{ type: 'text', text: auth.error }], isError: true };
    if (auth.v2) {
      try {
        const data = await agentApi('/api/socialV2/group-list', {
          method: 'POST',
          headers: { 'x-agent-token': auth.token },
          body: JSON.stringify({ key: auth.key, limit }),
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `查询群列表失败：${error?.message ?? error}` }], isError: true };
      }
    }
    // 无 key+token：旧式 closed-agent 通道已退役（P55-R3），fail-closed。
    return legacyReadToolDisabled();
  }
);

server.tool(
  'qq_get_group_members',
  '列群成员（只读）：key+token+groupId。',
  {
    groupId: z.union([z.number(), z.string()]).describe('群号'),
    key: z.string().optional().describe('会话 key'),
    token: z.string().optional().describe('会话令牌'),
    limit: z.number().optional().describe('最多返回多少成员，默认 200'),
  },
  async ({ groupId, key, token, limit }) => {
    const g = String(groupId);
    const auth = groupV2Auth(key, token);
    if (auth.error) return { content: [{ type: 'text', text: auth.error }], isError: true };
    if (auth.v2) {
      try {
        const data = await agentApi('/api/socialV2/group-members', {
          method: 'POST',
          headers: { 'x-agent-token': auth.token },
          body: JSON.stringify({ key: auth.key, groupId: g, limit }),
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `查询群成员失败：${error?.message ?? error}` }], isError: true };
      }
    }
    // 无 key+token：旧式 closed-agent 通道已退役（P55-R3），fail-closed。
    return legacyReadToolDisabled();
  }
);

server.tool(
  'qq_get_group_history',
  '读群历史消息（只读）；SnowLuma 可能未实现，会返回提示。',
  {
    groupId: z.union([z.number(), z.string()]).describe('群号'),
    messageSeq: z.number().optional().describe('起始消息序号（可选）'),
    key: z.string().optional().describe('会话 key'),
    token: z.string().optional().describe('会话令牌'),
    limit: z.number().optional().describe('最多返回多少条，默认 20、上限 50'),
  },
  async ({ groupId, messageSeq, key, token, limit }) => {
    const g = String(groupId);
    const auth = groupV2Auth(key, token);
    if (auth.error) return { content: [{ type: 'text', text: auth.error }], isError: true };
    if (auth.v2) {
      try {
        const data = await agentApi('/api/socialV2/group-history', {
          method: 'POST',
          headers: { 'x-agent-token': auth.token },
          body: JSON.stringify({ key: auth.key, groupId: g, messageSeq, limit }),
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `查询群历史失败：${error?.message ?? error}` }], isError: true };
      }
    }
    // 无 key+token：旧式 closed-agent 通道已退役（P55-R3），fail-closed。
    return legacyReadToolDisabled();
  }
);

server.tool(
  'qq_send_group_message',
  '向群里发一条纯文本；需要引用时传 replyToMessageId。新写法优先用 qq_send_message。',
  {
    groupId: z.union([z.number(), z.string()]).describe('群号（必须在白名单内）'),
    message: z.string().describe('消息文本，纯文本'),
    replyToMessageId: z.union([z.number(), z.string()]).optional().describe('要引用的消息 id（非零整数，可为负数）'),
    token: z.string().optional().describe('会话令牌')
  },
  async ({ groupId, message, replyToMessageId, token }) => {
    try {
      const cleanMessage = unquoteJsonString(message);
      const data = await agentApi('/api/send/group', {
        method: 'POST',
        // M-4：会话令牌只放 header。桥接已废弃 body.token ——「agent 流量」判定与总开关都基于 header，
        // 再往 body 里塞一份会让两个来源不一致，也容易让旧调用面绕过闸门。
        ...(token ? { headers: { 'x-agent-token': token } } : {}),
        body: JSON.stringify({ groupId: String(groupId), message: cleanMessage, replyToMessageId })
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `发送失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_reply',
  '引用某条消息回一条文本；只在需要明确“回的是哪条”时用。',
  {
    groupId: z.union([z.number(), z.string()]).describe('群号（必须在白名单内）'),
    replyToMessageId: z.union([z.number(), z.string()]).describe('被引用/回复的消息 id（非零整数，可为负数）'),
    message: z.string().describe('要发送的文本，纯文本，不要用 Markdown 或 CQ 码'),
    token: z.string().optional().describe('会话令牌')
  },
  async ({ groupId, replyToMessageId, message, token }) => {
    try {
      const cleanMessage = unquoteJsonString(message);
      const data = await agentApi('/api/send/reply', {
        method: 'POST',
        ...(token ? { headers: { 'x-agent-token': token } } : {}),
        body: JSON.stringify({ groupId: String(groupId), replyToMessageId, message: cleanMessage })
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `发送失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_send_private_message',
  '给好友发私聊；可带 replyToMessageId 引用某条消息。',
  {
    userId: z.union([z.number(), z.string()]).describe('好友 QQ 号（必须在白名单内）'),
    message: z.string().describe('消息文本，纯文本'),
    replyToMessageId: z.union([z.number(), z.string()]).optional().describe('要引用的消息 id（非零整数，可为负数）'),
    token: z.string().optional().describe('会话令牌')
  },
  async ({ userId, message, replyToMessageId, token }) => {
    try {
      const cleanMessage = unquoteJsonString(message);
      const data = await agentApi('/api/send/private', {
        method: 'POST',
        ...(token ? { headers: { 'x-agent-token': token } } : {}),
        body: JSON.stringify({ userId: String(userId), message: cleanMessage, replyToMessageId })
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `发送失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

// ── 二代仿真模式（reserved2）工具 ─────────────────────────────────────────
server.tool(
  'qq_get_prompt',
  '查看当前仿真模式的提示词/角色/工具/唤醒配置（只读）。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    mode: z.enum(['tone', 'full']).optional().describe('默认 tone；需要完整核心时传 full'),
    sections: z.array(z.enum(['role', 'wake', 'memory', 'stickers', 'closure', 'voices'])).optional().describe('默认 role/wake/memory；需要表情/收尾/语音库时显式加'),
  },
  async ({ key, token, mode, sections }) => {
    try {
      const q = new URLSearchParams({ key });
      if (mode) q.set('mode', mode);
      if (Array.isArray(sections) && sections.length) q.set('sections', sections.join(','));
      const data = await agentApi(`/api/socialV2/prompt?${q}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取提示词失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_context_snapshot',
  '读会话上下文（未读+最近+状态+活跃成员）；精确正文用 qq_get_message_detail。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    include: z.array(z.enum(['unread', 'recent', 'social', 'activeMembers'])).optional().describe('默认四类都取；只取需要的可减少结果'),
    unreadLimit: z.number().int().min(1).max(100).optional().describe('未读最多返回条数，默认 10'),
    recentLimit: z.number().int().min(1).max(100).optional().describe('最近消息最多返回条数，默认 8'),
    afterSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('只取 seq 大于该水位的未读'),
    textChars: z.number().int().min(40).max(2000).optional().describe('每条正文最多字符，默认 200'),
  },
  async ({ key, token, include, unreadLimit, recentLimit, afterSeq, textChars }) => {
    try {
      const q = new URLSearchParams({ key });
      if (Array.isArray(include) && include.length) q.set('include', include.join(','));
      if (unreadLimit) q.set('unreadLimit', String(unreadLimit));
      if (recentLimit) q.set('recentLimit', String(recentLimit));
      if (afterSeq) q.set('afterSeq', String(afterSeq));
      if (textChars) q.set('textChars', String(textChars));
      const data = await agentApi('/api/socialV2/snapshot?' + q.toString(), { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: '获取上下文快照失败：' + String(error?.message ?? error) }], isError: true };
    }
  }
);
server.tool(
  'qq_read',
  '一次读全当前会话（未读+最近+社交状态+活跃成员）；优先用它，别连着调其他读工具。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    afterSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('只取 seq 大于该水位的未读'),
  },
  async ({ key, token, afterSeq }) => {
    try {
      const q = new URLSearchParams({ key });
      if (afterSeq !== undefined) q.set('afterSeq', String(afterSeq));
      const data = await agentApi('/api/socialV2/snapshot?' + q.toString(), { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: '读取失败：' + String(error?.message ?? error) }], isError: true };
    }
  }
);

server.tool(
  'qq_get_unread_messages',
  '读未读，不自动标已读；积压时用 afterSeq 从水位补读。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    limit: z.number().optional().describe('最多返回条数，默认 20'),
    afterSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('读取本地 seq 大于此水位的最早一页；省略则沿用返回最新一页的旧行为')
  },
  async ({ key, token, limit, afterSeq }) => {
    try {
      const data = await agentApi(`/api/socialV2/unread?key=${encodeURIComponent(key)}&limit=${limit ?? 20}${afterSeq === undefined ? '' : `&afterSeq=${afterSeq}`}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取未读消息失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_recent_messages',
  '读最近消息（只读）；offset 可扩大范围。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    limit: z.number().optional().describe('最多返回条数，默认 48'),
    offset: z.number().optional().describe('跳过最近 N 条，用于向前翻看更早消息，默认 0')
  },
  async ({ key, token, limit, offset }) => {
    try {
      const data = await agentApi(`/api/socialV2/recent?key=${encodeURIComponent(key)}&limit=${limit ?? 20}&offset=${offset ?? 0}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取最近消息失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_social_state',
  '查看会话仿真状态：唤醒配置/未读/上次唤醒/上次发言（只读）。',
  { key: z.string().describe('会话 key'), token: z.string().describe('会话令牌') },
  async ({ key, token }) => {
    try {
      const data = await agentApi(`/api/socialV2/state?key=${encodeURIComponent(key)}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取状态失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_mark_read',
  '把已看到的消息标已读；throughSeq 用 readThroughSeq，别清掉新到的。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    throughSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('已读水位（用 readThroughSeq）')
  },
  async ({ key, token, throughSeq }) => {
    try {
      const data = await agentApi('/api/socialV2/mark-read', { method: 'POST', body: JSON.stringify({ key, throughSeq }), headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `标记已读失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_close_conversation',
  '自然收尾这段对话（不是潜水，之后仍会醒）；对方还在提问时别用。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    throughSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('顺带确认已读（用 readThroughSeq）'),
    reason: z.enum(['natural', 'topic-done', 'explicit-end', 'busy', 'tired', 'other']).optional().describe('收尾原因：natural/topic-done/explicit-end/busy/tired/other'),
    summary: z.string().max(200).optional().describe('这次收在哪（一句话，给下次的自己看）'),
    nextOpening: z.string().max(120).optional().describe('下次可以怎么自然接（一句话，可选）')
  },
  async ({ key, token, throughSeq, reason, summary, nextOpening }) => {
    try {
      const data = await agentApi('/api/socialV2/close', {
        method: 'POST',
        body: JSON.stringify({ key, throughSeq, reason, summary, nextOpening }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `收尾失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_reply_and_finish',
  '回一条并顺手收尾；适合回完这句就结束的情况。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    messages: z.union([z.array(z.string()).min(1), z.string()]).describe('字符串=一条，数组=多条；必须合法 JSON'),
    summary: z.string().max(200).optional().describe('这次收在哪（一句话，给下次的自己看）'),
    nextOpening: z.string().max(120).optional().describe('下次可以怎么自然接（一句话，可选）'),
    throughSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('已读水位，用已查看结果里的 readThroughSeq')
  },
  async ({ key, token, messages, summary, nextOpening, throughSeq }) => {
    try {
      let finalMessages = messages;
      if (typeof finalMessages === 'string') {
        const trimmed = finalMessages.trim();
        // 兼容模型把数组序列化成 JSON 字符串传入的情况，例如 "[...]"。
        if (trimmed.startsWith('[')) {
          try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) finalMessages = parsed.map(String);
          } catch {}
        }
      }
      const isBurst = Array.isArray(finalMessages);
      const sent = await agentApi(isBurst ? '/api/socialV2/send-burst' : '/api/socialV2/send-message', {
        method: 'POST',
        body: JSON.stringify(isBurst ? { key, messages: finalMessages } : { key, message: String(finalMessages) }),
        headers: { 'x-agent-token': token },
        timeoutMs: 300000
      });
      let closed = null;
      let closeError = '';
      try {
        closed = await agentApi('/api/socialV2/close', {
          method: 'POST',
          body: JSON.stringify({ key, throughSeq, summary, nextOpening }),
          headers: { 'x-agent-token': token }
        });
      } catch (error) {
        // 发都发出去了，收尾失败不能把整次调用判成失败（否则模型会以为没发出去而重发）。
        closeError = errorText(error?.message ?? error, '收尾失败');
      }
      return { content: [{ type: 'text', text: serializeModelData({ sent, closed, closeError: closeError || undefined }) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `发送失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_set_wake_config',
  '设置唤醒配置：mode、时长、触发条件（@/名字/关键词/提问/拍一拍/概率/指定成员）。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    throughSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('顺带确认已读（用 readThroughSeq）'),
    config: z.object({
      mode: z.enum(['diving', 'active']).optional().describe('diving=潜水，active=活跃（anyMessage 开启）'),
      infinite: z.boolean().optional().describe('true=无限期，只有条件命中才唤醒；false=有限时间'),
      sleepMs: z.number().optional().describe('有限潜水毫秒数（从当前时间起算）'),
      sleepUntil: z.string().optional().describe('有限潜水截止时间 ISO 字符串，优先级高于 sleepMs'),
      triggers: z.object({
        atMention: z.boolean().optional().describe('被 @ 或引用自己时唤醒'),
        nameMention: z.boolean().optional().describe('被叫名字/昵称时唤醒'),
        speakerIds: z.array(z.union([z.number(), z.string()])).max(20).optional().describe('指定群友 QQ 号数组：这些群友中任意一位发言时唤醒（可选，最多 20 个，不设置则不启用；私聊不适用，设置会被桥接清除；可从 qq_get_active_members / qq_get_group_members / qq_get_message_detail 的 userId/user_id 获取）'),
        keywords: z.array(z.string()).optional().describe('出现任意关键词时唤醒'),
        question: z.boolean().optional().describe('被直接提问/点名挑战时唤醒'),
        poke: z.boolean().optional().describe('有人拍一拍时唤醒（群聊包括拍自己/拍别人，私聊为对方拍自己）'),
        anyMessage: z.boolean().optional().describe('任意新消息都唤醒（活跃模式）'),
        probability: z.number().optional().describe('普通消息按该概率随机唤醒（0~1）')
      }).optional(),
      batchWindowMs: z.number().optional().describe('多条消息合并唤醒窗口（毫秒，>=1000）')
    }).describe('要设置的唤醒配置，缺省字段保留原值')
  },
  async ({ key, token, config, throughSeq }) => {
    try {
      const data = await agentApi('/api/socialV2/wake-config', { method: 'POST', body: JSON.stringify({ key, config, throughSeq }), headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `设置唤醒配置失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_send_burst',
  '群聊分多条发（最多 8 条），桥接按真人间隔；不要拆句刷屏。',
  {
    groupId: z.union([z.number(), z.string()]).describe('群号（必须在白名单内）'),
    token: z.string().describe('会话令牌'),
    messages: z.union([z.array(z.any()).min(1), z.string()]).describe('要发送的消息数组，每条为纯文本；也兼容传入 JSON 数组字符串')
  },
  async ({ groupId, token, messages }) => {
    try {
      const key = `group:${groupId}`;
      let finalMessages = messages;
      if (typeof finalMessages === 'string') {
        const trimmed = finalMessages.trim();
        // 兼容模型把数组序列化成 JSON 字符串传入的情况，例如 "[...]"。
        if (trimmed.startsWith('[')) {
          try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) finalMessages = parsed.map(String);
          } catch {}
        } else if (trimmed.startsWith('"')) {
          // 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
          try {
            const parsed = JSON.parse(trimmed);
            if (typeof parsed === 'string') finalMessages = parsed;
            else if (Array.isArray(parsed)) finalMessages = parsed.map(String);
          } catch {}
        }
      }
      const data = await agentApi('/api/socialV2/send-burst', {
        method: 'POST',
        body: JSON.stringify({ key, messages: normalizeMessages(finalMessages) }),
        headers: { 'x-agent-token': token },
        timeoutMs: 300000
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `分条发送失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_send_message',
  '统一发送：字符串=一条、数组=多条（最多 8 条）；中文也必须带引号，不要写裸文本；可引用 replyToMessageId。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    messages: z.union([z.string(), z.array(z.any()).min(1)]).describe('字符串=一条，数组=多条；必须合法 JSON'),
    replyToMessageId: z.union([z.number(), z.string()]).optional().describe('要引用的消息 id（非零整数，可为负数）'),
    atUserId: z.union([z.number(), z.string()]).optional().describe('要 @ 的群成员 QQ 号（群聊中用于点名某个人；与引用二选一即可，不要滥用）'),
    gapMode: z.enum(['auto', 'fixed', 'byLength']).optional().describe('auto=桥接随机；fixed=固定间隔；byLength=按字数计算'),
    gapMs: z.number().optional().describe('fixed 模式下的统一间隔（毫秒）'),
    gaps: z.array(z.number()).optional().describe('fixed 模式下逐条间隔（长度=条数-1）')
  },
  async ({ key, token, messages, replyToMessageId, atUserId, gapMode, gapMs, gaps }) => {
    try {
      let finalMessages = messages;
      if (typeof finalMessages === 'string') {
        const trimmed = finalMessages.trim();
        // 兼容模型把数组序列化成 JSON 字符串传入的情况，例如 "[...]"。
        if (trimmed.startsWith('[')) {
          try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) finalMessages = parsed.map(String);
          } catch {}
        } else if (trimmed.startsWith('"')) {
          // 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
          try {
            const parsed = JSON.parse(trimmed);
            if (typeof parsed === 'string') finalMessages = parsed;
            else if (Array.isArray(parsed)) finalMessages = parsed.map(String);
          } catch {}
        }
      }
      const data = await agentApi('/api/socialV2/send-message', {
        method: 'POST',
        body: JSON.stringify({ key, messages: normalizeMessages(finalMessages), replyToMessageId, atUserId: atUserId ?? null, gapMode, gapMs, gaps }),
        headers: { 'x-agent-token': token },
        timeoutMs: 300000
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `发送失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

// P41：交付（把画画/工作成品发给主人私聊）。只认清单编号，不接受路径。
server.tool(
  'qq_send_file',
  '把交付清单里的成品发给主人私聊：list/send/resend/image；只认清单编号，不接受路径。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    action: z.enum(['list', 'send', 'resend', 'image']).optional().describe('list=看清单（默认）；send=发；resend=重发；image=网图'),
    item: z.string().optional().describe('清单编号（"1"）或条目 id'),
    url: z.string().optional().describe('https 网图地址（action=image）')
  },
  async ({ key, token, action, item, url }) => {
    try {
      const data = await agentApi('/api/socialV2/deliver', {
        method: 'POST',
        body: JSON.stringify({ key, action: action || 'list', item: item || '', url: url || '', token }),
        headers: { 'x-agent-token': token },
        timeoutMs: 300000
      });
      const text = data?.text
        ? truncateText(String(data.text), TOOL_RESULT_BUDGETS.qqDeliverList)
        : serializeModelData(data);
      return { content: [{ type: 'text', text }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `交付失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

if (cfg.socialV2?.tools?.sendPoke !== false) {
  server.tool(
    'qq_send_poke',
    '拍一拍；群聊必传 targetUserId，别频繁。',
    {
      key: z.string().describe('会话 key'),
      token: z.string().describe('会话令牌'),
      targetUserId: z.union([z.number(), z.string()]).optional().describe('要拍的群友 QQ 号（群聊必填；私聊可选）')
    },
    async ({ key, token, targetUserId }) => {
      try {
        const data = await agentApi('/api/socialV2/send-poke', {
          method: 'POST',
          body: JSON.stringify({ key, targetUserId: targetUserId != null ? String(targetUserId) : '' }),
          headers: { 'x-agent-token': token },
          timeoutMs: 60000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `拍一拍失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

server.tool(
  'qq_wait_for_messages',
  '等消息（不耗 token；新消息或明确发给本会话的事件才叫醒你）。连续 5 分钟没有对方新消息自动静默结束本轮（terminal，不告别、不再叫醒）；messages 等新消息、reply 短静默；timeoutMs 可更短。followUpAfterMs：到点仍无新消息就提醒你决定补不补（不自动发送；上次发言后最多 2 次）。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    purpose: z.enum(['messages', 'reply']).optional().describe('messages=等新消息；reply=回复前短静默'),
    timeoutMs: z.number().optional().describe('等待毫秒：默认/上限 5 分钟静默预算；更小值只等一小段（timedOut 不结束本轮）'),
    minNewMessages: z.number().optional().describe('messages：至少几条新消息（默认 1）'),
    quietMs: z.number().optional().describe('防抢话静默毫秒，建议 10000~12000'),
    followUpAfterMs: z.number().optional().describe('仅 messages：N 毫秒后仍无新消息时提醒你决定补不补一句，不自动发送。须早于静默结束、>=1000；上次发言后最多 2 次')
  },
  async ({ key, token, purpose, timeoutMs, minNewMessages, quietMs, followUpAfterMs }) => {
    try {
      // 必须走长轮询通道：全局 fetch（undici）有 300s headersTimeout，而最长等满 5 分钟静默预算。
      const data = await agentApiLongPoll('/api/socialV2/wait', {
        method: 'POST',
        body: JSON.stringify({ key, purpose, timeoutMs, minNewMessages, quietMs, ...(followUpAfterMs !== undefined ? { followUpAfterMs } : {}) }),
        headers: { 'x-agent-token': token },
        timeoutMs: Math.min(725000, Math.min(300000, Math.max(0, Number(timeoutMs) || 300000)) + Math.max(Number(quietMs) || 0, 10000) + 20000)
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `等待失败：${errorText(error, '等待失败（未说明原因）')}` }], isError: true };
    }
  }
);

server.tool(
  'qq_report_feedback',
  '把遇到的问题/困惑反馈给控制台。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    level: z.enum(['info', 'warning', 'error']).optional().describe('反馈级别，默认 info'),
    message: z.string().describe('反馈内容')
  },
  async ({ key, token, level, message }) => {
    try {
      const data = await agentApi('/api/socialV2/feedback', {
        method: 'POST',
        body: JSON.stringify({ key, level, message }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `反馈失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_my_recent_messages',
  '看自己最近发过的话（只读），避免重复。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    limit: z.number().optional().describe('最多返回条数，默认 48')
  },
  async ({ key, token, limit }) => {
    try {
      const data = await agentApi(`/api/socialV2/my-recent?key=${encodeURIComponent(key)}&limit=${limit ?? 10}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取自己消息失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_message_detail',
  '看单条消息详情（只读）；正文最多 200 字，长文不是这里读。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    messageId: z.union([z.number(), z.string()]).describe('要查看的消息 id（QQ 消息 id 可能为负数）')
  },
  async ({ key, token, messageId }) => {
    try {
      const data = await agentApi(`/api/socialV2/message-detail?key=${encodeURIComponent(key)}&messageId=${encodeURIComponent(String(messageId))}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取消息详情失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_active_members',
  '看最近活跃成员（只读）。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    limit: z.number().optional().describe('最多返回人数，默认 10，最大 20')
  },
  async ({ key, token, limit }) => {
    try {
      const data = await agentApi(`/api/socialV2/active-members?key=${encodeURIComponent(key)}&limit=${limit ?? 10}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取活跃成员失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_memory_append',
  '记一条轻量记忆：进行中的话题/待说的话/对某人的印象。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    category: z.enum(['activeTopic', 'pendingThought', 'memberImpression']).describe('记忆类别'),
    content: z.string().describe('记忆内容，例如话题、想说的话、对某人的印象标签'),
    extra: z.object({
      target: z.string().optional().describe('memberImpression 时的群友名字/昵称'),
      participants: z.array(z.string()).optional().describe('activeTopic 的参与者列表'),
      pendingQuestion: z.string().optional().describe('activeTopic 里还没问出口的问题'),
      motivation: z.string().optional().describe('pendingThought 的动机，如 curiosity/sociability'),
      expiresAtMs: z.number().optional().describe('pendingThought 过期毫秒数，默认 2 小时')
    }).optional().describe('附加信息')
  },
  async ({ key, token, category, content, extra }) => {
    try {
      const data = await agentApi('/api/socialV2/memory-append', {
        method: 'POST',
        body: JSON.stringify({ key, category, content, extra: extra || {} }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `记忆写入失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_memory_query',
  '查看本会话轻量记忆（只读）。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    category: z.enum(['activeTopic', 'pendingThought', 'memberImpression']).optional().describe('可选：只看某一类记忆')
  },
  async ({ key, token, category }) => {
    try {
      const q = new URLSearchParams({ key });
      if (category) q.set('category', category);
      const data = await agentApi(`/api/socialV2/memory?${q.toString()}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `记忆读取失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_memory_remove',
  '删除一条轻量记忆（按原文或名字匹配）。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    category: z.enum(['activeTopic', 'pendingThought', 'memberImpression']).describe('记忆类别'),
    content: z.string().optional().describe('要删除的话题/想法原文（memberImpression 不需要）'),
    target: z.string().optional().describe('memberImpression 时要删除的群友名字')
  },
  async ({ key, token, category, content, target }) => {
    try {
      const data = await agentApi('/api/socialV2/memory-remove', {
        method: 'POST',
        body: JSON.stringify({ key, category, content: content || '', target: target || '' }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `记忆删除失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_memory_clear',
  '清空轻量记忆；传类别只清该类。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    category: z.enum(['activeTopic', 'pendingThought', 'memberImpression']).optional().describe('要清空的类别，缺省清空全部')
  },
  async ({ key, token, category }) => {
    try {
      const data = await agentApi('/api/socialV2/memory-clear', {
        method: 'POST',
        body: JSON.stringify({ key, category: category || '' }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `记忆清空失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'home_character_card',
  '角色卡六维（际/形/喜/识/业/神）：read 读；patch 只写有依据的字段；request 给非主循环用。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    action: z.enum(['read', 'patch', 'request']).describe('read/patch/request'),
    patch: z.record(z.string(), z.any()).optional().describe('嵌套变更对象'),
    onlyEmpty: z.boolean().optional().describe('默认 true：只补空字段/上次由模型写的字段'),
    reason: z.string().optional().describe('request：为什么想改角色卡'),
    waitMs: z.number().int().min(0).max(30000).optional().describe('request：等主循环处理的最多毫秒数，默认 15000')
  },
  async ({ key, token, action, patch, onlyEmpty, reason, waitMs }) => {
    try {
      if (action === 'patch' || action === 'request') {
        const data = await agentApi('/api/socialV2/character-card', {
          method: 'POST',
          timeoutMs: action === 'request' ? Math.max(20000, Number(waitMs || 15000) + 5000) : undefined,
          body: JSON.stringify({ key, action: action === 'request' ? 'request' : 'patch', request: action === 'request', patch: patch || {}, reason, onlyEmpty: onlyEmpty !== false, waitMs }),
          headers: { 'x-agent-token': token }
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      }
      const data = await agentApi(`/api/socialV2/character-card?key=${encodeURIComponent(key)}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `角色卡操作失败${codeSuffix(error)}：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'home_inner_state',
  '内心/规划与心念：read 默认只给进行中；写默认只回执；view=full 看全量。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    action: z.enum(['read', 'update', 'request', 'add-plan', 'remove-plan', 'clear-completed', 'add-thought', 'update-thought', 'remove-thought']).describe('动作（取值见 enum）'),
    view: z.enum(['compact', 'full']).optional().describe('compact（省上下文）/ full（完整）'),
    emotions: z.record(z.string(), z.any()).optional().describe('情绪对象 {id:{value,short,long}}'),
    feelings: z.record(z.string(), z.any()).optional().describe('感受对象 {id:-10..10}'),
    plans: z.array(z.record(z.string(), z.any())).optional().describe('规划数组（字段见框架说明）'),
    planIds: z.array(z.string()).optional().describe('remove-plan：要删除的规划 id 列表（先用 read 拿最新 id）'),
    thoughts: z.array(z.record(z.string(), z.any())).optional().describe('request：想提交的新心念 [{text,pin}]；主循环决定收不收'),
    thoughtIds: z.array(z.string()).optional().describe('要删的心念 id 列表'),
    id: z.string().optional().describe('update-thought：心念 id'),
    pin: z.boolean().optional().describe('置顶=true，流水=false'),
    layer: z.enum(['short', 'medium', 'long']).optional().describe('时间档 short/medium/long'),
    text: z.string().optional().describe('正文（也可放 plans[0].text）'),
    note: z.string().optional().describe('规划备注'),
    reason: z.string().optional().describe('request：为什么想改内心'),
    dueAt: z.string().optional().describe('规划截止时间（可选）'),
    alarmAt: z.string().optional().describe('规划闹钟（ISO 时间，可选）；到点只叫醒角色，不自动发消息'),
    durationDays: z.number().int().min(0).max(3650).optional().describe('规划持续时间/跨度（天）；用于判断短期/中期/长期'),
    importance: z.number().int().min(0).max(10).optional().describe('add-plan：重要程度 0-10 整数；越大越先做'),
    waitMs: z.number().int().min(0).max(30000).optional().describe('request：等主循环处理的最多毫秒数，默认 15000')
  },
  async ({ key, token, action, view, emotions, feelings, plans, planIds, thoughts, thoughtIds, id, pin, layer, text, note, reason, dueAt, alarmAt, durationDays, importance, waitMs }) => {
    try {
      if (action === 'read') {
        const q = new URLSearchParams({ key });
        if (view) q.set('view', view);
        const data = await agentApi(`/api/socialV2/inner-state?${q.toString()}`, { headers: { 'x-agent-token': token } });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      }
      let body;
      if (action === 'request') {
        body = { key, action: 'request', emotions: emotions || {}, feelings: feelings || {}, plans: plans || [], thoughts: thoughts || [], reason, waitMs };
      } else if (action === 'add-plan') {
        body = {
          key, action: 'add-plan', layer: plans?.[0]?.layer || layer || 'short',
          text: plans?.[0]?.text || text || '', note, dueAt, alarmAt: plans?.[0]?.alarmAt ?? alarmAt,
          durationDays: plans?.[0]?.durationDays ?? durationDays,
          importance: plans?.[0]?.importance ?? importance,
        };
      } else if (action === 'remove-plan') {
        body = { key, action: 'remove-plan', planIds: planIds || [] };
      } else if (action === 'clear-completed') {
        body = { key, action: 'clear-completed', layer };
      } else if (action === 'add-thought') {
        body = { key, action: 'add-thought', text: thoughts?.[0]?.text || text || '', pin: thoughts?.[0]?.pin ?? pin };
      } else if (action === 'update-thought') {
        body = { key, action: 'update-thought', id, text, pin };
      } else if (action === 'remove-thought') {
        body = { key, action: 'remove-thought', thoughtIds: thoughtIds || [] };
      } else {
        body = { key, action: 'update', emotions: emotions || {}, feelings: feelings || {}, plans: plans || [] };
      }
      // P22-R3：写操作的返回也默认 compact，别让每次 update 回 25k 全文。
      // P39-R2：默认改成回执（只回改了哪几项）；显式 view=compact/full 才回状态。
      body.view = view || '';
      const data = await agentApi('/api/socialV2/inner-state', {
        method: 'POST',
        timeoutMs: action === 'request' ? Math.max(20000, Number(waitMs || 15000) + 5000) : undefined,
        body: JSON.stringify(body), headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `内心活动操作失败${codeSuffix(error)}：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'home_skill',
  '技巧库：list/search/read/run/request/results；主循环用 write 沉淀/更新技巧：先查已有、按需 read；通用软件任务成功后把确认有效的步骤存成文本技巧（适用软件、whenToUse、步骤、验证点、注意事项、tags、readers）；不存密码/验证码/密钥/令牌/聊天原文；技巧不替代租约/审批/额度，不自动执行代码。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    action: z.enum(['list', 'search', 'read', 'write', 'request', 'run', 'results']).describe('动作（取值见 enum）'),
    id: z.string().optional().describe('技巧 id'),
    no: z.union([z.number().int(), z.string()]).optional().describe('read/run：书号（3 或 "#003"）'),
    q: z.string().optional().describe('search：标题/标签/摘要/拼音关键词'),
    tags: z.array(z.string()).optional().describe('write/request：标签数组；search：标签筛选（AND）'),
    title: z.string().optional().describe('write/request：标题'),
    summary: z.string().optional().describe('write/request：一句话摘要'),
    whenToUse: z.string().optional().describe('write/request：何时用（≤40 字）'),
    body: z.string().optional().describe('write/request：正文（文本层）'),
    code: z.string().optional().describe('程序代码（module.exports 函数）'),
    inputExample: z.string().optional().describe('write/request：程序输入示例（JSON 字符串）'),
    kind: z.enum(['text', 'program', 'both']).optional().describe('write：text=只有正文，program=只有程序，both=两层都有'),
    readers: z.array(z.enum(['qq-group', 'qq-private', 'qq-owner', 'bili', 'paint', 'pet'])).optional().describe('write/request：谁能读（不传=只有主循环/工作）'),
    permissions: z.number().int().min(0).max(3).optional().describe('程序权限 0/1/2/3（当前只跑 1）'),
    reason: z.string().optional().describe('request：为什么值得做（≤400 字）'),
    input: z.record(z.string(), z.any()).optional().describe('run：程序输入 JSON 对象')
  },
  async ({ key, token, action, id, no, q: query, tags, title, summary, whenToUse, body, code, inputExample, kind, readers, permissions, reason, input }) => {
    try {
      if (action === 'write' || action === 'request') {
        const data = await agentApi('/api/socialV2/skills', {
          method: 'POST',
          body: JSON.stringify({ key, action, id, title, summary, whenToUse, body, code, inputExample, kind, tags, readers, permissions, reason }),
          headers: { 'x-agent-token': token }
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      }
      if (action === 'run') {
        const data = await agentApi('/api/socialV2/skills', {
          method: 'POST',
          body: JSON.stringify({ key, action: 'run', id, no, input: input || {} }),
          headers: { 'x-agent-token': token }
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      }
      const params = new URLSearchParams({ key });
      if (action === 'search') {
        params.set('action', 'search');
        params.set('q', String(query || ''));
        for (const tag of Array.isArray(tags) ? tags : []) params.append('tags', tag);
      } else if (action === 'results') {
        params.set('action', 'results');
      } else if (action === 'read') {
        if (id) params.set('id', id);
        if (no !== undefined) params.set('no', String(no));
      }
      const data = await agentApi(`/api/socialV2/skills?${params.toString()}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `技巧操作失败${codeSuffix(error)}：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'home_skill_admin',
  '技巧审核台（仅主循环）：requests/approve/reject。',
  {
    key: z.string().describe('固定用 subsystem:main'),
    token: z.string().describe('主循环会话令牌'),
    action: z.enum(['requests', 'approve', 'reject', 'set-enabled', 'readers', 'shelf', 'report-owner']).describe('动作（取值见 enum）'),
    commandId: z.string().optional().describe('approve/reject：申请命令 id'),
    id: z.string().optional().describe('技巧 id（readers/shelf/report-owner 可传）'),
    no: z.union([z.number().int(), z.string()]).optional().describe('书号（3 或 "#003"）'),
    title: z.string().optional().describe('approve：改标题'),
    summary: z.string().optional().describe('approve：改摘要'),
    body: z.string().optional().describe('approve：改正文'),
    code: z.string().optional().describe('approve：改程序代码'),
    inputExample: z.string().optional().describe('approve：改输入示例'),
    tags: z.array(z.string()).optional().describe('approve：改自由标签（功能标签由系统锁）'),
    readers: z.array(z.enum(['qq-group', 'qq-private', 'qq-owner', 'bili', 'paint', 'pet'])).optional().describe('approve/readers：读者名单'),
    permissions: z.number().int().min(0).max(3).optional().describe('approve：程序权限'),
    enabled: z.boolean().optional().describe('approve/set-enabled：是否启用程序'),
    channel: z.enum(['main', 'qq', 'bili', 'work', 'paint', 'pet']).optional().describe('shelf：哪个系统的书单'),
    op: z.enum(['add', 'remove', 'move']).optional().describe('shelf：add/remove/move'),
    direction: z.number().int().optional().describe('shelf move：-1 上移 / 1 下移'),
    reason: z.string().optional().describe('reject：拒绝理由'),
    note: z.string().optional().describe('report-owner：给主人的一句话说明')
  },
  async ({ key, token, action, commandId, id, no, title, summary, body, code, inputExample, tags, readers, permissions, enabled, channel, op, direction, reason, note }) => {
    try {
      const data = await agentApi('/api/socialV2/skills', {
        method: 'POST',
        body: JSON.stringify({ key, action, commandId, id, no, title, summary, body, code, inputExample, tags, readers, permissions, enabled, channel, op, direction, reason, note }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `技巧审核失败${codeSuffix(error)}：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'home_subsystem',
  '子系统（七面，含游戏）：status/wait/checkpoint 轻量台账/sleep+alarm-* 睡眠闹铃/set-rhythm 节奏/start/stop/handoff 等；sleep 保留会话，只靠闹铃或主人醒。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    action: z.enum(['status', 'request-change', 'list-requests', 'resolve-request', 'start', 'stop', 'wait', 'set-rhythm', 'handoff', 'takeover', 'sleep', 'alarm-add', 'alarm-update', 'alarm-cancel', 'alarm-list', 'self-task', 'intent', 'checkpoint']).describe('动作（checkpoint 轻量工作台账；sleep 保留会话，只靠闹铃或主人醒；alarm-* 闹铃；set-rhythm 节奏；self-task/intent 自驱）'),
    target: z.enum(['main', 'qq', 'bili', 'work', 'paint']).optional().describe('start/stop 的目标子系统'),
    kind: z.enum(['inner', 'card', 'subsystem', 'work']).optional().describe('request-change：改内心/角色卡、申请启停子系统，或提交工作任务'),
    changes: z.record(z.string(), z.any()).optional().describe('变更对象；checkpoint {op,text?,kind?,id?,key?}；set-rhythm {selfMinutes?,activeMinutes?}；sleep/alarm 用闹铃字段'),
    alarmId: z.string().optional().describe('alarm-update/cancel：闹铃 id（alarm-list 可看）'),
    intentAction: z.enum(['today', 'propose', 'accept', 'decline', 'done']).optional().describe('intent 的子动作：today=看今天提没提；propose=提一件（配 text）；accept/decline/done=状态迁移'),
    text: z.string().optional().describe('intent propose 的一句话（≤80 字，只写想做什么，不写步骤）'),
    reason: z.string().optional().describe('request-change：为什么想改'),
    requestId: z.string().optional().describe('resolve-request：请求 id'),
    requestStatus: z.enum(['applied', 'rejected']).optional().describe('resolve-request：应用还是拒绝'),
    note: z.string().optional().describe('备注'),
    waitMs: z.number().int().min(0).max(30000).optional().describe('request-change：等主循环处理的最多毫秒数，默认 15000'),
    timeoutMs: z.number().int().min(5000).max(600000).optional().describe('wait：单次常驻等待的最长毫秒数，默认 300000'),
    active: z.boolean().optional().describe('takeover：true=这段有问题继续问主循环；false=这段让 QQ 自己来'),
    summary: z.string().optional().describe('交接正文（≤1200 字）'),
    detail: z.boolean().optional().describe('status：回 30 条命令与能力表（排障用）'),
  },
  async ({ key, token, action, target, kind, changes, alarmId, intentAction, text, reason, requestId, requestStatus, note, waitMs, timeoutMs, summary, active, detail }, extra = {}) => {
    try {
      if (action === 'status') {
        const q = new URLSearchParams({ key });
        if (detail === true) q.set('detail', '1');
        const data = await agentApi(`/api/socialV2/subsystem?${q.toString()}`, { headers: { 'x-agent-token': token } });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      }
      const body = {
        key, action,
        ...(target ? { target } : {}),
        ...(kind ? { kind } : {}),
        ...(changes ? { changes } : {}),
        ...(alarmId ? { alarmId } : {}),
        ...(intentAction ? { intentAction } : {}),
        ...(text ? { text } : {}),
        ...(reason ? { reason } : {}),
        ...(requestId ? { requestId } : {}),
        ...(requestStatus ? { status: requestStatus } : {}),
        ...(note ? { note } : {}),
        ...(waitMs !== undefined ? { waitMs } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(active !== undefined ? { active } : {}),
        ...(summary ? { summary } : {}),
        ...(detail === true ? { detail: true } : {}),
      };
      const requestTimeout = action === 'wait'
        // P74-R6：主循环 wait 改为事件驱动长轮询（到真实事件才返回）；这里给接近 Node/DSH
        // 定时器上限（2147483647ms）的网络保持时间；旧 timeoutMs 参数仅兼容保留。
        ? 2147000000
        : action === 'request-change'
          ? Math.max(20000, Number(waitMs || 15000) + 5000)
          : undefined;
      const data = action === 'wait'
        ? await agentApiLongPoll('/api/socialV2/subsystem', {
          method: 'POST', timeoutMs: requestTimeout, body: JSON.stringify(body), headers: { 'x-agent-token': token },
          signal: extra?.signal,
        })
        : await agentApi('/api/socialV2/subsystem', {
          method: 'POST', timeoutMs: requestTimeout, body: JSON.stringify(body), headers: { 'x-agent-token': token },
        });
      // P56-R6a：wait 的 console 事件如果带手机图片，把图片读成内容块（路径不进正文）。
      const withImages = data?.event === 'console' ? attachConsoleImages(data) : null;
      if (withImages) {
        const base = serializeModelData(withImages.payload);
        const text = withImages.notes.length ? `${base}\n${withImages.notes.join('\n')}` : base;
        return { content: [{ type: 'text', text }, ...withImages.images] };
      }
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `子系统操作失败${codeSuffix(error)}：${errorText(error, '子系统操作失败（未说明原因）')}` }], isError: true };
    }
  }
);

server.tool(
  'home_command',
  '命令表：主循环创建/派发，子系统回写；list 默认 20 条，status 单条看全量。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    action: z.enum(['list', 'create', 'update', 'cancel', 'review', 'approve-plan', 'dispatch', 'approve-danger', 'gate', 'approve-gate', 'ask', 'answer', 'status', 'wait']).describe('动作（取值见 enum）'),
    id: z.string().optional().describe('命令 id（按 action）'),
    command: z.record(z.string(), z.any()).optional().describe('命令字段对象'),
    state: z.string().optional().describe('list：按状态过滤'),
    target: z.enum(['main', 'qq', 'bili', 'work', 'paint']).optional().describe('list：按目标过滤'),
    code: z.string().optional().describe('计划码/危险码（按 action）'),
    gateId: z.string().optional().describe('gate/approve-gate：关键节点 id'),
    label: z.string().optional().describe('gate：关键节点说明'),
    question: z.string().optional().describe('ask：要问主循环的问题'),
    answer: z.string().optional().describe('answer：主循环的回答；主人私聊写“要点 + 态度/边界”，不是逐字稿'),
    takeover: z.boolean().optional().describe('false=让 QQ 自己回；true=继续问'),
    context: z.record(z.string(), z.any()).optional().describe('ask 的结构化上下文（不要塞密钥）'),
    ownerPresent: z.boolean().optional().describe('approve-danger：1 级任务确认主人在场'),
    ok: z.boolean().optional().describe('review：审阅是否通过，默认 true'),
    reasons: z.array(z.string()).optional().describe('review：审阅理由（最多 20 条）'),
    timeoutMs: z.number().optional().describe('wait：最长等待毫秒（最多 300000）'),
    note: z.string().optional().describe('备注'),
    limit: z.number().int().min(1).max(50).optional().describe('list：最多返回几条，默认 20'),
    detail: z.boolean().optional().describe('list/status：回更多字段（排障用）'),
  },
  async ({ key, token, action, id, command, state, target, code, gateId, label, question, answer, context, ownerPresent, ok, reasons, timeoutMs, note, takeover, limit, detail }) => {
    try {
      if (action === 'list') {
        const q = new URLSearchParams({ key });
        if (state) q.set('state', state);
        if (target) q.set('target', target);
        if (limit) q.set('limit', String(limit));
        if (detail === true) q.set('detail', '1');
        const data = await agentApi(`/api/socialV2/command?${q.toString()}`, { headers: { 'x-agent-token': token } });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      }
      const body = {
        key, action,
        ...(id ? { id } : {}),
        ...(command ? { command } : {}),
        ...(code ? { code } : {}),
        ...(gateId ? { gateId } : {}),
        ...(label ? { label } : {}),
        ...(question ? { question } : {}),
        ...(answer ? { answer } : {}),
        ...(takeover !== undefined ? { takeover } : {}),
        ...(context && typeof context === 'object' ? { context } : {}),
        ...(ownerPresent !== undefined ? { ownerPresent } : {}),
        ...(ok !== undefined ? { ok } : {}),
        ...(reasons ? { reasons } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(note ? { note } : {}),
        ...(limit ? { limit } : {}),
        ...(detail === true ? { detail: true } : {}),
      };
      const requestTimeout = action === 'wait'
        ? Math.max(10000, Number(timeoutMs || 30000) + 10000)
        : undefined;
      const data = await agentApi('/api/socialV2/command', {
        method: 'POST', timeoutMs: requestTimeout, body: JSON.stringify(body), headers: { 'x-agent-token': token },
      });
      // P57-R14：画画命令的成片 → 追加 image 内容块（只在 main；正文先洗掉绝对路径）。
      const withImages = attachCommandImages(data);
      if (withImages) {
        return {
          content: [
            { type: 'text', text: `${serializeModelData(withImages.payload)}${withImages.noteText}` },
            ...withImages.images,
          ],
        };
      }
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `命令操作失败${codeSuffix(error)}：${errorText(error, '命令操作失败（未说明原因）')}` }], isError: true };
    }
  }
);

server.tool(
  'home_token',
  '查 token 余额与用量（只读）。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    limit: z.number().optional().describe('最近逐轮条数 1~50，默认 20'),
  },
  async ({ key, token, limit }) => {
    try {
      const q = new URLSearchParams({ limit: String(Math.min(50, Math.max(1, Number(limit) || 20))) });
      const data = await agentApi(`/api/socialV2/token-usage?${q.toString()}`, {
        headers: { 'x-agent-token': token },
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `读取 token 用量失败${codeSuffix(error)}：${errorText(error, '读取 token 用量失败（未说明原因）')}` }], isError: true };
    }
  }
);

server.tool(
  'home_mailbox',
  '子系统信箱：主循环/QQ/B站 互发短留言；工作不参与。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    action: z.enum(['send', 'list', 'read', 'archive']).describe('send/list/read/archive'),
    to: z.string().optional().describe('send：main/qq/bili 或 conversation:<key>（仅主循环/子系统）；list：过滤'),
    kind: z.enum(['note', 'question', 'answer']).optional().describe('send：类型，默认 note'),
    text: z.string().optional().describe('send：正文≤2000字'),
    refs: z.array(z.string()).optional().describe('send：关联 id'),
    id: z.string().optional().describe('read/archive：留言 id'),
    scope: z.enum(['mine', 'all']).optional().describe('list：main 可 all；其他 mine'),
    status: z.enum(['unread', 'read', 'archived']).optional().describe('list：状态'),
    from: z.string().optional().describe('list：发送者'),
  },
  async ({ key, token, action, to, kind, text, refs, id, scope, status, from }) => {
    try {
      const body = {
        key, action,
        ...(to ? { to } : {}),
        ...(kind ? { kind } : {}),
        ...(text ? { text } : {}),
        ...(refs ? { refs } : {}),
        ...(id ? { id } : {}),
        ...(scope ? { scope } : {}),
        ...(status ? { status } : {}),
        ...(from ? { from } : {}),
      };
      const q = new URLSearchParams({ key });
      const data = await agentApi(`/api/socialV2/mailbox?${q.toString()}`, {
        method: 'POST', body: JSON.stringify(body), headers: { 'x-agent-token': token },
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `信箱操作失败${codeSuffix(error)}：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'home_console_say',
  '在控制台对主人说一句话；在群里说话就传 room。一次一条，可连发；想记成心念加 asThought=true。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    text: z.string().describe('要说的话，1–4000 字（群里还受群设置的字数上限）'),
    asThought: z.boolean().optional().describe('true：把这段思考记成心念（≤300 字）'),
    room: z.string().max(64).regex(/^[A-Za-z0-9_-]+$/).optional()
      .describe('群聊房间 id（如 room-home）；不传 = 控制台私聊'),
  },
  async ({ key, token, text, asThought, room }) => {
    try {
      const body = {
        key, text,
        ...(typeof asThought === 'boolean' ? { asThought } : {}),
        ...(room ? { room } : {}),
      };
      const data = await agentApi('/api/socialV2/console-say', {
        method: 'POST', body: JSON.stringify(body), headers: { 'x-agent-token': token },
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `控制台发言失败${codeSuffix(error)}：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'home_pet',
      '指挥桌宠：说/做动作/安静/偷看，或过来/回去/站/躲/跟随/动作/表情/自拍/报状态/切形态/报电脑任务进度；只给主循环；说话 12 次/小时，移动 30 秒冷却；安静/专注/工作/全屏会被拒。动作/表情/动作链看 motion、expression 枚举。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    action: z.enum([
      'say', 'act', 'quiet', 'look',
      'come', 'back', 'stand', 'hide', 'show', 'follow',
      'pose', 'expression', 'selfie', 'status', 'form',
      'computer',
    ]).describe('动作名；form=切形态'),
    text: z.string().max(120).optional().describe('say/look：要说的话；computer：进度/结果（≤120）'),
    // P72-S2：保留全部旧动作名/旧 chain:<id> 兼容；新增动作图高层意图写法 pose:<id> / route:<id> / chain:<别名>。
    // 这里只做字符形状闸门（≤64 字符）；是否有这个姿势/路线/别名由桌宠动作图解析后明确回 code/hint（不静默）。
    motion: z.string().max(64)
      .refine((value) => {
        if (!value) return true;
        const legacy = [
          'idle', 'click', 'drag', 'work', 'sleep', 'scared', 'done',
          'pat', 'poke', 'tickle', 'tail', 'hold', 'dizzy', 'wave', 'happy', 'shy', 'angry',
          'walk', 'run', 'fly', 'fly-hover', 'eat-rice', 'basin-lift',
          'chain:desk-corner-rice', 'chain:wake-greet-sit', 'chain:pro-fly-hover',
        ];
        return legacy.includes(value) || /^(?:chain|route|pose):[a-z][a-z0-9-]{0,31}$/.test(String(value));
      }, { message: 'motion 只能是旧动作名，或 pose:<id> / route:<id> / chain:<id>（≤64）' })
      .optional()
      .describe('act/pose：动作 id；pose 可用 chain:<id> / route:<id> / pose:<id>'),
    expression: z.enum([
      'normal', 'closed', 'open', 'blush', 'sweat', 'star', 'question', 'dots',
      'laugh', 'cry', 'rage', 'faint', 'aggrieved', 'speechless', 'soul',
    ]).optional()
      .describe('expression：表情 id（含 8 个夸张表情）'),
    seconds: z.number().int().min(1).max(120).optional().describe('act/pose 1–15 秒；follow 5–120 秒'),
    form: z.enum(['pro', 'flash', 'whale', 'human']).optional(),
    taskState: z.enum(['running', 'done', 'failed']).optional().describe('computer：running|done|failed'),
    totalSteps: z.number().int().min(1).max(50).optional().describe('computer：预计步数'),
  },
  async ({ action, text, motion, expression, seconds, form, taskState, totalSteps }) => {
    try {
      // P69-S1（D4 BE-19）：readPetHost 自己 catch（读不到返回 null），这里不再套空 catch 重抛；
      // host 缺失由 requestPet 抛 PET_NOT_READY（带 code/hint），统一走外层错误返回。
      const host = readPetHost(dataPaths().home);
      const data = await requestPet({ host, action, text, motion, expression, seconds, form, taskState, totalSteps });
      if (data.action === 'status') {
        return { content: [{ type: 'text', text: data.text || '（ta 没回状态）' }] };
      }
      if (data.action === 'selfie') {
        const content = [{ type: 'text', text: data.text || 'ta 拍了拍自己（只截 ta 自己的窗口）。' }];
        if (data.image?.data && data.image?.mimeType) {
          content.push({ type: 'image', mimeType: data.image.mimeType, data: data.image.data });
        }
        return { content };
      }
      if (data.action === 'computer' && data.task && typeof data.task === 'object') {
        const t = data.task;
        const progress = t.step ? `已做 ${t.step} 步${t.totalSteps ? ` / 预计 ${t.totalSteps} 步` : ''}` : '';
        return { content: [{ type: 'text', text: `电脑任务进度已记录：${t.state || data.taskState || 'ok'}${progress ? `（${progress}）` : ''}` }] };
      }
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `桌宠动作失败${codeSuffix(error)}：${error?.message ?? error}${error?.hint ? `；${error.hint}` : ''}` }], isError: true };
    }
  }
);

server.tool(
  'home_eye',
  '看桌面：summary=应用/标题/全屏/专注摘要（不截图）；shot=本机打码截图（模型不支持退 OCR）。只给主循环；摘要 30/h、截图 6/h、视觉 1/30s。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    action: z.enum(['summary', 'shot']).describe('summary=摘要；shot=打码截图'),
  },
  async ({ action }) => {
    try {
      // P69-S1（D4 BE-19）：与 home_pet 统一——不再静默吞掉 host 解析失败；
      // host 缺失/不可用由 requestEye 抛带 code/hint 的错误，外层统一返回。
      const host = readPetHost(dataPaths().home);
      const data = await requestEye({ host, action });
      if (data.action === 'summary') {
        return { content: [{ type: 'text', text: data.text || '（还没读到桌面）' }] };
      }
      const masked = Number(data.maskedCount) || 0;
      const heading = data.degraded
        ? `ta 只看到了文字（模型不支持图片块，已退 OCR；截图本机打码 ${masked} 处）：`
        : `ta 看了一眼屏幕（已在本机打码 ${masked} 处）：`;
      const content = [{ type: 'text', text: `${heading}\n${data.text || '（没看清）'}` }];
      if (data.image?.data && data.image?.mimeType) {
        content.push({ type: 'image', mimeType: data.image.mimeType, data: data.image.data });
      }
      return { content };
    } catch (error) {
      return {
        content: [{
          type: 'text',
          text: `看桌面失败${codeSuffix(error)}：${error?.message ?? error}${error?.hint ? `；${error.hint}` : ''}`,
        }],
        isError: true,
      };
    }
  }
);

server.tool(
  'home_prompt',
  '读规则模块：list 索引，read 正文（id 或 home://prompt/<id>）。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    action: z.enum(['list', 'read']).describe('list/read'),
    id: z.string().optional().describe('模块 id 或 home://prompt/<id>'),
  },
  async ({ key, token, action, id }) => {
    try {
      const q = new URLSearchParams({ key, action, ...(id ? { id } : {}) });
      const data = await agentApi(`/api/socialV2/prompt?${q.toString()}`, {
        method: 'POST',
        body: JSON.stringify({ action, ...(id ? { id } : {}) }),
        headers: { 'x-agent-token': token },
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `规则读取失败${codeSuffix(error)}：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'home_local_text',
  '把一段文字交给本机小模型（不联网、省钱）：适合草稿/改写/短摘要。'
  + '主循环优先，其他系统可能排队/限频；只做一问一答，不接管主对话，也不会自动发消息。',
  {
    text: z.string().describe('交给本地模型的文字，最多 6000 字'),
    maxTokens: z.number().optional().describe('最多输出 token，默认 256'),
  },
  async ({ text, maxTokens }) => {
    const input = String(text ?? '').trim();
    if (!input) return { content: [{ type: 'text', text: '本地模型调用失败：text 不能为空' }], isError: true };
    if (input.length > 6000) return { content: [{ type: 'text', text: '本地模型调用失败：一次最多 6000 字，请拆短' }], isError: true };
    let host = null;
    // 插件的 STATE_DIR = DATA_HOME（数据根），host.json 在 data/local-text/，不是 data/state。
    try { host = readLocalTextHost(dataPaths().home); } catch {}
    try {
      const result = await requestLocalText({
        host, scope: TOOL_SCOPE || 'main', text: input, maxTokens: Number(maxTokens) || 256,
      });
      return { content: [{ type: 'text', text: `本地模型（${result.model}，${(result.ms / 1000).toFixed(1)}s）：\n${result.text}` }] };
    } catch (error) {
      const code = error?.code ? `（${error.code}）` : '';
      return { content: [{ type: 'text', text: `本地模型调用失败${code}：${error?.message ?? error}${error?.hint ? `；${error.hint}` : ''}` }], isError: true };
    }
  }
);

server.tool(
  'home_mobile_send',
  '把做好的图片发到主人手机（只发命令产物）：先 list 看编号，再 send item=编号；'
  + '没有路径参数，音频/视频/文档这一代不发手机。',
  {
    key: z.string().describe('固定用 subsystem:main'),
    token: z.string().describe('主循环会话令牌'),
    action: z.enum(['list', 'send', 'recent', 'status']).describe('动作（取值见 enum）'),
    item: z.string().optional().describe('send：清单编号（"1"）或条目 id'),
    note: z.string().optional().describe('send：配一句话，最多 200 字，可空'),
  },
  async ({ key, token, action, item, note }) => {
    void key;
    void token;
    let host = null;
    // 插件的 STATE_DIR = 数据根；host.json 在 <数据根>/mobile-api/，不是 data/state。
    try { host = readMobileDeliveryHost(dataPaths().home); } catch {}
    try {
      const data = await requestMobileDelivery({ host, action, item, note });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return {
        content: [{
          type: 'text',
          text: `发到手机失败${codeSuffix(error)}：${error?.message ?? error}${error?.hint ? `；${error.hint}` : ''}`,
        }],
        isError: true,
      };
    }
  }
);

server.tool(
  'home_language_mode',
  '读语言模式：list/read/examples。'
  + '正文不内联，需要时再读；要换风格就再调一次 read，不用记住上一份。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    action: z.enum(['list', 'read', 'examples']).describe('list / read / examples'),
    mode: z.enum(['min', 'sim', 'scene']).optional().describe('read/examples：min=极简 / sim=仿真 / scene=场景'),
    audience: z.enum(['owner', 'outsider']).optional().describe('read/examples：owner=跟主人 / outsider=跟外人'),
    offset: z.number().optional().describe('examples：从第几条开始，默认 0'),
    limit: z.number().optional().describe('examples：一次最多几条，默认 50'),
  },
  async ({ key, token, action, mode, audience, offset, limit }) => {
    try {
      const body = {
        action,
        ...(mode ? { mode } : {}),
        ...(audience ? { audience } : {}),
        ...(offset !== undefined ? { offset } : {}),
        ...(limit !== undefined ? { limit } : {}),
      };
      const q = new URLSearchParams({ key, action, ...(mode ? { mode } : {}), ...(audience ? { audience } : {}) });
      const data = await agentApi(`/api/socialV2/language-mode?${q.toString()}`, {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'x-agent-token': token },
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `语言模式读取失败${codeSuffix(error)}：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'home_work_fs',
  '工作文件层：read/list；write/delete/rename 工作区内直接允许，工作区外需 12 位码。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    action: z.enum(['read', 'list', 'write', 'delete', 'rename']).describe('read/list/write/delete/rename'),
    path: z.string().describe('目标绝对路径'),
    to: z.string().optional().describe('rename 目标路径'),
    content: z.string().optional().describe('write 内容（最多 2MB）'),
    commandId: z.string().optional().describe('当前 work 命令 id；工作区外写必填'),
    code: z.string().optional().describe('工作区外写必须带主人 12 位验证码；工作区内可省略'),
  },
  async ({ key, token, action, path, to, content, commandId, code }) => {
    try {
      const q = new URLSearchParams({ key, action, path, ...(code ? { code } : {}) });
      const data = await agentApi(`/api/socialV2/work-fs?${q.toString()}`, {
        method: 'POST',
        body: JSON.stringify({ action, path, ...(to ? { to } : {}), ...(content !== undefined ? { content } : {}), ...(commandId ? { commandId } : {}), ...(code ? { code } : {}) }),
        headers: { 'x-agent-token': token },
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `工作文件操作失败${codeSuffix(error)}：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'home_music',
  '音乐：status 看状态；deep 深度听 30 秒（情绪/乐器/流派/描述，第一次会等约 43 秒，用完自动卸）；'
  + 'speak 念最近一条笔记或指定文字；stop 释放 Qwen。只给主循环/B站；source 只给 BV 号或本地文件名，不要传路径。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    action: z.enum(['status', 'deep', 'speak', 'stop']).describe('status/deep/speak/stop'),
    source: z.string().optional().describe('deep：BV 号或「视频→本地片库」文件名（不要传 wav 路径）'),
    kind: z.enum(['bili', 'local']).optional().describe('deep：bili（默认）或 local'),
    from: z.number().optional().describe('deep：起点秒，默认 0'),
    to: z.number().optional().describe('deep：终点秒，默认 30；最长 60 秒'),
    question: z.string().optional().describe('deep：想额外问的问题（≤500 字）'),
    text: z.string().optional().describe('speak：要念的文字；不传就念最近一条笔记'),
    sourceId: z.string().optional().describe('speak：指定哪条笔记的 sourceId'),
  },
  async ({ key: _key, token: _token, action, source, kind, from, to, question, text, sourceId }) => {
    let host = null;
    try { host = readMusicToolHost(dataPaths().home); } catch (error) {
      return {
        content: [{ type: 'text', text: `音乐工具不可用（${error?.code || 'MUSIC_TOOL_NOT_READY'}）：${error?.message ?? error}${error?.hint ? `；${error.hint}` : ''}` }],
        isError: true,
      };
    }
    try {
      if (action === 'status') {
        const data = await requestMusicTool({ host, action: 'status', timeoutMs: 20000 });
        return { content: [{ type: 'text', text: formatMusicStatus(data) }] };
      }
      if (action === 'deep') {
        const input = String(source ?? '').trim();
        if (!input) return { content: [{ type: 'text', text: '深度听音乐失败：缺少 source（BV 号或本地文件名）' }], isError: true };
        const data = await requestMusicTool({
          host,
          action: 'deep',
          timeoutMs: 240000,
          body: {
            source: input,
            kind: kind === 'local' ? 'local' : 'bili',
            from: Number.isFinite(Number(from)) ? Number(from) : 0,
            to: Number.isFinite(Number(to)) ? Number(to) : 30,
            question: String(question ?? ''),
          },
        });
        return { content: [{ type: 'text', text: formatMusicDeep(data, input) }] };
      }
      if (action === 'speak') {
        const data = await requestMusicTool({
          host,
          action: 'speak',
          timeoutMs: 120000,
          body: {
            text: String(text ?? '').slice(0, 2000),
            sourceId: String(sourceId ?? '').slice(0, 200),
          },
        });
        return { content: [{ type: 'text', text: formatMusicSpeak(data) }] };
      }
      if (action === 'stop') {
        const data = await requestMusicTool({ host, action: 'stop', timeoutMs: 30000 });
        return { content: [{ type: 'text', text: formatMusicStop(data) }] };
      }
      return { content: [{ type: 'text', text: `未知音乐动作：${action}` }], isError: true };
    } catch (error) {
      return { content: [{ type: 'text', text: formatMusicError(error) }], isError: true };
    }
  }
);

server.tool(
  'home_qq_note',
  '本会话技巧（群黑话/私聊口癖）：list/read/write/append/remove，只能读写自己 key。',
  {
    key: z.string().describe('当前会话 key（鉴权用）'),
    token: z.string().describe('会话令牌'),
    action: z.enum(['list', 'read', 'write', 'append', 'remove']).describe('动作（取值见 enum）'),
    targetKey: z.string().optional().describe('要读写的群/私聊 key；QQ 不填=自己的 key；主循环必填'),
    body: z.string().optional().describe('write：整份 Markdown 正文（≤8KB）'),
    term: z.string().optional().describe('append/remove：词或口癖'),
    meaning: z.string().optional().describe('append：意思/说明（≤400 字）'),
    confirmed: z.boolean().optional().describe('append：true=已确认，默认待确认'),
    section: z.enum(['word', 'habit', 'note']).optional().describe('append：word 词义 / habit 口癖 / note 备注'),
  },
  async ({ key, token, action, targetKey, body, term, meaning, confirmed, section }) => {
    try {
      const payload = {
        key, action,
        ...(targetKey ? { targetKey } : {}),
        ...(body !== undefined ? { body } : {}),
        ...(term ? { term } : {}),
        ...(meaning ? { meaning } : {}),
        ...(confirmed !== undefined ? { confirmed } : {}),
        ...(section ? { section } : {}),
      };
      const data = await agentApi('/api/socialV2/qq-note', {
        method: 'POST',
        body: JSON.stringify(payload),
        headers: { 'x-agent-token': token },
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `本会话技巧读写失败${codeSuffix(error)}：${error?.message ?? error}` }], isError: true };
    }
  }
);

// P73-S5：微信版会话小抄（词义/口癖/备注）。只给 main + wechat scope（toolInScope 按 tool-scope.js 过滤）。
// 微信面只能读写自己令牌绑定的 key；主循环可跨 key（targetKey 必传）；控制台只读。
server.tool(
  'home_wechat_note',
  '微信会话小抄（词义/口癖/备注）：list/read/write/append/remove。微信面只能读写自己会话；主循环可跨 key（必传 targetKey）；控制台只读。',
  {
    key: z.string().describe('当前微信会话 key（鉴权用）：wechat:<账号>:<private|group>:<对象>；主循环传 subsystem:main'),
    token: z.string().describe('会话令牌：微信面传唤醒提示里的【会话令牌】；主循环传角色令牌'),
    action: z.enum(['list', 'read', 'write', 'append', 'remove']).describe('动作（取值见 enum）'),
    targetKey: z.string().optional().describe('要读写的微信会话 key；微信面不填=自己的 key；主循环必填'),
    body: z.string().optional().describe('write：整份 Markdown 正文（≤8KB）'),
    term: z.string().optional().describe('append/remove：词或口癖'),
    meaning: z.string().optional().describe('append：意思/说明（≤400 字）'),
    confirmed: z.boolean().optional().describe('append：true=已确认，默认待确认'),
    section: z.enum(['word', 'habit', 'note']).optional().describe('append：word 词义 / habit 口癖 / note 备注'),
  },
  async ({ key, token, action, targetKey, body, term, meaning, confirmed, section }) => {
    try {
      const payload = {
        key, token, action,
        ...(targetKey ? { targetKey } : {}),
        ...(body !== undefined ? { body } : {}),
        ...(term ? { term } : {}),
        ...(meaning ? { meaning } : {}),
        ...(confirmed !== undefined ? { confirmed } : {}),
        ...(section ? { section } : {}),
      };
      const data = await agentApi('/api/wechat/note', {
        method: 'POST',
        body: JSON.stringify(payload),
        headers: { 'x-agent-token': token },
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `微信会话小抄读写失败${codeSuffix(error)}：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'home_memory_deep',
  '四层记忆：short 默认给 40 条原文 + 轮次目录（short 也支持 q 搜）；正文用 roundId+full；'
    + (MEMORY_CONSOLIDATION_SCOPE ? '整理草稿用 action=consolidate；' : '') + '其它动作见 action。',
  {
    key: z.string().describe('会话 key'),
    token: z.string().describe('会话令牌'),
    action: z.enum(MEMORY_DEEP_ACTIONS).describe('动作（取值见 enum）'),
    layer: z.enum(['checklist', 'short', 'transient', 'long', 'long-index', 'key', 'key-index', 'digital', 'grant']).optional().describe('层名（默认 short）'),
    q: z.string().optional().describe('search 关键词；short 也支持（标题/场景/参与人/正文），长时/关键会按时间词与别名归一'),
    id: z.string().optional().describe('条目 id'),
    roundId: z.string().optional().describe('短时轮次 id：read 时读这一轮；name-short 时取名'),
    messageId: z.string().optional().describe('短时单条消息 id：read + full=true 读完整版'),
    grantId: z.string().optional().describe('layer=grant：清单里的 g-... 授权 id；读一次即失效'),
    full: z.boolean().optional().describe('read 短时/长时时读完整版；会记一次主动读（每组每天 +1）'),
    limit: z.number().int().min(1).max(100).optional().describe('read short：原文最多几条，默认 40'),
    requestId: z.string().optional().describe('review-forget：关键记忆遗忘申请 id'),
    approve: z.boolean().optional().describe('review-forget：true=同意归档，false=拒绝恢复'),
    archiveId: z.string().optional().describe('recall-archive：数字生命卡 id；search-archive 用 q/layer 搜'),
    text: z.string().optional().describe('add-comment：评论正文（最多 2000 字）'),
    title: z.string().optional().describe('add-long/add-key：实用标题'),
    tags: z.union([z.string(), z.array(z.string())]).optional().describe('add-long：情绪/核心角色等标签'),
    review: z.string().optional().describe('add-long：客观经过（像日记）'),
    thought: z.string().optional().describe('add-long：当时的想法/感悟'),
    category: z.string().optional().describe('分类 id（highlights/lows/...）'),
    style: z.string().optional().describe('add-key：可选风格，如 自由体/信件/说明文/科幻/日记'),
    time: z.union([z.string(), z.array(z.string())]).optional().describe('add-key：时间[]（诚实；传单个字符串也接受）'),
    place: z.union([z.string(), z.array(z.string())]).optional().describe('add-long/add-key：地点[]（传单个字符串也接受）'),
    people: z.union([z.string(), z.array(z.string())]).optional().describe('add-long/add-key：人物[]（传单个字符串也接受）'),
    summary: z.string().optional().describe('add-key：一句话摘要'),
    story: z.string().optional().describe('add-key：自由正文（信件/说明文/科幻等），最多 12000 字'),
    cause: z.string().optional().describe('add-key：旧版分段·起因（可选）'),
    process: z.string().optional().describe('add-key：旧版分段·经过与想法（可选）'),
    result: z.string().optional().describe('add-key：旧版分段·结果（可选）'),
    conclusion: z.string().optional().describe('add-key：旧版分段·总结（可选）'),
    ...(MEMORY_CONSOLIDATION_SCOPE ? {
      op: z.enum(['list', 'read', 'apply', 'reject']).optional().describe('consolidate：list/read/apply/reject'),
      experiences: z.array(z.any()).optional().describe('consolidate apply：经历对象或下标'),
      corrections: z.array(z.any()).optional().describe('consolidate apply：纠正对象或下标'),
      accepted: z.array(z.any()).optional().describe('consolidate apply：逐条收下（{kind,index}）'),
      editedSelfView: z.string().optional().describe('consolidate apply：改过的 self-view 正文'),
      questions: z.array(z.string()).optional().describe('consolidate apply：3 道自查题'),
    } : {}),
  },
  async ({ key, token, action, layer, q, id, roundId, messageId, grantId, full, limit, requestId, approve, archiveId, text, title, tags, review, thought, category, style, time, place, people, summary, story, cause, process, result, conclusion, op, experiences, corrections, accepted, editedSelfView, questions }) => {
    try {
      if (action === 'consolidate') {
        const body = {
          key, action, op: op || 'list',
          ...(id ? { draftId: id } : {}),
          ...(experiences ? { experiences } : {}),
          ...(corrections ? { corrections } : {}),
          ...(accepted ? { accepted } : {}),
          ...(editedSelfView ? { editedSelfView } : {}),
          ...(questions ? { questions } : {}),
        };
        const data = await agentApi('/api/socialV2/memory-deep', {
          method: 'POST', body: JSON.stringify(body), headers: { 'x-agent-token': token }
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      }
      if (['add-long', 'add-key', 'add-comment', 'name-short', 'review-forget', 'search-archive', 'recall-archive'].includes(action)) {
        const body = action === 'add-long'
          ? { key, action, title, place: asStringList(place), people: asStringList(people), tags: asStringList(tags), review, thought }
          : action === 'add-key'
            ? { key, action, category, title, style, time: asStringList(time), place: asStringList(place), people: asStringList(people), summary, tags: asStringList(tags), story, cause, process, result, conclusion }
            : action === 'add-comment'
              ? { key, action, id, text }
              : action === 'name-short'
                ? { key, action, roundId: roundId || id, title }
                : action === 'review-forget'
                  ? { key, action, requestId: requestId || id, approve: approve === true }
                  : action === 'search-archive'
                    ? { key, action, q, layer: layer === 'digital' ? '' : layer, limit }
                    : { key, action, archiveId: archiveId || id };
        const data = await agentApi('/api/socialV2/memory-deep', {
          method: 'POST', body: JSON.stringify(body), headers: { 'x-agent-token': token }
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      }
      const params = new URLSearchParams({ key, layer: layer || 'short' });
      if (q) params.set('q', q);
      if (id) params.set('id', id);
      if (roundId) params.set('roundId', roundId);
      if (messageId) params.set('messageId', messageId);
      if (grantId) params.set('grantId', grantId);
      if (full === true) params.set('full', '1');
      if (limit) params.set('limit', String(limit));
      const data = await agentApi(`/api/socialV2/memory-deep?${params.toString()}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `记忆操作失败${codeSuffix(error)}：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'home_memory_access',
  '跨会话记忆申请：普通QQ/微信 submit 提交/list 看自己的授权（正文用 home_memory_deep layer="grant" 读一次）；主循环 create→ask-owner→resolve/list；主人在电脑/手机控制面审批。',
  {
    key: z.string().describe('当前会话 key（普通QQ/微信用本会话 key；主循环 subsystem:main）'),
    token: z.string().describe('会话令牌'),
    action: z.enum(['submit', 'create', 'ask-owner', 'resolve', 'list']).describe('submit 普通会话提交 / list 看自己的 / create→ask-owner→resolve 主循环'),
    requestId: z.string().optional().describe('ask-owner/resolve：申请 id（ma-...）'),
    requesterKey: z.string().optional().describe('仅主循环 create：申请方会话 key（private/group/qq:…/wechat:…/bili）；普通会话 submit 忽略，只用自己的 key'),
    query: z.string().optional().describe('create：想读什么（哪个会话/哪段时间/什么话题）'),
    reason: z.string().optional().describe('create/resolve：理由；拒绝时给申请方的理由'),
    askId: z.string().optional().describe('create：来源 home_command ask 的命令 id'),
    approve: z.boolean().optional().describe('resolve：true=主人同意，false=不同意'),
    ownerAnswer: z.string().optional().describe('resolve：主人原话（留档）'),
    items: z.array(z.object({
      layer: z.enum(['short', 'long', 'key']).describe('层'),
      id: z.string().describe('短时 roundId / 长时 id / 关键 id'),
      messageId: z.string().optional().describe('短时只取这一条消息'),
    })).optional().describe('resolve+同意：要授权给申请方的记忆条目（最多 5 条）'),
    text: z.string().optional().describe('resolve+同意：items 读不到原文时直接给片段（≤4000 字）'),
    status: z.string().optional().describe('list：按状态过滤'),
    limit: z.number().optional().describe('list：最多返回多少条'),
  },
  async ({ key, token, action, requestId, requesterKey, query, reason, askId, approve, ownerAnswer, items, text, status, limit }) => {
    try {
      const data = await agentApi('/api/socialV2/memory-access', {
        method: 'POST',
        body: JSON.stringify({
          key, action,
          ...(requestId ? { requestId } : {}),
          ...(requesterKey ? { requesterKey } : {}),
          ...(query ? { query } : {}),
          ...(reason ? { reason } : {}),
          ...(askId ? { askId } : {}),
          ...(approve !== undefined ? { approve: approve === true } : {}),
          ...(ownerAnswer ? { ownerAnswer } : {}),
          ...(Array.isArray(items) ? { items } : {}),
          ...(text ? { text } : {}),
          ...(status ? { status } : {}),
          ...(limit ? { limit } : {}),
        }),
        headers: { 'x-agent-token': token },
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `跨会话记忆申请失败${codeSuffix(error)}：${error?.message ?? error}` }], isError: true };
    }
  }
);

// ── 图片/表情查看工具（一代/二代仿真共用） ─────────────────────────────────
if (cfg.socialV2?.tools?.getImages !== false) {
  server.tool(
    'qq_get_message_images',
    '取消息里的图片/表情，图片会进视觉上下文。',
    {
      key: z.string().describe('会话 key'),
      messageId: z.union([z.number(), z.string()]).describe('要查看的消息 id（QQ 消息 id 可为负数；二代也可用本地 seq）'),
      token: z.string().optional().describe('会话令牌')
    },
    async ({ key, messageId, token }) => {
      try {
        const q = new URLSearchParams({ key, messageId: String(messageId) });
        const data = await agentApi(`/api/images/message?${q.toString()}`, {
          headers: token ? { 'x-agent-token': token } : {},
          timeoutMs: 180000
        });
        const images = Array.isArray(data?.images) ? data.images : [];
        if (!images.length) {
          return { content: [{ type: 'text', text: `消息 ${messageId} 没有可返回的图片/表情：${data?.note || '未找到'}` }] };
        }
        const content = [];
        const textParts = [];
        for (const img of images) {
          if (img?.data && img?.mimeType) {
            textParts.push(`[${img.kind === 'face' ? '表情' : '图片'}${img.index ?? ''}${img.text ? ' ' + img.text : ''}]`);
            content.push({ type: 'image', mimeType: img.mimeType, data: img.data });
          } else {
            textParts.push(`[${img.kind === 'face' ? '表情' : '图片'}${img.index ?? ''}${img.text ? ' ' + img.text : '（获取失败）'}]`);
          }
        }
        if (textParts.length) {
          content.unshift({ type: 'text', text: `消息 ${messageId} 的媒体内容（${images.length} 项）：\n${textParts.join('\n')}` });
        }
        return { content };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取图片失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

// ── 表情包体系工具（二代仿真模式） ─────────────────────────────────────────
if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.listStickers !== false) {
  server.tool(
    'qq_list_stickers',
    '列出收藏表情（编号/情绪/描述/关键词）。',
    {
      key: z.string().describe('会话 key'),
      token: z.string().describe('会话令牌'),
      query: z.string().optional().describe('可选搜索词，按备注/本地笔记/标签/用法过滤'),
      count: z.number().optional().describe('最多返回条数，默认 48'),
      refresh: z.boolean().optional().describe('是否强制从 QQ 重新同步收藏表情，默认 false（走缓存）')
    },
    async ({ key, token, query, count, refresh }) => {
      try {
        // 强制同步走 POST：GET 上的 refresh 参数会让「读接口」产生写副作用
        // （真的去问 OneBot 拉收藏表情并落盘 state/stickers.json），
        // 从而绕开控制台对所有非 GET 请求的 CSRF 防护（一个 <img src=...> 就能触发）。
        const data = await agentApi('/api/socialV2/sticker-list', {
          method: 'POST',
          headers: { 'x-agent-token': token },
          body: JSON.stringify({ key, query: query ? String(query) : '', count, refresh: refresh === true, token })
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取表情列表失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.getStickerImage !== false) {
  server.tool(
    'qq_get_sticker_image',
    '取收藏表情的图片，会进视觉上下文。',
    {
      key: z.string().describe('会话 key'),
      token: z.string().describe('会话令牌'),
      stickerId: z.string().describe('表情标识：emoji_id / md5 / url')
    },
    async ({ key, token, stickerId }) => {
      try {
        const q = new URLSearchParams({ key, stickerId: String(stickerId) });
        const data = await agentApi(`/api/socialV2/sticker-image?${q.toString()}`, { headers: { 'x-agent-token': token }, timeoutMs: 180000 });
        if (!data?.image?.data || !data?.image?.mimeType) {
          if (data?.text) return { content: [{ type: 'text', text: String(data.text) }] };
          return { content: [{ type: 'text', text: `表情没有可返回的图片：${errorText(data?.error, '未知')}` }], isError: true };
        }
        const content = [
          { type: 'text', text: `表情 ${data.sticker?.id || stickerId}${data.sticker?.desc ? '（备注：' + data.sticker.desc + '）' : ''} 的图片内容：` },
          { type: 'image', mimeType: data.image.mimeType, data: data.image.data }
        ];
        return { content };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取表情图片失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.sendSticker !== false) {
  server.tool(
    'qq_send_sticker',
    '发一个收藏表情；不能在同一气泡里附带文字；stickerId 用编号 "#03"，或 id/md5/url。',
    {
      key: z.string().describe('会话 key'),
      token: z.string().describe('会话令牌'),
      stickerId: z.string().describe('表情编号 "#03"，或 emoji_id/md5/url'),
      replyToMessageId: z.union([z.number(), z.string()]).optional().describe('要引用的消息 id（非零整数，可为负数）'),
      atUserId: z.union([z.number(), z.string()]).optional().describe('要 @ 的群成员 QQ 号（群聊中可选，私聊不可用）')
    },
    async ({ key, token, stickerId, replyToMessageId, atUserId }) => {
      try {
        const data = await agentApi('/api/socialV2/send-sticker', {
          method: 'POST',
          body: JSON.stringify({ key, stickerId: String(stickerId), replyToMessageId, atUserId: atUserId ?? null }),
          headers: { 'x-agent-token': token },
          timeoutMs: 300000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `发送表情失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.collectSticker !== false) {
  server.tool(
    'qq_collect_sticker',
    '把别人发的表情收藏到自己的收藏；顺手标情绪和内容。',
    {
      key: z.string().describe('会话 key'),
      token: z.string().describe('会话令牌'),
      messageId: z.string().describe('要收藏的消息 id 或 seq'),
      remark: z.string().optional().describe('简短备注，最多 20 字，例如“好图偷了，兄弟”'),
      emotion: z.enum(EMOTION_LABELS).optional().describe('情绪分类：看图判断最接近的一种（委屈/嘲讽/卖萌/摆烂/开心…）'),
      content: z.string().optional().describe('内容描述：一句话说清图里是什么、适合什么场景（最多 120 字）'),
      keywords: z.array(z.string()).optional().describe('触发关键词，如 ["抱碗","要饭","饿了"]，最多 8 个')
    },
    async ({ key, token, messageId, remark, emotion, content, keywords }) => {
      try {
        const data = await agentApi('/api/socialV2/collect-sticker', {
          method: 'POST',
          body: JSON.stringify({ key, messageId: String(messageId), remark: remark || '', emotion: emotion || '', content: content || '', keywords: keywords || [] }),
          headers: { 'x-agent-token': token },
          timeoutMs: 60000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `收藏表情失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

// 2026-10-29：**不在注册期按配置过滤**。工具表是 MCP 进程启动时的快照，
// 过滤会导致"改了开关但没重启 → 模型手里根本没有这个工具"，用户只看到"她不会说话"。
// 现在工具始终注册；是否真的允许发由桥接在调用时判定，并返回 code+hint 说明卡在哪一关。
if (true) {
  server.tool(
    'qq_send_voice',
    '发语音：text 现场合成（常用），或 voice 用语音库文件；二选一。',
    {
      key: z.string().describe('会话 key'),
      token: z.string().describe('会话令牌'),
      voice: z.string().optional().describe('语音库文件名（来自 qq_list_voices）；与 text 二选一'),
      text: z.string().optional().describe('要说的话（≤120 字）；与 voice 二选一'),
      label: z.string().optional().describe('可选：写进会话记录里的说明，如「说了句晚安」'),
      verify: z.boolean().optional().describe('是否回读校验语音已落地（默认 true，建议保持开启）'),
      readback: z.boolean().optional().describe('是否额外索取 QQ 转写文本（自己发的语音通常没有，默认 false）')
    },
    async ({ key, token, voice, text: sayText, label, verify, readback }) => {
      try {
        const data = await agentApi('/api/socialV2/send-voice', {
          method: 'POST',
          body: JSON.stringify({
            key,
            ...(sayText ? { text: String(sayText) } : { voice: String(voice ?? '') }),
            label: label || '',
            verify: verify !== false,
            readback: readback === true,
            token
          }),
          headers: { 'x-agent-token': token },
          timeoutMs: 300000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `发送语音失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );

  server.tool(
    'qq_list_voices',
    '看语音库里可发的音频（名字/时长/大小）。',
    {
      key: z.string().describe('会话 key'),
      token: z.string().describe('会话令牌'),
      probe: z.boolean().optional().describe('是否逐个探测时长（默认 true；文件多时可传 false 加快）')
    },
    async ({ key, token, probe }) => {
      try {
        const q = new URLSearchParams({ key });
        if (probe === false) q.set('probe', '0');
        const data = await agentApi(`/api/socialV2/voices?${q.toString()}`, { headers: { 'x-agent-token': token } });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取语音库失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.tools?.getSelfImage !== false) {
  server.tool(
    'qq_get_self_image',
    '看自己的形象图（被问长相/要自拍时）。',
    {
      key: z.string().describe('会话 key'),
      token: z.string().describe('会话令牌')
    },
    async ({ key, token }) => {
      try {
        const q = new URLSearchParams({ key });
        const data = await agentApi(`/api/socialV2/self-image?${q.toString()}`, { headers: { 'x-agent-token': token } });
        if (!data?.image?.data || !data?.image?.mimeType) {
          if (data?.text) return { content: [{ type: 'text', text: String(data.text) }] };
          return { content: [{ type: 'text', text: `没有可返回的形象图片：${errorText(data?.error, '未知')}` }], isError: true };
        }
        return {
          content: [
            { type: 'text', text: '这是我的默认 Q 版形象：' },
            { type: 'image', mimeType: data.image.mimeType, data: data.image.data }
          ]
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取形象图片失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.stickerNote !== false) {
  server.tool(
    'qq_sticker_note',
    '给收藏表情记本地语义（情绪/内容/关键词）；不改官方备注。',
    {
      key: z.string().describe('会话 key'),
      token: z.string().describe('会话令牌'),
      stickerId: z.string().describe('表情编号 "#03"，或 emoji_id/md5/url'),
      note: z.string().optional().describe('我对这张表情的理解/适合场景，最多 200 字'),
      tags: z.array(z.string()).optional().describe('可选标签，如 ["嘲讽","笑哭","怼人"]'),
      usage: z.string().optional().describe('可选用法说明，最多 200 字'),
      emotion: z.enum(EMOTION_LABELS).optional().describe('情绪分类（看图或看内容后选最接近的一种）'),
      content: z.string().optional().describe('内容描述：一句话说清图里是什么（最多 120 字）'),
      keywords: z.array(z.string()).optional().describe('触发关键词，最多 8 个')
    },
    async ({ key, token, stickerId, note, tags, usage, emotion, content, keywords }) => {
      try {
        const payload = { key, stickerId: String(stickerId) };
        if (note !== undefined && note !== null) payload.note = String(note);
        if (tags !== undefined && tags !== null) payload.tags = Array.isArray(tags) ? tags.map(String) : [];
        if (usage !== undefined && usage !== null) payload.usage = String(usage);
        if (emotion !== undefined && emotion !== null) payload.emotion = String(emotion);
        if (content !== undefined && content !== null) payload.content = String(content);
        if (keywords !== undefined && keywords !== null) payload.keywords = Array.isArray(keywords) ? keywords.map(String) : [];
        const data = await agentApi('/api/socialV2/sticker-note', {
          method: 'POST',
          body: JSON.stringify(payload),
          headers: { 'x-agent-token': token }
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `记录表情备注失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.setStickerRemark !== false) {
  server.tool(
    'qq_set_sticker_remark',
    '改收藏表情的官方备注（写操作，默认需管理员开启）。',
    {
      key: z.string().describe('会话 key'),
      token: z.string().describe('会话令牌'),
      stickerId: z.string().describe('表情标识：emoji_id / md5 / url'),
      remark: z.string().describe('新的表情备注，最多 50 字')
    },
    async ({ key, token, stickerId, remark }) => {
      try {
        const data = await agentApi('/api/socialV2/sticker-remark', {
          method: 'POST',
          body: JSON.stringify({ key, stickerId: String(stickerId), remark: String(remark || '') }),
          headers: { 'x-agent-token': token }
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `修改表情备注失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

// ── 合并转发消息查看工具（二代仿真模式） ────────────────────────────────────
if (cfg.socialV2?.tools?.getForwardMsg !== false) {
  server.tool(
    'qq_get_forward_msg',
    '读合并转发/聊天记录（只读，是 QQ 记录）。',
    {
      key: z.string().describe('会话 key'),
      token: z.string().describe('会话令牌'),
      id: z.string().describe('转发消息 id（见消息里的 id）')
    },
    async ({ key, token, id }) => {
      try {
        const q = new URLSearchParams({ key, id: String(id) });
        const data = await agentApi(`/api/socialV2/forward-message?${q.toString()}`, {
          headers: { 'x-agent-token': token },
          timeoutMs: 120000
        });
        const content = [{ type: 'text', text: serializeModelData(data) }];
        // 收集所有层级的图片/表情元数据（含嵌套预览），最多返回 5 张。
        const images = [];
        const seen = new Set();
        const collectMedia = (msgs) => {
          if (!Array.isArray(msgs)) return;
          for (const m of msgs) {
            if (!m || typeof m !== 'object') continue;
            for (const media of Array.isArray(m.media) ? m.media : []) {
              if (!media || typeof media !== 'object') continue;
              const keyId = media.url || media.file || media.faceId || '';
              if (!keyId || seen.has(keyId)) continue;
              seen.add(keyId);
              images.push(media);
            }
          }
        };
        collectMedia(data?.messages);
        if (Array.isArray(data?.nestedPreviews)) {
          for (const np of data.nestedPreviews) collectMedia(np?.messages);
        }
        const MAX_IMAGES = 5;
        const imageTexts = [];
        if (images.length) {
          try {
            const mediaRes = await agentApi('/api/socialV2/forward-media', {
              method: 'POST',
              body: JSON.stringify({ key, media: images.slice(0, MAX_IMAGES) }),
              headers: { 'x-agent-token': token },
              timeoutMs: 180000
            });
            const mediaImages = Array.isArray(mediaRes?.images) ? mediaRes.images : [];
            for (const img of mediaImages) {
              if (img?.data && img?.mimeType) {
                content.push({ type: 'image', mimeType: img.mimeType, data: img.data });
                imageTexts.push(`[转发内图片${img.index != null ? ' ' + img.index : ''}${img.text ? ' ' + img.text : ''}]`);
              } else {
                imageTexts.push(`[转发内图片${img.index != null ? ' ' + img.index : ''}（${img.text || '获取失败'}）]`);
              }
            }
          } catch (error) {
            imageTexts.push(`[转发内图片（批量获取失败：${error?.message ?? error}）]`);
          }
        }
        if (imageTexts.length) {
          content.unshift({ type: 'text', text: `合并转发 ${id} 的图片内容（${imageTexts.length} 项）：\n${imageTexts.join('\n')}` });
        }
        return { content };
      } catch (error) {
        return { content: [{ type: 'text', text: `查看合并转发失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

// P76-S2：主循环唯一统一能力入口。MCP 端只是薄客户端：经宿主回环接口（host.json + x-capability-token）调用能力内核；
// 不在 MCP 进程里持账本/密钥/供应商请求，参数严格校验（未知字段 → CAPABILITY_INVALID_ARGS 统一信封）在宿主做。
// 用 registerTool + loose 对象 schema：SDK 的 zod 默认会剥掉未知字段（那样 origin/budget 等会被静默忽略而不是被拒）；
// loose 保留原始键交给宿主 `validateToolArgs` 严格拒绝，并把统一信封原样文本返回。
{
  const capabilityDecision = typeof mcpRegistrationDecision === 'function'
    ? mcpRegistrationDecision({ scope: TOOL_SCOPE, rawName: 'home_capability', config: cfg, toolProfile: TOOL_PROFILE })
    : { registered: true, reasons: [] };
  if (!capabilityDecision.registered) disabledTools.push(`home_capability(${capabilityDecision.reasons[0]?.code || 'filtered'})`);
  else if (typeof server.registerTool === 'function') {
    const shape = {
      action: z.enum(['list', 'run', 'status', 'cancel']).describe('动作：list 列能力 / run 执行 / status 查状态 / cancel 取消'),
      capability: z.string().optional().describe('run 必填（list 可作过滤）：text/understand_video/understand_audio/speak/sing/song/image/video'),
      mode: z.string().optional().describe('可选子模式；缺省按能力默认'),
      adapter: z.string().optional().describe('可选：临时指定适配器 id（不传用主人默认/本地优先）'),
      model: z.string().optional().describe('可选：临时指定模型'),
      params: z.looseObject({}).optional().describe('run 必填：该能力的参数对象（严格校验，未知字段会被拒）'),
      taskId: z.string().optional().describe('status（查单个）/cancel 必填：cap_ 开头的任务 id'),
      idempotencyKey: z.string().optional().describe('run 可选：同一会话 24h 内同 key+同参数重放返回同一任务，不二次占额'),
      waitMs: z.number().optional().describe('run/status 可选：长轮询等待上限 0–30000 毫秒（默认 0，不取消任务）'),
      limit: z.number().optional().describe('status（不传 taskId）可选：最近任务条数 1–50（默认 10）'),
      includeUnavailable: z.boolean().optional().describe('list 可选：也列未配置/不可用的适配器及原因'),
    };
    const inputSchema = typeof z.looseObject === 'function' ? z.looseObject(shape) : z.object(shape).passthrough();
    server.registerTool('home_capability', {
      description: '统一能力入口：先 list 看能力卡；run 按场景：文字 text、看懂视频 understand_video、听音 understand_audio、说话 speak、唱歌 sing、歌曲 song、出图 image、出片 video；status/cancel。本地优先，云端需主人明确且受额度，付费不会自动发生。',
      inputSchema,
    }, async (args, extra) => {
      let data;
      try {
        let host = null;
        try { host = readCapabilityHost(dataPaths().home); } catch {}
        const session = String(extra?.sessionId ?? process.env.GENZAI_SESSION_ID ?? '');
        data = await requestCapability({ host, action: String(args?.action ?? ''), args: args && typeof args === 'object' ? args : {}, session, timeoutMs: 35000 });
      } catch {
        data = { ok: false, error: { code: 'CAPABILITY_INTERNAL', error: '能力入口调用失败', hint: '请主人查看诊断日志', retryable: false } };
      }
      return { content: [{ type: 'text', text: JSON.stringify(data) }], isError: data?.ok === false };
    });
  } else {
    // 旧 VM 夹具只桩了 server.tool（老式 raw shape 注册）；没有 registerTool 时跳过这个新工具，旧工具面照常。
    disabledTools.push('home_capability(registerTool-unavailable)');
  }
}

// P80-S6：游戏面控制入口（**只给主循环**）。MCP 侧同样是薄客户端：经宿主回环接口
// （`<数据根>/game/host.json` 的 baseUrl + `x-game-token`）调用 lib/routes/game.js 的主人控制面。
// 宿主还没装配（没有 host.json / 没挂 game-api）时如实回 GAME_NOT_WIRED：不假成功、不自己起游戏。
// 角色/渠道身份的请求由路由侧按 GAME_OWNER_ONLY 拒绝（起停/切换/改设置只认主人控制台）。
{
  const gameDecision = typeof mcpRegistrationDecision === 'function'
    ? mcpRegistrationDecision({ scope: TOOL_SCOPE, rawName: 'home_game', config: cfg, toolProfile: TOOL_PROFILE })
    : { registered: true, reasons: [] };
  if (!gameDecision.registered) disabledTools.push(`home_game(${gameDecision.reasons[0]?.code || 'filtered'})`);
  else if (typeof server.registerTool === 'function') {
    const gameHostPath = () => {
      const explicit = String(process.env.GENZAI_GAME_HOST || '').trim();
      if (explicit) return explicit;
      const roots = [];
      const dataEnv = String(process.env.GENZAI_DATA || '').trim();
      if (dataEnv) roots.push(dataEnv);
      try { roots.push(String(dataPaths().home || '')); } catch {}
      roots.push(path.join(ROOT, 'data'), path.join(ROOT, 'state'));
      for (const root of roots) {
        if (!root) continue;
        const file = path.join(root, 'game', 'host.json');
        if (fs.existsSync(file)) return file;
      }
      return path.join(roots[0] || path.join(ROOT, 'data'), 'game', 'host.json');
    };
    const readGameHost = () => {
      const file = gameHostPath();
      let raw;
      try { raw = fs.readFileSync(file, 'utf8'); } catch {
        throw Object.assign(new Error('游戏控制面还没接到宿主'), {
          code: 'GAME_NOT_WIRED',
          hint: '宿主没生成 data/game/host.json：lead 在 lib/index.js 里装配 createGameRuntime + 挂 game-api 后可用（见 _work/P80/s6/WIRING.md）',
        });
      }
      let data;
      try { data = JSON.parse(raw); } catch {
        throw Object.assign(new Error('游戏控制面的 host.json 不是合法 JSON'), { code: 'GAME_HOST_INVALID', hint: '重启 DSH 重新生成' });
      }
      const baseUrl = String(data?.baseUrl ?? '').replace(/\/+$/, '');
      const token = String(data?.token ?? '');
      let url;
      try { url = new URL(baseUrl); } catch { url = null; }
      if (!url || url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '::1'].includes(url.hostname) || !token) {
        throw Object.assign(new Error('游戏控制面地址/令牌无效'), { code: 'GAME_HOST_INVALID', hint: '只接受本机回环 + 令牌；重启 DSH 重新生成' });
      }
      return { baseUrl, token, api: String(data?.api || '/dsh-genzai-sim-agi/game-api').replace(/\/+$/, '') };
    };
    const requestGame = async (args = {}) => {
      const host = readGameHost();
      const action = String(args?.action ?? '').trim().toLowerCase();
      const headers = { 'x-game-token': host.token };
      let res;
      if (action === 'status') {
        res = await fetch(`${host.baseUrl}${host.api}`, { headers, signal: AbortSignal.timeout(15000) });
      } else {
        const body = { action };
        if (args?.game) body.game = String(args.game);
        if (args?.mode) body.mode = String(args.mode);
        if (args?.settings && typeof args.settings === 'object') body.settings = args.settings;
        if (args?.save !== undefined) body.save = args.save === true;
        if (args?.note) body.note = String(args.note).slice(0, 300);
        if (args?.ports && typeof args.ports === 'object') body.ports = args.ports;
        res = await fetch(`${host.baseUrl}${host.api}`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(30000),
        });
      }
      let data = null;
      try { data = await res.json(); } catch { data = null; }
      if (!data || typeof data !== 'object') {
        throw Object.assign(new Error(`游戏控制面返回的不是 JSON（HTTP ${res.status}）`), { code: 'GAME_BAD_RESPONSE' });
      }
      return data;
    };
    const shape = {
      action: z.enum(['status', 'detect', 'start', 'stop', 'switch', 'settings', 'recap'])
        .describe('动作（必填，见 enum）'),
      game: z.enum(['mc', 'mindustry']).optional().describe('目标游戏（默认活跃）'),
      mode: z.enum(['teammate', 'advisor', 'spectator']).optional().describe('档位（默认队友）'),
      settings: z.looseObject({}).optional().describe('settings 用：enabled/autoStartOnDetect/allowedGames/activePriority/maxSessionMinutes/idleStopMinutes/recapOnClose'),
      save: z.boolean().optional().describe('recap 用：落盘'),
      note: z.string().optional().describe('recap 用：补充一句'),
      ports: z.looseObject({}).optional().describe('detect 用：覆盖端口'),
    };
    const inputSchema = typeof z.looseObject === 'function' ? z.looseObject(shape) : z.object(shape).passthrough();
    server.registerTool('home_game', {
      description: '游戏面控制（仅 main）：status/detect/start/stop/switch/settings/recap。默认关；不代打、不操控玩家本体；新游戏先建测试存档；同一时间只活跃一局。',
      inputSchema,
    }, async (args) => {
      try {
        const data = await requestGame(args && typeof args === 'object' ? args : {});
        return { content: [{ type: 'text', text: JSON.stringify(data) }], isError: data?.ok === false };
      } catch (error) {
        const code = String(error?.code || 'GAME_FAILED');
        const hint = String(error?.hint || '');
        return {
          content: [{ type: 'text', text: JSON.stringify({ ok: false, code, error: String(error?.message ?? error).slice(0, 400), ...(hint ? { hint } : {}) }) }],
          isError: true,
        };
      }
    });
  } else {
    disabledTools.push('home_game(registerTool-unavailable)');
  }
}

// P73-S4：7 个核心 wx_* 工具（其余 11 个 wx_* 富媒体/朋友圈留 S6，home_wechat_note 留 S5）。
// 只有 wechat profile 才加载/注册；其它 scope 连模块都不 import（只拷贝固定依赖的旧 QQ 测试夹具不受影响）。
// 用 async IIFE + 动态 import：VM 安全夹具按经典 script 执行源码，不能有顶层 await；它们在 wechat scope
// 下没有动态 import 回调，catch 后仍可继续测原有工具（真实 MCP 进程里模块存在并会完成注册后再 connect）。
(async () => {
  if (TOOL_SCOPE === 'wechat') {
    try {
      const { registerWechatTools } = await import('./mcp-wechat-tools.js');
      // server.tool 已被上面的包装器接管：scope 过滤、缺 token 友好提示都自然生效。
      registerWechatTools(server, {
        toolScope: TOOL_SCOPE,
        inScope: toolInScope,
        getBridgeBaseUrl: agentApiBase,
        getConfig,
      });
    } catch {
      // 仅 VM 夹具（无 importModuleDynamically 回调）会到这里；真实进程缺模块由测试/启动检查兜底。
    }
  }
  await server.connect(new StdioServerTransport());
})().catch((error) => {
  console.error(`MCP startup failed: ${error?.name || 'Error'}`);
  process.exit(1);
});
