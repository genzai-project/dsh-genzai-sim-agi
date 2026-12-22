/**
 * @file lib/game-api.js
 * @role P80-S6 游戏面「主循环工具」回环接口：MCP 子进程（home_game）没有 DSH 会话 Cookie，
 *       所以用 <数据根>/game/host.json 里的 baseUrl + x-game-token 调用与 /api/game 同一套 handler。
 * @exports createGameApiService
 * @note 只接受本机回环 + 令牌；trusted=true 只用于这条接口，页面 /api/game 仍走 isOwnerRequest。
 *       不启动游戏、不写 data/ 业务数据；host.json 与 paint-api/local-text-api 同构（0600）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { isLoopbackReq, json, readBody, sameOrigin, safeEqual } from './http-guard.js';
import { API_PREFIX } from './plugin-utils.js';
import { createGameHandler } from './routes/game.js';

const HOST_FILE_VERSION = 1;

export function createGameApiService({
  dataHome, currentDshUrl = () => '', supervisor = null,
  json: jsonImpl = json, readBody: readBodyImpl = readBody,
  readQqConfig = null, saveQqConfig = null, pluginLog = () => {}, version = '',
  randomBytesImpl = randomBytes,
} = {}) {
  if (!dataHome) throw new Error('createGameApiService: 缺少 dataHome');
  const root = path.join(String(dataHome), 'game');
  const hostFile = path.join(root, 'host.json');
  const tokenValue = randomBytesImpl(24).toString('hex');
  let lastHostWrite = 0;

  const gameRuntime = supervisor && typeof supervisor.gameStatus === 'function'
    ? {
        status: () => supervisor.gameStatus(),
        detect: (options = {}) => supervisor.gameDetect(options),
        startSession: (gameId, options = {}) => supervisor.gameStart(gameId, options),
        stop: (options = {}) => supervisor.gameStop(options),
        switchTo: (gameId, options = {}) => supervisor.gameSwitch(gameId, options),
        recap: (options = {}) => supervisor.gameRecap(options),
      }
    : null;

  const handler = createGameHandler({
    json: jsonImpl, readBody: readBodyImpl,
    readQqConfig, saveQqConfig, gameRuntime,
    trusted: true, pluginLog,
  });

  function token() { return tokenValue; }

  function hostPayload() {
    return {
      version: HOST_FILE_VERSION,
      baseUrl: String(currentDshUrl() || '').replace(/\/+$/, ''),
      token: tokenValue,
      api: `${API_PREFIX}/game-api`,
      pluginVersion: String(version || ''),
      updatedAt: new Date().toISOString(),
    };
  }

  function writeHostFile(force = false) {
    const now = Date.now();
    if (!force && now - lastHostWrite < 5000) return;
    lastHostWrite = now;
    try {
      fs.mkdirSync(root, { recursive: true });
      const tmp = `${hostFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(hostPayload(), null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, hostFile);
    } catch (error) {
      try { pluginLog('[game-api] 写 host.json 失败：', String(error?.message ?? error)); } catch {}
    }
  }

  function authOk(req) {
    const header = String(req.headers?.['x-game-token'] ?? '');
    return Boolean(header) && safeEqual(header, tokenValue);
  }

  async function handle(req, res, url) {
    if (!isLoopbackReq(req)) { jsonImpl(res, 403, { ok: false, error: '只接受本机回环访问' }); return; }
    if (req.method !== 'GET' && !sameOrigin(req)) { jsonImpl(res, 403, { ok: false, error: '跨站请求被拒绝' }); return; }
    if (req.method !== 'GET' && !String(req.headers?.['content-type'] ?? '').toLowerCase().includes('application/json')) {
      jsonImpl(res, 415, { ok: false, error: '只接受 application/json' });
      return;
    }
    if (!authOk(req)) {
      jsonImpl(res, 401, { ok: false, error: '游戏本地令牌无效或还没生成（重启 DSH 后会自动重写 host.json）' });
      return;
    }
    await handler(req, res, url);
  }

  return { writeHostFile, handle, token };
}