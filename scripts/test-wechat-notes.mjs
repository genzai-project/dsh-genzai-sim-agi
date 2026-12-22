// @domain config-security,bridge
// P73-S5 R15：微信会话小抄（src/wechat-notes.js）纯逻辑 + /api/wechat/note 权限（会话令牌只认自己 key / 主循环跨 key /
// 控制台只读 / 角色令牌必须配会话令牌）+ home_wechat_note 注册/scope/TOOL_GENERATION 11 + 索引/归档/上限。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  normalizeWechatNoteKey, wechatNoteDir, wechatNoteFileName, wechatNotePath, readWechatNote, writeWechatNote,
  appendWechatNote, removeWechatNote, listWechatNotes, renderWechatNotePromptLine, wechatNotesLineFor,
  WECHAT_NOTE_LIMITS, WECHAT_NOTE_SECTIONS, wechatNoteStatusFor, parseWechatNoteBody, serializeWechatNote,
} from '../src/wechat-notes.js';
import { createWechatToolService } from '../src/bridge/wechat/tool-service.js';
import { createWechatNoteRoutes } from '../src/bridge/wechat/note-routes.js';
import { issuePrincipalToken } from '../src/subsystems/principal.js';
import { mcpToolInScope, TOOL_GENERATION, allowedToolFor, qqAllowedToolFor, HOME_TOOL_NAMES } from '../src/tool-scope.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ACCOUNT = 'wxid_bot_fixture';
const OWNER = 'wxid_owner_fixture';
const FRIEND = 'wxid_friend_fixture';
const GROUP = '10001@chatroom';
const KEY_OWNER = `wechat:${ACCOUNT}:private:${OWNER}`;
const KEY_FRIEND = `wechat:${ACCOUNT}:private:${FRIEND}`;
const KEY_GROUP = `wechat:${ACCOUNT}:group:${GROUP}`;
const CFG = { admin: [OWNER], allow: { private: [FRIEND], groups: [GROUP] }, deny: { users: [] } };

let checks = 0;
const ok = (cond, label, extra = '') => { checks += 1; if (!cond) throw new Error(`${label}${extra ? `：${extra}` : ''}`); };
const eq = (a, b, label) => { checks += 1; assert.deepEqual(a, b, label); };
const throwsCode = (fn, code, label) => { checks += 1; let caught = null; try { fn(); } catch (e) { caught = e; } assert.ok(caught, `${label}：应抛错`); assert.equal(caught.code, code, `${label}：code（${caught?.code}/${caught?.message}）`); };

const tempDirs = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-s5-notes-${prefix}-`));
  assert.ok(dir.startsWith(os.tmpdir()) && path.basename(dir).startsWith('genzai-s5-notes-'), '临时目录必须从 TEMP 派生');
  tempDirs.push(dir);
  return dir;
}
function cleanup() {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

try {
  const tmp = tempDir('store');
  const charDir = path.join(tmp, 'char-a');
  fs.mkdirSync(charDir, { recursive: true });

  // ── 1. key 归一/拒绝 ────────────────────────────────────────────────────────
  eq(normalizeWechatNoteKey(KEY_OWNER), KEY_OWNER, '完整微信会话 key 原样规范');
  eq(normalizeWechatNoteKey('group:10001@chatroom'), 'group:10001@chatroom', '短群 key 接受');
  eq(normalizeWechatNoteKey('private:wxid_friend_fixture'), 'private:wxid_friend_fixture', '短私聊 key 接受');
  eq(wechatNoteFileName(KEY_OWNER), 'private-wxid_owner_fixture.md', '完整 key → 文件按会话 id');
  eq(wechatNoteFileName(KEY_GROUP), 'group-10001@chatroom' + '.md', '群 key → 文件名');
  for (const bad of ['', 'qq:123456:group:123456', 'wechat:acct:group:bad/id', 'wechat:acct:group:..', '../../etc/passwd', 'wechat:acct:group:a b', 'private:中文', 'wechat:acct:private:x\0y']) {
    throwsCode(() => normalizeWechatNoteKey(bad), 'WECHAT_NOTE_KEY', `非法 key 拒绝：${JSON.stringify(bad)}`);
  }
  throwsCode(() => wechatNotePath(charDir, 'wechat:acct:group:a/../b'), 'WECHAT_NOTE_KEY', '路径穿越拒绝');
  const dir = wechatNoteDir(charDir);
  ok(dir === path.join(path.resolve(charDir), 'wechat-notes'), '小抄目录 <角色>/wechat-notes');
  eq(WECHAT_NOTE_SECTIONS.map((s) => s.title).join(','), '词义,口癖,备注', '三段固定顺序');
  eq(wechatNoteStatusFor('WECHAT_NOTE_NOT_FOUND'), 404, '错误码 → HTTP 状态');
  eq(wechatNoteStatusFor('WECHAT_NOTE_TOO_LARGE'), 413, '超限 → 413');

  // ── 2. 空状态 / append / 合并 / read / list / 摘要 ───────────────────────────
  eq(wechatNotesLineFor(charDir, KEY_OWNER), '这个会话还没有小抄记录。', '空状态也给一行');
  throwsCode(() => readWechatNote(charDir, KEY_OWNER), 'WECHAT_NOTE_NOT_FOUND', '不存在 → NOT_FOUND');
  const a1 = appendWechatNote(charDir, KEY_OWNER, { term: '吃饭', meaning: '约饭', section: 'word', confirmed: true, now: Date.parse('2026-12-18T01:00:00+08:00') });
  ok(a1.ok === true && a1.added === true && a1.count === 1 && a1.entry.status === 'confirmed' && a1.entry.date === '2026-12-18', 'append 新增已确认词条带日期');
  ok(a1.file === 'private-wxid_owner_fixture.md' && !JSON.stringify(a1).includes(charDir), '返回值不吐绝对路径');
  const a2 = appendWechatNote(charDir, KEY_OWNER, { term: '吃饭', meaning: '一起吃饭', now: Date.parse('2026-12-18T02:00:00+08:00') });
  ok(a2.merged === true && a2.count === 1, '同 section 同词合并');
  const a3 = appendWechatNote(charDir, KEY_OWNER, { term: '绝了', meaning: '惊叹', section: 'habit', section2: undefined });
  ok(a3.ok === true && a3.count === 2 && a3.entry.status === 'pending' && a3.entry.section === 'habit', '口癖段默认待确认');
  const a4 = appendWechatNote(charDir, KEY_OWNER, { term: '小王', meaning: '同事', section: 'note' });
  const read1 = readWechatNote(charDir, KEY_OWNER);
  eq(read1.count, 3, 'read 读回 3 条');
  ok(read1.body.includes('# ' + KEY_OWNER) && read1.body.includes('## 词义') && read1.body.includes('## 口癖') && read1.body.includes('## 备注'), 'Markdown 标题/三段齐全');
  ok(read1.entries.find((e) => e.term === '吃饭').status === 'confirmed', '已确认状态保留');
  const line = renderWechatNotePromptLine(read1);
  ok(line.startsWith(KEY_OWNER + ' 有 3 条：') && line.includes('吃饭=一起吃饭'), '摘要行含 key 与前三条');
  ok(wechatNotesLineFor(charDir, KEY_OWNER) === line, '运行时摘要与 renderPromptLine 同源');
  ok(wechatNotesLineFor(charDir, KEY_FRIEND) === '这个会话还没有小抄记录。', '别的 key 空状态互不串');
  const listed = listWechatNotes(charDir);
  ok(listed.count === 1 && listed.items[0].key === 'private:wxid_owner_fixture' && listed.items[0].entries === 3, 'list 索引按文件重建');
  ok(fs.existsSync(path.join(dir, '_index.json')) && JSON.parse(fs.readFileSync(path.join(dir, '_index.json'), 'utf8')).items['private:wxid_owner_fixture'].terms === 3, '_index.json 写入');
  const other = appendWechatNote(charDir, KEY_GROUP, { term: '接龙', meaning: '群接龙活动', section: 'note' });
  ok(other.key === KEY_GROUP && other.file === 'group-10001@chatroom' + '.md' && listWechatNotes(charDir).count === 2, '群小抄独立文件');
  ok(fs.readFileSync(wechatNotePath(charDir, KEY_GROUP), 'utf8').includes('# ' + KEY_GROUP), '群小抄文件头是完整微信 key');

  // ── 3. remove 先归档；删空删文件；再 append 重建 ─────────────────────────────
  const removed = removeWechatNote(charDir, KEY_OWNER, { term: '小王', section: 'note', now: Date.parse('2026-12-18T03:00:00+08:00') });
  ok(removed.ok === true && removed.count === 2 && removed.removed.term === '小王' && /^group-|^-|^private-|^20/.test(removed.archived), 'remove 返回归档名与剩余条数');
  const archiveDir = path.join(dir, '_archive');
  ok(fs.existsSync(archiveDir) && fs.readdirSync(archiveDir).length === 1, '删除先归档');
  ok(fs.readFileSync(path.join(archiveDir, fs.readdirSync(archiveDir)[0]), 'utf8').includes('小王'), '归档内容是删除前整份文件');
  throwsCode(() => removeWechatNote(charDir, KEY_OWNER, { term: '不存在' }), 'WECHAT_NOTE_NOT_FOUND', '删不存在的词 → NOT_FOUND');
  removeWechatNote(charDir, KEY_GROUP, { term: '接龙' });
  ok(!fs.existsSync(wechatNotePath(charDir, KEY_GROUP)), '删空后原文件去掉');
  eq(listWechatNotes(charDir).count, 1, '只剩私聊一份');

  // ── 4. 上限/正文校验 ────────────────────────────────────────────────────────
  throwsCode(() => appendWechatNote(charDir, KEY_OWNER, { term: 'x'.repeat(WECHAT_NOTE_LIMITS.maxTerm + 1) }), 'WECHAT_NOTE_BODY', 'term 超长拒绝');
  throwsCode(() => appendWechatNote(charDir, KEY_OWNER, { term: 'ok', meaning: 'y'.repeat(WECHAT_NOTE_LIMITS.maxMeaning + 1) }), 'WECHAT_NOTE_BODY', 'meaning 超长拒绝');
  throwsCode(() => appendWechatNote(charDir, KEY_OWNER, { term: 'ok', section: 'weird' }), 'WECHAT_NOTE_BODY', '未知 section 拒绝');
  throwsCode(() => writeWechatNote(charDir, KEY_OWNER, ''), 'WECHAT_NOTE_BODY', '空正文拒绝');
  throwsCode(() => writeWechatNote(charDir, KEY_OWNER, '# x\n## 不存在的段落\n'), 'WECHAT_NOTE_PARSE', '未知段落 → PARSE');
  throwsCode(() => writeWechatNote(charDir, KEY_OWNER, 'x'.repeat(WECHAT_NOTE_LIMITS.maxBytes + 10)), 'WECHAT_NOTE_TOO_LARGE', '正文超 8KB → TOO_LARGE');
  const w = writeWechatNote(charDir, KEY_OWNER, `# ${KEY_OWNER}\nupdatedAt: 2026-12-18T03:00:00+08:00\n\n## 词义\n- 黑话｜这里的黑话｜已确认｜2026-12-18\n\n## 口癖\n\n## 备注\n`);
  ok(w.ok === true && w.count === 1 && w.entry !== undefined === false && w.entries[0].term === '黑话', 'write 整份重写并解析');
  const parsed = parseWechatNoteBody(`# k\n## 口癖\n- 啊这｜口头禅｜confirmed｜2026/1/2\n- ？｜待定\n`);
  ok(parsed.entries.length === 2 && parsed.entries[0].status === 'confirmed' && parsed.entries[0].date === '2026-01-02' && parsed.entries[1].status === 'pending', 'parse 宽容：状态/日期格式');
  ok(serializeWechatNote({ key: KEY_OWNER, updatedAt: 't', entries: parsed.entries }).includes('- 啊这｜口头禅｜已确认｜2026-01-02'), 'serialize 固定四段格式');
  ok(JSON.stringify(appendWechatNote(charDir, KEY_OWNER, { term: 'x', meaning: 'y' })).length > 0, 'append 可继续');

  // ── 5. 路由：会话令牌只认自己 key / 主循环跨 key / 控制台只读 / 角色令牌需配会话令牌 ──
  const dataRoot = tempDir('route');
  const svc = createWechatToolService({ dataRoot, getWechatConfig: () => CFG });
  const mainToken = issuePrincipalToken(charDir, 'main');
  const workToken = issuePrincipalToken(charDir, 'work');
  const wechatRoleToken = issuePrincipalToken(charDir, 'wechat');
  const routes = createWechatNoteRoutes({
    readBody: async (req) => JSON.parse(req._body || '{}'),
    svc, currentCharacterDir: () => charDir,
    characterDirForToken: (token) => {
      if (token === mainToken) return { id: 'char-a', dir: charDir, subsystemId: 'main' };
      if (token === wechatRoleToken) return { id: 'char-a', dir: charDir, subsystemId: 'wechat' };
      if (token === workToken) return { id: 'char-a', dir: charDir, subsystemId: 'work' };
      return null;
    },
    characterDirById: (id) => (id === 'char-a' ? charDir : ''),
  });
  const call = async (body, headers = {}) => {
    let out = null;
    await routes.note({ method: 'POST', headers, _body: JSON.stringify(body) }, {}, new URL('http://127.0.0.1/api/wechat/note'), (data, status) => { out = { data, status: status ?? 200 }; });
    return out;
  };
  const tokOwner = svc.issueWechatSessionToken({ key: KEY_OWNER, characterId: 'char-a' });
  const tokFriend = svc.issueWechatSessionToken({ key: KEY_FRIEND, characterId: 'char-a' });
  ok(tokOwner.ok === true && /^wxs_/.test(tokOwner.token), '签发微信会话令牌');
  // 5.1 会话令牌（header x-agent-token）只能读写自己 key
  let r = await call({ key: KEY_OWNER, token: tokOwner.token, action: 'append', term: '昵称', meaning: '主人', section: 'note' }, { 'x-agent-token': tokOwner.token });
  eq(r.status, 200, '会话令牌 append 自己 key → 200');
  ok(r.data.ok === true && r.data.principal === 'wechat' && r.data.key === KEY_OWNER && r.data.entry.term === '昵称', 'append 返回自己 key 与词条');
  r = await call({ key: KEY_OWNER, action: 'read' }, { 'x-agent-token': tokOwner.token });
  ok(r.status === 200 && r.data.count >= 1 && r.data.body.includes('# ' + KEY_OWNER), '会话令牌 read 自己 key');
  r = await call({ key: KEY_OWNER, token: tokOwner.token, action: 'append', term: '偷看', meaning: 'x', targetKey: KEY_GROUP }, { 'x-agent-token': tokOwner.token });
  eq(r.status, 403, '会话令牌 targetKey=别的 key → 403');
  eq(r.data.code, 'WECHAT_NOTE_SCOPE', '跨 key 错误码 WECHAT_NOTE_SCOPE');
  r = await call({ key: KEY_GROUP, token: tokOwner.token, action: 'read' }, { 'x-agent-token': tokOwner.token });
  eq(r.status, 403, '会话令牌 key 传别人的 key → 403');
  r = await call({ key: KEY_FRIEND, action: 'list' }, { 'x-agent-token': tokFriend.token });
  ok(r.status === 200 && r.data.count === 0, '别的会话令牌 list 看不到别人的小抄');
  r = await call({ key: KEY_OWNER, token: tokOwner.token, action: 'write', body: '# x\n' }, { 'x-agent-token': tokFriend.token });
  eq(r.status, 403, '别人的会话令牌写不了 → 403');
  // 5.2 角色级 wechat 令牌必须配会话令牌（body.token）才能写
  r = await call({ key: KEY_OWNER, token: wechatRoleToken, action: 'append', term: '角色令牌', meaning: 'x' }, { 'x-agent-token': wechatRoleToken });
  eq(r.status, 403, '只有角色 wechat 令牌没有会话令牌 → 403');
  eq(r.data.code, 'WECHAT_NOTE_TOKEN', '提示要带会话令牌');
  r = await call({ key: KEY_OWNER, token: tokOwner.token, action: 'append', term: '角色令牌', meaning: '配会话令牌', section: 'note' }, { 'x-agent-token': wechatRoleToken });
  ok(r.status === 200 && r.data.ok === true, '角色 wechat 令牌 + body.token 会话令牌 → 绑定 key 可写');
  r = await call({ key: KEY_GROUP, token: tokOwner.token, action: 'append', term: '越权', meaning: 'x' }, { 'x-agent-token': wechatRoleToken });
  eq(r.status, 403, '角色 wechat 令牌 + 别人的会话令牌 → 403');
  // 5.3 主循环：可跨 key，必须 targetKey
  r = await call({ key: 'subsystem:main', token: mainToken, action: 'list' }, { 'x-agent-token': mainToken });
  eq(r.status, 400, '主循环不传 targetKey（含 list）→ 400');
  eq(r.data.code, 'WECHAT_NOTE_TARGET', '主循环缺 targetKey 错误码');
  r = await call({ key: 'subsystem:main', token: mainToken, action: 'list', targetKey: KEY_OWNER }, { 'x-agent-token': mainToken });
  ok(r.status === 200 && r.data.principal === 'main' && r.data.count >= 1, '主循环 list 全部 key');
  r = await call({ key: 'subsystem:main', token: mainToken, action: 'append', term: 'x', meaning: 'y' }, { 'x-agent-token': mainToken });
  eq(r.status, 400, '主循环不传 targetKey → 400');
  r = await call({ key: 'subsystem:main', token: mainToken, action: 'append', targetKey: KEY_GROUP, term: '群话题', meaning: '群接龙', section: 'note' }, { 'x-agent-token': mainToken });
  ok(r.status === 200 && r.data.key === KEY_GROUP && r.data.entry.term === '群话题', '主循环跨 key 写群小抄');
  r = await call({ key: 'subsystem:main', token: mainToken, action: 'read', targetKey: 'private:10086' }, { 'x-agent-token': mainToken });
  eq(r.status, 404, '主循环读一个合法短 key 但没文件 → 404（短 key 与微信会话 id 同规则）');
  eq(r.data.code, 'WECHAT_NOTE_NOT_FOUND', '没文件错误码');
  r = await call({ key: 'subsystem:main', token: mainToken, action: 'read', targetKey: 'qq:123456:group:123456' }, { 'x-agent-token': mainToken });
  eq(r.status, 400, '主循环拿 QQ 键 → 400 WECHAT_NOTE_KEY');
  eq(r.data.code, 'WECHAT_NOTE_KEY', 'QQ key 不在微信小抄命名空间');
  r = await call({ key: 'subsystem:main', token: mainToken, action: 'read', targetKey: 'wechat:acct:group:../x' }, { 'x-agent-token': mainToken });
  eq(r.status, 400, '主循环路径穿越 targetKey → 400');
  // 5.4 控制台只读
  r = await call({ key: 'console', action: 'list' }, {});
  ok(r.status === 200 && r.data.principal === 'console' && r.data.count >= 1, '控制台 list 可读');
  r = await call({ key: 'console', targetKey: KEY_OWNER, action: 'read' }, {});
  ok(r.status === 200 && r.data.ok === true && r.data.key === KEY_OWNER, '控制台 read 可读');
  r = await call({ key: 'console', targetKey: KEY_OWNER, action: 'append', term: 'a', meaning: 'b' }, {});
  eq(r.status, 403, '控制台写 → 403');
  eq(r.data.code, 'CONSOLE_READ_ONLY', '控制台只读错误码');
  // 5.5 其它角色令牌/伪造令牌拒绝
  r = await call({ key: KEY_OWNER, token: workToken, action: 'read' }, { 'x-agent-token': workToken });
  eq(r.status, 403, 'work 令牌读微信小抄 → 403');
  eq(r.data.code, 'AGENT_TOKEN_INVALID', '非微信/主循环令牌拒绝');
  r = await call({ key: KEY_OWNER, token: 'wxs_forged_token_00000000000000000000000000000000', action: 'read' }, { 'x-agent-token': 'wxs_forged_token_00000000000000000000000000000000' });
  eq(r.status, 403, '伪造会话令牌 → 403');
  // 5.6 轮换后旧 token 失效、新 token 可用
  const tokNew = svc.issueWechatSessionToken({ key: KEY_OWNER, characterId: 'char-a' });
  ok(tokNew.ok === true && tokNew.token !== tokOwner.token, '重签轮换出新令牌');
  r = await call({ key: KEY_OWNER, action: 'read' }, { 'x-agent-token': tokOwner.token });
  eq(r.status, 403, '旧会话令牌在轮换后失效');
  r = await call({ key: KEY_OWNER, action: 'read' }, { 'x-agent-token': tokNew.token });
  eq(r.status, 200, '新会话令牌可用');
  // 5.7 角色目录不符（令牌 characterId 在名册里找不到）→ 403，不回落当前角色
  const tokGhost = svc.issueWechatSessionToken({ key: KEY_OWNER, characterId: 'char-ghost' });
  r = await call({ key: KEY_OWNER, action: 'read' }, { 'x-agent-token': tokGhost.token });
  eq(r.status, 403, '会话令牌绑定角色不存在 → 403（不回落当前角色）');

  // ── 6. 注册/scope/TOOL_GENERATION ────────────────────────────────────────────
  const mcpSource = fs.readFileSync(path.join(ROOT, 'src', 'mcp-snowluma-safe.js'), 'utf8');
  ok(mcpSource.includes("'home_wechat_note'") && mcpSource.includes("agentApi('/api/wechat/note'"), 'MCP 注册 home_wechat_note 并走 /api/wechat/note');
  const toolDecl = /server\.tool\(\s*'home_wechat_note'\s*,[\s\S]{0,260}?\{/.exec(mcpSource);
  ok(Boolean(toolDecl), 'home_wechat_note 有 schema');
eq(TOOL_GENERATION, 17, 'P80-S6：TOOL_GENERATION 17（第七子系统「游戏」新增 home_game + 独立 mcp__game__*）');
  ok(HOME_TOOL_NAMES.includes('mcp__genzai__home_wechat_note'), 'home_wechat_note 在 HOME_TOOL_NAMES');
  ok(allowedToolFor('main', 'mcp__genzai__home_wechat_note') === true, 'main 可见 home_wechat_note');
  ok(allowedToolFor('wechat', 'mcp__genzai__home_wechat_note') === true, 'wechat 可见 home_wechat_note');
  for (const prof of ['qq', 'bili', 'paint', 'work', 'work-safe', 'work-danger', 'dev']) {
    ok(allowedToolFor(prof, 'mcp__genzai__home_wechat_note') === false, `${prof} 看不到 home_wechat_note`);
  }
  ok(qqAllowedToolFor('mcp__genzai__home_wechat_note') === false, 'QQ 看不到 home_wechat_note');
  ok(mcpToolInScope('wechat', 'home_wechat_note') === true && mcpToolInScope('main', 'home_wechat_note') === true, 'MCP scope 放行 main+wechat');
  ok(mcpToolInScope('qq', 'home_wechat_note') === false && mcpToolInScope('bili', 'home_wechat_note') === false, 'MCP scope 其它面拒绝');
  const noteSource = fs.readFileSync(path.join(ROOT, 'src', 'bridge', 'wechat', 'note-routes.js'), 'utf8');
  ok(!noteSource.includes('tokenStore'), '路由不直接读 tokenStore（只用 svc 校验）');
  ok(noteSource.includes('WECHAT_NOTE_SCOPE'), '路由有会话 key 绑定检查');

  console.log(`test-wechat-notes: ${checks} 项断言通过`);
} finally {
  cleanup();
}
