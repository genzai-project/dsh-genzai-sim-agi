/**
 * 程序技巧的受限子进程入口：stdin 收 {code,input}，stdout 回 {ok,output,logs,error}。
 * 这不是正式安全沙箱；父进程只允许纯函数技巧，默认关闭并由主人审核。
 */
import vm from 'node:vm';

const FORBIDDEN = /\b(require\s*\(|import\s*\(|process\b|fetch\s*\(|WebSocket\b|child_process\b|node:fs\b|node:net\b|node:http\b|eval\s*\(|Function\s*\(|globalThis\b)/;
const MAX_CODE = 16 * 1024;
const MAX_OUTPUT = 16 * 1024;
const MAX_LOGS = 8 * 1024;

function readError(value, fallback = '程序运行失败') {
  if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 300);
  if (value instanceof Error) return String(value.message || fallback).slice(0, 300);
  if (value && typeof value === 'object') {
    try {
      const text = JSON.stringify(value);
      if (text && text !== '{}') return text.slice(0, 300);
    } catch {}
    const message = value.message ?? value.msg ?? value.error;
    if (typeof message === 'string' && message.trim()) return message.trim().slice(0, 300);
  }
  return String(fallback).slice(0, 300);
}

function fail(code, error) {
  process.stdout.write(JSON.stringify({ ok: false, code, error: readError(error, '程序运行失败') }));
  process.exit(0);
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { raw += chunk; if (raw.length > MAX_CODE + 16 * 1024) fail('SKILL_INPUT_TOO_LARGE', '输入过大'); });
process.stdin.on('end', async () => {
  let payload;
  try { payload = JSON.parse(raw || '{}'); } catch { fail('SKILL_BAD_INPUT', '输入不是合法 JSON'); return; }
  const code = String(payload.code ?? '');
  const input = payload.input && typeof payload.input === 'object' ? payload.input : {};
  if (!code.trim()) { fail('SKILL_EMPTY', '代码为空'); return; }
  if (Buffer.byteLength(code, 'utf8') > MAX_CODE) { fail('SKILL_CODE_TOO_LARGE', '代码超过 16KB'); return; }
  if (FORBIDDEN.test(code)) { fail('SKILL_CODE_FORBIDDEN', '代码包含被禁止的能力（require/import/process/fetch/文件/网络等）'); return; }
  const logs = [];
  const safeConsole = {
    log: (...args) => { if (logs.join('').length < MAX_LOGS) logs.push(args.map((x) => String(x)).join(' ').slice(0, 500)); },
    warn: (...args) => safeConsole.log(...args),
    error: (...args) => safeConsole.log(...args),
  };
  const sandbox = { module: { exports: {} }, exports: {}, input, console: safeConsole };
  sandbox.globalThis = undefined;
  try {
    vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
    new vm.Script(code, { filename: 'skill-main.js' }).runInContext(sandbox, { timeout: 1000 });
    const fn = sandbox.module.exports;
    if (typeof fn !== 'function') { fail('SKILL_NOT_FUNCTION', '程序必须 module.exports = function(input) { ... }'); return; }
    const result = await Promise.race([
      fn(input),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 1000)),
    ]);
    let text;
    try { text = JSON.stringify(result === undefined ? null : result); } catch { fail('SKILL_OUTPUT_JSON', '返回值不能序列化成 JSON'); return; }
    if (Buffer.byteLength(text, 'utf8') > MAX_OUTPUT) { fail('SKILL_OUTPUT_TOO_LARGE', '输出超过 16KB'); return; }
    process.stdout.write(JSON.stringify({ ok: true, output: text, logs: logs.join('\n').slice(0, MAX_LOGS) }));
  } catch (error) {
    fail('SKILL_RUN_ERROR', readError(error, '程序运行失败'));
  }
});
