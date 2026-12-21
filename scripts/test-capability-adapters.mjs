#!/usr/bin/env node
/**
 * @file scripts/test-capability-adapters.mjs
 * @role P76-S8 能力适配器标准门禁：校验公开模板 + 两个公开示例（模型/软件）+ 规范文档结构；用真实能力内核在临时数据根里跑一次免费示例调用。
 * @usage node scripts/test-capability-adapters.mjs
 *        node scripts/test-capability-adapters.mjs --manifest <仓库内某适配器的 manifest.json>   # 新增适配器自查
 * @note 全离线：零真实网络/付费/密钥/真实 data；示例位于 examples/，不在生产发现目录，不会被真实角色调用。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validateManifest, REQUIRED_TOP_LEVEL, ALLOWED_TOP_LEVEL } from '../src/capabilities/manifest.js';
import { discoverBuiltinAdapters } from '../plugins/dsh-genzai-sim-agi/lib/capabilities/loader.js';
import { createCapabilityService } from '../plugins/dsh-genzai-sim-agi/lib/capabilities/service.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const argv = process.argv.slice(2);

let passed = 0;
const failures = [];
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; if (argv.includes('--verbose')) console.log(`✅ ${label}`); }
  else { failures.push(label); console.error(`❌ ${label}${extra ? ` — ${extra}` : ''}`); }
}
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const insideRepo = (abs) => { const rel = path.relative(ROOT, abs); return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel); };

/** 校验单个适配器目录：manifest 合法、tests.offline 路径存在、入口文件在且能导入。 */
async function checkAdapter(rel, { enforceDirName = true, expectEntry = true } = {}) {
  const absFile = path.resolve(ROOT, rel);
  const dir = path.dirname(absFile);
  let raw;
  try { raw = JSON.parse(fs.readFileSync(absFile, 'utf8')); }
  catch (error) { ok(false, `${rel} 是合法 JSON`, String(error.message).slice(0, 120)); return { raw: null, hooks: {} }; }
  const check = enforceDirName
    ? validateManifest(raw, { adapterId: path.basename(dir) })
    : validateManifest(raw);
  ok(check.ok, `${rel} 通过 manifest v1 校验`, check.ok ? '' : JSON.stringify(check.errors.slice(0, 4)));
  for (const t of (raw && raw.tests && Array.isArray(raw.tests.offline) ? raw.tests.offline : [])) {
    const abs = path.resolve(ROOT, t);
    ok(insideRepo(abs) && fs.existsSync(abs), `${rel} tests.offline 指向仓库内真实文件：${t}`);
  }
  const entryName = raw && raw.hooks && raw.hooks.entry ? raw.hooks.entry : 'index.js';
  const entry = path.join(dir, entryName);
  if (expectEntry) ok(insideRepo(path.resolve(entry)) && fs.existsSync(entry), `${rel} 钩子入口存在：${entryName}`);
  let hooks = {};
  if (fs.existsSync(entry)) {
    try { hooks = await import(pathToFileURL(entry).href + `?t=${Date.now()}`); ok(true, `${rel} 钩子入口可导入`); }
    catch (error) { ok(false, `${rel} 钩子入口可导入`, String(error.message).slice(0, 160)); }
  }
  return { raw, hooks };
}

// ── 单文件自查模式（给以后新增适配器的人用）──────────────────────────────────
const mi = argv.indexOf('--manifest');
if (mi >= 0) {
  const target = argv[mi + 1];
  if (!target) { console.error('用法：node scripts/test-capability-adapters.mjs --manifest <仓库内 manifest.json 路径>'); process.exit(2); }
  const abs = path.resolve(ROOT, target);
  if (!insideRepo(abs)) { console.error('❌ --manifest 只接受仓库内的适配器 manifest（防止误把工作区外/真实密钥路径当适配器校验）'); process.exit(2); }
  await checkAdapter(path.relative(ROOT, abs).split(path.sep).join('/'));
  if (failures.length) { console.error(`\n❌ 适配器校验失败 ${failures.length} 项`); process.exit(1); }
  console.log(`✅ 适配器校验通过（${passed} 项）：${target}`);
  process.exit(0);
}

// ── 1. 模板与公开示例 ─────────────────────────────────────────────────────────
{
  const doc = fs.readFileSync(path.join(ROOT, 'docs', 'CAPABILITY-ADAPTERS.md'), 'utf8');
  for (const needle of ['## 1. 总览', '## 2. 发现与身份', '## 3. manifest v1 字段', '## 4. 能力 id 与调用', '## 5. 成本、额度与账本', '## 6. 安全、密钥与权限', '## 7. 软件适配器', '## 8. 新增一个适配器', '## 9. 模板、校验命令与示例', '## 10. 测试与限制']) {
    ok(doc.includes(needle), `规范文档包含章节：${needle}`);
  }
  ok(doc.includes('node scripts/test-capability-adapters.mjs') && doc.includes('docs/templates/capability-adapter.manifest.json') && doc.includes('examples/capability-adapters/local.example.offline'), '规范写明校验命令/模板/示例位置');
  ok(!/Bearer\s+[A-Za-z0-9._-]{20,}/.test(doc), '规范不含真实令牌样字符串');

  const tmpl = await checkAdapter('docs/templates/capability-adapter.manifest.json', { enforceDirName: false, expectEntry: false });
  ok(tmpl.raw && tmpl.raw.id === 'local.example.template' && tmpl.raw.kind === 'model' && tmpl.raw.cost.billable === false, '模板合法：模型/免费，可复制后改名');
  for (const key of REQUIRED_TOP_LEVEL) ok(tmpl.raw && Object.prototype.hasOwnProperty.call(tmpl.raw, key), `模板覆盖必填字段 ${key}`);
  for (const key of Object.keys(tmpl.raw || {})) ok(ALLOWED_TOP_LEVEL.includes(key), `模板没有未知顶层字段 ${key}`);
  ok(fs.existsSync(path.join(ROOT, 'docs/templates/capability-adapter.index.js')), '模板钩子文件存在');

  const modelEx = await checkAdapter('examples/capability-adapters/local.example.offline/manifest.json');
  ok(modelEx.raw && modelEx.raw.kind === 'model' && modelEx.raw.origin === 'local' && modelEx.raw.cost.billable === false && modelEx.raw.secrets.length === 0, '模型示例：本地/免费/无密钥');
  ok(modelEx.raw && modelEx.raw.capabilities[0].id === 'text' && modelEx.raw.capabilities[0].models[0].id === 'offline-echo-1', '模型示例：text 能力 + offline-echo-1');
  ok(typeof modelEx.hooks.health === 'function' && typeof modelEx.hooks.execute === 'function' && typeof modelEx.hooks.estimate === 'function' && typeof modelEx.hooks.settle === 'function', '模型示例钩子齐：health/estimate/execute/settle');
  const health = await modelEx.hooks.health({ manifest: modelEx.raw, adapterId: modelEx.raw.id, now: Date.now() });
  ok(health && health.state === 'ready', '模型示例健康钩子只读返回 ready');
  ok(!JSON.stringify(modelEx.hooks).includes('fetch(') && !/node:https?|node:net|node:child_process/.test(fs.readFileSync(path.join(ROOT, 'examples/capability-adapters/local.example.offline/index.js'), 'utf8')), '模型示例零网络/进程调用');

  const softEx = await checkAdapter('examples/capability-adapters/software.example.notes/manifest.json');
  ok(softEx.raw && softEx.raw.kind === 'software' && softEx.raw.origin === 'software' && softEx.raw.cost.billable === false, '软件示例：kind/origin=software 且免费（不进金额账本）');
  ok(softEx.raw && softEx.raw.capabilities[0].id.startsWith('software.') && softEx.raw.capabilities[0].id === 'software.example.notes', '软件示例：能力 id 以 software. 开头');
  ok(softEx.raw && softEx.raw.access.callers.includes('pet') && softEx.raw.access.guards.includes('computer-gate'), '软件示例：含 pet 调用方时必须带 computer-gate 闸');
  ok(softEx.raw && !softEx.raw.capabilities.some((c) => ['text', 'image', 'video', 'speak'].includes(c.id)), '软件示例不占用 8 个模型能力');
  const softPlan = await softEx.hooks.execute({ params: { text: '示例文字' }, manifest: softEx.raw });
  ok(softPlan && softPlan.status === 'succeeded' && softPlan.result.executed === false && softPlan.result.externalSend === false, '软件示例 execute 只返回离线计划，不执行真实动作');
  const softEmpty = await softEx.hooks.execute({ params: {}, manifest: softEx.raw });
  ok(softEmpty && softEmpty.status === 'failed' && softEmpty.error && softEmpty.error.code === 'CAPABILITY_INVALID_ARGS', '软件示例缺参返回结构化人话错误');
}

// ── 2. 示例不进生产可调用列表 ───────────────────────────────────────────────
{
  const found = await discoverBuiltinAdapters({ repoRoot: ROOT });
  const ids = found.adapters.map((a) => a.manifest.id);
  ok(!ids.includes('local.example.offline') && !ids.includes('software.example.notes') && !ids.includes('local.example.template'), '生产发现不包含 examples/ 或 docs/templates/ 里的示例/模板');
  ok(found.rejected.length === 0, '生产内置适配器发现零拒绝', JSON.stringify(found.rejected.slice(0, 3)));
}

// ── 3. 真实内核里跑一次免费示例（临时数据根）────────────────────────────────
{
  const raw = readJson('examples/capability-adapters/local.example.offline/manifest.json');
  const hooks = await import(pathToFileURL(path.join(ROOT, 'examples/capability-adapters/local.example.offline/index.js')).href + `?t=${Date.now()}`);
  const dataHome = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-s8-capability-example-'));
  if (!dataHome.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error('临时目录越界');
  let svc = null;
  try {
    svc = createCapabilityService({
      dataHome, repoRoot: ROOT, adapters: [{ manifest: raw, hooks, source: 'example' }], rejected: [],
      autoTick: false, now: () => Date.parse('2026-12-20T02:00:00Z'), tzOffsetMinutes: 480, pluginLog: () => {}, version: 'test',
      resolveOrigin: () => 'owner', loadBuiltin: false,
    });
    await svc.ensureReady();
    const session = { scope: 'main', session: 's8-example-session' };
    const list = await svc.invoke('list', { action: 'list', capability: 'text' }, session);
    const textCap = list.capabilities && list.capabilities.find((c) => c.id === 'text');
    const listed = textCap && textCap.adapters.find((a) => a.id === 'local.example.offline');
    ok(list.ok === true && Boolean(listed), '示例注入内核后 list 可见（仅注入；不改核心）');
    ok(listed && listed.health.state === 'ready' && listed.billable === false && listed.origin === 'local', 'list：示例 ready/免费/本地，无需额度或启用');
    const env = await svc.invoke('run', { action: 'run', capability: 'text', params: { prompt: '你好，GENZAI' } }, session);
    ok(env.ok === true && env.status === 'succeeded' && env.adapter === 'local.example.offline' && env.model === 'offline-echo-1', 'run：同步成功，信封带 adapter/model/taskId');
    ok(env.result && env.result.text === '回声：你好，GENZAI', 'run：result.text 来自示例钩子 + manifest 默认前缀');
    ok(env.error === null && env.usage && env.usage.estimatedCostMicros === 0 && env.usage.settledCostMicros === 0 && env.usage.unverified === false && env.usage.currency === 'CNY', '免费调用 usage 记 0 元且非 unverified');
    ok(env.budget && env.budget.paid === false && env.budget.held === false, '免费调用不占金额额度（budget.paid=false/held=false）');
    ok(env.trace && env.trace.kind === 'model' && env.trace.origin === 'owner' && env.trace.requestedBy === 'main', 'trace 记录来源/调用方');
    const st = await svc.invoke('status', { action: 'status', taskId: env.taskId }, session);
    ok(st.ok === true && st.status === 'succeeded' && st.result && st.result.text === '回声：你好，GENZAI', 'status 可按 taskId 取回结果');
    let ledger = '';
    try { ledger = fs.readFileSync(svc.paths.ledger, 'utf8'); } catch { ledger = ''; }
    const moneyLines = ledger.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((e) => e && ['hold', 'settle', 'release', 'overrun', 'adjust'].includes(e.kind));
    ok(moneyLines.length === 0, '免费示例不写金额 hold/settle 账本');
    const budgetRead = await svc.getBudgetView();
    ok(budgetRead.ok === true && budgetRead.budget.limits.perTaskMicros === 0 && budgetRead.budget.limits.dailyMicros === 0 && budgetRead.budget.limits.monthlyMicros === 0, '临时数据根默认额度仍为 0（不会因为接入示例就自动花钱）');
    ok(Object.values(budgetRead.budget.paidAdapters || {}).every((p) => p && p.enabled !== true), '临时数据根没有默认启用的付费适配器');
    let taskText = '';
    try { for (const f of fs.readdirSync(svc.paths.tasks)) taskText += fs.readFileSync(path.join(svc.paths.tasks, f), 'utf8'); } catch { taskText = ''; }
    ok(taskText.length > 0 && !/"prompt"\s*:/.test(taskText) && !taskText.includes('"params"'), '任务记录只留参数摘要，不落 prompt/params 正文（结果文本除外）');
    const bad = await svc.invoke('run', { action: 'run', capability: 'text', params: { prompt: 'x' }, origin: 'owner' }, session);
    ok(bad.ok === false && bad.error && bad.error.code === 'CAPABILITY_INVALID_ARGS', '参数里夹带 origin → 严格拒绝（来源只能由宿主判定）');
  } finally {
    try { svc?.close?.(); } catch {}
    try { fs.rmSync(dataHome, { recursive: true, force: true }); } catch {}
  }
}

if (failures.length) {
  console.error(`\n❌ test-capability-adapters 失败 ${failures.length} 项（通过 ${passed} 项）`);
  process.exit(1);
}
console.log(`✅ test-capability-adapters 通过：${passed} 项断言（模板/示例校验 + 真实内核离线调用；零真实网络/付费/数据）`);
