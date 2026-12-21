#!/usr/bin/env node
/**
 * test-ollama-launch.mjs —— P76-S3：旧 Ollama 自动启动/保活已退役（原 P53-R11 契约退役）。
 * 保留文件名以维持门禁登记；改为验证：旧配置 launchMode 仍可只读解析；旧服务即使配置 autoStartService
 * 且调用 startService/ensureService/complete 也绝不 spawn、不结束/启动任何进程；真实启动由主人维护窗口处理。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocalTextService } from '../lib/local-text-service.js';
import { normalizeLocalTextConfig, DEFAULT_LOCAL_TEXT } from '../lib/local-text.js';

let checks = 0;
function ok(cond, msg) { checks += 1; assert.ok(cond, msg); }
function eq(a, b, msg) { checks += 1; assert.deepEqual(a, b, msg); }
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-ollama-launch-'));
if (!tmpRoot.startsWith(os.tmpdir()) || !path.basename(tmpRoot).startsWith('genzai-ollama-launch-')) throw new Error('临时目录越界');

try {
  // 1) 旧配置字段只读解析保持兼容（不删除旧配置键）
  eq(DEFAULT_LOCAL_TEXT.launchMode, 'serve', '旧默认 launchMode 只读兼容');
  eq(normalizeLocalTextConfig({}).launchMode, 'serve', '缺省 launchMode 仍归一 serve');
  eq(normalizeLocalTextConfig({ launchMode: 'tray' }).launchMode, 'tray', '旧 tray 值只读保留');
  eq(normalizeLocalTextConfig({ launchMode: 'auto' }).launchMode, 'auto', '旧 auto 值只读保留');
  eq(normalizeLocalTextConfig({ launchMode: 'weird' }).launchMode, 'serve', '非法 launchMode 回 serve（只读归一）');
  eq(normalizeLocalTextConfig({ autoStartService: true }).autoStartService, true, '旧 autoStartService 值仍可读（但不再执行）');
  // 2) 旧服务：即使配置 autoStartService:true / ollamaExe，也绝不 spawn / 不探测 Ollama 去拉起
  let spawnCalls = 0; let fetchCalls = 0;
  const service = createLocalTextService({
    stateDir: path.join(tmpRoot, 'state'),
    readUnified: () => ({ config: { localText: { ollamaExe: 'C:/fake/ollama.exe', launchMode: 'tray', autoStartService: true, modelsDir: path.join(tmpRoot, 'models'), baseUrl: 'http://127.0.0.1:11434' } } }),
    readQqConfig: () => ({ config: {} }),
    fetchImpl: async () => { fetchCalls += 1; throw new Error('no network expected'); },
    spawnImpl: () => { spawnCalls += 1; return { unref() {} }; },
    pluginLog: () => {},
  });
  for (const method of ['startService', 'ensureService']) {
    await assert.rejects(() => service[method](), (e) => e.code === 'LOCAL_TEXT_LEGACY_RETIRED' && Boolean(e.hint));
  }
  eq(spawnCalls, 0, '旧启动入口零 spawn');
  eq(fetchCalls, 0, '旧启动入口不发探活/不等待启动');
  await assert.rejects(() => service.complete({ source: 'task', text: 'x' }), (e) => e.code === 'LOCAL_TEXT_MIGRATED');
  eq(spawnCalls, 0, '旧 complete 零 spawn');
  eq(fetchCalls, 0, '旧 complete 无 delegate 时零网络');
  // 3) 旧状态只读探活：不 spawn、不调用 chat
  const calls = [];
  const ro = createLocalTextService({
    stateDir: path.join(tmpRoot, 'state2'),
    readUnified: () => ({ config: { localText: { baseUrl: 'http://127.0.0.1:11434', autoStartService: true } } }),
    readQqConfig: () => ({ config: {} }),
    fetchImpl: async (url) => {
      calls.push(String(url));
      if (String(url).endsWith('/api/version')) throw new Error('down');
      return { ok: true, json: async () => ({ models: [] }) };
    },
    spawnImpl: () => { spawnCalls += 1; return { unref() {} }; },
    pluginLog: () => {},
  });
  const status = await ro.status({ force: true });
  eq(status.running, false, '探活不可达 → running=false');
  eq(status.readonly, true, '只读状态');
  ok(String(status.error + status.hint).includes('不再') || String(status.error + status.hint).includes('不会'), '状态明确不再自动启动');
  eq(spawnCalls, 0, '只读探活零 spawn');
  eq(calls.length, 1, '只读探活只问一次 /api/version');
  ok(status.hint.includes('DSH'), '只读提示指向 DSH 统一配置');
  // 4) 已确认的 Qwen4 手动启动 .bat 不会被此服务执行
  ok(!fs.readFileSync(new URL('../lib/local-text-service.js', import.meta.url), 'utf8').includes('child_process'), '旧 local-text-service 不再依赖 child_process');
  ok(!fs.readFileSync(new URL('../lib/local-text-service.js', import.meta.url), 'utf8').includes('spawn('), '旧 local-text-service 不再 spawn');
  ok(normalizeLocalTextConfig({ autoStartService: false }).autoStartService === false, '旧 autoStartService=false 仍被只读归一');
  ok(typeof service.status === 'function' && typeof service.complete === 'function', '旧 status/complete 方法保留兼容');
  ok(service._legacy === true, '旧服务标识为兼容壳');
  ok(status.baseUrl.endsWith(':11434'), '只读状态保留旧 baseUrl 供留档');
  ok(calls[0].includes('/api/version'), '只读状态先探活 /api/version');
  ok(service.queue().pending === 0 && service.queue().readonly === true, '旧队列只读空');
  console.log(`✅ test-ollama-launch 通过（${checks} 项断言：旧自动启动退役）`);
} finally {
  console.log(`将删除临时目录：${tmpRoot}`);
  assert.ok(tmpRoot.startsWith(path.join(os.tmpdir(), 'genzai-ollama-launch-')));
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
