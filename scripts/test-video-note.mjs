// P53-R10：音乐笔记（notes.jsonl）+ B站 短时（recordBiliMusicNote）——脱敏/上限/去重。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-video-note-'));
if (!TMP.startsWith(os.tmpdir())) throw new Error(`临时目录越界：${TMP}`);
process.env.GENZAI_DATA_HOME = TMP;
process.env.GENZAI_VIDEO_ROOT = path.join(TMP, 'video-root');
const charId = 'char-note-test';
fs.mkdirSync(path.join(TMP, 'characters', charId), { recursive: true });
fs.writeFileSync(path.join(TMP, 'characters', charId, 'character.json'), JSON.stringify({ id: charId, name: '小测' }));
fs.writeFileSync(path.join(TMP, 'characters', 'current.json'), JSON.stringify({ id: charId, name: '小测' }));

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

const notes = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/music-notes.mjs');
const memory = await import('../plugins/dsh-genzai-sim-agi/tools/lib/memory-record.mjs');

const noteFile = path.join(TMP, 'video', 'music', 'notes.jsonl');

try {
  // ── 1. 脱敏 / 截断 ─────────────────────────────────────────────────────
  {
    const long = '听'.repeat(700);
    const safe = notes.sanitizeNote(long);
    ok(safe.length === 500 && safe.endsWith('…'), '笔记截到 500 字', String(safe.length));
    const dirty = notes.sanitizeNote('这段在 D:\\secret\\a.txt 里，token=abcdef1234567890，https://x.com/a?b=c 也删掉');
    ok(!dirty.includes('D:\\secret'), '去本机路径');
    ok(!dirty.includes('?b=c'), '去 URL 查询串');
    ok(!dirty.includes('token=abcdef'), '打码 token');
    ok(dirty.includes('https://x.com/a'), '保留 URL 主机/路径');
    ok(notes.sanitizeNote('') === '', '空笔记为空');
  }

  // ── 2. append / read / 去重 ────────────────────────────────────────────
  {
    const h1 = notes.materialsHash('材料A');
    const h2 = notes.materialsHash('材料B');
    ok(h1 === notes.materialsHash('材料A') && h1 !== h2, '材料 hash 稳定');
    const first = notes.appendMusicNote({ sourceId: 'BV1', title: '歌一', note: '听懂了温柔', model: 'm1', materialsHash: h1, file: noteFile });
    ok(first.ok === true && first.duplicate === false, '第一条写入');
    const dup = notes.appendMusicNote({ sourceId: 'BV1', title: '歌一', note: '听懂了温柔', model: 'm1', materialsHash: h1, file: noteFile });
    ok(dup.ok === true && dup.duplicate === true, '同源 + 同材料 hash 去重');
    const second = notes.appendMusicNote({ sourceId: 'BV2', title: '歌二', note: '听懂了热烈', model: 'm1', materialsHash: h2, file: noteFile });
    ok(second.ok === true && second.duplicate === false, '不同材料可写');
    const recent = notes.readMusicNotes({ file: noteFile, limit: 3 });
    ok(recent.length === 2 && recent[0].sourceId === 'BV2' && recent[1].sourceId === 'BV1', '最近笔记最新在前');
    ok(recent.every((item) => item.note.length <= 500), '笔记都不超过 500');
    const raw = fs.readFileSync(noteFile, 'utf8');
    ok(raw.trim().split('\n').length === 2, '去重没有重复行');
    ok(!raw.includes('材料A') && !raw.includes('材料B'), '文件里没有材料原文');
    ok(fs.existsSync(noteFile) && !raw.includes('D:\\'), 'notes 文件不含本机路径');
  }

  // ── 2b. 模型感知去重：换模型可重写同一首，同模型仍去重 ─────────────────
  {
    const file = path.join(TMP, 'video', 'music', 'notes-model.jsonl');
    const h = notes.materialsHash('材料M');
    const a = notes.appendMusicNote({ sourceId: 'BV9', title: '歌九', note: 'm1 的理解', model: 'm1', materialsHash: h, file });
    const b = notes.appendMusicNote({ sourceId: 'BV9', title: '歌九', note: 'm2 的理解', model: 'm2', materialsHash: h, file });
    ok(a.ok === true && a.duplicate === false, 'm1 首次写入');
    ok(b.ok === true && b.duplicate === false, '换 m2 可重写同一首');
    const c = notes.appendMusicNote({ sourceId: 'BV9', title: '歌九', note: 'm2 的理解', model: 'm2', materialsHash: h, file });
    ok(c.ok === true && c.duplicate === true, '同 m2 再写仍去重');
    const recent = notes.readMusicNotes({ file, limit: 5 });
    ok(recent.length === 2 && recent.some((item) => item.model === 'm2'), '两条记录、m2 在内');
  }

  // ── 3. B站 短时：≤500、无路径、去重 ───────────────────────────────────
  {
    const text = memory.formatBiliMusicNote({
      sourceId: 'BV1', title: '哪里都是你',
      note: '在 D:\\cache\\x.wav 里听到钢琴，token=abc 不该出现。',
    });
    ok(text.startsWith('在 B站 听懂了《哪里都是你》：'), '短时前缀正确');
    ok(text.length <= 500, '短时 ≤500', String(text.length));
    ok(!text.includes('D:\\cache'), '短时不含本机路径');
    ok(!text.includes('token=abc'), '短时不含 token');
    const first = memory.recordBiliMusicNote({ sourceId: 'BV1', title: '哪里都是你', note: '听懂了钢琴与思念' });
    ok(first.ok === true, '短时写入', JSON.stringify(first).slice(0, 200));
    const again = memory.recordBiliMusicNote({ sourceId: 'BV1', title: '哪里都是你', note: '听懂了钢琴与思念' });
    ok(again.ok === true && again.duplicate === true, '同一天同笔记去重');
    const files = [];
    (function walk(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else files.push(full);
      }
    })(path.join(TMP, 'characters', charId));
    const joined = files.filter((file) => /\.(jsonl|json)$/i.test(file))
      .map((file) => fs.readFileSync(file, 'utf8')).join('\n');
    ok(joined.includes('听懂了钢琴与思念'), '短时正文落盘');
    ok(!joined.includes('D:\\cache') && !joined.includes('token=abc'), '短时文件不含路径/token');
  }
} finally {
  console.log(`将删除临时目录：${TMP}`);
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`✅ test-video-note: ${passed} 项断言通过`);
