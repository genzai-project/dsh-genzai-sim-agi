/**
 * @file src/subsystems/registry.js
 * @role 子系统静态目录：id、标签、工作区、会话 key、默认 preset（数据源是 catalog.js）
 * @exports SUBSYSTEM_IDS, SUBSYSTEM_LABELS, SUBSYSTEM_DEFS, GAME_IDS, subsystemWorkspacePath,
 *          sessionKeyFor, parseSubsystemKey, isSubsystemToolKey
 * @depends ./catalog.js（静态目录唯一来源）
 * @note 这里只放“静态事实”，不放运行态；运行态在角色目录的 subsystems/ 下。
 * @ai 改这个文件前：① 路径/标题变化要同步 docs/SUBSYSTEMS.md；② 不要在这里读配置；
 *     ③ 新增子系统必须同时补 capabilities/requests/commands 的测试。
 */
import path from 'node:path';
import {
  SUBSYSTEM_CATALOG, SUBSYSTEM_IDS, SUBSYSTEM_LABELS, GAME_IDS, isSubsystemId, isGameId,
} from './catalog.js';
// P73：微信会话键（wechat:<账号>:<private|group>:<对象>）的解析真源在 src/wechat/key.js。
import { parseSessionKey as parseWechatSessionKey } from '../wechat/key.js';

export { SUBSYSTEM_IDS, SUBSYSTEM_LABELS, GAME_IDS };

/** 兼容旧调用：静态目录按 id 建一份冻结表；字段来自 catalog。 */
export const SUBSYSTEM_DEFS = Object.freeze(Object.fromEntries(
  SUBSYSTEM_CATALOG.map((item) => [item.id, item]),
));

/** 子系统工作区：项目内 state/<id>-agents（旧版放在 ~/.dsh 的只做归档）。 */
export function subsystemWorkspacePath(projectRoot, id) {
  const def = SUBSYSTEM_DEFS[id];
  if (!def) return '';
  return path.join(String(projectRoot ?? ''), 'state', def.workspaceDirName);
}

/** 新会话标题：当前角色名 + 创建时间。 */
export function formatSessionTitle(name, at = Date.now()) {
  const d = new Date(at);
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return `${String(name ?? '').trim() || 'GENZAI'} · ${stamp}`;
}

/**
 * 主循环/工作/游戏 的工具 key；B站沿用 `bili`；QQ 沿用 group:/private:。
 * - work：`subsystem:work[:<taskId>]`
 * - game（P80-S6）：`subsystem:game[:<gameId>]`，gameId 只认 catalog 里的 mc / mindustry；
 *   传了不认识的 gameId 就当「没指定游戏」，回落 `subsystem:game`（不猜、不拼半截 key）。
 */
export function sessionKeyFor(id, taskId = '') {
  const def = SUBSYSTEM_DEFS[id];
  if (!def) return '';
  if (id === 'work') {
    const task = String(taskId ?? '').trim();
    return task ? `subsystem:work:${task}` : 'subsystem:work';
  }
  if (id === 'game') {
    const gameId = String(taskId ?? '').trim().toLowerCase();
    return isGameId(gameId) ? `${def.sessionKey}:${gameId}` : def.sessionKey;
  }
  return def.sessionKey;
}

/**
 * 解析工具 key：
 *   group:/private: → qq；
 *   wechat:<账号>:private|group:<对象> → wechat（与 QQ 一样按会话分槽，不走 subsystem: 前缀）；
 *   subsystem:<id>[:<task|gameId>] → 对应子系统（work 用 task；game 用 mc/mindustry）；
 *   bili / subsystem:bili → bili（B站 兼容旧 key）；
 *   其余 → null。
 */
export function parseSubsystemKey(key) {
  const text = String(key ?? '').trim();
  if (!text) return null;
  if (/^(?:qq:\d{5,12}:)?(?:group|private):\d+$/.test(text)) return { id: 'qq', kind: 'qq', key: text, taskId: '' };
  if (parseWechatSessionKey(text)) return { id: 'wechat', kind: 'wechat', key: text, taskId: '' };
  if (text === 'bili') return { id: 'bili', kind: 'subsystem', key: text, taskId: '' };
  // 画画兼容短 key：提示词要求 subsystem:paint，但模型历史上会省略前缀。
  if (text === 'paint') return { id: 'paint', kind: 'subsystem', key: text, taskId: '' };
  const match = /^subsystem:([a-z]+)(?::([A-Za-z0-9._-]{1,80}))?$/.exec(text);
  if (!match) return null;
  const id = match[1];
  // QQ 与微信都按自己的会话键分槽（group:/private:、wechat:<账号>:...），不接受 subsystem:<id>。
  if (!isSubsystemId(id) || id === 'qq' || id === 'wechat') return null;
  // P80-S6：game 的后缀是 gameId（只认 mc / mindustry）；别的后缀仍是 null。
  if (id === 'game') {
    const gameId = String(match[2] ?? '').trim().toLowerCase();
    if (gameId && !isGameId(gameId)) return null;
    return { id, kind: 'subsystem', key: text, taskId: '', gameId };
  }
  // 只有 work 允许 task 后缀；subsystem:main:foo 这类旧行为仍是 null。
  if (match[2] && id !== 'work') return null;
  return {
    id,
    kind: 'subsystem',
    key: text,
    taskId: id === 'work' ? (match[2] ?? '') : '',
  };
}

/** 是否是“子系统/角色之家”工具 key（不是 QQ 群聊/私聊）。 */
export function isSubsystemToolKey(key) {
  const parsed = parseSubsystemKey(key);
  return Boolean(parsed && parsed.kind === 'subsystem');
}
