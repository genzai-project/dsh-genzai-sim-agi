/**
 * @file src/subsystems/main-turn-origin.js
 * @role P76-S2 G2 修复：主循环「当前回合来源」可信标记（仅宿主/桥接受信任写入；模型工具/参数不能写）
 * @exports MAIN_TURN_ORIGIN_TTL_MS, MAIN_TURN_ORIGINS, mainTurnOriginPath, originForWakeReason, originForWaitEvent,
 *          resolveMainTurnOrigin, beginMainTurn, noteMainTurnInjected, clearMainTurnOrigin, ensureMainTurnStart,
 *          createProductionOriginResolver
 * @depends node:fs, node:path, node:crypto
 * @note 规则（保守）：
 *   - 只有 `beginMainTurn({origin})`（新回合第一次 prompt 前，由宿主/桥接的可信代码调用）能写入 owner；
 *   - `noteMainTurnInjected` 用于同一回合内再注入/steer/等待返回的事件：只降级不升级（owner 遇到非 owner → 降级；
 *     非 owner 遇 owner 不升级；无有效标记时写 external，除非调用方给了非 owner 的来源）；
 *   - 回合结束（turn/end）清标记；缺失/损坏/过期(默认 30 分钟)一律视为 external（付费 fail-closed）。
 *   文件 `<角色目录>/subsystems/main-turn-origin.json` 只含 origin/reason/时间戳/nonce，不含正文/密钥。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const MAIN_TURN_ORIGIN_TTL_MS = 30 * 60 * 1000;
export const MAIN_TURN_ORIGINS = Object.freeze(['owner', 'spontaneous', 'external', 'system']);

function cleanOrigin(origin) {
  return MAIN_TURN_ORIGINS.includes(origin) ? origin : 'external';
}

export function mainTurnOriginPath(characterDir) {
  return path.join(String(characterDir ?? ''), 'subsystems', 'main-turn-origin.json');
}

/**
 * 唤醒理由 → 来源（保守白名单）：
 *   manual → owner（仅主人控制面「立刻唤醒」/主人手动唤醒；外部事件没有 manual 入口）
 *   self/intent/rhythm-* → spontaneous（自选/意图/节律自驱）
 *   plan/alarm/startup/watchdog/resume/offline-resume/lease → system（宿主自身安排的内部唤醒）
 *   其余（request/command/mailbox/memory-forget/owner-code/console/未知）→ external。
 * 注意：deliverConsole 等有明确来源的调用点会传显式 origin，不依赖本映射。
 */
export function originForWakeReason(reason) {
  const r = String(reason ?? '').trim();
  if (r === 'manual') return 'owner';
  if (r === 'self' || r === 'intent' || r === 'rhythm-self' || r === 'rhythm-active' || r.startsWith('rhythm-')) return 'spontaneous';
  if (['plan', 'alarm', 'startup', 'watchdog', 'resume', 'offline-resume', 'lease'].includes(r)) return 'system';
  return 'external';
}

/**
 * wait 返回事件 → 来源（保守）：
 *   owner-wake → owner；rhythm → spontaneous；alarm → system；
 *   console → 仅当这一批 console-inbox 条目全都是 `origin:'owner'` 才 owner；全 spontaneous/system 才同源；否则 external；
 *   其余（request/command/memory-forget/mailbox/owner-code/lease/未知）→ external。
 */
export function originForWaitEvent(event, payload = {}) {
  const e = String(event ?? '');
  if (e === 'owner-wake') return 'owner';
  if (e === 'rhythm') return 'spontaneous';
  if (e === 'alarm') return 'system';
  if (e === 'console') {
    const items = Array.isArray(payload?.messages) ? payload.messages : [];
    if (!items.length) return 'external';
    if (items.every((m) => m && m.origin === 'owner')) return 'owner';
    if (items.every((m) => m && m.origin === 'spontaneous')) return 'spontaneous';
    if (items.every((m) => m && m.origin === 'system')) return 'system';
    return 'external';
  }
  return 'external';
}

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
  try { fs.renameSync(tmp, file); } catch (error) { try { fs.unlinkSync(tmp); } catch {} throw error; }
  try { fs.chmodSync(file, 0o600); } catch {}
}

/** 读有效标记；缺失/坏 JSON/形状不对/过期 → null（调用方按 external 处理）。纯读，不抛。 */
function readValidMarker(characterDir, now = Date.now()) {
  if (!characterDir) return null;
  let raw;
  try { raw = fs.readFileSync(mainTurnOriginPath(characterDir), 'utf8'); } catch { return null; }
  let m;
  try { m = JSON.parse(raw); } catch { return null; }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
  if (m.schemaVersion !== 1 || !MAIN_TURN_ORIGINS.includes(m.origin)) return null;
  const exp = Number(m.expiresAt) || 0;
  if (!(exp > Number(now))) return null;
  return m;
}

function makeMarker(origin, reason, now, ttlMs) {
  const ttl = Math.max(1000, Math.min(24 * 60 * 60 * 1000, Number(ttlMs) || MAIN_TURN_ORIGIN_TTL_MS));
  return {
    schemaVersion: 1, origin: cleanOrigin(origin), reason: String(reason ?? '').slice(0, 80),
    at: Number(now) || Date.now(), expiresAt: (Number(now) || Date.now()) + ttl,
    nonce: randomBytes(6).toString('hex'),
  };
}

function writeMarker(characterDir, marker) {
  if (!characterDir) return marker;
  try { atomicWrite(mainTurnOriginPath(characterDir), `${JSON.stringify(marker)}\n`); } catch { /* 写失败：后续 resolve 会当 external（安全侧） */ }
  return marker;
}

/** 当前回合来源；无有效标记一律 external（fail-closed）。 */
export function resolveMainTurnOrigin({ characterDir, now = Date.now() } = {}) {
  const m = readValidMarker(characterDir, now);
  return m ? m.origin : 'external';
}

/**
 * 新回合开始（在把一条**新的** prompt 投进主会话之前调用）：用这条 prompt 的来源覆盖旧标记。
 * 仅受信任调用方（宿主 supervisor 的 prompt/deliverConsole/wait 写码）使用；模型不能触达。
 */
export function beginMainTurn({ characterDir, origin = 'external', reason = '', now = Date.now(), ttlMs = MAIN_TURN_ORIGIN_TTL_MS } = {}) {
  if (!characterDir) return null;
  return writeMarker(characterDir, makeMarker(cleanOrigin(origin), reason, now, ttlMs));
}

/**
 * 同一回合内再注入事件（steer / wait 返回 / 追加 prompt）：只降级不升级。
 * - 有效标记为 owner 且注入来源非 owner → 降为注入来源；
 * - 有效标记非 owner → 保持（owner 也不升级）；
 * - 无有效标记 → 注入非 owner 写该来源；注入 owner 时写 external（无法证明该回合由主人开启）。
 */
export function noteMainTurnInjected({ characterDir, origin = 'external', reason = '', now = Date.now(), ttlMs = MAIN_TURN_ORIGIN_TTL_MS } = {}) {
  if (!characterDir) return null;
  const incoming = cleanOrigin(origin);
  const cur = readValidMarker(characterDir, now);
  if (!cur) {
    const safe = incoming === 'owner' ? 'external' : incoming;
    return writeMarker(characterDir, makeMarker(safe, reason || 'injected-without-turn', now, ttlMs));
  }
  if (cur.origin === 'owner' && incoming !== 'owner') {
    return writeMarker(characterDir, { ...makeMarker(incoming, reason || 'injected-downgrade', now, ttlMs), at: Number(cur.at) || Number(now) });
  }
  return cur;
}

/** 回合结束 / 主循环停止：清标记（之后任何调用都回 external，直到下一回合被可信地 begin）。 */
export function clearMainTurnOrigin({ characterDir } = {}) {
  if (!characterDir) return false;
  try { fs.unlinkSync(mainTurnOriginPath(characterDir)); return true; } catch { return false; }
}

/** turn/start 事件到达时：有有效标记保留；没有（例如别的路径直接 prompt 了主会话）→ 写 external。 */
export function ensureMainTurnStart({ characterDir, now = Date.now() } = {}) {
  if (!characterDir) return null;
  const cur = readValidMarker(characterDir, now);
  if (cur) return cur;
  return writeMarker(characterDir, makeMarker('external', 'turn-start-unmarked', now, MAIN_TURN_ORIGIN_TTL_MS));
}

/**
 * 生产能力接线用的 resolver 工厂：读当前角色目录的标记 → origin（异常/缺失 → external）。
 * `lib/index.js` 用它注入 `createCapabilityService({ resolveOrigin })`；测试传入临时目录的 readCurrentCharacter 钉住生产语义。
 */
export function createProductionOriginResolver({ readCurrentCharacter, now = () => Date.now() } = {}) {
  return () => {
    try {
      const dir = String(readCurrentCharacter?.()?.dir ?? '');
      if (!dir) return 'external';
      return resolveMainTurnOrigin({ characterDir: dir, now: now() });
    } catch { return 'external'; }
  };
}
