/**
 * @file src/bridge/group-speech-gate.js
 * @role P59-R16 桥接侧「群发言同步闸门」：读 `data/mobile/groups.json` 快照 + 内存速率状态，
 *       在 `/api/socialV2/console-say` 回执前就判定成员/长度/速率/冷却，被拒直接回非 2xx，
 *       让 `home_console_say` 工具调用**同步失败**（不能“回执成功但没落”）。
 * @exports createGroupSpeechGate, GROUP_GATE_STATUS
 * @depends node:fs/node:path, ../mobile/groups.js（与宿主同一套纯逻辑）
 * @note 宿主提交时还会再做一次最终校验并落盘（第二道闸，正常情况不会冲突）。
 *       群数据读不到 = fail-closed（GROUP_DATA），绝不静默放行。
 *       本模块不写盘；速率状态只在本进程内存里，桥接重启即清零。
 * @ai 改这里前：① 判定顺序必须与宿主 `evaluateSpeech` 一致；② 只有放行后才记时间戳；
 *     ③ 错误只回 code/error/hint（可带 until），不带路径/正文。
 */
import fs from 'node:fs';
import path from 'node:path';

import {
  evaluateSpeech,
  noteSpeech,
  normalizeRoomId,
} from '../mobile/groups.js';

export const GROUP_GATE_STATUS = Object.freeze({
  GROUP_DATA: 500,
  GROUP_DISABLED: 403,
  GROUP_NOT_MEMBER: 403,
  GROUP_RATE_LIMIT: 429,
  GROUP_CHARACTER_SILENT: 409,
  GROUP_TOO_LONG: 400,
  GROUP_MESSAGE_INVALID: 400,
  GROUP_ROOM_NOT_FOUND: 404,
});

function statusOf(code) {
  return GROUP_GATE_STATUS[code] || 400;
}

function fail(code, error, hint = '', until = 0) {
  return {
    ok: false,
    code,
    status: statusOf(code),
    error: String(error ?? ''),
    hint: String(hint ?? ''),
    ...(Number(until) > 0 ? { until: Number(until) } : {}),
  };
}

/**
 * @param {{dataRoot:string, now?:Function, readFile?:Function, log?:Function}} [deps]
 *   `dataRoot` 是数据根（`DATA_PATHS.home` / `SURFCORE_DIR`）。
 */
export function createGroupSpeechGate(deps = {}) {
  const dataRoot = String(deps.dataRoot ?? '').trim();
  if (!dataRoot) throw new TypeError('createGroupSpeechGate 需要 dataRoot');
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const readFile = typeof deps.readFile === 'function'
    ? deps.readFile : (file) => fs.readFileSync(file, 'utf8');
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const groupsFile = path.join(path.resolve(dataRoot), 'mobile', 'groups.json');
  /** `${roomId}\0${characterId}` → { replies:number[] }（只在本进程内存）。 */
  const state = new Map();

  function nowMs() {
    const n = Number(now());
    return Number.isFinite(n) && n > 0 ? n : Date.now();
  }

  function readRoom(roomId) {
    let raw;
    try {
      raw = readFile(groupsFile);
    } catch {
      return fail('GROUP_DATA', '群聊数据还没准备好', '到电脑端打开一次群聊后再试');
    }
    let doc;
    try { doc = JSON.parse(String(raw ?? '')); } catch {
      return fail('GROUP_DATA', '群聊数据读不出来', '到电脑端重新打开一次群聊；文件不会被自动删除');
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      return fail('GROUP_DATA', '群聊数据格式不对', '到电脑端重新打开一次群聊；文件不会被自动删除');
    }
    if (doc.enabled === false) return fail('GROUP_DISABLED', '群聊现在是关着的', '到电脑端打开群聊再发');
    const rooms = Array.isArray(doc.rooms) ? doc.rooms : [];
    const room = rooms.find((item) => normalizeRoomId(item?.id) === roomId) || null;
    if (!room) return fail('GROUP_ROOM_NOT_FOUND', '这个群不在了', '刷新群列表再试');
    return { ok: true, room: { ...room, enabled: true } };
  }

  /**
   * 预检一次群发言。放行时记一条内存时间戳（宿主最终校验看到的是同一套设置）。
   * @param {{characterId?:string, roomId?:string, text?:string, now?:number}} input
   * @returns {{ok:true}|{ok:false,code:string,status:number,error:string,hint:string,until?:number}}
   */
  function check({ characterId = '', roomId = '', text = '', now: at = nowMs() } = {}) {
    const id = normalizeRoomId(roomId);
    if (!id) return fail('GROUP_ROOM_NOT_FOUND', '群房间 id 不合法', '刷新群列表再试');
    const character = String(characterId ?? '').trim();
    if (!character) {
      return fail('GROUP_NOT_MEMBER', '认不出你是哪个角色，群里发不了言', '重启 DSH 后再试');
    }
    const found = readRoom(id);
    if (!found.ok) return found;
    const key = `${id}\u0000${character}`;
    const result = evaluateSpeech({
      room: found.room,
      characterId: character,
      now: at,
      state: state.get(key) || null,
      text,
    });
    if (!result.ok) return fail(result.code, result.reason, '', result.until);
    state.set(key, noteSpeech(state.get(key) || null, at));
    // 只保留最近 2 小时的桶（速率窗口 1 小时，留余量；防内存慢涨）。
    for (const [entryKey, value] of state) {
      const kept = (value?.replies ?? []).filter((t) => Number(at) - Number(t) < 2 * 60 * 60 * 1000);
      if (!kept.length) state.delete(entryKey);
      else state.set(entryKey, { replies: kept });
    }
    log(`[group-gate] 放行群发言 room=${id} character=${character} chars=${Array.from(String(text ?? '')).length}`);
    return { ok: true };
  }

  return {
    file: groupsFile,
    check,
    reset: () => state.clear(),
    _state: state,
  };
}
