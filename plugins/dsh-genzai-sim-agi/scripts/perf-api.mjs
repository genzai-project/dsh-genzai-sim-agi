#!/usr/bin/env node
/**
 * perf-api.mjs —— 开关页/诊断页接口计时（只读，不改配置、不启停进程）。
 *
 * 为什么要有：页面"慢"经常被算到插件头上，但宿主忙的时候连静态 `/` 都要几秒。
 * 这份脚本把「宿主基线」和「插件接口」分开测：同一个本机 DSH、同一个 Cookie，
 * 先测一次 `/`，再逐个测插件 GET，输出 min / 中位 / max。
 *
 * 用法：
 *   node plugins/dsh-genzai-sim-agi/scripts/perf-api.mjs
 *   node plugins/dsh-genzai-sim-agi/scripts/perf-api.mjs --label before --runs 5
 *   node plugins/dsh-genzai-sim-agi/scripts/perf-api.mjs --base http://127.0.0.1:5762
 *
 * 输出：
 *   控制台表格 + <工作区>/_work/P36/perf-<label>.md
 *
 * 边界：
 *   · 只发 GET；不碰 /bridge /config 这类写接口；
 *   · 只允许回环地址，避免把会话 Cookie 发到别的机器；
 *   · 404（比如还没实现的 /processes）记成 n/a，不算失败退出。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverDshSessionCookie } from '../../../src/dsh-client.js';
import { discoverDshBaseUrl, isLoopbackBaseUrl } from '../../../src/dsh-port.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const API_PREFIX = '/dsh-genzai-sim-agi/api';
const LABEL_RE = /^[A-Za-z0-9._-]+$/;

const argv = process.argv.slice(2);
const valueOf = (name, fallback = '') => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const label = valueOf('--label', 'run').trim();
if (!LABEL_RE.test(label)) throw new Error('--label 只能包含字母、数字、点、下划线、横线');
const runs = Math.max(1, Math.min(20, Number(valueOf('--runs', '5')) || 5));
const outDir = path.resolve(valueOf('--out', path.join(HERE, '..', '..', '..', '..', '_work', 'P36')));
const explicitBase = valueOf('--base', process.env.DSH_URL || '').trim();
const baseUrl = String(explicitBase || await discoverDshBaseUrl() || 'http://127.0.0.1:3080').replace(/\/+$/, '');
if (!isLoopbackBaseUrl(baseUrl)) throw new Error(`只接受本机回环地址：${baseUrl}`);

const cookie = discoverDshSessionCookie(baseUrl);
if (!cookie) throw new Error(`读不到 DSH 会话 cookie：${baseUrl}（先确认 DSH Web 在跑）`);

const ENDPOINTS = [
  { id: 'host', name: '宿主基线 /', url: `${baseUrl}/`, note: '静态外壳；代表宿主本身的开销' },
  { id: 'logs', name: '日志', url: `${baseUrl}${API_PREFIX}/logs`, note: '最便宜的插件 GET，用来看宿主/路由底噪' },
  { id: 'bootstrap', name: '首屏 /bootstrap', url: `${baseUrl}${API_PREFIX}/bootstrap`, note: 'P36-R4：一次返回 overview+config+budget+processes' },
  { id: 'config', name: '配置', url: `${baseUrl}${API_PREFIX}/config`, note: '配置 + 备份列表 + 版本戳' },
  { id: 'subsystems', name: '四子系统状态', url: `${baseUrl}${API_PREFIX}/subsystems`, note: '总控状态（不含桥接探测）' },
  { id: 'overview', name: '开关页', url: `${baseUrl}${API_PREFIX}/overview`, note: '开关页聚合' },
  { id: 'processes', name: '进程状态', url: `${baseUrl}${API_PREFIX}/processes`, note: 'R3 新增；未实现时记 n/a' },
  { id: 'diagnostics', name: '诊断页', url: `${baseUrl}${API_PREFIX}/diagnostics`, note: '体检 + 端口 + 预设' },
  { id: 'token-budget', name: '用量额度', url: `${baseUrl}${API_PREFIX}/token-budget`, note: '含官方余额（历史上每次打外网）' },
];

async function timedGet(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  const t = process.hrtime.bigint();
  try {
    const res = await fetch(url, { headers: { cookie, accept: 'application/json,text/html' }, signal: controller.signal });
    const text = await res.text();
    const ms = Number(process.hrtime.bigint() - t) / 1e6;
    return { ok: true, status: res.status, bytes: Buffer.byteLength(text), ms };
  } catch (error) {
    const ms = Number(process.hrtime.bigint() - t) / 1e6;
    return { ok: false, status: 0, bytes: 0, ms, error: String(error?.message ?? error) };
  } finally {
    clearTimeout(timer);
  }
}

function stats(values) {
  const list = values.filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (!list.length) return null;
  const pick = (p) => list[Math.min(list.length - 1, Math.max(0, Math.round((list.length - 1) * p)))];
  // p10 是"宿主不卡时"的底噪：DSH 忙起来会整段卡 1–4 秒，只看中位会被宿主拖偏。
  return { min: list[0], p10: pick(0.1), median: pick(0.5), max: list[list.length - 1], stalls: values.filter((n) => n > 1000).length };
}

const fmt = (n) => (n == null ? '—' : n >= 1000 ? `${(n / 1000).toFixed(2)}s` : `${Math.round(n)}ms`);
const results = [];
const startedAt = new Date();

for (const ep of ENDPOINTS) {
  // 先摸路（也是暖连接）；404 的直接记 n/a，不浪费后面的采样。
  const probe = await timedGet(ep.url);
  if (probe.status === 404) {
    results.push({ ...ep, na: true, note: `${ep.note}（接口未实现，404）` });
    console.log(`${ep.id.padEnd(14)} n/a（404）`);
    continue;
  }
  const samples = [probe];
  for (let i = 1; i < runs; i += 1) {
    await sleep(120);
    samples.push(await timedGet(ep.url));
  }
  const okSamples = samples.filter((s) => s.ok && s.status < 500);
  const st = stats(okSamples.map((s) => s.ms));
  const status = samples[samples.length - 1]?.status ?? 0;
  const bytes = samples[samples.length - 1]?.bytes ?? 0;
  results.push({ ...ep, st, status, bytes, samples, errors: samples.filter((s) => !s.ok) });
  console.log(`${ep.id.padEnd(14)} ${String(status).padEnd(4)} ${fmt(st?.p10).padStart(8)} ${fmt(st?.median).padStart(8)} ${fmt(st?.max).padStart(8)}  ${st?.stalls ?? 0}  ${bytes}B`);
}

const lines = [];
lines.push(`# P36 接口计时（${label}）`);
lines.push('');
lines.push(`- 时间：${startedAt.toISOString()}（本机 ${startedAt.toLocaleString('zh-CN', { hour12: false })}）`);
lines.push(`- DSH：${baseUrl}`);
lines.push(`- 采样：每个接口 1 次预热 + ${runs - 1} 次正式（表中含预热）`);
lines.push('- 读法：DSH 宿主忙的时候会整段卡 1–4 秒，**p10 是"不卡时"的底噪，中位会被卡顿拖高，卡顿=超过 1 秒的次数**。');
lines.push('- 说明：宿主基线是静态 `/`；它慢说明 DSH 宿主本身忙，不能全算插件的账。');
lines.push('');
lines.push('| 接口 | 状态 | p10 | 中位 | max | 卡顿 | 字节 | 备注 |');
lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
for (const r of results) {
  if (r.na) {
    lines.push(`| ${r.name} | 404 | — | — | — | — | — | ${r.note} |`);
    continue;
  }
  lines.push(`| ${r.name} | ${r.status} | **${fmt(r.st?.p10)}** | ${fmt(r.st?.median)} | ${fmt(r.st?.max)} | ${r.st?.stalls ?? 0}/${r.samples.length} | ${r.bytes} | ${r.note} |`);
}
const slow = results.filter((r) => !r.na && r.st && r.st.p10 > 1000).map((r) => r.name);
lines.push('');
lines.push(slow.length ? `**连 p10 都超过 1 秒**：${slow.join('、')}` : '**所有接口 p10 都在 1 秒内（不卡时）。**');
lines.push('');
if (results.some((r) => r.errors?.length)) {
  lines.push('## 采样里的失败');
  lines.push('');
  for (const r of results) {
    for (const e of r.errors ?? []) lines.push(`- ${r.name}: ${e.error || `HTTP ${e.status}`}（${fmt(e.ms)}）`);
  }
  lines.push('');
}

fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, `perf-${label}.md`);
fs.writeFileSync(outFile, `${lines.join('\n')}\n`, 'utf8');
console.log(`\nreport: ${outFile}`);
