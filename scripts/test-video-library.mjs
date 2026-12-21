// P54-R5：本地片库/合集/搜索（gate）。
// 全部在临时数据根里跑；ffprobe 用注入 probe；不碰真实 data/、不联网。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-video-library-'));
const TMP_GUARD = path.join(os.tmpdir(), 'genzai-video-library-');
if (!DATA.startsWith(TMP_GUARD)) throw new Error(`临时目录越界：${DATA}`);
process.env.GENZAI_DATA_HOME = DATA;
const VIDEO = path.join(DATA, 'video');
const VIDEOS = path.join(VIDEO, 'videos');
const LIB = path.join(VIDEO, 'library.json');
fs.mkdirSync(VIDEOS, { recursive: true });
fs.mkdirSync(path.join(VIDEO, 'shots', 'covers'), { recursive: true });

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exitCode = 1; }
  else passed += 1;
}
const write = (file, content) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); return file; };
const writeVideo = (name, text = name) => write(path.join(VIDEOS, name), text);
const localDate = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
};

const {
  LIBRARY_VERSION, libraryFile, libraryTrashFile, libraryTrashDir, isInsideVideosDir,
  emptyLibrary, normalizeLibrary, readLibrary, searchLibrary, scanLocal, addFromWatch,
  tagLibraryItem, collectLibraryItem, createLibraryCollection, removeLibraryItem, libraryStats,
} = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/library.mjs');
const { parseLibraryArgs, runLibraryCli } = await import('../plugins/dsh-genzai-sim-agi/tools/commands/video-library.mjs');

const FIXED = Date.UTC(2026, 11, 6, 3, 0, 0);
const now = () => FIXED;
const probe = (file) => ({ ok: true, duration: /b\.mkv$/.test(file) ? 20 : 12.5, width: 1280, height: 720 });

try {
  // ── 1) 空片库 / 归一化 ──
  {
    ok(LIBRARY_VERSION === 1, '片库版本 1');
    ok(libraryFile() === LIB, 'library.json 在 data/video 根');
    const empty = readLibrary();
    ok(empty.ok === true && empty.empty === true && empty.data.items.length === 0, '没有文件 = 空片库');
    ok(emptyLibrary(now).version === 1 && Array.isArray(emptyLibrary(now).collections), 'emptyLibrary 形状');
    ok(isInsideVideosDir(path.join(VIDEOS, 'a.mp4')), 'videos 根内路径放行');
    ok(!isInsideVideosDir(path.join(VIDEO, 'shots', 'x.jpg')), 'videos 根外路径拒绝');
    const normalized = normalizeLibrary({
      items: [
        { id: 'a', kind: 'local', file: 'videos/a.mp4', title: 'A', tags: ['x', 'x'], collections: ['c1'] },
        { id: 'a', kind: 'local', file: 'videos/dup.mp4' },
        { id: 'b', kind: 'bili', bvid: 'BV1YheXzrEAw', title: 'B' },
        { id: 'bad', kind: 'other' },
        { id: 'bad2', kind: 'local', file: '' },
      ],
      collections: [{ id: 'c1', name: '合集', items: ['a'] }, { id: 'c1', name: '重复' }],
      scans: { lastAt: 7, found: 2, added: 1 },
    }, now);
    ok(normalized.items.length === 2 && normalized.items[0].tags.length === 1, '归一化过滤坏条目/去重 id/tags');
    ok(normalized.collections.length === 1 && normalized.scans.lastAt === 7, '合集去重 + scans 保留');
    let threw = false;
    try { normalizeLibrary(null); } catch (error) { threw = error.code === 'LIBRARY_READ'; }
    ok(threw, '坏结构 normalize → LIBRARY_READ');
  }

  // ── 2) scan 幂等 / sidecar / 消失标 missing / 恢复 ──
  {
    writeVideo('a.mp4');
    writeVideo('b.mkv');
    writeVideo('ignore.txt');
    write(path.join(VIDEOS, 'a.json'), JSON.stringify({ title: 'A 片', tags: ['AI歌', '旅途'], note: 'sidecar 笔记' }));
    const first = scanLocal({ probe, ffmpeg: 'ffmpeg', now });
    ok(first.ok === true && first.found === 2 && first.added === 2, 'scan 找到 2 个视频（忽略 txt）');
    const a = first.items.find((item) => item.file === 'videos/a.mp4');
    ok(Boolean(a) && a.title === 'A 片' && a.tags.includes('AI歌') && a.note === 'sidecar 笔记', 'sidecar 覆盖 title/tags/note');
    ok(a.durationSec === 12.5 && a.sizeBytes > 0 && a.kind === 'local', 'scan 写时长/大小/kind');
    ok(/^lib-l-[0-9a-f]{10}$/.test(a.id) && a.addedAt === FIXED && a.lastOpenedAt === 0, '本地 id/时间戳');
    const second = scanLocal({ probe, ffmpeg: 'ffmpeg', now });
    ok(second.added === 0 && second.total === 2 && second.items.find((item) => item.file === 'videos/a.mp4').id === a.id, 'scan 幂等（同 file 同 id）');

    fs.rmSync(path.join(VIDEOS, 'b.mkv'));
    const missing = scanLocal({ probe, ffmpeg: 'ffmpeg', now });
    const b = missing.items.find((item) => item.file === 'videos/b.mkv');
    ok(missing.missing === 1 && b?.missingAt === FIXED, '文件消失只标 missingAt，不删条目');
    const missingAgain = scanLocal({ probe, ffmpeg: 'ffmpeg', now });
    ok(missingAgain.missing === 0 && missingAgain.items.find((item) => item.file === 'videos/b.mkv')?.missingAt === FIXED, '已 missing 的条目不重复计时');
    writeVideo('b.mkv');
    const restored = scanLocal({ probe, ffmpeg: 'ffmpeg', now });
    ok(!restored.items.find((item) => item.file === 'videos/b.mkv')?.missingAt, '文件恢复后清 missingAt');

    write(path.join(VIDEOS, 'b.json'), '{bad json');
    const badSide = scanLocal({ probe, ffmpeg: 'ffmpeg', now });
    ok(badSide.ok === true && badSide.warnings.some((warning) => /sidecar/.test(warning)), '坏 sidecar 只警告不失败');
    fs.rmSync(path.join(VIDEOS, 'b.json'));
  }

  // ── 3) add-watch：只存元数据 + cover ──
  {
    const bvid = 'BV1YheXzrEAw';
    write(path.join(VIDEO, 'shots', 'covers', `${bvid}.jpg`), Buffer.from([0xff, 0xd8, 0xff]));
    const rows = [{ at: '2026-12-06T02:00:00.000Z', bvid, title: '哪个是AI？', duration: 25 }];
    const added = addFromWatch(bvid, { rows, now });
    ok(added.ok === true && added.added === true && added.item.kind === 'bili', 'add-watch 新增 B站 条目', JSON.stringify(added));
    ok(added.item.title === '哪个是AI？' && added.item.durationSec === 25 && added.item.sizeBytes === 0, 'add-watch 只存 title/duration');
    ok(added.item.cover === `shots/covers/${bvid}.jpg`, 'cover 用已有封面相对路径');
    ok(added.item.id === `lib-b-${bvid}` && added.item.lastOpenedAt === Date.parse(rows[0].at), 'B站 id + lastOpenedAt');
    tagLibraryItem(added.item.id, ['AI'], { now });
    const again = addFromWatch(bvid, { rows, now });
    ok(again.ok === true && again.added === false && again.item.tags.includes('AI'), '再次 add-watch 更新元数据、保留标签');
    ok(addFromWatch('not-a-bv', { rows, now }).code === 'LIBRARY_ID', '非法 BV → LIBRARY_ID');
    ok(addFromWatch('BV1zzzzzzzzz', { rows, now }).code === 'LIBRARY_NOT_FOUND', '观看历史没有 → LIBRARY_NOT_FOUND');
  }

  // ── 4) 搜索 AND / 标签 / 合集 ──
  {
    const all = searchLibrary({});
    ok(all.ok === true && all.items.length >= 3, 'search 无过滤返回全部');
    ok(searchLibrary({ q: 'ai' }).items.some((item) => item.bvid === 'BV1YheXzrEAw'), 'q 大小写不敏感');
    ok(searchLibrary({ q: 'sidecar 笔记' }).items.some((item) => item.file === 'videos/a.mp4'), 'q 命中 note');
    ok(searchLibrary({ tag: 'ai歌' }).items.some((item) => item.file === 'videos/a.mp4'), 'tag 大小写不敏感精确命中');
    ok(searchLibrary({ tag: 'AI' }).items.some((item) => item.kind === 'bili'), 'B站 标签过滤');
    ok(searchLibrary({ kind: 'local' }).items.every((item) => item.kind === 'local'), 'kind=local');
    ok(searchLibrary({ kind: 'bili' }).items.every((item) => item.kind === 'bili'), 'kind=bili');
    ok(searchLibrary({ kind: 'x' }).code === 'LIBRARY_ID', '非法 kind → LIBRARY_ID');

    const col = createLibraryCollection('周末看', { now });
    ok(col.ok === true && col.collection.name === '周末看' && col.duplicate === false, '新建合集');
    const dup = createLibraryCollection('周末看', { now });
    ok(dup.ok === true && dup.duplicate === true && dup.collection.id === col.collection.id, '同名合集不重复建');
    ok(createLibraryCollection('', { now }).code === 'LIBRARY_COLLECTION', '空合集名 → LIBRARY_COLLECTION');

    const localA = searchLibrary({ q: 'A 片' }).items[0];
    const put = collectLibraryItem(localA.id, '周末看', { now });
    ok(put.ok === true && put.collection.items.includes(localA.id) && put.item.collections.includes(put.collection.id), 'collect 双向写入');
    ok(searchLibrary({ collection: '周末看' }).items.some((item) => item.id === localA.id), '按合集名过滤');
    ok(searchLibrary({ collection: put.collection.id }).items.some((item) => item.id === localA.id), '按合集 id 过滤');
    ok(searchLibrary({ collection: '周末看', kind: 'bili' }).items.length === 0, '合集 + kind 是 AND');
    ok(collectLibraryItem(localA.id, '不存在', { now }).code === 'LIBRARY_COLLECTION', '合集不存在 → LIBRARY_COLLECTION');

    const tagged = tagLibraryItem(localA.id, ['旅途'], { now });
    ok(tagged.ok === true && tagged.tags.includes('旅途'), 'tag add');
    const set = tagLibraryItem(localA.id, ['新标签'], { mode: 'set', now });
    ok(set.tags.length === 1 && set.tags[0] === '新标签', 'tag set 替换');
    const removed = tagLibraryItem(localA.id, ['新标签'], { mode: 'remove', now });
    ok(removed.ok === true && removed.tags.length === 0, 'tag remove');
    ok(tagLibraryItem(localA.id, '', { now }).code === 'LIBRARY_ID', '空标签 → LIBRARY_ID');
    ok(tagLibraryItem(localA.id, ['x'], { mode: 'bad', now }).code === 'LIBRARY_ID', '坏 mode → LIBRARY_ID');
    ok(tagLibraryItem('missing-id', ['x'], { now }).code === 'LIBRARY_NOT_FOUND', 'tag 不存在的 id → LIBRARY_NOT_FOUND');
  }

  // ── 5) remove：本地进 trash / B站 进元数据 trash / 路径穿越 ──
  {
    const localItem = searchLibrary({ kind: 'local' }).items.find((item) => item.file === 'videos/a.mp4');
    const targetFile = path.join(VIDEOS, 'a.mp4');
    const rem = removeLibraryItem(localItem.id, { now });
    ok(rem.ok === true && rem.trash === 'file' && rem.movedTo.includes(`trash${path.sep}${localDate(FIXED)}`), '本地 remove 移到 trash/<YYYYMMDD>');
    ok(!fs.existsSync(targetFile) && fs.existsSync(rem.movedTo), '本地文件真的移走（不是硬删）');
    ok(readLibrary().data.items.every((item) => item.id !== localItem.id), 'remove 后条目从片库移除');
    ok(libraryStats().collections === 1, '合集保留');

    const biliItem = searchLibrary({ kind: 'bili' }).items[0];
    const remBili = removeLibraryItem(biliItem.id, { now });
    ok(remBili.ok === true && remBili.trash === 'metadata', 'B站 remove 只写元数据');
    const trashFile = libraryTrashFile(FIXED);
    const trash = JSON.parse(fs.readFileSync(trashFile, 'utf8'));
    ok(trash.entries.some((entry) => entry.bvid === biliItem.bvid), 'library-trash-<date>.json 有元数据');
    ok(readLibrary().data.items.every((item) => item.id !== biliItem.id), 'B站 条目从片库移除');

    // 路径穿越：手写一份坏条目，remove 必须拒绝且不碰外部文件。
    const secret = write(path.join(DATA, 'secret.mp4'), 'secret');
    const raw = JSON.parse(fs.readFileSync(LIB, 'utf8'));
    raw.items.push({ id: 'lib-l-bad', kind: 'local', file: 'videos/../secret.mp4', title: 'bad' });
    write(LIB, JSON.stringify(raw));
    const bad = removeLibraryItem('lib-l-bad', { now });
    ok(bad.ok === false && bad.code === 'LIBRARY_PATH', '路径穿越 → LIBRARY_PATH');
    ok(fs.existsSync(secret), '路径穿越没有移动外部文件');
    const raw2 = JSON.parse(fs.readFileSync(LIB, 'utf8'));
    raw2.items = raw2.items.filter((item) => item.id !== 'lib-l-bad');
    write(LIB, JSON.stringify(raw2));

    // 文件缺失的本地条目 remove 给 LIBRARY_FILE。
    const raw3 = JSON.parse(fs.readFileSync(LIB, 'utf8'));
    raw3.items.push({ id: 'lib-l-gone', kind: 'local', file: 'videos/gone.mp4', title: 'gone' });
    write(LIB, JSON.stringify(raw3));
    ok(removeLibraryItem('lib-l-gone', { now }).code === 'LIBRARY_FILE', '本地文件不在了 → LIBRARY_FILE');
    const raw4 = JSON.parse(fs.readFileSync(LIB, 'utf8'));
    raw4.items = raw4.items.filter((item) => item.id !== 'lib-l-gone');
    write(LIB, JSON.stringify(raw4));
    ok(removeLibraryItem('nope', { now }).code === 'LIBRARY_NOT_FOUND', 'remove 不存在 → LIBRARY_NOT_FOUND');
  }

  // ── 6) 坏 JSON / 原子写失败 ──
  {
    const before = fs.readFileSync(LIB, 'utf8');
    write(LIB, '{bad json');
    const bad = readLibrary();
    ok(bad.ok === false && bad.code === 'LIBRARY_READ', '坏 JSON → LIBRARY_READ');
    ok(searchLibrary({}).code === 'LIBRARY_READ', '坏 JSON 时 search 也报 LIBRARY_READ');
    ok(scanLocal({ probe, ffmpeg: 'ffmpeg', now }).code === 'LIBRARY_READ', '坏 JSON 时 scan 不覆盖');
    ok(fs.readFileSync(LIB, 'utf8') === '{bad json', '坏 JSON 保持原样');
    write(LIB, before);
    const failWrite = scanLocal({ probe, ffmpeg: 'ffmpeg', now, atomicWrite: () => { throw new Error('disk full'); } });
    ok(failWrite.ok === false && failWrite.code === 'LIBRARY_WRITE', '原子写失败 → LIBRARY_WRITE');
    ok(readLibrary().ok === true, '原子写失败不改片库');
  }

  // ── 7) CLI 参数/输出 ──
  {
    const legacy = parseLibraryArgs(['--json']);
    ok(legacy.ok === true && legacy.action === 'legacy' && legacy.json === true, 'CLI 只有 --json → legacy');
    const list = parseLibraryArgs(['list', '--q', 'A', '--kind', 'local', '--json']);
    ok(list.ok === true && list.action === 'list' && list.q === 'A' && list.kind === 'local' && list.json === true, 'CLI list 参数');
    const tag = parseLibraryArgs(['tag', 'lib-l-x', '--tags', 'a,b', '--mode', 'set']);
    ok(tag.ok === true && tag.action === 'tag' && tag.tags === 'a,b' && tag.mode === 'set', 'CLI tag 参数');
    ok(parseLibraryArgs(['remove', 'x', '--bad']).code === 'LIBRARY_ID', 'CLI 未知参数 → LIBRARY_ID');

    const legacyRun = await runLibraryCli({ argv: ['--json'] });
    ok(legacyRun.ok === true, 'CLI legacy --json 可执行');
    const legacyPayload = JSON.parse(legacyRun.text.join('\n'));
    ok(typeof legacyPayload.root === 'string' && Array.isArray(legacyPayload.items), 'legacy --json 仍含 root/items');
    const scanRun = await runLibraryCli({ argv: ['scan'] });
    ok(scanRun.ok === true && /扫描完成/.test(scanRun.text.join('\n')), 'CLI scan 人话');
    const listRun = await runLibraryCli({ argv: ['list', '--json'] });
    ok(listRun.ok === true && JSON.parse(listRun.text.join('\n')).items.length >= 1, 'CLI list --json');
    const statsRun = await runLibraryCli({ argv: ['stats'] });
    ok(statsRun.ok === true && /片库：/.test(statsRun.text.join('\n')), 'CLI stats 人话');
    const badRun = await runLibraryCli({ argv: ['remove'] });
    ok(badRun.ok === false && badRun.exitCode === 2, 'CLI remove 缺 id → exit 2');
  }

  // ── 8) stats / 路径守门 ──
  {
    const stats = libraryStats();
    ok(stats.ok === true && stats.total >= 1 && stats.local >= 0 && stats.bili >= 0, 'stats 形状');
    ok(typeof stats.tags === 'number' && typeof stats.collections === 'number', 'stats tags/collections');
    ok(libraryTrashDir(FIXED).endsWith(path.join('trash', localDate(FIXED))), 'trash 目录用本地日期');
    ok(libraryTrashFile(FIXED).endsWith(`library-trash-${localDate(FIXED)}.json`), 'B站 trash 文件名用本地日期');
  }
} finally {
  console.log(`临时数据根：${DATA}`);
  if (DATA.startsWith(TMP_GUARD)) fs.rmSync(DATA, { recursive: true, force: true });
  else console.error(`拒绝删除越界临时目录：${DATA}`);
}

if (process.exitCode) console.error(`\n❌ test-video-library 失败（通过 ${passed} 项）`);
else console.log(`\n✅ test-video-library: ${passed} 项断言通过`);
