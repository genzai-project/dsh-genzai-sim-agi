/**
 * @file src/bridge/routes/life.js
 * @role P74-R8 主人桌面控制面生命路由（仅 console token/x-console-token 授权；拒绝带 x-agent-token 的智能体调用）：
 *       GET /api/life（当前/指定角色生命状态+闹铃+排队计数元数据）、POST /api/life
 *       action: wake-now | alarm-add | alarm-update | alarm-cancel | alarm-list | status。
 * @exports createLifeRoutes
 * @depends node 标准库、src/role-runtime/life.js、src/subsystems/*（只读计数）
 * @note 不直接写 life.json：主人动作写 state.lifeIntent（by:'owner'）由宿主 life-service 唯一写并回 state.lifeIntentResult。
 *       鉴权：控制台鉴权在 console-server 层（x-console-token）已完成；本路由再拒绝携带 x-agent-token 的智能体调用。
 */
import { normalizeLife } from '../../role-runtime/life.js';
import { peekConsoleMessages } from '../../subsystems/console-inbox.js';
import { mailboxUnreadCount } from '../../subsystems/mailbox.js';
import { readInnerRequests } from '../../subsystems/requests.js';
import { readCommands } from '../../subsystems/commands.js';
import { readSubsystemState, patchSubsystemState } from '../../subsystems/state.js';
import { normalizeMainWakeQueue } from '../../subsystems/main-wake-queue.js';
import { errorText } from '../../error-text.js';

const OWNER_ACTIONS = new Set(['wake-now', 'alarm-add', 'alarm-update', 'alarm-cancel', 'alarm-list', 'status']);

export function createLifeRoutes({
  readBody = async (req) => req.body ?? {},
  readCurrentCharacter = () => null,
  currentCharacterDir = () => '',
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  waitMs = 4500,
} = {}) {
  function charOf(characterId = '', key = '') {
    let cur = null;
    try { cur = readCurrentCharacter() || null; } catch {}
    const id = String(characterId || cur?.id || '').trim();
    let dir = '';
    try { dir = currentCharacterDir(key || id || undefined) || ''; } catch {}
    if (!dir) { try { dir = currentCharacterDir() || ''; } catch {} }
    if (!dir && cur?.id && (!id || cur.id === id)) dir = String(cur.dir || '');
    return { id, dir };
  }

  function readLife(dir) {
    let life = null;
    let exists = false;
    try {
      const fs = requireFs();
      const path = requirePath();
      const raw = fs.readFileSync(path.join(dir, 'subsystems', 'life.json'), 'utf8');
      exists = true;
      life = normalizeLife(JSON.parse(raw), { now: Date.now() });
    } catch {
      life = normalizeLife(null, { now: Date.now() });
    }
    return { life, exists };
  }

  function queuesOf(dir, id) {
    const out = { console: 0, mailbox: 0, requests: 0, commands: 0, wakeQueue: 0 };
    try { out.console = peekConsoleMessages(dir, { limit: 200 }).messages.length; } catch {}
    try { out.mailbox = mailboxUnreadCount(dir, 'main'); } catch {}
    try { out.requests = readInnerRequests(dir, { status: 'pending' }).items.length; } catch {}
    try {
      const st = readSubsystemState(dir, id);
      out.wakeQueue = normalizeMainWakeQueue(st?.mainWakeQueue).items.length;
      const active = new Set(['planned', 'running', 'waiting']);
      out.commands = (readCommands(dir).items || []).filter((c) => active.has(String(c?.state || ''))).length;
    } catch {}
    return out;
  }

  function buildStatus(id, dir) {
    const { life, exists } = readLife(dir);
    return {
      ok: true, characterId: id, version: life.version, state: life.state, awake: life.state === 'awake', sleeping: life.state === 'sleeping',
      since: life.since, sleepStartedAt: life.sleepStartedAt, sleepReason: life.sleepReason, awakeReason: life.awakeReason,
      lastWakeAt: life.lastWakeAt, lastAlarmFiredAt: life.lastAlarmFiredAt, lastWake: life.lastWake,
      alarms: life.alarms, alarmCount: life.alarms.filter((a) => a.status === 'pending' && a.enabled !== false).length,
      queues: queuesOf(dir, id), fileKnown: exists,
    };
  }

  const isAgentCall = (req) => Boolean(req?.headers?.['x-agent-token']);

  async function status(req, res, url, sendJson) {
    if (isAgentCall(req)) {
      sendJson({ ok: false, code: 'CONSOLE_ONLY', error: '生命控制面只允许主人控制台（x-console-token）；智能体调用被拒绝', hint: '角色请用 home_subsystem(action="sleep"/"alarm-list")；立刻唤醒只属于主人' }, 403);
      return;
    }
    const params = url?.searchParams ?? new URLSearchParams();
    const { id, dir } = charOf(params.get('characterId') || '', params.get('key') || '');
    if (!dir) { sendJson({ ok: false, code: 'LIFE_NO_CHARACTER', error: '没有当前角色' }, 404); return; }
    sendJson(buildStatus(id, dir));
  }

  async function action(req, res, url, sendJson) {
    if (isAgentCall(req)) {
      sendJson({ ok: false, code: 'CONSOLE_ONLY', error: '生命控制面只允许主人控制台（x-console-token）；智能体调用被拒绝', hint: '角色请用 home_subsystem(action="sleep"/"alarm-list")；立刻唤醒只属于主人' }, 403);
      return;
    }
    let body = {};
    try { const raw = await readBody(req); body = raw && typeof raw === 'object' ? raw : JSON.parse(String(raw || '{}')); } catch { body = {}; }
    const name = String(body.action || 'status').trim();
    if (!OWNER_ACTIONS.has(name)) { sendJson({ ok: false, code: 'LIFE_ACTION', error: `未知生命动作：${name}`, hint: '支持 status / wake-now / alarm-add / alarm-update / alarm-cancel / alarm-list' }, 400); return; }
    const { id, dir } = charOf(body.characterId || '', body.key || '');
    if (!dir) { sendJson({ ok: false, code: 'LIFE_NO_CHARACTER', error: '没有当前角色' }, 404); return; }
    if (name === 'status') { sendJson(buildStatus(id, dir)); return; }
    const started = Date.now();
    const intentId = `life-owner-${started.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const changes = body.changes && typeof body.changes === 'object' && !Array.isArray(body.changes) ? body.changes : {};
    let payload = {};
    if (name === 'wake-now') payload = {};
    else if (name === 'alarm-add') payload = { alarm: body.alarm && typeof body.alarm === 'object' ? body.alarm : changes };
    else if (name === 'alarm-update') payload = { alarmId: String(body.alarmId ?? changes.id ?? '').trim(), patch: body.patch && typeof body.patch === 'object' ? body.patch : changes };
    else if (name === 'alarm-cancel') payload = { alarmId: String(body.alarmId ?? '').trim() };
    else if (name === 'alarm-list') payload = { includeInactive: body.includeInactive === true };
    let busy = false;
    try {
      patchSubsystemState(dir, id, (next) => {
        const prev = next.lifeIntent;
        if (prev && prev.id && Number(prev.expiresAt || 0) > started) { busy = true; return next; }
        next.lifeIntent = { id: intentId, action: name, by: 'owner', payload, at: started, expiresAt: started + waitMs };
        next.lifeIntentResult = null;
        return next;
      });
    } catch (error) {
      sendJson({ ok: false, code: 'LIFE_INTENT_WRITE', error: `生命状态请求没写进去：${errorText(error, '未知')}` }, 500);
      return;
    }
    if (busy) { sendJson({ ok: false, code: 'LIFE_INTENT_BUSY', error: '上一个生命状态请求还在处理中', hint: '稍等一两秒再重试一次' }, 409); return; }
    let result = null;
    try {
      while (Date.now() <= started + waitMs) {
        const st = readSubsystemState(dir, id);
        const got = st?.lifeIntentResult;
        if (got && got.id === intentId) { result = got; break; }
        await sleep(60);
      }
    } catch {}
    try {
      patchSubsystemState(dir, id, (next) => {
        if (next.lifeIntent?.id === intentId) next.lifeIntent = null;
        if (next.lifeIntentResult?.id === intentId) next.lifeIntentResult = null;
        return next;
      });
    } catch {}
    if (!result) { sendJson({ ok: false, code: 'LIFE_SERVICE_UNAVAILABLE', error: '宿主生命服务没有及时响应（状态未改变）', hint: '确认 DSH 宿主已重启并加载新版插件' }, 503); return; }
    const { id: _rid, at: _rat, status: _rstatus, ...publicBody } = result;
    const httpStatus = publicBody.ok === false ? (Number(_rstatus) || 400) : 200;
    sendJson(publicBody, httpStatus === 200 ? undefined : httpStatus);
  }

  return { status, action };
}

// 延迟取 node 标准库（保持文件顶层只 import 项目模块；测试也可直接调用）。
import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';
function requireFs() { return nodeFs; }
function requirePath() { return nodePath; }
