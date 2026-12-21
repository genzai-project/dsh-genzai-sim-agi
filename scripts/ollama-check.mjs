#!/usr/bin/env node
/**
 * ollama-check.mjs —— 只读检查本机 Ollama（P37-R1）。
 *
 * 用法：
 *   node scripts/ollama-check.mjs [--json] [--base-url http://127.0.0.1:11434] [--exe <path>]
 *
 * 只读：不拉模型、不启停服务、不写文件。
 * 退出码：服务可用 0；服务不可用/接口失败 1（--json 仍会输出完整结果）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const has = (flag) => args.includes(flag);
const valueOf = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? String(args[i + 1] ?? '') : '';
};
const json = has('--json');
const baseUrl = (valueOf('--base-url') || process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');

function candidateExe() {
  const explicit = valueOf('--exe') || process.env.OLLAMA_EXE || '';
  if (explicit) return explicit;
  const known = [
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Ollama', 'ollama.exe'),
    path.join(process.env.ProgramFiles || '', 'Ollama', 'ollama.exe'),
  ].filter(Boolean);
  for (const item of known) {
    try { if (fs.existsSync(item)) return item; } catch {}
  }
  return '';
}

/** 当前 DSH 进程可能早于用户环境变量启动；Windows 下再读一次 HKCU\Environment（只读）。 */
function userEnv(name) {
  if (process.platform !== 'win32') return '';
  try {
    const out = execFileSync('reg', ['query', 'HKCU\\Environment', '/v', name], { encoding: 'utf8', windowsHide: true });
    const match = out.match(new RegExp(`${name}\\s+REG_[A-Z_]+\\s+(.+)`));
    return match ? match[1].trim() : '';
  } catch {
    return '';
  }
}

function modelsDir() {
  return process.env.OLLAMA_MODELS || userEnv('OLLAMA_MODELS') || path.join(os.homedir(), '.ollama', 'models');
}

async function getJson(pathname, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${baseUrl}${pathname}`, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const out = {
    ok: false,
    checkedAt: new Date().toISOString(),
    baseUrl,
    exe: candidateExe(),
    modelsDir: modelsDir(),
    version: '',
    models: [],
    loaded: [],
    error: '',
    hint: '',
  };
  try {
    const version = await getJson('/api/version', 2500);
    out.version = String(version?.version ?? '');
    const tags = await getJson('/api/tags', 5000);
    out.models = (Array.isArray(tags?.models) ? tags.models : []).map((m) => ({
      name: String(m?.name ?? m?.model ?? ''),
      size: Number(m?.size) || 0,
      modifiedAt: String(m?.modified_at ?? ''),
      digest: String(m?.digest ?? '').slice(0, 12),
    })).filter((m) => m.name);
    try {
      const ps = await getJson('/api/ps', 5000);
      out.loaded = (Array.isArray(ps?.models) ? ps.models : []).map((m) => ({
        name: String(m?.name ?? m?.model ?? ''),
        size: Number(m?.size) || 0,
        sizeVram: Number(m?.size_vram) || 0,
        expiresAt: String(m?.expires_at ?? ''),
      })).filter((m) => m.name);
    } catch {
      // /api/ps 在极老版本可能没有；不影响“服务可用”结论。
    }
    out.ok = true;
  } catch (error) {
    out.error = String(error?.name === 'AbortError' ? '请求超时' : (error?.message ?? error));
    out.hint = out.exe
      ? 'Ollama 没在跑：打开 Ollama，或在文字页点「启动服务」'
      : '找不到 ollama.exe：确认已安装 Ollama，或用 --exe 指定路径';
  }

  if (json) {
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  } else {
    console.log(`Ollama  ${out.ok ? '可用' : '不可用'}  ${out.baseUrl}`);
    if (out.version) console.log(`  版本    ${out.version}`);
    console.log(`  exe     ${out.exe || '(未找到)'}`);
    console.log(`  模型目录 ${out.modelsDir}`);
    if (out.models.length) {
      console.log(`  模型    ${out.models.length} 个`);
      for (const m of out.models) console.log(`    - ${m.name}  ${(m.size / 1024 ** 3).toFixed(2)}GB`);
    } else {
      console.log('  模型    (没有)');
    }
    if (out.loaded.length) {
      for (const m of out.loaded) console.log(`  已加载  ${m.name}  显存 ${(m.sizeVram / 1024 ** 3).toFixed(2)}GB`);
    }
    if (!out.ok) {
      console.log(`  错误    ${out.error}`);
      console.log(`  提示    ${out.hint}`);
    }
  }
  process.exit(out.ok ? 0 : 1);
}

main();
