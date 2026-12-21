/**
 * @file src/life-gate.js
 * @role P74-R8 跨进程生命门控助手（只读）：读取 <charDir>/subsystems/life.json（经纯底座 normalizeLife），
 *       缺失/损坏按 awake；给桥接/宿主调度/工具守卫统一返回 LIFE_SLEEPING 拒绝（不写 life.json）。
 * @exports readLifeStateDir, isLifeSleeping, lifeSleepingDenial
 * @depends node:fs/path, ./role-runtime/life.js
 */
import fs from 'node:fs';
import path from 'node:path';
import { normalizeLife, LIFE_FILE_REL } from './role-runtime/life.js';

/** @returns {'awake'|'sleeping'} */
export function readLifeStateDir(charDir) {
  const dir = String(charDir || '').trim();
  if (!dir) return 'awake';
  try {
    const raw = fs.readFileSync(path.join(dir, ...LIFE_FILE_REL.split('/')), 'utf8');
    return normalizeLife(JSON.parse(raw), { now: Date.now() }).state === 'sleeping' ? 'sleeping' : 'awake';
  } catch {
    return 'awake';
  }
}

export function isLifeSleeping(charDir) {
  return readLifeStateDir(charDir) === 'sleeping';
}

/** 统一拒绝体（桥接路由/运行时/守卫用；不泄露路径/令牌）。 */
export function lifeSleepingDenial(action = '该动作') {
  return {
    ok: false, status: 403, code: 'LIFE_SLEEPING',
    error: `角色正在睡眠：${action} 已冻结（没有执行、没有发送）`,
    hint: '睡眠期间消息/事件只入队；只有 ta 自己的闹铃到点或主人「立刻唤醒」会让 ta 醒来，醒来后恢复处理',
  };
}

/**
 * P74-R9：按真实会话解析角色目录（多角色守卫用，纯函数）。
 * entries: [{ id, dir, sessions: string[] }]；先按各角色 state.sessions 的 sessionId 精确匹配，
 * 再从 main 会话 id（...char-<id>...）前缀兜底。解析不到返回 ''（调用方再按既有回退/保守处理）。
 */
export function pickCharacterDirForSession(sessionId, entries = []) {
  const sid = String(sessionId || '').trim();
  if (!sid) return '';
  const list = Array.isArray(entries) ? entries : [];
  const bySessions = list.find((e) => e && e.dir && Array.isArray(e.sessions) && e.sessions.map(String).includes(sid));
  if (bySessions) return String(bySessions.dir);
  // 会话名里含角色目录名（如 genzai-main-char-xxx-yyy / genzai-bili-char-xxx-yyy）：按已知角色 id 最长前缀匹配。
  const hits = list.filter((e) => e && e.dir && e.id && (
    sid === String(e.id) || sid.includes(`-${e.id}`) || sid.includes(`_${e.id}`) || sid.startsWith(`${e.id}-`)
  )).sort((a, b) => String(b.id).length - String(a.id).length);
  if (hits.length) return String(hits[0].dir);
  return '';
}
