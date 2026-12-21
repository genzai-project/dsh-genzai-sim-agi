#!/usr/bin/env node
/**
 * P52-R8：B站动作（评论/回复/发动态/分享）成功后的短时记忆。
 *
 * 钉住：四种格式、≤300 字、isSelf/她、幂等、动作正文无本机路径/令牌；
 *       以及接线契约：只在 --go 成功分支调用（dry-run/失败不写），reply-draft 只排队不写，
 *       分享退回文字动态时用 --no-memory 避免重复记。
 * 运行：node scripts/test-bili-action-memory.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPromptSource } from './lib/prompt-source.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-bili-action-'));
process.env.GENZAI_DATA_HOME = root;
const characters = path.join(root, 'characters');
const charDir = path.join(characters, 'char-test');
fs.mkdirSync(path.join(charDir, 'bili'), { recursive: true });
fs.writeFileSync(path.join(charDir, 'character.json'), JSON.stringify({ id: 'char-test', name: '小测' }));
fs.writeFileSync(path.join(characters, 'current.json'), JSON.stringify({ id: 'char-test', name: '小测' }));

const [memoryRecord, memory] = await Promise.all([
  import('../plugins/dsh-genzai-sim-agi/tools/lib/memory-record.mjs'),
  import('../src/memory-v2.js'),
]);
const { recordBiliActionMemory, formatBiliActionText } = memoryRecord;
const at = new Date(2026, 11, 5, 1, 0, 0).toISOString();
const readAll = () => memory.readShortTerm(charDir, { key: 'bili', hours: 24 * 365, maxEvents: 100 });

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel) => fs.readFileSync(path.join(here, '..', rel), 'utf8');

try {
  // ── 1. 四种格式 ────────────────────────────────────────────────────────────
  assert.equal(formatBiliActionText({ type: 'comment', targetTitle: '测试视频', text: '讲得清楚' }), '评论《测试视频》：讲得清楚');
  assert.equal(formatBiliActionText({ type: 'reply', targetTitle: '测试视频', text: '同意' }), '回复《测试视频》：同意');
  assert.equal(formatBiliActionText({ type: 'dynamic', text: '今天看了个片' }), '发动态：今天看了个片');
  assert.equal(formatBiliActionText({ type: 'share', targetTitle: '分享片', text: '这段值得看' }), '分享视频《分享片》：这段值得看');
  assert.equal(formatBiliActionText({ type: 'comment', targetTitle: '', text: '无标题' }), '评论《一条视频》：无标题');

  // ── 2. 评论：写入形状 + 幂等 ────────────────────────────────────────────────
  const comment = recordBiliActionMemory({
    type: 'comment', targetTitle: '测试视频', targetBvid: 'BV1xx411c7mD', text: '这句是我说的', at, id: '123456789',
  });
  assert.equal(comment.ok, true, JSON.stringify(comment));
  let records = readAll();
  assert.equal(records.length, 1);
  assert.equal(records[0].text, '评论《测试视频》：这句是我说的');
  assert.equal(records[0].key, 'bili');
  assert.equal(records[0].kind, 'bili');
  assert.equal(records[0].isSelf, true, '她做的事');
  assert.equal(records[0].speaker, '她');
  assert.equal(records[0].source, 'self');

  const dup = recordBiliActionMemory({
    type: 'comment', targetTitle: '测试视频', targetBvid: 'BV1xx411c7mD', text: '这句是我说的', at, id: '123456789',
  });
  assert.equal(dup.ok, true);
  assert.equal(dup.duplicate, true, '同 type+rpid 幂等');
  assert.equal(readAll().length, 1);

  // ── 3. 另外三种 + 互不串 id ─────────────────────────────────────────────────
  const reply = recordBiliActionMemory({ type: 'reply', targetTitle: '测试视频', text: '同意', at, id: '987654321' });
  const dynamic = recordBiliActionMemory({ type: 'dynamic', text: '今天看了个片，记一下', at, id: 'dyn-1' });
  const share = recordBiliActionMemory({ type: 'share', targetTitle: '分享片', targetBvid: 'BV1ab411T7i8', text: '这段值得看', at, id: 'dyn-2' });
  for (const [name, result] of [['reply', reply], ['dynamic', dynamic], ['share', share]]) {
    assert.equal(result.ok, true, `${name} 写入：${JSON.stringify(result)}`);
  }
  records = readAll();
  assert.equal(records.length, 4, '四次动作四条记录（同 id 只一条）');
  assert.ok(records.some((item) => item.text === '回复《测试视频》：同意'));
  assert.ok(records.some((item) => item.text === '发动态：今天看了个片，记一下'));
  assert.ok(records.some((item) => item.text === '分享视频《分享片》：这段值得看'));
  // 同 type 不同 id 各自一条。
  recordBiliActionMemory({ type: 'comment', targetTitle: '别的片', text: '第二条', at, id: '222' });
  assert.equal(readAll().length, 5);

  // ── 4. 上限 / 路径 / 令牌 ───────────────────────────────────────────────────
  const long = recordBiliActionMemory({
    type: 'comment', targetTitle: '长标题'.repeat(30), at, id: 'long-1',
    text: `${'说'.repeat(600)} D:\\secret\\board.jpg token=abcd1234 /data/shots/x.json`,
  });
  assert.equal(long.ok, true, JSON.stringify(long));
  const longRecord = readAll().find((item) => String(item.text).includes('长标题'));
  assert.ok(longRecord && longRecord.text.length <= 300, `动作记录 ≤300（实际 ${longRecord?.text.length}）`);
  assert.doesNotMatch(longRecord.text, /[A-Za-z]:\\|secret|token=abcd|shots[\\/]/, longRecord.text);

  // 空正文不写。
  const empty = recordBiliActionMemory({ type: 'comment', targetTitle: 'x', text: '   ', at, id: 'empty-1' });
  assert.equal(empty.ok, false);
  assert.equal(empty.skipped, 'empty');

  // ── 5. 接线契约：只在 --go 成功分支调用；dry-run/失败不写；私信不重复 ─────────
  const commentSrc = read('plugins/dsh-genzai-sim-agi/tools/commands/comment.mjs');
  const dynamicSrc = read('plugins/dsh-genzai-sim-agi/tools/commands/dynamic.mjs');
  const shareSrc = read('plugins/dsh-genzai-sim-agi/tools/commands/share-dynamic.mjs');
  const draftSrc = read('plugins/dsh-genzai-sim-agi/tools/commands/reply-draft.mjs');
  const callAt = (src) => src.indexOf('recordBiliActionMemory({');
  for (const [name, src] of [['comment', commentSrc], ['dynamic', dynamicSrc], ['share', shareSrc]]) {
    assert.ok(callAt(src) > 0, `${name} 没有接 recordBiliActionMemory`);
  }
  assert.ok(callAt(commentSrc) > commentSrc.indexOf('if (out.code === 0)') && callAt(commentSrc) > commentSrc.indexOf('if (dry)'),
    '评论只在 --go 成功分支写');
  assert.ok(callAt(dynamicSrc) > dynamicSrc.indexOf('if (isDry)') && callAt(dynamicSrc) > dynamicSrc.indexOf('if (out.code === 0)'),
    '动态只在 --go 成功分支写');
  assert.ok(callAt(shareSrc) > shareSrc.indexOf('if (dry)') && callAt(shareSrc) > shareSrc.indexOf('if (!dynId)'),
    '分享只在真正发出去之后写');
  assert.ok(dynamicSrc.includes("args.has('no-memory')") && shareSrc.includes("'--no-memory'"),
    '分享退回文字动态时不重复记“发动态”');
  assert.ok(!draftSrc.includes('recordBiliActionMemory'), 'reply-draft 只排队，不直接写短时');
  assert.ok(draftSrc.includes("biliState('pending-replies.json')"), 'reply-draft 仍只写待审队列');

  // ── 6. 不新增工具/记忆层：只有 home_memory_deep 的 add-long 提示 ────────────
  assert.ok(!/recordBiliActionMemory|bili-action/.test(readPromptSource()), '提示词不出现内部实现名');
  assert.ok(readPromptSource().includes('home_memory_deep(add-long)'), '提示词用现有工具');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

console.log('✅ test-bili-action-memory: 全部通过');
