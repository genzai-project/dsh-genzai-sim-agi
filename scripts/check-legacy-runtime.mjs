#!/usr/bin/env node
/**
 * 只读检查“同机是否同时存在旧版 surfcore / 当前版本的运行端”。
 * 用法：
 *   node scripts/check-legacy-runtime.mjs                     # 端口/进程检查（默认行为不变）
 *   node scripts/check-legacy-runtime.mjs --scan-src [--json] [--strict]
 *                                                            # 源码里的退役模式/黑话键活跃引用
 * 退出码默认 0（只报告，不阻断）；--strict 有未白名单命中时退出 1。
 */
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkLegacyRuntime, formatLegacyRuntime } from './lib/legacy-runtime-check.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function probePort(port, host = '127.0.0.1', timeoutMs = 600) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch {}
      resolve(value);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

/**
 * 源码扫描：`chat` / `reserved` / `closed-agent` / `slangQuery` / `slangSubmit` 的活跃引用。
 *
 * 「活跃」= 去掉注释后的代码。白名单只放两类**设计上就该存在**的地方：
 *   ① 桥接的一次性迁移输入（`LEGACY_MODE_VALUES`）；
 *   ② 桥接 / 宿主控制台的「只读模式接口」对旧值的明确拒绝（lifecycle 路由）。
 * 注释（历史说明）不算；`lib/client.js` 是生成物，不扫。
 */
const SCAN_FILES = ['src', path.join('plugins', 'dsh-genzai-sim-agi', 'lib')];
const SKIP_FILES = new Set([
  path.join('plugins', 'dsh-genzai-sim-agi', 'lib', 'client.js'),
  path.join('src', 'prompt-legacy-v28.js'),
]);
const TOKENS = [
  { name: "'chat'", re: /['"]chat['"]/ },
  { name: "'reserved'", re: /['"]reserved['"]/ },
  { name: "'closed-agent'", re: /['"]closed-agent['"]/ },
  { name: 'slangQuery', re: /\bslangQuery\b/ },
  { name: 'slangSubmit', re: /\bslangSubmit\b/ },
];

function walk(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      walk(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

/** 去注释：块注释整体删；行注释只删真正以 `//` 开头到行尾（避免把 URL 里的 // 当注释起点）。 */
function stripComments(text) {
  return String(text)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split(/\r?\n/)
    .map((line) => line.replace(/(^|[^:\\])\/\/.*$/, '$1'))
    .join('\n');
}

function whitelisted(rel, line) {
  if (rel === path.join('src', 'bridge.js') && line.includes('LEGACY_MODE_VALUES')) return '迁移输入白名单';
  if (rel === path.join('src', 'bridge', 'routes', 'lifecycle.js')) return '控制台只读接口（旧值 409）';
  if (rel === path.join('src', 'bili-share-scheduler.js')) return 'B站分享卡片 mode，不是 QQ 运行模式';
  if (rel === path.join('plugins', 'dsh-genzai-sim-agi', 'lib', 'pet-chat.js')) return '桌宠聊天目录名（不是运行模式）';
  if (rel === path.join('plugins', 'dsh-genzai-sim-agi', 'lib', 'pet.js')) return '桌宠聊天目录名（不是运行模式）';
  // P67-S4：桌面应用分类的类目名 'chat'（WeChat/QQ/TIM… 与 game/video 并列），不是 QQ 运行模式。
  if (rel === path.join('plugins', 'dsh-genzai-sim-agi', 'lib', 'pet-brain.js')
    && (line.includes('wechat|qq|tim') || line.includes("['game', 'video', 'chat']"))) return '桌面应用分类类目（不是运行模式）';
  if (rel === path.join('plugins', 'dsh-genzai-sim-agi', 'lib', 'pet-lines.js') && line.includes('AUTONOMY_LINE_KEYS')) return '桌面应用分类台词键（不是运行模式）';
  if (rel === path.join('plugins', 'dsh-genzai-sim-agi', 'lib', 'routes', 'system.js') && line.includes('const retired = [')) return '宿主 /mode 只读接口（旧值 409）';
  // P80：游戏状态 section 名 'chat'（聊天记录），不是 QQ 运行模式。
  if ((rel === path.join('src', 'mcp-game-server.js')
    || rel.startsWith(path.join('plugins', 'dsh-genzai-sim-agi', 'lib', 'game-adapters'))
    || rel === path.join('plugins', 'dsh-genzai-sim-agi', 'lib', 'game-api.js'))
    && line.includes("'chat'")) return '游戏状态 section（不是运行模式）';
  return '';
}

export function scanLegacySource({ root = ROOT } = {}) {
  const files = SCAN_FILES.flatMap((dir) => walk(path.join(root, dir)))
    .filter((file) => !SKIP_FILES.has(path.relative(root, file)));
  const hits = [];
  const allowed = [];
  for (const file of files) {
    const rel = path.relative(root, file);
    const lines = stripComments(fs.readFileSync(file, 'utf8')).split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const token of TOKENS) {
        if (!token.re.test(line)) continue;
        const why = whitelisted(rel, line);
        const entry = { file: rel.replace(/\\/g, '/'), line: i + 1, token: token.name, text: line.trim().slice(0, 160) };
        if (why) allowed.push({ ...entry, why });
        else hits.push(entry);
      }
    }
  }
  return { ok: hits.length === 0, scanned: files.length, hits, allowed };
}

const scanSrc = process.argv.includes('--scan-src');
const asJson = process.argv.includes('--json');
const strict = process.argv.includes('--strict');

if (scanSrc) {
  const scan = scanLegacySource();
  if (asJson) {
    console.log(JSON.stringify({ ok: scan.ok, scanned: scan.scanned, hits: scan.hits, allowed: scan.allowed }, null, 2));
  } else {
    console.log(`源码扫描：${scan.scanned} 个运行时 js；退役引用 ${scan.hits.length} 处（白名单 ${scan.allowed.length} 处）。`);
    if (scan.hits.length) {
      console.log('\n❌ 未白名单的退役引用：');
      for (const hit of scan.hits) console.log(`   - ${hit.file}:${hit.line} [${hit.token}] ${hit.text}`);
    } else {
      console.log('\n✅ 运行时源码里没有 chat/reserved/closed-agent/slangQuery/slangSubmit 的活跃引用。');
    }
  }
  if (strict && !scan.ok) process.exit(1);
  process.exit(0);
}

const [bridgePortBusy, snowLumaBusy] = await Promise.all([probePort(3100), probePort(3000)]);
const report = checkLegacyRuntime({ bridgePortBusy, snowLumaBusy });
if (asJson) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(formatLegacyRuntime(report));
}
