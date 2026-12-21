// P7：类型 5 运行时回读（内存 store + 桥接路由 + home_prompt 语义）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSocialV2HomeToolRoutes } from '../src/bridge/routes/social-v2-home-tools.js';
import {
  RUNTIME_TTL_MS, clearRuntimeSegments, readRuntimeSegment, rememberRuntimeSegments, resetRuntimeStore, runtimeStats,
} from '../src/prompt-runtime.js';
import { saveSegment } from '../src/prompt-modules.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p7-runtime-'));

try {
  // ── 1. 内存 store：写入/读取/替换/过期/跨角色隔离/清空 ─────────────────
  {
    resetRuntimeStore();
    const now = 1_000_000;
    rememberRuntimeSegments('char-a', 'private:1', [{ id: 'qq-alignment', text: '完整摘要 A' }], { now });
    const hit = readRuntimeSegment('char-a', 'private:1', 'qq-alignment', { now: now + 1000 });
    ok(hit.ok === true && hit.text === '完整摘要 A' && hit.chars === 6, '回读拿到本轮文本');
    const other = readRuntimeSegment('char-b', 'private:1', 'qq-alignment', { now: now + 1000 });
    ok(other.ok === false && other.code === 'PROMPT_RUNTIME_MISSING', '跨角色不串');
    const expired = readRuntimeSegment('char-a', 'private:1', 'qq-alignment', { now: now + RUNTIME_TTL_MS + 1 });
    ok(expired.ok === false && expired.code === 'PROMPT_RUNTIME_STALE', '过期返回 STALE');
    rememberRuntimeSegments('char-a', 'private:1', [{ id: 'qq-alignment', text: '新一份' }], { now: now + 2000 });
    ok(readRuntimeSegment('char-a', 'private:1', 'qq-alignment', { now: now + 2001 }).text === '新一份', '同 id 覆盖');
    clearRuntimeSegments('char-a', 'private:1');
    ok(readRuntimeSegment('char-a', 'private:1', 'qq-alignment').ok === false, 'clear 后可读不到');
    rememberRuntimeSegments('char-a', 'x', [{ id: 'a', text: '1' }]);
    const stats = runtimeStats();
    ok(stats.entries >= 1 && stats.ttlMs === RUNTIME_TTL_MS, 'runtimeStats 有内容');
    resetRuntimeStore();
  }

  // ── 2. 路由：home_prompt read 的类型 5 语义 / main-status 已改模板 ──────
  {
    resetRuntimeStore();
    let body = { action: 'read', id: 'qq-alignment' };
    const deps = new Proxy({
      readBody: async () => body,
      atomicWriteJson: () => {},
      currentCharacterDir: () => tmp,
      readCurrentCharacter: () => ({ id: 'char-test', dir: tmp }),
      principalFor: (key) => key.startsWith('subsystem:main') ? { id: 'main', kind: 'subsystem', key } : { id: 'qq', kind: 'qq', key },
      getCfg: () => ({ kernel: { spinePrompt: false } }),
      notePromptRead: () => {},
    }, {
      get(target, prop) { return prop in target ? target[prop] : () => {}; },
    });
    const routes = createSocialV2HomeToolRoutes(deps);
    const call = async (fn, url, req = { headers: { 'x-agent-token': 't' } }) => {
      let out = null;
      await routes[fn](req, {}, new URL(url), (data) => { out = data; });
      return out;
    };

    const privateUrl = 'http://x/api/socialV2/prompt?key=private:1';
    const missing = await call('prompt', privateUrl);
    ok(missing.ok === false && missing.code === 'PROMPT_RUNTIME_MISSING', '回读缺失返回 PROMPT_RUNTIME_MISSING');

    rememberRuntimeSegments('char-test', 'private:1', [{ id: 'qq-alignment', text: '本轮记忆摘要' }]);
    const hit = await call('prompt', privateUrl);
    ok(hit.ok === true && hit.body === '本轮记忆摘要' && hit.source === 'runtime', 'home_prompt 返回运行时快照');

    body = { action: 'read', id: 'qq-alignment' };
    const tool = await call('prompt', 'http://x/api/socialV2/prompt?key=private:1');
    ok(tool.ok === true && tool.source === 'runtime', '对齐是回读段，直接返回快照');

    saveSegment(tmp, { platform: 'qq', id: 'qq-alignment', enabled: false });
    body = { action: 'read', id: 'qq-alignment' };
    const disabled = await call('prompt', 'http://x/api/socialV2/prompt?key=private:1');
    ok(disabled.ok === false && disabled.code === 'PROMPT_MODULE_DISABLED', '关闭段 read 拒绝');
    saveSegment(tmp, { platform: 'qq', id: 'qq-alignment', enabled: true });

    rememberRuntimeSegments('char-test', 'private:1', [{ id: 'qq-alignment', text: '本轮记忆摘要' }]);
    body = { action: 'read', id: 'qq-alignment' };
    const memory = await call('prompt', 'http://x/api/socialV2/prompt?key=private:1');
    ok(memory.ok === true && memory.body === '本轮记忆摘要' && memory.source === 'runtime', '类型 5 回读段可读');

    body = { action: 'list' };
    const list = await call('prompt', 'http://x/api/socialV2/prompt?key=private:1');
    const snap = (list.index ?? []).find((item) => item.id === 'qq-alignment');
    ok(snap && snap.type === 5 && snap.readback === true, 'list 索引带类型/回读标记');
    ok((list.index ?? []).every((item) => item.enabled), 'list 只列启用段');

    // registry 30：main-status 已退役（不进默认布局），read 应明确拒绝而不是回读旧正文。
    body = { action: 'read', id: 'main-status' };
    const mainStatus = await call('prompt', 'http://x/api/socialV2/prompt?key=subsystem:main');
    ok(mainStatus.ok === false && mainStatus.code === 'PROMPT_MODULE',
      'main-status 定义删除后 read 返回 PROMPT_MODULE');
    body = { action: 'read', id: 'spine-heartbeat' };
    const heartbeat = await call('prompt', 'http://x/api/socialV2/prompt?key=subsystem:main');
    ok(heartbeat.ok === true && String(heartbeat.body ?? '').includes('暂无心跳'), 'spine-heartbeat 可读且变量有兜底');

    // 插件写快照的路由（用 QQ 回读段验证）
    body = { key: 'private:1', segments: [{ id: 'qq-alignment', text: '通过路由写入' }] };
    const wrote = await call('promptRuntime', 'http://x/api/socialV2/prompt-runtime', { method: 'POST', headers: { 'x-console-token': 'c' } });
    ok(wrote.ok === true && wrote.stored === 1, 'promptRuntime 写入成功');
    body = { action: 'read', id: 'qq-alignment' };
    const readBack = await call('prompt', privateUrl);
    ok(readBack.ok === true && readBack.body === '通过路由写入', '路由写入可回读');

    body = { key: 'bad-key', segments: [] };
    const badKey = await call('promptRuntime', 'http://x/api/socialV2/prompt-runtime', { method: 'POST', headers: { 'x-console-token': 'c' } });
    ok(badKey.ok === false && badKey.code === 'PROMPT_RUNTIME_KEY', '坏 key 拒绝');
    resetRuntimeStore();
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
  resetRuntimeStore();
}

if (failures) {
  console.error(`\n❌ test-prompt-runtime 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-prompt-runtime 通过');
