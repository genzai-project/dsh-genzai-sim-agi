/**
 * @file lib/routes/console-chat.js
 * @role P46 控制台对话页面 API：GET 读记录 + 主循环状态；POST 主人发一句话
 * @exports createConsoleChatHandlers
 * @depends ../console-chat-store.js, ../../../../src/console-chat.js, ../plugin-utils.js
 * @note 鉴权沿用控制台 API：只回环、POST 同源 + application/json（register.js 统一做）。
 *       响应只给角色 id/名字、消息、运行态和条数上限；**不回**令牌、本机路径、目录。
 * @ai 改这个文件前：① GET 必须轻（页面 1 秒轮询，不调 supervisor.status()）；
 *     ② 写操作只认 action="send"，正文校验在 consoleChat.sendOwner（这里不重复）；
 *     ③ 错误原样透传 service 的 status/code/error/hint，别统一打成 500。
 */
import { readJsonObject } from '../plugin-utils.js';
import { readConsoleLog } from '../console-chat-store.js';
import {
  CONSOLE_DEFAULT_LIMIT, CONSOLE_MAX_LIMIT, readConsoleLimit,
} from '../../../../src/console-chat.js';

function characterInfo(readCurrentCharacter, characterPaths) {
  try {
    const current = readCurrentCharacter();
    if (!current?.id) return null;
    let dir = String(current.dir ?? '').trim();
    if (!dir && typeof characterPaths === 'function') {
      try { dir = String(characterPaths(current.id)?.dir ?? '').trim(); } catch { dir = ''; }
    }
    if (!dir) return null;
    return { id: String(current.id), name: String(current.name ?? ''), dir };
  } catch {
    return null;
  }
}

/**
 * P59-R17：`?characterId=` 指定角色（控制台房间切换：每个角色一条私聊）。
 * id 只认 `[A-Za-z0-9_-]{1,80}`，防目录穿越；拿不到目录按「没有这个角色」降级成空记录。
 * 名字可能为空——前端自己有名册，不靠这里回填。
 */
function characterById(characterPaths, characterId) {
  const wanted = String(characterId ?? '').trim();
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(wanted)) return null;
  let dir = '';
  try { dir = String(characterPaths?.(wanted)?.dir ?? '').trim(); } catch { dir = ''; }
  if (!dir) return null;
  return { id: wanted, name: '', dir };
}

/** 只挑页面用的字段；不把记录里的其它内部字段漏出去。 */
function shapeMessage(item) {
  return {
    id: String(item?.id ?? ''),
    at: String(item?.at ?? ''),
    role: item?.role === 'assistant' ? 'assistant' : 'owner',
    text: String(item?.text ?? ''),
    thinking: String(item?.thinking ?? ''),
    thinkingMs: Number(item?.thinkingMs) || 0,
    asThought: item?.asThought === true,
  };
}

export function createConsoleChatHandlers({
  json, readBody, consoleChat, supervisor, readCurrentCharacter, characterPaths,
}) {
  if (typeof json !== 'function' || typeof readBody !== 'function') {
    throw new Error('createConsoleChatHandlers: 缺少 json/readBody');
  }
  if (!supervisor || typeof supervisor.consoleState !== 'function') {
    throw new Error('createConsoleChatHandlers: 缺少 supervisor.consoleState');
  }
  if (!consoleChat || typeof consoleChat.sendOwner !== 'function') {
    throw new Error('createConsoleChatHandlers: 缺少 consoleChat.sendOwner');
  }
  if (typeof readCurrentCharacter !== 'function') {
    throw new Error('createConsoleChatHandlers: 缺少 readCurrentCharacter');
  }

  function readState(characterId = '') {
    try { return supervisor.consoleState(characterId) ?? null; } catch { return null; }
  }

  function limits() {
    return { default: CONSOLE_DEFAULT_LIMIT, max: CONSOLE_MAX_LIMIT };
  }

  return {
    async consoleChat(req, res, url) {
      if (req.method === 'GET') {
        const search = url?.searchParams ?? null;
        const limit = readConsoleLimit(search?.get('limit'));
        const since = String(search?.get('since') ?? '').trim();
        const wantedId = String(search?.get('characterId') ?? '').trim();
        const character = wantedId
          ? characterById(characterPaths, wantedId)
          : characterInfo(readCurrentCharacter, characterPaths);
        const state = readState(wantedId);
        if (!character) {
          // 没有当前角色/指定角色不合法也让页面能轮询：空记录 + state，不报错。
          json(res, 200, {
            ok: true, character: null, messages: [], count: 0, hasMore: false,
            state: state ?? {}, limits: limits(),
          });
          return;
        }
        const page = readConsoleLog(character.dir, { limit });
        let messages = Array.isArray(page.messages) ? page.messages : [];
        if (since) {
          const index = messages.findIndex((item) => String(item?.id ?? '') === since);
          // 找不到 since（超出读取窗口/日志轮转）→ 回整个窗口，页面自己对齐。
          if (index >= 0) messages = messages.slice(index + 1);
        }
        json(res, 200, {
          ok: true,
          character: { id: character.id, name: character.name },
          messages: messages.map(shapeMessage),
          count: Number(page.count ?? page.total ?? messages.length) || 0,
          hasMore: page.hasMore === true,
          state: state ?? {},
          limits: limits(),
        });
        return;
      }
      if (req.method !== 'POST') {
        json(res, 405, {
          ok: false, code: 'CONSOLE_METHOD', error: `不支持 ${req.method}`,
          hint: 'GET 读记录/状态；POST {action:"send", text} 发消息',
        });
        return;
      }
      const body = await readJsonObject(readBody, req);
      const action = String(body?.action ?? '').trim();
      if (action !== 'send') {
        json(res, 400, {
          ok: false, code: 'CONSOLE_ACTION', error: `未知 action：${action || '（空）'}`,
          hint: '只支持 action="send"',
        });
        return;
      }
      const result = await consoleChat.sendOwner(body?.text, {
        ...(String(body?.characterId ?? '').trim() ? { characterId: String(body.characterId).trim() } : {}),
      });
      if (!result || result.ok !== true) {
        json(res, Number(result?.status) || 400, {
          ok: false,
          code: String(result?.code ?? 'CONSOLE_SEND'),
          error: String(result?.error ?? '控制台消息发送失败'),
          ...(result?.hint ? { hint: String(result.hint) } : {}),
        });
        return;
      }
      json(res, 200, {
        ok: true,
        message: result.message ?? null,
        delivery: result.delivery ?? { mode: 'queued' },
      });
    },
  };
}
