// P43-R6：回收站（只移动/恢复冲突加 -2/路径守卫/参考图索引）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { movePaintFileToTrash, restorePaintFile, paintTrashDir } from '../src/paint-trash.js';
import {
  savePaintReference, listPaintReferences, removePaintReferenceEntry, restorePaintReferenceEntry,
} from '../src/paint-inbox.js';

let pass = 0;
function ok(cond, label) { assert.ok(cond, label); pass += 1; }

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-paint-trash-'));
const output = path.join(tmp, 'out');
const inbox = path.join(tmp, 'inbox');
const now = new Date(2026, 10, 30, 15, 0, 0).getTime();
const day = path.join(output, '2026-11-30');

function makeFile(name, { sidecar = true } = {}) {
  const file = path.join(day, name);
  fs.mkdirSync(day, { recursive: true });
  fs.writeFileSync(file, PNG);
  if (sidecar) fs.writeFileSync(`${file}.json`, JSON.stringify({ version: 2, kind: 'image', mediaType: 'image' }));
  return file;
}

try {
  // 1) 成片移入回收站（连 sidecar）
  {
    const file = makeFile('小测_001.png');
    const moved = movePaintFileToTrash({ root: output, file, now });
    ok(moved.ok === true && moved.sidecar === true, '成片 + sidecar 移入回收站');
    ok(!fs.existsSync(file) && !fs.existsSync(`${file}.json`), '原位置文件/ sidecar 都没了');
    ok(fs.existsSync(moved.to) && fs.existsSync(`${moved.to}.json`), '回收站里有文件/sidecar');
    ok(paintTrashDir(output, now) === path.dirname(moved.to), '回收站按 _trash/日期 分目录');
    ok(path.basename(moved.to) === '小测_001.png', '回收站保留原名');

    // 2) 恢复回原路径
    const restored = restorePaintFile({ trashPath: moved.to, targetPath: file });
    ok(restored.ok === true && restored.to === file && restored.renamed === false, '恢复回原路径');
    ok(fs.existsSync(file) && fs.existsSync(`${file}.json`), '恢复后文件 + sidecar 都在');
    ok(!fs.existsSync(moved.to), '回收站条目已移走');

    // 3) 冲突：原位置又有文件 → 自动加 -2
    fs.writeFileSync(file, PNG);
    const moved2 = movePaintFileToTrash({ root: output, file, now });
    ok(moved2.ok === true, '第二次移入');
    fs.writeFileSync(file, PNG);
    const restored2 = restorePaintFile({ trashPath: moved2.to, targetPath: file });
    ok(restored2.ok === true && restored2.renamed === true && path.basename(restored2.to) === '小测_001-2.png',
      '恢复冲突自动加 -2');
    ok(fs.existsSync(restored2.to), '冲突恢复的文件存在');
  }

  // 4) 路径守卫/缺文件/不在回收站
  {
    const outside = path.join(tmp, 'outside.png');
    fs.writeFileSync(outside, PNG);
    const blocked = movePaintFileToTrash({ root: output, file: outside, now });
    ok(blocked.ok === false && blocked.code === 'PAINT_TRASH_OUTSIDE', '成片目录外的文件拒绝移入');
    const missing = movePaintFileToTrash({ root: output, file: path.join(day, '没_001.png'), now });
    ok(missing.ok === false && missing.code === 'PAINT_TRASH_NOT_FOUND', '不存在的文件给 PAINT_TRASH_NOT_FOUND');
    const notTrash = restorePaintFile({ trashPath: outside, targetPath: path.join(day, 'x.png') });
    ok(notTrash.ok === false && notTrash.code === 'PAINT_TRASH_NOT_IN_TRASH', '不在 _trash 里的文件不能恢复');
  }

  // 5) 参考图：索引摘掉/恢复；同名冲突恢复后索引指向新路径
  {
    const config = { subsystems: { paint: { inboxDir: inbox, outputDir: output } } };
    const saved = savePaintReference({ buffer: PNG, filename: '参考.png', source: 'QQ', character: '小测', config, now });
    ok(saved.ok === true, '先存一张参考图');
    ok(listPaintReferences({ config, limit: 50 }).length === 1, '参考图库有 1 条');
    const moved = movePaintFileToTrash({ root: inbox, file: saved.path, now });
    ok(moved.ok === true, '参考图移入回收站');
    const removed = removePaintReferenceEntry({ config, path: moved.from });
    ok(removed.ok === true && removed.removed === 1, '索引摘掉这一条');
    ok(listPaintReferences({ config, limit: 50 }).length === 0, '参考图库看不到已移走的那张');
    // 恢复时原位置占用 → -2，索引应指向新路径
    fs.mkdirSync(path.dirname(saved.path), { recursive: true });
    fs.writeFileSync(saved.path, PNG);
    const restored = restorePaintFile({ trashPath: moved.to, targetPath: saved.path });
    ok(restored.ok === true && restored.renamed === true, '参考图恢复冲突加 -2');
    const entry = {
      sha256: saved.sha256, path: restored.to, source: 'QQ', character: '小测',
      at: new Date(now).toISOString(), bytes: PNG.length, mime: 'image/png', width: 1, height: 1, caption: '',
    };
    const readded = restorePaintReferenceEntry({ config, entry });
    ok(readded.ok === true && readded.path === restored.to, '索引恢复到新路径');
    const list = listPaintReferences({ config, limit: 50 });
    ok(list.length === 1 && list[0].path === restored.to, '参考图库重新看到恢复的那张');
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`✅ test-paint-trash：${pass} 项通过`);
