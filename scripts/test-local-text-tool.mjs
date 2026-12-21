// @domain bridge
// P37-R4：home_local_text 的宿主小客户端 + 工具面契约。
//
// 钉住：
//   1. host.json 缺失时明确报“没就绪”，不抛进模型；
//   2. 请求带 source/token，成功/失败码透传；
//   3. home_local_text 在四个 profile 的允许面里，且 HOME_TOOL_NAMES 已登记；
//   4. MCP 源码有逐角色开关与工具描述，不是“注册了再 403”。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  allowedToolFor, qqAllowedToolFor, HOME_TOOL_NAMES,
} from '../src/tool-scope.js';
import { localTextHostPath, readLocalTextHost, requestLocalText } from '../src/local-text-tool.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const state = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-local-tool-'));

// 1) host 缺失
assert.equal(readLocalTextHost(state), null);
await assert.rejects(
  () => requestLocalText({ host: null, text: 'hi' }),
  (error) => error.code === 'LOCAL_TEXT_NOT_READY' && Boolean(error.hint),
);

// 2) 成功：source/token 正确
fs.mkdirSync(path.join(state, 'local-text'), { recursive: true });
fs.writeFileSync(localTextHostPath(state), JSON.stringify({
  baseUrl: 'http://127.0.0.1:7209', token: 'tok', api: '/dsh-genzai-sim-agi/local-text-api',
}), 'utf8');
const calls = [];
const fetchOk = async (url, init) => {
  calls.push({ url, init });
  return { ok: true, json: async () => ({ ok: true, text: '本地模型正常', model: 'qwen2.5:7b-instruct', ms: 1234 }) };
};
const host = readLocalTextHost(state);
const result = await requestLocalText({ host, scope: 'qq', text: '你好', maxTokens: 64, fetchImpl: fetchOk });
assert.equal(result.text, '本地模型正常');
assert.equal(result.ms, 1234);
assert.equal(calls.length, 1);
assert.equal(calls[0].url, 'http://127.0.0.1:7209/dsh-genzai-sim-agi/local-text-api/complete');
assert.equal(calls[0].init.headers['x-local-text-token'], 'tok');
const body = JSON.parse(calls[0].init.body);
assert.equal(body.source, 'qq');
assert.equal(body.text, '你好');
assert.equal(body.maxTokens, 64);

// 3) 失败码/hint 透传
const fetchFail = async () => ({ ok: true, json: async () => ({ ok: false, code: 'LOCAL_TEXT_BUSY', error: '排队超时', hint: '稍后再试' }) });
await assert.rejects(
  () => requestLocalText({ host, text: 'x', fetchImpl: fetchFail }),
  (error) => error.code === 'LOCAL_TEXT_BUSY' && error.message === '排队超时' && error.hint === '稍后再试',
);

// 4) 工具面：四个 profile 都允许；QQ 也允许
const name = 'mcp__genzai__home_local_text';
assert.ok(HOME_TOOL_NAMES.includes(name), 'HOME_TOOL_NAMES 缺少 home_local_text');
for (const profile of ['main', 'work', 'work-safe', 'work-danger', 'bili']) {
  assert.equal(allowedToolFor(profile, name), true, `${profile} 应允许 home_local_text`);
}
assert.equal(qqAllowedToolFor(name), true, 'QQ 应允许 home_local_text');

// 5) MCP 源码：工具 + 逐角色开关 + 描述
const mcp = fs.readFileSync(path.join(ROOT, 'src', 'mcp-snowluma-safe.js'), 'utf8');
assert.ok(mcp.includes("'home_local_text'"), 'MCP 未注册 home_local_text');
  // P77-S6：逐角色注册过滤已抽到共享求值模块（注册期/守卫/页面同源），不再手写在 MCP 源码里。
  const runtime = fs.readFileSync(path.join(ROOT, 'src', 'tool-surface-runtime.js'), 'utf8');
  const rules = fs.readFileSync(path.join(ROOT, 'src', 'tool-surface-rules.js'), 'utf8');
  assert.ok(mcp.includes('mcpRegistrationDecision({') && rules.includes("home_local_text: 'localText'")
    && runtime.includes("name === 'home_local_text'") && runtime.includes('localTextRoleFor') && runtime.includes("'local-text-role-off'"),
    'MCP 缺少逐角色注册过滤（P77-S6：共享 tool-surface-runtime / tool-surface-rules）');
assert.ok(mcp.includes('不联网、省钱'), '工具描述缺少“不联网/省钱”');
assert.ok(mcp.includes('readLocalTextHost(dataPaths().home)'), 'MCP 读 host.json 用了错的目录（应在数据根，不是 data/state）');

fs.rmSync(state, { recursive: true, force: true });
console.log('✅ test-local-text-tool 通过');
