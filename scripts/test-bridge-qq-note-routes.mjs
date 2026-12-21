#!/usr/bin/env node
/**
 * P55-R5：会话技巧文件桥接端点 `/api/socialV2/qq-note`。
 *
 * 钉住：
 *  · 路由已从 bridge 抽出并在 route-table 注册；错误契约 {ok:false,code,error,hint}；
 *  · QQ 会话：同 key 200、异 key 403 QQ_NOTE_SCOPE、坏 token 403、无效 key 400；
 *  · 主循环（subsystem:main 令牌）：可读全部、可写全部；缺 targetKey 400；
 *  · 控制台（只有 x-console-token、无 agent token）：GET 只读 200，写 403；
 *  · B站/工作/画画令牌：403；
 *  · 坏 body 400、超 8KB 413、不存在 404、没角色 500；响应不泄漏绝对路径。
 * 运行：node scripts/test-bridge-qq-note-routes.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSocialV2QqNoteRoutes } from '../src/bridge/routes/social-v2-qq-note.js';
import { readBridgeSource } from './lib/bridge-src.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

// ── 0) 静态：路由已注册、bridge 不再内联 ─────────────────────────────────────
{
  const bridge = readBridgeSource();
  const assembly = fs.readFileSync(path.join(here, '..', 'src', 'bridge', 'route-assembly.js'), 'utf8');
  ok(bridge.includes('createSocialV2QqNoteRoutes'), 'bridge.js 装配 createSocialV2QqNoteRoutes');
  ok(!bridge.includes("url.pathname === '/api/socialV2/qq-note'"), 'bridge.js 没有内联 qq-note 分支');
  ok(assembly.includes("path: '/api/socialV2/qq-note'"), 'route-assembly 注册 qq-note');
  ok((assembly.match(/path: '\/api\/socialV2\/qq-note'/g) || []).length === 2, 'GET/POST 两条路由');
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p55-qq-note-routes-'));
const chDir = path.join(tmpRoot, 'char-route');
fs.mkdirSync(chDir, { recursive: true });

function makeHarness({ characterDir = chDir, sessionAllowed = () => true } = {}) {
  const state = { characterDir, responses: [], calls: [] };
  const routes = createSocialV2QqNoteRoutes({
    readBody: async (req) => (req.body ?? ''),
    agentTokenOk: (key, token) => token === `tok-${key}`,
    v2SessionAllowed: (key) => sessionAllowed(key),
    principalFor: (key, token) => {
      if (key === 'subsystem:main' && token === 'main-tok') return { id: 'main', kind: 'subsystem', key, taskId: '' };
      if (key === 'subsystem:bili' && token === 'bili-tok') return { id: 'bili', kind: 'subsystem', key, taskId: '' };
      if (key === 'subsystem:work' && token === 'work-tok') return { id: 'work', kind: 'subsystem', key, taskId: '' };
      return null;
    },
    currentCharacterDir: () => state.characterDir,
    log: (line) => state.calls.push(['log', line]),
  });
  const sendJson = (body, status = 200) => { state.responses.push({ body, status }); };
  const last = () => state.responses[state.responses.length - 1];
  const url = (search = '') => ({ searchParams: new URLSearchParams(search) });
  const req = (method, body = {}, headers = {}) => ({ method, body, headers });
  const call = async (method, search, body = {}, headers = {}) => {
    await routes.qqNote(req(method, body, headers), {}, url(search), sendJson);
    return last();
  };
  return { state, routes, call, last, url, req };
}

const qqHeaders = (key = 'group:123') => ({ 'x-agent-token': `tok-${key}` });
const mainHeaders = { 'x-agent-token': 'main-tok' };

try {
  const h = makeHarness();

  // ── 1) QQ 同 key：append → read ────────────────────────────────────────────
  {
    const r = await h.call('POST', '', {
      key: 'group:123', action: 'append', term: 'yyds', meaning: '永远的神', confirmed: true,
    }, qqHeaders());
    ok(r.status === 200 && r.body.ok === true && r.body.count === 1, 'QQ 同 key append 200');
    ok(r.body.entry?.term === 'yyds' && r.body.entry?.status === 'confirmed', 'append 返回词条');
    ok(!JSON.stringify(r.body).includes(tmpRoot), 'append 响应不含绝对路径');
  }
  {
    const r = await h.call('GET', '?key=group:123', {}, qqHeaders());
    ok(r.status === 200 && r.body.ok === true && r.body.action === 'read', 'QQ GET 读自己 key 200');
    ok(r.body.count === 1 && String(r.body.body).includes('yyds'), 'read 返回正文与条数');
    ok(r.body.file === 'group-123.md' && !r.body.file.includes(tmpRoot), 'read 只给相对文件名');
  }
  {
    const r = await h.call('GET', '?key=group:123&targetKey=group:123', {}, qqHeaders());
    ok(r.status === 200 && r.body.ok === true, 'QQ targetKey 等于自己 key 200');
  }

  // ── 2) QQ 越权 / 坏 token / 坏 key ─────────────────────────────────────────
  {
    const r = await h.call('GET', '?key=group:123&targetKey=group:999', {}, qqHeaders());
    ok(r.status === 403 && r.body.code === 'QQ_NOTE_SCOPE', 'QQ 读别的 key 403 QQ_NOTE_SCOPE');
    ok(r.body.ok === false && Boolean(r.body.hint), '越权错误带 hint');
  }
  {
    const r = await h.call('POST', '', { key: 'group:123', action: 'write', body: '# group:123' }, {
      'x-agent-token': 'tok-group:999',
    });
    ok(r.status === 403 && r.body.code === 'AGENT_TOKEN_INVALID', 'QQ 坏 token 403 AGENT_TOKEN_INVALID');
  }
  {
    const r = await h.call('GET', '?key=group:abc', {}, { 'x-agent-token': 'tok-group:abc' });
    ok(r.status === 400 && r.body.code === 'QQ_NOTE_KEY', 'QQ 非法 key 400 QQ_NOTE_KEY');
  }
  {
    const blocked = makeHarness({ sessionAllowed: (key) => key !== 'group:999' });
    const r = await blocked.call('GET', '?key=group:999', {}, qqHeaders('group:999'));
    ok(r.status === 403 && r.body.code === 'QQ_NOTE_SCOPE', '会话不在当前模式 403');
  }

  // ── 3) 主循环：可读全部、可写全部；缺 targetKey 400 ────────────────────────
  {
    const r = await h.call('POST', '', { key: 'subsystem:main', action: 'append', targetKey: 'private:456', term: '宝宝', meaning: '称呼', section: 'habit' }, mainHeaders);
    ok(r.status === 200 && r.body.ok === true && r.body.key === 'private:456', '主循环写别的 key 200');
    ok(r.body.entry?.section === 'habit', '主循环 append 口癖段');
  }
  {
    const r = await h.call('GET', '?key=subsystem:main&targetKey=private:456', {}, mainHeaders);
    ok(r.status === 200 && r.body.ok === true && r.body.count === 1, '主循环读别的 key 200');
  }
  {
    const r = await h.call('POST', '', { key: 'subsystem:main', action: 'write', body: '# private:456\n## 词义' }, mainHeaders);
    ok(r.status === 400 && r.body.code === 'QQ_NOTE_TARGET', '主循环缺 targetKey 400 QQ_NOTE_TARGET');
  }
  {
    const r = await h.call('GET', '?key=subsystem:main&targetKey=group:404', {}, mainHeaders);
    ok(r.status === 404 && r.body.code === 'QQ_NOTE_NOT_FOUND', '主循环读不存在 404');
  }

  // ── 4) B站/工作令牌：403 ───────────────────────────────────────────────────
  for (const [key, token, label] of [
    ['subsystem:bili', 'bili-tok', 'B站'],
    ['subsystem:work', 'work-tok', '工作'],
  ]) {
    const r = await h.call('GET', `?key=${encodeURIComponent(key)}&targetKey=group:123`, {}, { 'x-agent-token': token });
    ok(r.status === 403 && r.body.code === 'QQ_NOTE_SCOPE', `${label} 令牌 403 QQ_NOTE_SCOPE`);
  }
  {
    const r = await h.call('GET', '?key=subsystem:ghost&targetKey=group:123', {}, { 'x-agent-token': 'ghost-tok' });
    ok(r.status === 403 && r.body.code === 'AGENT_TOKEN_INVALID', '未知子系统令牌 403');
  }

  // ── 5) 控制台：GET 只读，写 403 ────────────────────────────────────────────
  {
    const r = await h.call('GET', '?key=group:123');
    ok(r.status === 200 && r.body.ok === true && r.body.principal === 'console', '控制台 GET 读 200');
  }
  {
    const r = await h.call('GET', '?key=console&targetKey=group:123');
    ok(r.status === 200 && r.body.ok === true && r.body.key === 'group:123', '控制台按 targetKey 读 200');
  }
  {
    const r = await h.call('GET', '?key=console&action=list');
    ok(r.status === 200 && r.body.action === 'list' && Array.isArray(r.body.items), '控制台 list 200');
    ok(r.body.items.length >= 2, '控制台 list 能看到多个 key');
  }
  {
    const r = await h.call('POST', '', { key: 'group:123', action: 'append', term: 'x' });
    ok(r.status === 403 && r.body.code === 'CONSOLE_READ_ONLY', '控制台写 403 CONSOLE_READ_ONLY');
  }
  {
    const r = await h.call('POST', '', { key: 'console', action: 'remove', targetKey: 'group:123', term: 'yyds' });
    ok(r.status === 403 && r.body.code === 'CONSOLE_READ_ONLY', '控制台 remove 403');
  }

  // ── 6) QQ list 只看自己 key ────────────────────────────────────────────────
  {
    const r = await h.call('GET', '?key=group:123&action=list', {}, qqHeaders());
    ok(r.status === 200 && r.body.count === 1 && r.body.items[0]?.key === 'group:123', 'QQ list 只回自己 key');
    ok(!r.body.items.some((item) => item.key === 'private:456'), 'QQ list 不泄漏别的 key');
  }
  {
    const r = await h.call('GET', '?key=group:123&action=list', {}, qqHeaders());
    ok(r.body.items[0]?.recent?.length <= 3, 'QQ list 带最近 3 个词');
  }

  // ── 7) 参数/body 错误 ──────────────────────────────────────────────────────
  {
    const r = await h.call('GET', '');
    ok(r.status === 400 && r.body.code === 'QQ_NOTE_KEY', '缺 key 400');
  }
  {
    const r = await h.call('POST', '', { key: 'group:123', action: 'bogus' }, qqHeaders());
    ok(r.status === 400 && r.body.code === 'QQ_NOTE_ACTION', '未知 action 400');
  }
  {
    const r = await h.call('POST', '', { key: 'group:123', action: 'write', body: '' }, qqHeaders());
    ok(r.status === 400 && r.body.code === 'QQ_NOTE_BODY', '空 body 400 QQ_NOTE_BODY');
  }
  {
    const r = await h.call('POST', '', { key: 'group:123', action: 'write', body: `# group:123\n${'x'.repeat(9000)}` }, qqHeaders());
    ok(r.status === 413 && r.body.code === 'QQ_NOTE_TOO_LARGE', '超 8KB 413 QQ_NOTE_TOO_LARGE');
    ok(!JSON.stringify(r.body).includes(tmpRoot), '超限错误不泄漏绝对路径');
  }
  {
    const r = await h.call('POST', '', '{bad json', qqHeaders());
    ok(r.status === 400 && r.body.code === 'QQ_NOTE_JSON', '坏 JSON 400 QQ_NOTE_JSON');
  }
  {
    const r = await h.call('PUT', '', { key: 'group:123' }, qqHeaders());
    ok(r.status === 405 && r.body.code === 'QQ_NOTE_METHOD', 'PUT 405 QQ_NOTE_METHOD');
  }

  // ── 8) remove 与 404 ──────────────────────────────────────────────────────
  {
    const r = await h.call('POST', '', { key: 'group:123', action: 'remove', term: 'yyds' }, qqHeaders());
    ok(r.status === 200 && r.body.ok === true && r.body.count === 0, 'QQ remove 200 清空');
    ok(Boolean(r.body.archived), 'remove 返回归档名');
  }
  {
    const r = await h.call('POST', '', { key: 'group:123', action: 'remove', term: 'yyds' }, qqHeaders());
    ok(r.status === 404 && r.body.code === 'QQ_NOTE_NOT_FOUND', '重复 remove 404');
  }
  {
    const r = await h.call('GET', '?key=private:999', {}, { 'x-agent-token': 'tok-private:999' });
    ok(r.status === 404 && r.body.code === 'QQ_NOTE_NOT_FOUND', '读不存在的 key 404');
  }

  // ── 9) 没有角色 500 ───────────────────────────────────────────────────────
  {
    const noChar = makeHarness({ characterDir: '' });
    const r = await noChar.call('GET', '?key=group:123', {}, qqHeaders());
    ok(r.status === 500 && r.body.code === 'QQ_NOTE_NO_CHARACTER', '没有当前角色 500');
  }
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-bridge-qq-note-routes 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-bridge-qq-note-routes 通过');
