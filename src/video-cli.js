/**
 * @file src/video-cli.js
 * @role 视频专用 CLI 工具：只允许 video.mjs 的已知命令，不经过 shell。
 * @exports VIDEO_CLI_COMMANDS, VIDEO_CLI_SCRIPT, normalizeVideoCliArgs, resolveVideoShotsRoots, runVideoCli
 * @note 仿 `src/bili-cli.js`：命令白名单/参数边界/超时/输出上限；回图规则复用
 *       `src/bili-cli-images.js` 的 collectWatchImages（同一套缓存根守门）。
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, '..');
export const VIDEO_CLI_SCRIPT = path.join(PROJECT_ROOT, 'plugins', 'dsh-genzai-sim-agi', 'tools', 'video.mjs');

export const VIDEO_CLI_COMMANDS = Object.freeze([
  'help', 'status', 'watch', 'listen', 'ask', 'clips', 'music', 'identify', 'library',
]);

/** 各命令默认超时；上限 420s（listen 的 Qwen 单次就允许 300s）。 */
export const VIDEO_CLI_TIMEOUTS = Object.freeze({
  watch: 240000,
  listen: 360000,
  ask: 180000,
  clips: 240000,
  music: 240000,
  identify: 180000,
  default: 60000,
  max: 420000,
});

export function normalizeVideoCliArgs(args) {
  if (!Array.isArray(args)) return { ok: false, code: 'VIDEO_CLI_ARGS', error: 'args 必须是数组' };
  if (args.length > 30) return { ok: false, code: 'VIDEO_CLI_ARGS', error: 'args 最多 30 个' };
  const out = [];
  for (const raw of args) {
    if (typeof raw !== 'string') return { ok: false, code: 'VIDEO_CLI_ARGS', error: 'args 每一项必须是字符串' };
    if (raw.length > 500) return { ok: false, code: 'VIDEO_CLI_ARGS', error: '单个参数最多 500 字' };
    if (/[\0\r\n]/.test(raw)) return { ok: false, code: 'VIDEO_CLI_ARGS', error: '参数不能包含控制字符' };
    out.push(raw);
  }
  return { ok: true, args: out };
}

/** 视频回图时允许的缓存根：分镜根（新旧两棵树 + 写盘回退根）+ 问答关键帧根。 */
export async function resolveVideoShotsRoots() {
  try {
    const [store, home] = await Promise.all([
      import('../plugins/dsh-genzai-sim-agi/tools/lib/video/store.mjs'),
      import('./data-home.js'),
    ]);
    const paths = store.videoPaths();
    const dataHome = home.dataPaths(home.resolveDataHome()).home;
    const next = path.join(dataHome, 'video', 'shots');
    return [...new Set([
      paths.activeShots, paths.shots, paths.legacyShots, paths.homeShots, paths.fallback, next,
      // P54-R4：`video ask` 的 FRAME 写在 `<数据根>/video/qa/<id>/`，也必须能回图。
      path.join(paths.root, 'qa'),
      path.join(dataHome, 'video', 'qa'),
    ].filter(Boolean))];
  } catch {
    return [];
  }
}

/**
 * 跑一次 video.mjs。不接受 shell，不继承 stdin，输出有上限。
 * @param {string} command
 * @param {string[]} args
 * @param {{timeoutMs?:number, maxOutput?:number}} [opts]
 */
export function runVideoCli(command, args = [], opts = {}) {
  const cmd = String(command ?? '').trim();
  if (!VIDEO_CLI_COMMANDS.includes(cmd)) {
    return Promise.resolve({ ok: false, code: 'VIDEO_CLI_COMMAND', error: `未知视频命令：${cmd || '(empty)'}` });
  }
  const normalized = normalizeVideoCliArgs(args);
  if (!normalized.ok) return Promise.resolve(normalized);
  const defaultTimeout = VIDEO_CLI_TIMEOUTS[cmd] ?? VIDEO_CLI_TIMEOUTS.default;
  const timeoutMs = Math.max(1000, Math.min(VIDEO_CLI_TIMEOUTS.max, Number(opts.timeoutMs) || defaultTimeout));
  const maxOutput = Math.max(1000, Math.min(120000, Number(opts.maxOutput) || 40000));
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let truncated = false;
    let settled = false;
    const child = spawn(process.execPath, [VIDEO_CLI_SCRIPT, cmd, ...normalized.args], {
      cwd: PROJECT_ROOT,
      windowsHide: true,
      shell: false,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      if (settled) return;
      try { child.kill('SIGKILL'); } catch {}
      settled = true;
      resolve({ ok: false, code: 'VIDEO_CLI_TIMEOUT', error: `video_cli 超过 ${Math.round(timeoutMs / 1000)} 秒`, command: cmd, exitCode: null, stdout, stderr, truncated });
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
      resolve({ ok: false, code: 'VIDEO_CLI_SPAWN', error: String(error?.message ?? error), command: cmd, exitCode: null, stdout, stderr, truncated });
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
