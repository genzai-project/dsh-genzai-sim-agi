#!/usr/bin/env node
/**
 * test-local-text-service.mjs —— P76-S3：旧本地文字服务兼容壳契约（旧 Ollama broker/队列/自动拉起已退役）。
 * 假 delegate/假 fetch/临时 stateDir：不连真 Ollama、不启动进程、不碰真实 data/。
 * 钉住：complete 只委托 delegate、旧成功形状 {text,model,ms,usage}、错误透传、旧 usage 只读记录；
 *       状态只读探测、startService/ensureService 明确退役、旧配置只读保留、无 spawn。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocalTextService } from '../lib/local-text-service.js';

let checks = 0;
function ok(cond, msg) { checks += 1; assert.ok(cond, msg); }
function eq(a, b, msg) { checks += 1; assert.deepEqual(a, b, msg); }
const STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-local-text-service-'));
if (!STATE.startsWith(os.tmpdir()) || !path.basename(STATE).startsWith('genzai-local-text-service-')) throw new Error('临时目录越界');
process.on('exit', () => { try { fs.rmSync(STATE, { recursive: true, force: true }); } catch {} });

function makeFetch({ down = false, model = 'qwen2.5:7b-instruct' } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    const u = String(url); calls.push(u);
    if (u.endsWith('/api/version')) { if (down) throw new Error('down'); return { ok: true, json: async () => ({ version: '0.40.12' }) }; }
    if (u.endsWith('/api/tags')) return { ok: true, json: async () => ({ models: [{ name: model, size: 4.7 * 1024 ** 3, details: { parameter_size: '7.6B', quantization_level: 'Q4_K_M' } }] }) };
    if (u.endsWith('/api/ps')) return { ok: true, json: async () => ({ models: [] }) };
    if (u.endsWith('/api/chat')) throw new Error('旧 Ollama chat 不应被调用');
    throw new Error(`unexpected ${u}`);
  };
  return { fetchImpl, calls };
}
function makeService(opts = {}) {
  const spawnCalls = [];
  const service = createLocalTextService({
    stateDir: STATE,
    readUnified: () => ({ config: { localText: { enabled: true, baseUrl: 'http://127.0.0.1:11434', defaultModel: 'qwen2.5:7b-instruct', autoStartService: true, fallbackToCloud: true, tasks: { memoryTitle: 'local' }, ...(opts.unified || {}) } } }),
    readQqConfig: () => ({ config: { socialV2: { localText: { roles: opts.roles || {} } } } }),
    pluginLog: () => {}, fetchImpl: opts.fetchImpl, spawnImpl: (file, args) => { spawnCalls.push({ file, args }); return { unref() {} }; },
    delegate: opts.delegate, now: opts.now,
  });
  return { service, spawnCalls };
}

try {
  // 1) 旧配置只读保留、默认 qwen2.5 只是旧兼容值，不再生效
  const { service, spawnCalls } = makeService({ fetchImpl: makeFetch().fetchImpl });
  eq(service.publicConfig().enabled, true, '旧 localText.enabled 只读保留');
  eq(service.publicConfig().defaultModel, 'qwen2.5:7b-instruct', '旧默认模型只读保留（不参与新路径）');
  eq(service.publicConfig().fallbackToCloud, true, '旧 fallbackToCloud 只读保留（新路径不自动云回退）');
  eq(service._legacy, true, '服务标记为旧兼容壳');
  eq(service.queue().pending, 0, '旧队列快照为空');
  eq(service.queue().running, null, '旧队列 running=null');
  eq(service.queue().readonly, true, '旧队列只读');
  // 2) 没有 delegate：complete 明确报已迁移，不启动 Ollama、不发 chat
  await assert.rejects(() => service.complete({ source: 'task', text: '只回复：本地模型正常', maxTokens: 48 }), (e) => e.code === 'LOCAL_TEXT_MIGRATED' && e.hint.includes('不会启动旧 Ollama'));
  eq(spawnCalls.length, 0, '旧服务从不 spawn');
  // 3) 未知来源 / 空输入
  await assert.rejects(() => service.complete({ source: 'hacker', text: 'x' }), (e) => e.code === 'LOCAL_TEXT_SOURCE');
  await assert.rejects(() => service.complete({ source: 'qq', text: '   ' }), (e) => e.code === 'LOCAL_TEXT_EMPTY_INPUT');
  // 4) 委托成功：旧形状 {text,model,ms,usage}，旧 usage 记录 calls/tokens，不再直接吃 tokenBudget
  const delegateCalls = [];
  let delegateImpl = async (args) => { delegateCalls.push(args); return { text: '本地正常', model: 'kvmem-polystrata-qwen4', usage: { inputTokens: 10, outputTokens: 5 }, taskId: 'cap_fixture0001' }; };
  const legacy = createLocalTextService({
    stateDir: STATE,
    readUnified: () => ({ config: { localText: { enabled: true, defaultModel: 'qwen2.5:7b-instruct' } } }),
    readQqConfig: () => ({ config: {} }), pluginLog: () => {}, fetchImpl: async () => { throw new Error('不应访问网络'); },
    delegate: (args) => delegateImpl(args), now: () => Date.parse('2026-12-19T12:00:00Z'),
  });
  const result = await legacy.complete({ source: 'qq', system: 'sys', text: '旧工具你好', maxTokens: 32, temperature: 0.1, model: 'ignored-old' });
  eq(result.text, '本地正常', '委托成功返回正文');
  eq(result.model, 'kvmem-polystrata-qwen4', '委托成功返回 DSH 模型');
  eq(result.taskId, 'cap_fixture0001', '结果可带受控任务 id');
  ok(typeof result.ms === 'number' && result.ms >= 0, '旧成功形状保留 ms');
  eq(delegateCalls.length, 1, '只调用 delegate 一次');
  eq(delegateCalls[0].source, 'qq', '委托来源透传');
  eq(delegateCalls[0].text, '旧工具你好', '委托文字透传');
  eq(delegateCalls[0].system, 'sys', '委托 system 透传');
  eq(delegateCalls[0].maxTokens, 32, '委托 maxTokens 透传');
  eq(delegateCalls[0].temperature, 0.1, '委托 temperature 透传');
  eq(delegateCalls[0].task, '', '旧 API 无 task 则空');
  const usage1 = legacy.usage();
  eq(usage1.readonly, true, '旧 usage 标只读快照');
  eq(usage1.bySource.qq.calls, 1, '旧 usage 记录一次成功调用');
  eq(usage1.bySource.qq.tokensIn, 10, '旧 usage 记 inputTokens');
  eq(usage1.bySource.qq.tokensOut, 5, '旧 usage 记 outputTokens');
  eq(usage1.total.calls, 1, '旧 usage total calls');
  ok(fs.existsSync(path.join(STATE, 'local-text-usage.json')), '旧 usage 文件仍落旧目录兼容');
  // 5) delegate 异常：code/hint 透传，旧 usage 记失败
  delegateImpl = async () => { const e = new Error('Qwen4 未连接'); e.code = 'CAPABILITY_UNAVAILABLE'; e.hint = '请主人手动启动'; throw e; };
  await assert.rejects(() => legacy.complete({ source: 'task', text: '在吗', maxTokens: 16 }), (e) => e.code === 'CAPABILITY_UNAVAILABLE' && e.message === 'Qwen4 未连接' && e.hint === '请主人手动启动');
  const usage2 = legacy.usage();
  eq(usage2.bySource.task.calls, 1, '旧 usage 记失败调用');
  eq(usage2.bySource.task.failures, 1, '旧 usage 记 failures');
  eq(usage2.total.failures, 1, '旧 usage total failures');
  // 6) 参数钳制：maxTokens 1..200000、temperature 0..2
  delegateImpl = async (args) => { delegateCalls.push(args); return { text: 'ok', model: 'm', usage: null }; };
  delegateCalls.length = 0;
  await legacy.complete({ source: 'task', text: 'x', maxTokens: -5, temperature: 99 });
  eq(delegateCalls[0].maxTokens, 1, 'maxTokens 下限钳到 1');
  eq(delegateCalls[0].temperature, 2, 'temperature 上限钳到 2');
  await legacy.complete({ source: 'task', text: 'x', maxTokens: 999999, temperature: -1 });
  eq(delegateCalls[1].maxTokens, 200000, 'maxTokens 上限钳到 200000');
  eq(delegateCalls[1].temperature, 0, 'temperature 下限钳到 0');
  // 7) setDelegate 切换/清除
  legacy.setDelegate(null);
  await assert.rejects(() => legacy.complete({ source: 'task', text: 'x' }), (e) => e.code === 'LOCAL_TEXT_MIGRATED');
  legacy.setDelegate(async () => ({ text: '恢复', model: 'm' }));
  eq((await legacy.complete({ source: 'task', text: 'x' })).text, '恢复', 'setDelegate 重新接入');
  // 8) test() 走同一委托
  const tested = await legacy.test({ model: '' });
  eq(tested.ok, true, '旧 test() 委托成功');
  eq(tested.text, '恢复', '旧 test() 返回正文');
  eq(typeof tested.ms, 'number', '旧 test() 带 ms');
  // 9) 状态只读：在跑时不 spawn，只 GET /api/version+/api/tags 并标只读
  {
    const { fetchImpl, calls } = makeFetch();
    const { service: st, spawnCalls: s2 } = makeService({ fetchImpl });
    const status = await st.status({ force: true });
    eq(status.readonly, true, 'status 标只读');
    eq(status.running, true, '假 Ollama 在跑时 running 只读显示 true');
    eq(status.version, '0.40.12', 'status 带旧版本只读');
    eq(status.models.length, 1, 'status 只读旧模型清单');
    eq(status.models[0].id, 'qwen2.5:7b-instruct', '旧模型 id 只读');
    ok(calls.every((u) => u.endsWith('/api/version') || u.endsWith('/api/tags')), 'status 只做 GET 探活/读 tags');
    eq(s2.length, 0, 'status 不 spawn');
    eq(st.queue().pending, 0, 'status 后队列仍空');
  }
  // 10) 状态不可达：只读说明，不自动拉起
  {
    const { service: down, spawnCalls: s3 } = makeService({ fetchImpl: makeFetch({ down: true }).fetchImpl });
    const status = await down.status({ force: true });
    eq(status.running, false, '不可达 running=false');
    eq(status.readonly, true, '不可达仍只读');
    ok(status.error.includes('不再自动拉起') && status.hint.includes('不会启动'), '不可达说明不会启动 Ollama');
    eq(s3.length, 0, '不可达零 spawn');
  }
  // 11) 启动/保活入口已退役：spawnImpl 永不调用、明确人话
  for (const method of ['startService', 'ensureService']) {
    const { service: retired, spawnCalls: s4 } = makeService({ fetchImpl: makeFetch().fetchImpl });
    await assert.rejects(() => retired[method](), (e) => e.code === 'LOCAL_TEXT_LEGACY_RETIRED' && e.hint.includes('维护窗口'));
    eq(s4.length, 0, `旧 ${method} 零 spawn`);
  }
  // 12) 解析旧任务配置兼容（resolveForTask 不参与新主路径；仅旧调用者读取）
  eq(service.resolveForTask('memoryTitle', []).model, 'qwen2.5:7b-instruct', '旧 resolveForTask 仍可读旧配置');
  eq(service.resolveForTask('petChat', []).reason, 'cloud', '旧 petChat 云端默认只读兼容');
  // 13) dispose 幂等
  service.dispose(); service.dispose();
  ok(true, 'dispose 可重复调用');
  console.log(`✅ test-local-text-service 通过（${checks} 项断言）`);
} finally {
  fs.rmSync(STATE, { recursive: true, force: true });
}
