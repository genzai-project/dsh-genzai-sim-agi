/**
 * @file src/bili-cli.js
 * @role B站专用 CLI 工具：只允许 bili.mjs 的已知命令，不经过 shell。
 * @exports BILI_CLI_COMMANDS, normalizeBiliCliArgs, runBiliCli
 * @note B站 preset 不再挂 fs/pwsh；这是 B站唯一能碰本地的入口。
 *       这不是完整沙箱，但命令/参数/超时/输出都有边界，且不接受 shell 拼接。
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, '..');
export const BILI_CLI_SCRIPT = path.join(PROJECT_ROOT, 'plugins', 'dsh-genzai-sim-agi', 'tools', 'bili.mjs');

export const BILI_CLI_COMMANDS = Object.freeze([
  'help', 'session', 'thread', 'check-comment', 'check-dynamic', 'check-mention', 'watch',
  'comment-await', 'comment-digest', 'recon', 'video', 'subtitles', 'cache', 'watch-video',
  'debrief', 'feed', 'prefs', 'quota', 'fish-guard', 'watch-history', 'likes', 'selftest',
  'deps', 'diary', 'notify', 'night', 'score', 'daily', 'share-dynamic', 'gamefeed', 'attack',
  'search', 'covers', 'whois', 'dm-await', 'fav', 'dm', 'comment', 'reply-draft', 'comment-del',
  'dynamic', 'dynamic-image', 'dynamic-edit', 'danmaku', 'await',
]);

/**
 * P59-R13：真正拿 B站 账号身份发/删/改/赞/关注/私信的写命令（强制写）。
 * 本地草稿/额度/日记/缓存/通知不算 B站 写；gamefeed 是候选池（只读）。
 * 未列出的命令由 `isBiliWriteCommand` 保守判定（写组=写）。
 */
export const BILI_CLI_WRITE_COMMANDS = Object.freeze([
  'comment', 'comment-del', 'dynamic', 'dynamic-image', 'dynamic-edit',
  'dm', 'share-dynamic', 'daily', 'fav',
]);

/** 同一命令有只读用法：只有这些子命令才算写（`danmaku send` / `fish-guard like` / `attack approve`）。 */
export const BILI_CLI_WRITE_SUBCOMMANDS = Object.freeze({
  danmaku: 'send',
  'fish-guard': 'like',
  attack: 'approve',
});

/** 取第一个非 flag 参数（子命令）；`--json` 这类前置参数不影响判定。 */
function firstPositional(args) {
  if (!Array.isArray(args)) return '';
  for (const item of args) {
    const value = String(item ?? '').trim();
    if (!value || value.startsWith('--')) continue;
    return value;
  }
  return '';
}

/**
 * 这条 bili_cli 命令是不是「B站 写」。
 * - 强制写命令（`BILI_CLI_WRITE_COMMANDS`）→ true；
 * - 子命令型：`danmaku send` / `fish-guard like` / `attack approve` → true，其余子命令 false；
 * - 其它已知命令按读/本地处理 → false；
 * - **未知命令 → true**（保守：未列入白名单的一律按写，宁可多要一次令牌）。
 *
 * @param {string} command
 * @param {string[]} [args]
 * @returns {boolean}
 */
export function isBiliWriteCommand(command, args = []) {
  const cmd = String(command ?? '').trim();
  if (!cmd) return false;
  if (BILI_CLI_WRITE_COMMANDS.includes(cmd)) return true;
  if (Object.prototype.hasOwnProperty.call(BILI_CLI_WRITE_SUBCOMMANDS, cmd)) {
    return firstPositional(args) === BILI_CLI_WRITE_SUBCOMMANDS[cmd];
  }
  if (BILI_CLI_COMMANDS.includes(cmd)) return false;
  return true;
}

export const BILI_CLI_CHARACTER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/**
 * P59-R13-fix2：给 bili.mjs 子进程的 env 注入「B站 账号主人」。
 * - 没给 characterId → 原样返回调用方 env（回退 current.json，单角色逐字不变）；
 * - 给了非法 id → 返回 null（调用方回 BILI_CLI_CHARACTER，不 spawn）；
 * - 给了合法 id → 复制一份 env 再写 `GENZAI_CHARACTER_ID`（不覆盖其它变量）。
 */
export function biliCliEnv(characterId = '', baseEnv = process.env) {
  const wanted = String(characterId ?? '').trim();
  if (!wanted) return baseEnv || {};
  if (!BILI_CLI_CHARACTER_ID_RE.test(wanted)) return null;
  return { ...(baseEnv || {}), GENZAI_CHARACTER_ID: wanted };
}

export function normalizeBiliCliArgs(args) {
  if (!Array.isArray(args)) return { ok: false, code: 'BILI_CLI_ARGS', error: 'args 必须是数组' };
  if (args.length > 30) return { ok: false, code: 'BILI_CLI_ARGS', error: 'args 最多 30 个' };
  const out = [];
  for (const raw of args) {
    if (typeof raw !== 'string') return { ok: false, code: 'BILI_CLI_ARGS', error: 'args 每一项必须是字符串' };
    if (raw.length > 500) return { ok: false, code: 'BILI_CLI_ARGS', error: '单个参数最多 500 字' };
    if (/[\0\r\n]/.test(raw)) return { ok: false, code: 'BILI_CLI_ARGS', error: '参数不能包含控制字符' };
    out.push(raw);
  }
  return { ok: true, args: out };
}

/**
 * P42-R3：看图时允许的缓存根（主根 + 写盘回退根）。
 * 动态 import 插件侧的唯一实现（`tools/lib/shots-cache.mjs`），src 里不再抄一份 shots 路径规则。
 * 失败返回 []（调用方按「没有允许的根」处理，即不附图）。
 */
export async function resolveBiliShotsRoots() {
  try {
    const mod = await import('../plugins/dsh-genzai-sim-agi/tools/lib/shots-cache.mjs')
    return [mod.shotsRoot(), mod.fallbackShotsRoot()].filter(Boolean)
  } catch {
    return []
  }
}

/**
 * 跑一次 bili.mjs。不接受 shell，不继承 stdin，输出有上限。
 * @param {string} command
 * @param {string[]} args
 * @param {{timeoutMs?:number, maxOutput?:number, characterId?:string}} [opts]
 *   `characterId`（P59-R13-fix2）：B站 账号主人 id；注入子进程 `GENZAI_CHARACTER_ID`，不传回退 current.json。
 */
export function runBiliCli(command, args = [], opts = {}) {
  const cmd = String(command ?? '').trim();
  if (!BILI_CLI_COMMANDS.includes(cmd)) {
    return Promise.resolve({ ok: false, code: 'BILI_CLI_COMMAND', error: `未知 B站 命令：${cmd || '(empty)'}` });
  }
  const normalized = normalizeBiliCliArgs(args);
  if (!normalized.ok) return Promise.resolve(normalized);
  const childEnv = biliCliEnv(opts.characterId, process.env);
  if (!childEnv) {
    return Promise.resolve({
      ok: false, code: 'BILI_CLI_CHARACTER',
      error: `characterId 不合法：${String(opts.characterId ?? '').slice(0, 80)}`,
      hint: '只接受 [a-z0-9][a-z0-9_-]{0,39}；不传就回退当前角色',
    });
  }
  const timeoutMs = Math.max(1000, Math.min(300000, Number(opts.timeoutMs) || 120000));
  const maxOutput = Math.max(1000, Math.min(80000, Number(opts.maxOutput) || 40000));
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let truncated = false;
    let settled = false;
    const child = spawn(process.execPath, [BILI_CLI_SCRIPT, cmd, ...normalized.args], {
      cwd: PROJECT_ROOT,
      windowsHide: true,
      shell: false,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      if (settled) return;
      try { child.kill('SIGKILL'); } catch {}
      settled = true;
      resolve({ ok: false, code: 'BILI_CLI_TIMEOUT', error: `bili_cli 超过 ${Math.round(timeoutMs / 1000)} 秒`, command: cmd, exitCode: null, stdout, stderr, truncated });
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      if (stdout.length < maxOutput) stdout += chunk.toString('utf8');
      else truncated = true;
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < maxOutput) stderr += chunk.toString('utf8');
      else truncated = true;
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, code: 'BILI_CLI_SPAWN', error: String(error?.message ?? error), command: cmd, exitCode: null, stdout, stderr, truncated });
    });
    child.on('close', (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const cap = (text) => (text.length > maxOutput ? `${text.slice(0, maxOutput)}\n…(截断)` : text);
      resolve({
        ok: exitCode === 0,
        command: cmd,
        exitCode,
        stdout: cap(stdout),
        stderr: cap(stderr),
        truncated: truncated || stdout.length > maxOutput || stderr.length > maxOutput,
      });
    });
  });
}
