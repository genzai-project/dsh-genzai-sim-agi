// P43-R6：作品库索引/筛选/分页/收藏/存储 + 旧 jobs/usage 只读迁移
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  scanPaintLibrary, queryPaintLibrary, summarizePaintLibrary, paintMediaId,
  paintMediaTypeOfFile, paintMimeOfFile, readPaintSidecar, buildPaintLibraryItem,
  queryPaintReferences, scanPaintReferenceOrphans,
} from '../src/paint-library.js';
import { normalizeUsageShape, migratePaintRuntime, paintStatePaths } from '../src/paint-store.js';

let pass = 0;
function ok(cond, label) { assert.ok(cond, label); pass += 1; }

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-paint-library-'));
const output = path.join(tmp, 'out');
const day = path.join(output, '2026-11-30');

function writeMedia(name, buffer, sidecar) {
  const file = path.join(day, name);
  fs.mkdirSync(day, { recursive: true });
  fs.writeFileSync(file, buffer);
  if (sidecar) fs.writeFileSync(`${file}.json`, JSON.stringify(sidecar, null, 2));
  return file;
}

function config() {
  return { subsystems: { paint: { outputDir: output, inboxDir: path.join(tmp, 'inbox'), libraryPageSize: 40, storageWarnBytes: 1024 * 1024 } } };
}

const now = new Date(2026, 10, 30, 12, 0, 0).getTime();
try {
  const image = writeMedia('小测_001.png', PNG, {
    version: 2, mediaType: 'image', kind: 'image', model: 'image-qwen21', prompt: '一只猫在看海',
    width: 512, height: 512, at: new Date(now - 3000).toISOString(), mime: 'image/png', seed: 3, commandId: 'cmd-1',
  });
  const video = writeMedia('小测_002.mp4', Buffer.from('fake-mp4'), {
    version: 2, mediaType: 'video', kind: 'video', model: 'video-wan22-t2v', prompt: '鲸鱼游过夜空',
    width: 832, height: 480, durationSec: 2.04, fps: 24, at: new Date(now - 2000).toISOString(), mime: 'video/mp4',
  });
  const audio = writeMedia('小测_003.flac', Buffer.from('fake-flac'), {
    version: 2, mediaType: 'audio', kind: 'music', model: 'yue2', tags: 'piano, night',
    durationSec: 30, at: new Date(now - 1000).toISOString(), mime: 'audio/flac',
  });
  const orphan = writeMedia('孤儿_001.png', PNG, null);
  const broken = writeMedia('坏_001.png', PNG, null);
  // 无 sidecar 的文件按 mtime 取日期；固定到测试日，避免跨午夜后“按日期筛选”变成 3/5。
  for (const file of [orphan, broken]) fs.utimesSync(file, new Date(now), new Date(now));
  fs.writeFileSync(`${broken}.json`, '{broken json');
  writeMedia('笔记.txt', Buffer.from('not media'), { prompt: 'x' });
  const trashed = path.join(day, '_trash', '2026-11-30', '旧_001.png');
  fs.mkdirSync(path.dirname(trashed), { recursive: true });
  fs.writeFileSync(trashed, PNG);
  const hidden = path.join(day, '.hidden', '隐藏.png');
  fs.mkdirSync(path.dirname(hidden), { recursive: true });
  fs.writeFileSync(hidden, PNG);

  // 1) 扫描：只收媒体；跳过 _trash/隐藏；孤儿/坏 sidecar 标 metaMissing
  {
    const scan = scanPaintLibrary({ config: config(), previous: [], now });
    ok(scan.items.length === 5, '扫描收到 5 个媒体（跳过 _trash/隐藏/非媒体）');
    ok(scan.items.every((item) => !item.path.includes(`${path.sep}_trash${path.sep}`)), '扫描跳过 _trash');
    ok(scan.stats.metaMissing === 2, '孤儿 + 坏 sidecar 都算 metaMissing');
    const img = scan.items.find((item) => item.name === '小测_001.png');
    ok(img.mediaType === 'image' && img.kind === 'image' && img.model === 'image-qwen21', '图片字段');
    ok(img.width === 512 && img.height === 512 && img.prompt === '一只猫在看海', 'sidecar 宽高/提示词');
    ok(img.character === '小测' && img.id.startsWith('out_'), '角色取自文件名 / id 不透明');
    ok(img.seed === 3 && img.commandId === 'cmd-1', 'sidecar 种子/来源命令');
    const vid = scan.items.find((item) => item.name === '小测_002.mp4');
    ok(vid.mediaType === 'video' && vid.durationSec === 2.04 && vid.fps === 24, '视频时长/fps');
    const aud = scan.items.find((item) => item.name === '小测_003.flac');
    ok(aud.mediaType === 'music' && aud.kind === 'music', '音频归到 music');
    ok(scan.items.every((item) => !path.isAbsolute(item.id) && !item.id.includes('\\')), 'id 不含路径');
  }

  // 2) 增量：没变全复用；改一个文件只重读一条
  {
    const first = scanPaintLibrary({ config: config(), previous: [], now });
    const second = scanPaintLibrary({ config: config(), previous: first.items, now: now + 1000 });
    ok(second.stats.reused === second.items.length, '没变化时全部复用');
    fs.appendFileSync(orphan, Buffer.from([0]));
  fs.utimesSync(orphan, new Date(now), new Date(now));
    const changed = scanPaintLibrary({ config: config(), previous: second.items, now: now + 2000 });
    ok(changed.stats.reused === changed.items.length - 1, '改过的文件只重读一条');
    ok(changed.items.find((item) => item.name === '孤儿_001.png')?.metaMissing === true, '改过之后仍是孤儿');
  }

  // 3) 筛选/搜索/分页/收藏/存储
  {
    const scan = scanPaintLibrary({ config: config(), previous: [], now });
    const favorites = { [scan.items.find((item) => item.name === '小测_001.png').id]: { at: 'x' } };
    const videos = queryPaintLibrary({ items: scan.items, favorites, mediaType: 'video' });
    ok(videos.total === 1 && videos.items[0].name === '小测_002.mp4', '按类型筛选');
    ok(queryPaintLibrary({ items: scan.items, favorites, search: '猫在看海' }).total === 1, '搜索提示词');
    ok(queryPaintLibrary({ items: scan.items, favorites, search: '孤儿' }).total === 1, '搜索文件名');
    ok(queryPaintLibrary({ items: scan.items, favorites, character: '小测' }).total === 3, '按角色筛选');
    const favOnly = queryPaintLibrary({ items: scan.items, favorites, favoriteOnly: true });
    ok(favOnly.total === 1 && favOnly.items[0].favorite === true, '只看收藏 + favorite 标记');
    const page = queryPaintLibrary({ items: scan.items, favorites, pageSize: 12, page: 1 });
    ok(page.pageSize === 12 && page.pages === 1 && page.items.length === 5, '分页最小 12 条');
    ok(queryPaintLibrary({ items: scan.items, favorites, pageSize: 2, page: 99 }).page === 1, '页码超界回到最后一页');
    const dates = queryPaintLibrary({ items: scan.items, favorites, dateFrom: '2026-11-30', dateTo: '2026-11-30' });
    ok(dates.total === 5, '按日期筛选');
    const storage = summarizePaintLibrary(scan.items, { warnBytes: 1 });
    ok(storage.count === 5 && storage.bytes > 0 && storage.warn === true, '存储统计 + 超阈值提醒');
    ok(summarizePaintLibrary(scan.items, { warnBytes: 1024 * 1024 * 1024 }).warn === false, '未超阈值不提醒');
    const facetPage = queryPaintLibrary({ items: scan.items, favorites, mediaType: 'image', pageSize: 12 });
    ok(facetPage.facets.mediaTypes.some((row) => row.value === 'video' && row.count === 1), 'facets：类型计数');
    ok(facetPage.facets.models.some((row) => row.value === 'image-qwen21'), 'facets：模型计数');
    ok(facetPage.facets.characters.some((row) => row.value === '小测' && row.count === 3), 'facets：角色计数');
  }

  // 4) 参考图视图/筛选/分页
  {
    const refs = [
      { path: path.join(tmp, 'inbox', 'QQ', '2026-11-30', 'A.png'), source: 'QQ', character: '小测', at: new Date(now).toISOString(), bytes: 10, caption: '猫' },
      { path: path.join(tmp, 'inbox', '页面', '2026-11-29', 'B.png'), source: '页面', character: '小测', at: new Date(now - 86400000).toISOString(), bytes: 20, caption: '狗' },
    ];
    const page = queryPaintReferences({ items: refs, pageSize: 24 });
    ok(page.total === 2 && page.items[0].id.startsWith('ref_'), '参考图全量 + ref id');
    ok(page.facets.sources.some((row) => row.value === 'QQ' && row.count === 1), '参考图 facets：来源');
    ok(page.facets.characters.some((row) => row.value === '小测' && row.count === 2), '参考图 facets：角色');
    ok(queryPaintReferences({ items: refs, source: 'QQ' }).total === 1, '参考图按来源筛选');
    ok(queryPaintReferences({ items: refs, character: '小测' }).total === 2, '参考图按角色筛选');
    ok(queryPaintReferences({ items: refs, search: '狗' }).total === 1, '参考图搜索');

    // 收件箱里没进 index.json 的散图也收，标 metaMissing；不重复收索引里的
    const inboxRoot = path.join(tmp, 'inbox-orphan');
    const indexedFile = path.join(inboxRoot, 'QQ', '2026-11-30', '小测', '已索引.png');
    const orphanFile = path.join(inboxRoot, '散图.png');
    fs.mkdirSync(path.dirname(indexedFile), { recursive: true });
    fs.mkdirSync(inboxRoot, { recursive: true });
    fs.writeFileSync(indexedFile, PNG);
    fs.writeFileSync(orphanFile, PNG);
    const orphans = scanPaintReferenceOrphans({ root: inboxRoot, indexed: [indexedFile], now });
    ok(orphans.length === 1 && orphans[0].path === orphanFile && orphans[0].metaMissing === true, '收件箱散图进参考图库');
    ok(orphans[0].source === '参考图', '根目录散图来源兜底');
  }

  // 5) 小工具
  {
    ok(paintMediaTypeOfFile('a.PNG') === 'image' && paintMediaTypeOfFile('a.mp4') === 'video'
      && paintMediaTypeOfFile('a.flac') === 'music' && paintMediaTypeOfFile('a.txt') === '', '扩展名归类');
    ok(paintMimeOfFile('a.webm') === 'video/webm' && paintMimeOfFile('a.zzz') === 'application/octet-stream', 'mime 兜底');
    ok(paintMediaId('C:\\A\\b.png') === paintMediaId('c:\\a\\B.png'), 'id 大小写稳定');
    ok(readPaintSidecar(path.join(tmp, '不存在.png')) === null, '缺 sidecar 读不到回 null');
    const stat = fs.statSync(image);
    const built = buildPaintLibraryItem({ file: image, stat, sidecar: null, now });
    ok(built.metaMissing === true && built.character === '小测' && built.mediaType === 'image', '无 sidecar 也能建条目');
  }

  // 6) 旧 usage → v2（byKind 推 byMedia）
  {
    const v2 = normalizeUsageShape({
      date: '2026-11-30',
      total: { jobs: 3, ok: 2, failed: 1, ms: 900 },
      byKind: { image: { jobs: 1, ok: 1, failed: 0, ms: 100 }, video: { jobs: 1, ok: 1, failed: 0, ms: 300 }, music: { jobs: 1, ok: 0, failed: 1, ms: 500 } },
    });
    ok(v2.version === 2 && v2.byMedia.image.jobs === 1 && v2.byMedia.video.jobs === 1, 'usage byMedia 由 byKind 推出');
    ok(v2.byMedia.music.failed === 1 && v2.byKind.image.ok === 1, 'usage 两个维度都保留');
  }

  // 7) 旧 jobs/usage 只读迁移
  {
    const stateDir = path.join(tmp, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const legacyJobs = path.join(stateDir, 'jobs.json');
    const legacyUsage = path.join(stateDir, 'usage.json');
    fs.writeFileSync(legacyJobs, JSON.stringify({ version: 1, items: [{ id: 'j1', kind: 'image', status: 'done' }] }));
    fs.writeFileSync(legacyUsage, JSON.stringify({ date: '2026-11-30', total: { jobs: 1, ok: 1, failed: 0, ms: 10 }, byKind: { image: { jobs: 1, ok: 1, failed: 0, ms: 10 } } }));
    const paths = paintStatePaths(stateDir);
    const migrated = migratePaintRuntime({ stateDir, now });
    ok(migrated.ok === true && migrated.jobs === true && migrated.usage === true, '迁移 jobs + usage');
    ok(fs.existsSync(legacyJobs) && fs.existsSync(legacyUsage), '旧文件保留');
    ok(fs.existsSync(paths.jobs) && fs.existsSync(paths.usage) && fs.existsSync(paths.migration), '新位置 + 迁移标记');
    const newUsage = JSON.parse(fs.readFileSync(paths.usage, 'utf8'));
    ok(newUsage.version === 2 && newUsage.byMedia.image.jobs === 1, '迁移后的 usage 是 v2');
    const again = migratePaintRuntime({ stateDir, now: now + 1000 });
    ok(again.skipped === true, '第二次迁移跳过');
    const noLegacy = migratePaintRuntime({ stateDir: path.join(tmp, 'empty'), now });
    ok(noLegacy.ok === true && noLegacy.jobs === false, '没有旧文件不报错');
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`✅ test-paint-library：${pass} 项通过`);
