/**
 * @file lib/console-chat-service.js
 * @role P46 控制台对话宿主侧：主循环发言捕获（session/event）+ 主人消息投递（sendOwner）
 * @exports CONSOLE_TOOL_NAME, CONSOLE_TOOL_FULL_NAME, createConsoleChatService
 * @depends src/console-chat.js, src/local-time.js, src/memory-v2.js, src/subsystems/state.js,
 *          src/subsystems/console-inbox.js, ./console-chat-store.js
 * @note 只观察主循环**当前**会话；工具失败不写；正文/思考一律由 store 在写盘前打码。
 *       去重交给 store 的 callId（宿主重启后仍有效）；重复提交不重复写短时/心念。
 *       sendOwner：先写记录/短时，再写 console-inbox，最后让 supervisor 投递；投递失败时
 *       **收件箱条目保留**（主循环下一次 wait 会收到），不静默丢，也绝不主动删用户数据。
 *       P56-R5：`source/deviceId/idemKey` 三个可选参数——手机来源（文本块抬头不同、记录带
 *       source/deviceId/clientId）与进程内幂等（同 device+idemKey 10 分钟内回同一结果，
 *       不重复写、不重复投）；电脑控制台不传这些参数时行为与 P46 完全一致。
 *       成功写盘的回话记录（assistant、非重复）调 `onRecord(record)` 钩子，异常一律吞掉。
 *       P56-R6a：`image:{id,mime,bytes,path}`——path 只用于投递（收件箱/内容块），
 *       console-log 只留 `{id,mime,bytes}`；文本块尾加「（附一张图片）」；wait 时收件箱
 *       只存路径，steer/queue 时 parts 带 base64；文件读不出来就退化成纯文本（不影响消息）。
 *       P59-R16：可选 `resolveCharacterBySession(sessionId)` 把主会话反解成角色，
 *       非当前角色回话也能落**她自己**的 console-log/短时/心念；找不到映射时回落当前角色
 *       （单角色逐字不变）。`home_console_say(room=…)` 改走群记录：不写私聊 console-log、
 *       不写私聊短时、不扇出私聊；群记录/群短时/广播由 `mobileGroups.appendCharacterMessage` 负责。
 * @ai 改这个文件前：① 不要抓 assistant/message 的普通正文（主循环不说话，正文来自工具参数）；
 *     ② 不要跳过 tool/result 成功判断；③ 心念只走 innerStateService.appendModelThought（锁内写）；
 *     ④ 日志只记成败/长度，不记正文、思考、令牌；⑤ 投递失败不要清收件箱；
 *     ⑥ 幂等缓存只在“记录已经写盘”之后登记（没写盘的错误可以重试，不会漏投或重复写）；
 *     ⑦ 图片路径/base64 绝不写 console-log / 短时 / 审计 / 日志；
 *     ⑧ 带 room 的发言只有群服务落盘成功才算数；群服务没接好/被拒时**什么都不写**，
 *       绝不回落到私聊（否则群消息会串进私聊记录）。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  CONSOLE_FILE_MAX_BYTES, CONSOLE_IMAGE_MAX_BYTES, CONSOLE_IMAGE_MIMES, CONSOLE_KIND, CONSOLE_KEY,
  CONSOLE_MAX_TEXT, consoleThinkingMs, normalizeConsoleFile,
} from '../../../src/console-chat.js';
import {
  characterPaths as characterPathsDefault,
  readCurrentCharacter as readCurrentCharacterDefault,
} from '../../../src/character-persona.js';
import { localParts, resolveTimezone } from '../../../src/local-time.js';
import { appendShortTerm as appendShortTermDefault } from '../../../src/memory-v2.js';
import { readSubsystemState as readSubsystemStateDefault } from '../../../src/subsystems/state.js';
import { appendConsoleMessage, markConsoleConsumed } from '../../../src/subsystems/console-inbox.js';
import { readQqConfig as readQqConfigDefault } from './store.js';
import { appendConsoleRecord as appendConsoleRecordDefault } from './console-chat-store.js';

export const CONSOLE_TOOL_NAME = 'home_console_say';
export const CONSOLE_TOOL_FULL_NAME = 'mcp__genzai__home_console_say';

/** 暂存上限：一次回合里连发很多条也不会无限涨；超出丢最旧（结果回来时按 callId 找不到就不写）。 */
const PENDING_LIMIT = 50;
/** 心念单条上限（addThought 内部还会按 THOUGHT_LIMITS.itemChars 再截一次）。 */
const THOUGHT_MAX_CHARS = 300;
/** P56-R5：手机重试的幂等窗口/容量（进程内，宿主重启即失效；手机侧还有 clientId）。 */
const IDEM_TTL_MS = 10 * 60 * 1000;
const IDEM_LIMIT = 500;
/** 手机来源的文本块抬头；电脑控制台保持 P46 原文案。 */
const OWNER_HEAD_CONSOLE = '【主人在控制台说话】';
const OWNER_HEAD_MOBILE = '【主人从手机说话】';

/** 幂等键：只在 mobile + deviceId + idemKey 都齐全时存在；否则空串 = 不做幂等。 */
function idemKeyOf(source, deviceId, idemKey) {
  if (String(source ?? '') !== 'mobile') return '';
  const device = String(deviceId ?? '').trim();
  const key = String(idemKey ?? '').trim();
  if (!device || !key) return '';
  return `${device}\u0000${key}`;
}

/**
 * P56-R6a：图片参数归一——`{id,mime,bytes,path}`，path 必须是绝对路径且文件真的可读。
 * 只用于投递；console-log 只拿 `{id,mime,bytes}`（由 normalizeConsoleRecord 再收一次）。
 * 文件读不出来 / 超限 → 当作没带图（消息照发，不因一张图把主人的话弄丢）。
 */
function readImageArg(image, log) {
  if (!image || typeof image !== 'object' || Array.isArray(image)) return null;
  const id = String(image.id ?? '').trim();
  const mime = String(image.mime ?? '').trim().toLowerCase();
  const bytes = Math.round(Number(image.bytes));
  const file = String(image.path ?? '');
  if (!id || id.length > 64 || /[\u0000-\u001f\u007f]/.test(id)) return null;
  if (!CONSOLE_IMAGE_MIMES.includes(mime)) return null;
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > CONSOLE_IMAGE_MAX_BYTES) return null;
  if (!path.isAbsolute(file) || /[\u0000-\u001f\u007f]/.test(file)) return null;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size <= 0 || stat.size > CONSOLE_IMAGE_MAX_BYTES) return null;
    const buffer = fs.readFileSync(file);
    if (!buffer.length) return null;
    return { id, mime, bytes: buffer.length, path: file, data: buffer.toString('base64') };
  } catch {
    log('图片文件读不出来，按纯文本投递');
    return null;
  }
}

/**
 * P65-R8：文件参数归一——`{id,mime,bytes,name,path}`，path 必须是绝对路径且文件真的可读。
 * 只用于投递；console-log 只拿 `{id,mime,bytes,name}`（由 normalizeConsoleRecord 再收一次）。
 * 文件读不出来 / 超限 / 名字不合法 → 当作没带文件（消息照发，不因一个文件把主人的话弄丢）。
 */
function readFileArg(file, log) {
  const clean = normalizeConsoleFile(file);
  if (!clean) return null;
  const filePath = String(file?.path ?? '');
  if (!path.isAbsolute(filePath) || /[\u0000-\u001f\u007f]/.test(filePath)) return null;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > CONSOLE_FILE_MAX_BYTES) return null;
    return { ...clean, path: filePath };
  } catch {
    log('文件读不出来，按纯文本投递');
    return null;
  }
}

function fileSizeText(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * @param {{
 *   readCurrentCharacter?:Function, characterPaths?:Function, readSubsystemState?:Function,
 *   readQqConfig?:Function, pluginLog?:Function, innerStateService?:object,
 *   appendShortTerm?:Function, appendConsoleRecord?:Function,
 *   supervisor?:object|Function, onRecord?:Function,
 *   resolveCharacterBySession?:Function|string, mobileGroups?:object|Function,
 * }} [deps] `supervisor` 可传对象或返回对象的函数（宿主里服务先建、总控后建也能接上）。
 *   `onRecord(record)` = 她的话成功落盘且非重复时的钩子（R5：手机网关扇出用）。
 *   `resolveCharacterBySession(sessionId)`（P59-R16）→ `{id,name,dir}|null`；找不到回落当前角色。
 *   `mobileGroups` 可传对象或函数（宿主里先建会话服务、后建群服务）；只有带 room 的发言用它。
 */
export function createConsoleChatService(deps = {}) {
  const readCurrentCharacter = deps.readCurrentCharacter ?? readCurrentCharacterDefault;
  const characterPaths = deps.characterPaths ?? characterPathsDefault;
  const readSubsystemState = deps.readSubsystemState ?? readSubsystemStateDefault;
  const readQqConfig = deps.readQqConfig ?? readQqConfigDefault;
  const pluginLog = typeof deps.pluginLog === 'function' ? deps.pluginLog : () => {};
  const innerStateService = deps.innerStateService ?? null;
  const appendShortTerm = deps.appendShortTerm ?? appendShortTermDefault;
  const appendConsoleRecord = deps.appendConsoleRecord ?? appendConsoleRecordDefault;
  const onRecord = typeof deps.onRecord === 'function' ? deps.onRecord : null;
  const resolveCharacterBySession = typeof deps.resolveCharacterBySession === 'function'
    ? deps.resolveCharacterBySession : null;
  /** callId → { callId, sessionId, text, asThought, reasoning, thinkingMs, at, characterId, room } */
  const pending = new Map();
  /** `${deviceId}\u0000${idemKey}` → { at, result }：手机同一 clientId 重试不重复写/不重复投。 */
  const idemResult = new Map();

  const log = (message) => {
    try { pluginLog(`[console-chat] ${message}`); } catch {}
  };

  /**
   * P56-R5：把她刚落盘的记录交给 `onRecord`（手机网关扇出）。
   * 只在“写盘成功且非重复”时调用；钩子抛错/异步失败都不影响主流程，日志不记正文。
   */
  function notifyRecord(record) {
    if (!onRecord || !record) return;
    try {
      const maybe = onRecord(record);
      if (maybe && typeof maybe.then === 'function') {
        maybe.then(() => {}, () => { log('记录钩子异步失败（忽略）'); });
      }
    } catch {
      log('记录钩子失败（忽略）');
    }
  }

  function currentCharacter(characterId = '') {
    try {
      const wanted = String(characterId ?? '').trim();
      let ch = null;
      if (wanted) {
        // P58-R13：手机端可以指定已启用的角色；目录按角色 id 解析，不串到当前角色。
        try { ch = characterPaths(wanted); } catch { ch = null; }
        ch = { id: wanted, name: String(ch?.name ?? ''), dir: String(ch?.dir ?? '') };
        try {
          const cur = readCurrentCharacter();
          if (cur?.id === wanted) ch.name = String(cur.name ?? ch.name);
        } catch {}
      } else {
        ch = readCurrentCharacter();
      }
      if (!ch?.id) return null;
      let dir = String(ch.dir ?? '').trim();
      if (!dir) {
        try { dir = String(characterPaths(ch.id)?.dir ?? '').trim(); } catch { dir = ''; }
      }
      if (!dir) return null;
      return { id: String(ch.id), name: String(ch.name ?? ''), dir };
    } catch {
      return null;
    }
  }

  function mainSessionOf(ch) {
    try { return String(readSubsystemState(ch.dir, ch.id)?.sessions?.main ?? '').trim(); } catch { return ''; }
  }

  /** P59-R16：会话 → 角色（宿主注入 supervisor 反解）；拿不到返回 null。 */
  function characterBySession(sessionId) {
    if (!resolveCharacterBySession) return null;
    let hit = null;
    try { hit = resolveCharacterBySession(String(sessionId ?? '')); } catch { hit = null; }
    const id = String(hit?.id ?? '').trim();
    if (!id) return null;
    const resolved = currentCharacter(id);
    // characterPaths 不带名字（宿主反解给了名字就补上，单角色时仍是当前角色的名字）。
    if (resolved && !resolved.name) resolved.name = String(hit?.name ?? '');
    return resolved;
  }

  /**
   * 只观察主循环会话：优先按会话反解角色；映射不到才回落当前角色。
   * 映射到了但 `sessions.main` 对不上（旧会话/换代）→ 不写，也不回落到当前角色。
   */
  function characterForSession(sessionId) {
    const mapped = characterBySession(sessionId);
    if (mapped) return mainSessionOf(mapped) === String(sessionId ?? '') ? mapped : null;
    const current = currentCharacter();
    if (current && mainSessionOf(current) === String(sessionId ?? '')) return current;
    return null;
  }

  /** 宿主里群服务比会话服务后建；允许传函数惰性取，未接好时返回 null。 */
  function resolveGroups() {
    try {
      const value = typeof deps.mobileGroups === 'function' ? deps.mobileGroups() : deps.mobileGroups;
      return value && typeof value.appendCharacterMessage === 'function' ? value : null;
    } catch {
      return null;
    }
  }

  function isConsoleToolName(name) {
    const value = String(name ?? '');
    return value === CONSOLE_TOOL_NAME || value === CONSOLE_TOOL_FULL_NAME;
  }

  function parseArguments(value) {
    if (value && typeof value === 'object') return value;
    try {
      const parsed = JSON.parse(String(value ?? ''));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  function stageAssistantMessage(sessionId, event, characterId = '') {
    const content = Array.isArray(event?.data?.message?.content) ? event.data.message.content : [];
    const calls = content.filter((item) => item?.type === 'tool-call' && isConsoleToolName(item?.name));
    if (!calls.length) return;
    // 同一组工具调用共享同一条 assistant/message 的思考：reasoning 取正文，用时取 stream。
    const reasoning = content
      .filter((item) => item?.type === 'reasoning')
      .map((item) => String(item?.text ?? ''))
      .filter(Boolean)
      .join('\n')
      .trim();
    const thinkingMs = consoleThinkingMs(event?.data);
    for (const call of calls) {
      const callId = String(call?.id ?? '').trim();
      if (!callId) continue;
      const args = parseArguments(call?.arguments);
      if (!args) {
        log('发言工具参数不是合法 JSON，丢弃一条');
        continue;
      }
      const text = String(args.text ?? '').trim();
      if (!text) {
        log('发言工具正文为空，丢弃一条');
        continue;
      }
      pending.set(callId, {
        callId,
        sessionId,
        text,
        asThought: args.asThought === true,
        reasoning,
        thinkingMs,
        at: Date.now(),
        // P59-R16：这条工具调用属于哪个角色、是不是群聊发言；tool/result 回来时按它落盘。
        characterId: String(characterId ?? '').trim(),
        room: String(args.room ?? '').trim().slice(0, 64),
      });
      while (pending.size > PENDING_LIMIT) {
        const oldest = pending.keys().next().value;
        if (!oldest) break;
        pending.delete(oldest);
      }
    }
  }

  function commitItem(item, characterId = '') {
    // P59-R16：优先用这条调用暂存/显式传入的角色，其次当前角色（找不到映射时单角色行为不变）。
    const wanted = String(characterId || item?.characterId || '').trim();
    let ch = currentCharacter(wanted || '');
    if (!ch) return;
    // `characterPaths` 不带名字；非当前角色从会话映射补一次（群/短时里 speaker 不能空）。
    if (!ch.name && wanted) {
      const mapped = characterBySession(item.sessionId);
      if (mapped?.id === ch.id && mapped.name) ch = { ...ch, name: mapped.name };
    }
    // 角色切换/主会话换代后，旧会话迟到的结果一律不写。
    if (mainSessionOf(ch) !== item.sessionId) return;
    // 群聊发言：只走群记录（不写私聊 console-log / 私聊短时 / 私聊广播）。
    if (item.room) {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(item.room)) {
        log('群房间 id 不合法，丢弃一条群发言');
        return;
      }
      const groups = resolveGroups();
      if (!groups) {
        log('群服务没接好，群发言未落盘');
        return;
      }
      let outcome = null;
      const settle = (result) => {
        if (!result || result.ok !== true) {
          log(`群发言未落盘：${String(result?.code ?? 'GROUP_WRITE')}`);
        }
      };
      try {
        outcome = groups.appendCharacterMessage({
          roomId: item.room,
          characterId: ch.id,
          name: ch.name,
          text: item.text,
          callId: item.callId,
        });
      } catch (error) {
        log(`群发言写入异常：${String(error?.message ?? error).slice(0, 160)}`);
        return;
      }
      // 群服务允许未来变 async；现在同步落盘，测试/宿主都不需要等。
      if (outcome && typeof outcome.then === 'function') outcome.then(settle, () => { log('群发言写入失败'); });
      else settle(outcome);
      return;
    }
    let ownerQQ = '';
    try { ownerQQ = String(readQqConfig()?.config?.ownerQQ ?? '').trim(); } catch { ownerQQ = ''; }
    const written = appendConsoleRecord(ch.dir, {
      role: 'assistant',
      text: item.text,
      thinking: item.reasoning,
      thinkingMs: item.thinkingMs,
      callId: item.callId,
      asThought: item.asThought,
      // P59-R16：记录带角色 id（非当前角色回话也能归对目录/标签）。
      characterId: ch.id,
    }, { ownerQQ });
    if (!written || written.ok === false) {
      log(`记录写入失败：${String(written?.code ?? 'CONSOLE_WRITE')}`);
      return;
    }
    // 重复提交（同 callId）不再写短时/心念，也不再回调 onRecord。
    if (written.duplicate === true) return;
    const record = written.record;
    notifyRecord(record);
    const shortWritten = appendShortTerm(ch.dir, {
      at: record.at,
      key: CONSOLE_KEY,
      kind: CONSOLE_KIND,
      source: 'self',
      speaker: ch.name,
      isSelf: true,
      text: record.text,
    });
    if (!shortWritten) log('短时记忆写入失败');
    if (item.asThought !== true) return;
    const thinking = String(record.thinking ?? '').trim();
    if (!thinking) return;
    if (typeof innerStateService?.appendModelThought !== 'function') return;
    const capped = Array.from(thinking).slice(0, THOUGHT_MAX_CHARS).join('');
    const thought = innerStateService.appendModelThought(ch.dir, capped, { now: Date.now() });
    if (!thought || thought.ok === false) {
      log(`心念写入失败：${String(thought?.code ?? 'THOUGHT_WRITE')}`);
    }
  }

  function settleToolResult(event) {
    const message = event?.data?.message ?? {};
    // 真实事件里 toolCallId 在 message 上；`source.callId` 兜底（两处都可能出现）。
    const source = message?.source ?? event?.data?.source ?? {};
    const callId = String(message?.toolCallId ?? source?.callId ?? '').trim();
    if (!callId) return;
    const item = pending.get(callId);
    if (!item) return;
    pending.delete(callId);
    if (message?.isError === true || (event?.data?.error !== undefined && event?.data?.error !== null)) {
      log('发言工具失败，丢弃一条（不写记录）');
      return;
    }
    commitItem(item);
  }

  function messageHasConsoleCall(event) {
    const content = Array.isArray(event?.data?.message?.content) ? event.data.message.content : [];
    return content.some((item) => item?.type === 'tool-call' && isConsoleToolName(item?.name));
  }

  /**
   * 观察主循环会话：P59-R16 起先按 `sessionId → character` 反解，映射不到才回落当前角色；
   * 非当前角色的事件不再被一刀切丢掉（单角色/无映射时与 P46 行为一致）。
   * 事件形状来自真实的 `session/event`（普通对象），不依赖 DSH 私有实例。
   */
  function observeSessionEvent(session, event) {
    try {
      // 先按事件类型/内容做零成本过滤：session/event 还包含大量流式块，不能每条都读盘。
      const type = String(event?.type ?? '');
      if (type === 'assistant/message') {
        if (!messageHasConsoleCall(event)) return;
      } else if (type === 'tool/result') {
        if (!pending.size) return;
      } else {
        return;
      }
      const sessionId = String(session?.id ?? session?.sessionId ?? '').trim();
      if (!sessionId) return;
      if (type === 'assistant/message') {
        const ch = characterForSession(sessionId);
        if (!ch) return;
        stageAssistantMessage(sessionId, event, ch.id);
        return;
      }
      // tool/result 只按 callId 找暂存；提交时再用 item.characterId 校验会话归属。
      settleToolResult(event);
    } catch (error) {
      log(`事件观察失败：${String(error?.message ?? error).slice(0, 200)}`);
    }
  }

  /** 宿主里服务比总控先建，所以允许传函数惰性取；没接好时返回 null。 */
  function resolveSupervisor() {
    try {
      const value = typeof deps.supervisor === 'function' ? deps.supervisor() : deps.supervisor;
      return value && typeof value.deliverConsole === 'function' ? value : null;
    } catch {
      return null;
    }
  }

  function consoleTimeStamp(now) {
    let timeZone = 'Asia/Shanghai';
    try { timeZone = resolveTimezone(readQqConfig()?.config ?? {}); } catch {}
    const p = localParts(now, timeZone);
    return p ? `${p.date} ${p.hour}:${p.minute}` : '';
  }

  /**
   * 主人从控制台/手机说一句话（P46-R4 / P56-R5）：
   * 校验角色/主循环 → 写 console-log（owner，已打码）+ 短时 `console` → 写收件箱 →
   * 让 supervisor 投递（wait / steer / queue / queued 兜底）。
   *
   * @param {string} text 主人正文（1–4000 字，按码点）
   * @param {{now?:number, source?:string, deviceId?:string, idemKey?:string,
   *   image?:{id:string,mime:string,bytes:number,path:string},
   *   file?:{id:string,mime:string,bytes:number,name:string,path:string}, pacingHint?:string}} [options]
   *   `source:'mobile'` 时文本块抬头换成「主人从手机说话」，记录带 source/deviceId/clientId；
   *   `idemKey`（手机 clientId）+ deviceId 在 10 分钟内重复调用 → 返回第一次的结果，不重复写/投；
   *   `image`（P56-R6a）只用于投递：记录留元数据、收件箱留路径、内容块留 base64；
   *   `pacingHint`（P57-R13）只追加到投递给主循环的文本块尾部（记录/收件箱正文不变）。
   * @returns {Promise<{ok:true, message:object, delivery:{mode:string, deferred?:boolean}}|
   *   {ok:false, status:number, code:string, error:string, hint?:string}>}
   */
  async function sendOwner(text, { now = Date.now(), source = '', deviceId = '', idemKey = '', image = null, file = null, pacingHint = '', characterId = '' } = {}) {
    const when = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    const fromMobile = String(source ?? '') === 'mobile';
    const idemKeyValue = idemKeyOf(source, deviceId, idemKey);
    if (idemKeyValue) {
      const hit = idemResult.get(idemKeyValue);
      if (hit && when - Number(hit.at) <= IDEM_TTL_MS) return hit.result;
      if (hit) idemResult.delete(idemKeyValue);
    }
    /** 记录已写盘之后的结果登记幂等（失败也登记：重试不能再写一条）。 */
    const rememberResult = (result) => {
      if (!idemKeyValue) return result;
      idemResult.delete(idemKeyValue);
      idemResult.set(idemKeyValue, { at: when, result });
      while (idemResult.size > IDEM_LIMIT) idemResult.delete(idemResult.keys().next().value);
      return result;
    };
    const ch = currentCharacter(characterId);
    if (!ch) {
      return {
        ok: false, status: 409, code: 'CONSOLE_NO_CHARACTER',
        error: '还没有当前角色，控制台消息没地方送',
        hint: '先在「角色卡」页建一个角色',
      };
    }
    const supervisor = resolveSupervisor();
    if (!supervisor) {
      return {
        ok: false, status: 502, code: 'CONSOLE_SEND',
        error: '主循环总控没有接好，控制台消息发不出去',
        hint: '重启 DSH 后再试；这一条没有写进控制台记录',
      };
    }
    let state = null;
    try { state = supervisor.consoleState(characterId); } catch { state = null; }
    if (!state || state.running !== true) {
      if (state?.starting === true) {
        return {
          ok: false, status: 503, code: 'CONSOLE_STARTING',
          error: '主循环正在启动，稍等再发',
          hint: '一般几秒就好；这一条没有写进控制台记录，不用重发',
        };
      }
      return {
        ok: false, status: 409, code: 'CONSOLE_MAIN_OFF',
        error: '主循环关着，控制台消息发不出去',
        hint: '先到「开关」页把主循环打开，再发消息',
      };
    }
    const body = String(text ?? '').trim();
    const chars = Array.from(body).length;
    if (!chars) {
      return { ok: false, status: 400, code: 'CONSOLE_EMPTY', error: '正文为空', hint: '至少说一句话再发' };
    }
    if (chars > CONSOLE_MAX_TEXT) {
      return {
        ok: false, status: 400, code: 'CONSOLE_TOO_LONG',
        error: `正文太长：${chars} 字，上限 ${CONSOLE_MAX_TEXT} 字`,
        hint: '拆成几条发；控制台会按顺序送给主循环',
      };
    }
    const atIso = new Date(when).toISOString();
    let ownerQQ = '';
    try { ownerQQ = String(readQqConfig()?.config?.ownerQQ ?? '').trim(); } catch { ownerQQ = ''; }
    const stamp = consoleTimeStamp(when);
    const head = fromMobile ? OWNER_HEAD_MOBILE : OWNER_HEAD_CONSOLE;
    // P56-R6a：图片（可选）。文件读不出来就按纯文本投递，不把主人的话弄丢。
    const imageArg = readImageArg(image, log);
    // P65-R8：文件（可选）。路径只进投递正文（主循环要能打开它），记录/手机响应只有元数据。
    const fileArg = readFileArg(file, log);
    const imageTail = imageArg ? '\n（附一张图片）' : '';
    const fileLine = fileArg
      ? `\n主人发来一个文件：${fileArg.name}（${fileSizeText(fileArg.bytes)}），路径：${fileArg.path}`
      : '';
    // P57-R13：只追加到主循环看到的文本块（不进 console-log / 收件箱正文）。
    const pacingTail = String(pacingHint ?? '').trim() ? `\n${String(pacingHint).trim()}` : '';
    const block = `${head}${stamp}\n${body}\n（回话只准用 home_console_say；可以连发；回完立刻 home_subsystem(wait)；不要再用正文回答或补充；想记心念加 asThought=true。）${imageTail}${fileLine}${pacingTail}`;
    const parts = [{ type: 'text', text: block }];
    if (imageArg) parts.push({ type: 'image', mimeType: imageArg.mime, data: imageArg.data });

    const written = appendConsoleRecord(ch.dir, {
      role: 'owner',
      text: body,
      at: atIso,
      // P58-R13：记录带角色 id，手机端房间/游标按角色隔离（只 id，不带目录）。
      characterId: ch.id,
      source: String(source ?? ''),
      deviceId: String(deviceId ?? ''),
      // 手机的 clientId 就是幂等键（协议 §8）：记录里带一份，别的设备也能按 id 去重。
      clientId: fromMobile ? String(idemKey ?? '') : '',
      // 只写元数据：path/base64 由 normalizeConsoleRecord 丢掉。
      ...(imageArg ? { image: { id: imageArg.id, mime: imageArg.mime, bytes: imageArg.bytes } } : {}),
      ...(fileArg ? { file: { id: fileArg.id, mime: fileArg.mime, bytes: fileArg.bytes, name: fileArg.name } } : {}),
    }, { now: when, ownerQQ });
    if (!written || written.ok === false) {
      // 没写盘：不登记幂等，允许重试（不会重复写记录）。
      return {
        ok: false,
        status: 500,
        code: String(written?.code || 'CONSOLE_WRITE'),
        error: String(written?.error || '控制台记录写入失败'),
        hint: String(written?.hint || '检查角色目录是否可写、磁盘空间是否足够；这条没有送出去'),
      };
    }
    const record = written.record;
    if (written.duplicate !== true) {
      // P59-R8：单一广播出口——电脑/手机来源的主人气话都在这里交给手机端扇出；
      // 手机聊天桥不再对同一条记录二次广播（只保留 pacing 状态）。
      notifyRecord(record);
      try {
        const shortWritten = appendShortTerm(ch.dir, {
          at: record.at,
          key: CONSOLE_KEY,
          kind: CONSOLE_KIND,
          source: 'inbound',
          speaker: '主人',
          isOwner: true,
          text: record.text,
        });
        if (!shortWritten) log('短时记忆写入失败（主人侧）');
      } catch {
        log('短时记忆写入失败（主人侧）');
      }
    }
    const inboxId = `cm-${when.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    // wait 走收件箱：只留路径 + 元数据（不存 base64）；steer/queue 会把它标记已消费。
    const queued = appendConsoleMessage(ch.dir, {
      id: inboxId,
      at: atIso,
      text: block,
      // P76-S2 G2：电脑控制台/手机主人私聊是主人本人发起（可信来源，模型参数无法注入）。
      origin: 'owner',
      ...(imageArg ? { image: { path: imageArg.path, mime: imageArg.mime, bytes: imageArg.bytes } } : {}),
    }, { now: when });
    if (!queued || queued.ok === false) {
      // 记录已经写了：说明“没送出去”，但不回滚控制台记录（主人能看到自己发了什么）。
      return rememberResult({
        ok: false, status: 500, code: 'CONSOLE_INBOX',
        error: String(queued?.error || '控制台收件箱写入失败，消息没有送进主循环'),
        hint: String(queued?.hint || '控制台记录已写，但消息没进主循环；重发会多一条记录'),
      });
    }
    let delivery = null;
    try {
      delivery = await supervisor.deliverConsole(block, { parts, inboxId, characterId, origin: 'owner' });
    } catch (error) {
      delivery = { ok: false, status: 502, code: 'CONSOLE_SEND', error: String(error?.message ?? error) };
    }
    if (delivery?.ok === true) {
      const mode = String(delivery.mode || 'queued');
      if (mode === 'steer' || mode === 'queue') {
        // 直接送进会话：收件箱条目标记已取，避免下一次 wait 重复送给主循环。
        const marked = markConsoleConsumed(ch.dir, inboxId, { now: Date.now() });
        if (!marked || marked.ok === false) log(`收件箱标记失败：${String(marked?.code ?? 'CONSOLE_INBOX')}`);
      }
      return rememberResult({
        ok: true,
        message: { ...record, inboxId },
        delivery: { mode, ...(delivery.deferred === true ? { deferred: true } : {}) },
      });
    }
    // 硬失败：收件箱条目**保留**，主循环下一次 wait 仍会收到；这里只如实报错。
    const detail = String(delivery?.error || '主循环没有接受这条消息').slice(0, 300);
    return rememberResult({
      ok: false,
      status: Number(delivery?.status) || 502,
      code: String(delivery?.code || 'CONSOLE_SEND'),
      error: detail,
      hint: String(delivery?.hint
        || '消息还在控制台收件箱：主循环下一次 wait 会收到；也可以稍后重发（会多一条记录）'),
    });
  }

  return {
    observeSessionEvent,
    sendOwner,
    pendingCount: () => pending.size,
  };
}
