/**
 * @file src/skill-runner.js
 * @role 程序技巧的受限执行器：独立子进程 + 无网络/文件/进程能力 + 超时/输出上限
 * @exports runSkillCode, SKILL_RUN_LIMITS
 * @note 这不是正式安全沙箱；只允许主人审核后的纯函数技巧，默认关闭。
 */
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { errorText } from './error-text.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHILD = path.join(HERE, 'skill-runner-child.mjs');

export const SKILL_RUN_LIMITS = Object.freeze({
  timeoutMs: 2000,
  codeBytes: 16 * 1024,
  inputBytes: 16 * 1024,
  outputBytes: 16 * 1024,
  memoryMb: 64,
});

function fail(code, error) {
  return { ok: false, code, error };
}

/**
 * 同步版只给主循环自动注入用（提示词构建是同步的）。
 * 只应在程序已启用、全局开关已开时调用；缓存由调用方负责。
 */
export function runSkillCodeSync({ code, input = {}, timeoutMs = 2000 } = {}) {
  const source = String(code ?? '');
  if (!source.trim()) return fail('SKILL_EMPTY', '程序为空');
  if (Buffer.byteLength(source, 'utf8') > SKILL_RUN_LIMITS.codeBytes) return fail('SKILL_CODE_TOO_LARGE', '程序超过 16KB');
  let payload;
  try { payload = JSON.stringify({ code: source, input: input && typeof input === 'object' ? input : {} }); } catch {
    return fail('SKILL_INPUT_JSON', '输入不能序列化成 JSON');
  }
  const result = spawnSync(process.execPath, [
    '--permission',
    `--allow-fs-read=${CHILD}`,
    `--max-old-space-size=${SKILL_RUN_LIMITS.memoryMb}`,
    '--no-warnings',
    CHILD,
  ], {
    cwd: os.tmpdir(),
    env: { SystemRoot: process.env.SystemRoot || '', TEMP: os.tmpdir(), TMP: os.tmpdir() },
    input: payload,
    encoding: 'utf8',
    timeout: Math.max(300, Number(timeoutMs) || 2000),
    maxBuffer: 64 * 1024,
    windowsHide: true,
  });
  if (result.error?.code === 'ETIMEDOUT') return fail('SKILL_RUN_TIMEOUT', `超过 ${timeoutMs}ms`);
  if (result.error) return fail('SKILL_SPAWN', errorText(result.error, '程序启动失败', 300));
  let parsed;
  try { parsed = JSON.parse(result.stdout || '{}'); } catch {
    return fail('SKILL_BAD_OUTPUT', `程序输出不是 JSON${result.stderr ? `：${String(result.stderr).slice(0, 160)}` : ''}`);
  }
  if (parsed?.ok !== true) return fail(parsed?.code || 'SKILL_RUN_ERROR', errorText(parsed?.error, `程序退出码 ${result.status}`, 300));
  return { ok: true, output: parsed.output ?? 'null', logs: String(parsed.logs || '').slice(0, 8192) };
}

export async function runSkillCode({ code, input = {}, timeoutMs = SKILL_RUN_LIMITS.timeoutMs } = {}) {
  const source = String(code ?? '');
  if (!source.trim()) return fail('SKILL_EMPTY', '程序为空');
  if (Buffer.byteLength(source, 'utf8') > SKILL_RUN_LIMITS.codeBytes) return fail('SKILL_CODE_TOO_LARGE', '程序超过 16KB');
  let payload;
  try { payload = JSON.stringify({ code: source, input: input && typeof input === 'object' ? input : {} }); } catch {
    return fail('SKILL_INPUT_JSON', '输入不能序列化成 JSON');
  }
  if (Buffer.byteLength(payload, 'utf8') > SKILL_RUN_LIMITS.inputBytes + SKILL_RUN_LIMITS.codeBytes) {
    return fail('SKILL_INPUT_TOO_LARGE', '输入过大');
  }

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(process.execPath, [
        '--permission',
        `--allow-fs-read=${CHILD}`,
        `--max-old-space-size=${SKILL_RUN_LIMITS.memoryMb}`,
        '--no-warnings',
        CHILD,
      ], {
        cwd: os.tmpdir(),
        env: {
          SystemRoot: process.env.SystemRoot || '',
          TEMP: os.tmpdir(),
          TMP: os.tmpdir(),
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      resolve(fail('SKILL_SPAWN', errorText(error, '程序启动失败', 300)));
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill('SIGKILL'); } catch {}
      resolve(result);
    };
    const timer = setTimeout(() => done(fail('SKILL_RUN_TIMEOUT', `超过 ${timeoutMs}ms`)), Math.max(500, Number(timeoutMs) || SKILL_RUN_LIMITS.timeoutMs));
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (Buffer.byteLength(stdout, 'utf8') > SKILL_RUN_LIMITS.outputBytes + 4096) done(fail('SKILL_OUTPUT_TOO_LARGE', '输出超过 16KB'));
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (stderr.length > 4096) stderr = stderr.slice(-4096);
    });
    child.on('error', (error) => done(fail('SKILL_SPAWN', errorText(error, '程序启动失败', 300))));
    child.on('close', (code) => {
      if (settled) return;
      let parsed;
      try { parsed = JSON.parse(stdout || '{}'); } catch {
        done(fail('SKILL_BAD_OUTPUT', `程序输出不是 JSON${stderr ? `：${stderr.slice(0, 160)}` : ''}`));
        return;
      }
      if (parsed?.ok !== true) {
        done(fail(parsed?.code || 'SKILL_RUN_ERROR', errorText(parsed?.error, `程序退出码 ${code}`, 300)));
        return;
      }
      done({ ok: true, output: parsed.output ?? 'null', logs: String(parsed.logs || '').slice(0, 8192) });
    });
    try { child.stdin.end(payload); } catch (error) {
      done(fail('SKILL_STDIN', errorText(error, '输入发送失败', 300)));
    }
  });
}
