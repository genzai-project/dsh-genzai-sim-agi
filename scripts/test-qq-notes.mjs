#!/usr/bin/env node
/**
 * P55-R5：每个群/私聊一份会话技巧文件（`src/qq-notes.js`）。
 *
 * 钉住：
 *  · key 只认 group:<数字>/private:<数字>（全角冒号/大小写/前导 0 归一），路径穿越/非法 key 拒绝；
 *  · 路径固定 `<角色目录>/qq-notes/`，文件 group-<id>.md / private-<id>.md，索引 `_index.json`；
 *  · 文件格式：标题 + updatedAt + ## 词义/## 口癖/## 备注，每条 `词｜意思｜已确认/待确认｜日期`；
 *  · 上限 8KB / 200 条；原子写；删除进 `_archive/`；错误码 QQ_NOTE_*；
 *  · listNotes 空状态、索引重建、renderPromptLine 空/已确认/待确认/最多 3 条。
 * 运行：node scripts/test-qq-notes.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  NOTE_LIMITS, NOTE_SECTIONS, normalizeNoteKey, noteDir, noteFileName, notePath,
  readNote, writeNote, appendNote, removeNote, listNotes,
  renderPromptLine, parseNoteBody, serializeNote, noteStatusFor,
} from '../src/qq-notes.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

/** 捕获预期错误码；返回错误对象，没抛错返回 null。 */
function catchError(fn) {
  try { fn(); return null; } catch (error) { return error; }
}

function expectCode(fn, code, label) {
  const error = catchError(fn);
  ok(error?.code === code, label, error ? `实际 ${error.code}` : '没有抛错');
  return error;
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p55-qq-notes-'));
const chDir = path.join(tmpRoot, 'char-test');
fs.mkdirSync(chDir, { recursive: true });

try {
  // ── 1) key 归一 ────────────────────────────────────────────────────────────
  ok(normalizeNoteKey('group:123') === 'group:123', 'group:123 原样通过');
  ok(normalizeNoteKey('private:456') === 'private:456', 'private:456 原样通过');
  ok(normalizeNoteKey('  Group：0123  ') === 'group:123', '全角冒号/大小写/空格/前导 0 归一');
  ok(normalizeNoteKey('private： 0007') === 'private:7', '私聊全角冒号 + 前导 0 归一');
  expectCode(() => normalizeNoteKey(''), 'QQ_NOTE_KEY', '空 key → QQ_NOTE_KEY');
  expectCode(() => normalizeNoteKey('group:'), 'QQ_NOTE_KEY', 'group: 没数字 → QQ_NOTE_KEY');
  expectCode(() => normalizeNoteKey('group:abc'), 'QQ_NOTE_KEY', 'group:abc → QQ_NOTE_KEY');
  expectCode(() => normalizeNoteKey('qq:123'), 'QQ_NOTE_KEY', 'qq:123 不是合法前缀');
  expectCode(() => normalizeNoteKey('subsystem:main'), 'QQ_NOTE_KEY', '子系统 key 不能当技巧 key');
  expectCode(() => normalizeNoteKey('group:1/2'), 'QQ_NOTE_KEY', 'key 里有斜杠 → QQ_NOTE_KEY');
  expectCode(() => normalizeNoteKey('group:../../x'), 'QQ_NOTE_KEY', 'key 里有 .. → QQ_NOTE_KEY');
  expectCode(() => normalizeNoteKey('group:1\\..\\x'), 'QQ_NOTE_KEY', 'key 里有反斜杠 → QQ_NOTE_KEY');
  expectCode(() => normalizeNoteKey(`${'1'.repeat(80)}`), 'QQ_NOTE_KEY', '超长 key → QQ_NOTE_KEY');
  ok(noteStatusFor('QQ_NOTE_KEY') === 400 && noteStatusFor('QQ_NOTE_NOT_FOUND') === 404
    && noteStatusFor('QQ_NOTE_TOO_LARGE') === 413, '错误码 → HTTP 状态表');

  // ── 2) 路径与文件名 ────────────────────────────────────────────────────────
  ok(noteDir(chDir) === path.join(chDir, 'qq-notes'), '技巧目录 = <角色目录>/qq-notes');
  ok(noteFileName('group:123') === 'group-123.md', '群文件 group-123.md');
  ok(noteFileName('private:456') === 'private-456.md', '私聊文件 private-456.md');
  ok(notePath(chDir, 'group:123') === path.join(chDir, 'qq-notes', 'group-123.md'), 'notePath 落在 qq-notes 下');
  ok(!notePath(chDir, 'group:123').includes('..'), 'notePath 不含 ..');
  expectCode(() => notePath('', 'group:123'), 'QQ_NOTE_KEY', '空角色目录 → QQ_NOTE_KEY');
  const escape = catchError(() => notePath(chDir, 'group:1/../../escape'));
  ok(escape?.code === 'QQ_NOTE_KEY' && !String(escape?.message).includes(tmpRoot), '路径穿越被拒且不泄漏绝对路径');

  // ── 3) parse / serialize ──────────────────────────────────────────────────
  const sample = [
    '# group:1（测试群，可缺）',
    'updatedAt: 2026-12-06T14:00:00+08:00',
    '',
    '## 词义',
    '- yyds｜永远的神｜已确认｜2026-12-01',
    '- 绝绝子｜太厉害了｜待确认｜2026-12-06',
    '',
    '## 口癖',
    '- 小A｜说话带「草」｜情绪发泄｜已确认｜2026-12-02',
    '',
    '## 备注',
    '- 群规：晚上别刷屏',
    '',
  ].join('\n');
  const parsed = parseNoteBody(sample);
  ok(parsed.entries.length === 4, `解析出 4 条（实际 ${parsed.entries.length}）`);
  ok(parsed.updatedAt === '2026-12-06T14:00:00+08:00', '解析 updatedAt');
  ok(parsed.entries[0].section === 'word' && parsed.entries[0].status === 'confirmed', '词义第一条已确认');
  ok(parsed.entries[1].status === 'pending', '待确认不会被误判为已确认');
  ok(parsed.entries[2].section === 'habit' && parsed.entries[2].term === '小A', '口癖归到 habit 段');
  ok(parsed.entries[2].status === 'confirmed', 'DESIGN 口癖示例（状态在末格）也能读成已确认');
  ok(parsed.entries[3].section === 'note' && parsed.entries[3].term === '群规：晚上别刷屏', '备注段单字段行也能读');
  ok(parseNoteBody(sample.replace(/\n/g, '\r\n')).entries.length === 4, 'CRLF 正文兼容');
  ok(parseNoteBody(`\uFEFF${sample}`).entries.length === 4, 'BOM 正文兼容');
  ok(parseNoteBody('- 无段落的一行').entries[0].section === 'note', '没有 ## 时落备注段');
  expectCode(() => parseNoteBody(123), 'QQ_NOTE_PARSE', '非字符串正文 → QQ_NOTE_PARSE');
  expectCode(() => parseNoteBody('# a\n## 黑话\n- x｜y'), 'QQ_NOTE_PARSE', '未知段落 → QQ_NOTE_PARSE');
  expectCode(() => parseNoteBody('# a\n# b'), 'QQ_NOTE_PARSE', '两个标题 → QQ_NOTE_PARSE');

  const roundTrip = serializeNote({
    key: 'group:1',
    updatedAt: '2026-12-06T14:00:00+08:00',
    entries: [
      { section: 'word', term: 'yyds', meaning: '永远的神', status: 'confirmed', date: '2026-12-01' },
      { section: 'habit', term: '草', meaning: '感叹', status: 'pending', date: '2026-12-06' },
      { section: 'note', term: '别刷屏', meaning: '', status: 'pending', date: '' },
    ],
  });
  ok(roundTrip.startsWith('# group:1\n'), 'serialize 标题 = # key');
  ok(roundTrip.includes('## 词义') && roundTrip.includes('## 口癖') && roundTrip.includes('## 备注'), 'serialize 三段齐全');
  ok(roundTrip.includes('- yyds｜永远的神｜已确认｜2026-12-01'), 'serialize 固定 4 段格式');
  ok(roundTrip.includes('- 草｜感叹｜待确认｜2026-12-06'), 'serialize 待确认标签');
  ok(parseNoteBody(roundTrip).entries.length === 3, 'serialize → parse 往返条数一致');
  ok(NOTE_SECTIONS.map((item) => item.id).join(',') === 'word,habit,note', '段 id 顺序固定');

  // ── 4) write / read ───────────────────────────────────────────────────────
  const written = writeNote(chDir, 'group:123', sample);
  ok(written.ok === true && written.action === 'write', 'writeNote 返回 ok/action');
  ok(written.count === 4 && written.entries.length === 4, 'writeNote 条数 4');
  ok(fs.existsSync(notePath(chDir, 'group:123')), 'writeNote 落了 group-123.md');
  ok(fs.existsSync(path.join(noteDir(chDir), '_index.json')), 'writeNote 更新 _index.json');
  const read = readNote(chDir, 'group:123');
  ok(read.key === 'group:123' && read.file === 'group-123.md', 'readNote 回 key/相对文件名');
  ok(read.body.startsWith('# group:123\n'), 'readNote 标题归一成 # group:123');
  ok(read.count === 4 && read.chars === Buffer.byteLength(read.body, 'utf8'), 'readNote 条数/字节数');
  ok(!('path' in read) && !read.file.includes(tmpRoot), 'readNote 不返回绝对路径');
  const readMissing = catchError(() => readNote(chDir, 'private:999'));
  ok(readMissing?.code === 'QQ_NOTE_NOT_FOUND' && readMissing?.status === 404, '读不存在的 key → QQ_NOTE_NOT_FOUND/404');
  expectCode(() => writeNote(chDir, 'group:1', ''), 'QQ_NOTE_BODY', '空正文 → QQ_NOTE_BODY');
  expectCode(() => writeNote(chDir, 'group:1', '   \n\n'), 'QQ_NOTE_BODY', '纯空白正文 → QQ_NOTE_BODY');
  expectCode(() => writeNote(chDir, 'group:1', `# group:1\n${'x'.repeat(NOTE_LIMITS.maxBytes)}`),
    'QQ_NOTE_TOO_LARGE', '正文超 8KB → QQ_NOTE_TOO_LARGE');
  expectCode(() => writeNote(chDir, 'group:1', '# group:1\n## 乱写\n- a'), 'QQ_NOTE_PARSE', 'write 坏段落 → QQ_NOTE_PARSE');

  const tooMany = ['# group:1', 'updatedAt: 2026-12-06T00:00:00+08:00', '', '## 词义'];
  for (let index = 0; index < NOTE_LIMITS.maxEntries + 1; index += 1) {
    tooMany.push(`- a${index}｜`);
  }
  expectCode(() => writeNote(chDir, 'private:200', tooMany.join('\n')), 'QQ_NOTE_TOO_LARGE', '超 200 条 → QQ_NOTE_TOO_LARGE');

  expectCode(() => writeNote(chDir, 'group:1', `- ${'长'.repeat(NOTE_LIMITS.maxTerm + 1)}｜x`),
    'QQ_NOTE_BODY', '单条词超长 → QQ_NOTE_BODY');
  expectCode(() => writeNote(chDir, 'group:1', `- 词｜${'长'.repeat(NOTE_LIMITS.maxMeaning + 1)}`),
    'QQ_NOTE_BODY', '单条意思超长 → QQ_NOTE_BODY');

  // ── 5) append / 合并 ──────────────────────────────────────────────────────
  const appended = appendNote(chDir, 'group:777', {
    term: 'v50', meaning: '五十块', confirmed: false, section: 'word', now: new Date('2026-12-06T10:00:00+08:00'),
  });
  ok(appended.ok === true && appended.added === true && appended.merged === false, 'append 新增一条');
  ok(appended.count === 1 && appended.entry.status === 'pending', 'append 默认待确认');
  ok(appended.entry.date === '2026-12-06', 'append 记本地日期');
  ok(appended.updatedAt.startsWith('2026-12-06T'), 'append 更新 updatedAt');

  const merged = appendNote(chDir, 'group:777', {
    term: 'v50', meaning: '五十元', confirmed: true, section: 'word', now: new Date('2026-12-07T09:00:00+08:00'),
  });
  ok(merged.merged === true && merged.added === false, '同词 append 走合并');
  ok(merged.count === 1, '合并后不新增重复行');
  ok(merged.entry.meaning === '五十元' && merged.entry.status === 'confirmed', '合并更新意思/确认');
  ok(merged.entry.date === '2026-12-07', '合并刷新日期');

  const habit = appendNote(chDir, 'group:777', { term: '草', meaning: '感叹词', section: 'habit' });
  ok(habit.count === 2 && habit.entry.section === 'habit', 'append 口癖段');
  const noteEntry = appendNote(chDir, 'group:777', { term: '群规：晚上别刷屏', section: 'note' });
  ok(noteEntry.count === 3 && noteEntry.entry.section === 'note', 'append 备注段');
  ok(readNote(chDir, 'group:777').entries.some((entry) => entry.term === '草' && entry.section === 'habit'),
    '口癖能被 readNote 读回');

  expectCode(() => appendNote(chDir, 'group:777', { term: '' }), 'QQ_NOTE_BODY', 'append 空词 → QQ_NOTE_BODY');
  expectCode(() => appendNote(chDir, 'group:777', { term: 'x', section: 'bogus' }), 'QQ_NOTE_BODY', 'append 未知 section → QQ_NOTE_BODY');
  expectCode(() => appendNote(chDir, 'group:777', { term: '长'.repeat(NOTE_LIMITS.maxTerm + 1) }), 'QQ_NOTE_BODY', 'append 词超长 → QQ_NOTE_BODY');
  expectCode(() => appendNote(chDir, 'group:777', { term: 'x', meaning: '长'.repeat(NOTE_LIMITS.maxMeaning + 1) }), 'QQ_NOTE_BODY', 'append 意思超长 → QQ_NOTE_BODY');

  // 200 条后 append 拒绝
  const full = ['# private:201', 'updatedAt: 2026-12-06T00:00:00+08:00', '', '## 词义'];
  for (let index = 0; index < NOTE_LIMITS.maxEntries; index += 1) full.push(`- a${index}｜`);
  writeNote(chDir, 'private:201', full.join('\n'));
  expectCode(() => appendNote(chDir, 'private:201', { term: '再来一条' }), 'QQ_NOTE_TOO_LARGE', '满 200 条后再 append → QQ_NOTE_TOO_LARGE');

  // ── 6) remove / 归档 ──────────────────────────────────────────────────────
  appendNote(chDir, 'private:456', { term: '一', meaning: '1', confirmed: true, now: new Date('2026-12-06T10:00:00+08:00') });
  appendNote(chDir, 'private:456', { term: '二', meaning: '2', now: new Date('2026-12-06T10:01:00+08:00') });
  const removed = removeNote(chDir, 'private:456', { term: '一', now: new Date('2026-12-06T10:02:00+08:00') });
  ok(removed.ok === true && removed.count === 1 && removed.removed.term === '一', 'remove 删掉指定一条');
  ok(Boolean(removed.archived) && fs.existsSync(path.join(noteDir(chDir), '_archive', removed.archived)),
    'remove 先把旧内容归档到 _archive/');
  ok(fs.existsSync(notePath(chDir, 'private:456')), '还有剩余条时文件保留');

  const removedLast = removeNote(chDir, 'private:456', { term: '二', now: new Date('2026-12-06T10:03:00+08:00') });
  ok(removedLast.count === 0 && !fs.existsSync(notePath(chDir, 'private:456')), '删空后原文件移除');
  const archiveFiles = fs.readdirSync(path.join(noteDir(chDir), '_archive'));
  ok(archiveFiles.length >= 2, `归档不互相覆盖（${archiveFiles.length} 份）`);
  ok(archiveFiles.some((name) => name.endsWith('-private-456.md')), '归档文件名带原文件名');

  expectCode(() => removeNote(chDir, 'private:456', { term: '没有这条' }), 'QQ_NOTE_NOT_FOUND', '删不存在的词 → QQ_NOTE_NOT_FOUND');
  expectCode(() => removeNote(chDir, 'private:888', { term: 'x' }), 'QQ_NOTE_NOT_FOUND', '删不存在的文件 → QQ_NOTE_NOT_FOUND');
  expectCode(() => removeNote(chDir, 'private:456', { term: '' }), 'QQ_NOTE_BODY', 'remove 空词 → QQ_NOTE_BODY');

  // ── 7) list / 索引 ────────────────────────────────────────────────────────
  const emptyDir = path.join(tmpRoot, 'char-empty');
  fs.mkdirSync(emptyDir, { recursive: true });
  const emptyList = listNotes(emptyDir);
  ok(emptyList.ok === true && emptyList.count === 0 && emptyList.items.length === 0, '空目录 list 空状态');
  ok(!fs.existsSync(noteDir(emptyDir)), '空状态不创建 qq-notes 目录');

  const list = listNotes(chDir);
  ok(list.count >= 3, `list 列出已写文件（${list.count} 条）`);
  ok(list.items.every((item) => item.file && item.key && Number.isInteger(item.entries)), 'list 每项有 key/file/entries');
  ok(list.items.every((item) => !String(item.file).includes(tmpRoot)), 'list 不泄漏绝对路径');
  ok(list.items.some((item) => item.key === 'group:777' && item.entries === 3), 'list 条目数正确');
  ok(list.items.some((item) => Array.isArray(item.recent) && item.recent.length <= 3), 'list 带最近 3 个词');

  const indexFile = path.join(noteDir(chDir), '_index.json');
  const index = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  ok(index.version === 1 && index.items && index.items['group:777'], '索引 version/items 形状');
  ok(index.items['group:777'].file === 'group-777.md' && index.items['group:777'].terms === 3, '索引记录 file/条数');
  ok(typeof index.items['group:777'].updatedAt === 'string' && index.items['group:777'].chars > 0, '索引记录 updatedAt/chars');

  fs.unlinkSync(indexFile);
  const rebuilt = listNotes(chDir);
  ok(fs.existsSync(indexFile) && rebuilt.count >= 3, '索引丢失后 list 重建');
  fs.writeFileSync(path.join(noteDir(chDir), 'junk.md'), 'not a note', 'utf8');
  fs.writeFileSync(path.join(noteDir(chDir), '_archive', 'junk.md'), 'not a note', 'utf8');
  const afterJunk = listNotes(chDir);
  ok(afterJunk.count === rebuilt.count, 'list 忽略非 group-/private- 文件与 _archive');
  ok(!afterJunk.items.some((item) => item.key === 'junk'), 'junk 文件不进入索引');

  const corrupt = path.join(noteDir(chDir), 'group-999.md');
  fs.writeFileSync(corrupt, '# group:999\n## 黑话\n- x', 'utf8');
  const withCorrupt = listNotes(chDir);
  ok(withCorrupt.ok === true, '坏文件不拖垮 list');
  ok(!withCorrupt.items.some((item) => item.key === 'group:999'), '坏文件不进列表');
  fs.unlinkSync(corrupt);

  // ── 8) renderPromptLine ───────────────────────────────────────────────────
  ok(renderPromptLine(null) === '这个会话还没有技巧记录。', 'render 空状态');
  ok(renderPromptLine({ key: 'group:1', entries: [] }) === '这个会话还没有技巧记录。', 'render 0 条空状态');
  const line2 = renderPromptLine({
    key: 'group:1',
    entries: [
      { term: 'yyds', meaning: '永远的神', status: 'confirmed' },
      { term: '草', meaning: '感叹', status: 'pending' },
    ],
  });
  ok(line2.includes('group:1 有 2 条'), 'render 带 key 与条数');
  ok(line2.includes('yyds=永远的神') && line2.includes('草=待确认'), 'render 已确认给意思、待确认给标签');
  const line5 = renderPromptLine({
    key: 'private:2',
    entries: ['a', 'b', 'c', 'd', 'e'].map((term) => ({ term, meaning: '', status: 'confirmed' })),
  });
  ok(line5.includes('a=') && line5.includes('b=') && line5.includes('c=') && !line5.includes('d='), 'render 最多 3 条');
  ok(line5.includes('（+2）'), 'render 超出 3 条给 +N');
  ok(renderPromptLine({ key: 'group:1', entries: [{ term: 'x', meaning: '', status: 'confirmed' }] }).includes('（没写意思）'),
    'render 已确认但没意思给占位');

  // ── 9) 原子写与隐私 ───────────────────────────────────────────────────────
  const noteFiles = fs.readdirSync(noteDir(chDir)).filter((name) => name.endsWith('.tmp'));
  ok(noteFiles.length === 0, '写盘后没有残留 .tmp');
  const writeError = catchError(() => writeNote(chDir, 'group:123', '# group:123\n## 黑话'));
  ok(writeError && !String(writeError.message).includes(tmpRoot) && !String(writeError.hint).includes(tmpRoot),
    '错误消息不带绝对路径');
  ok(readNote(chDir, 'group:123').body.includes('yyds'), '多次写入后内容仍在');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-qq-notes 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-qq-notes 通过');
