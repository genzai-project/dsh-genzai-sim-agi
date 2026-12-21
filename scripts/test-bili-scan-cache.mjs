// P49-R2：扫描缓存（scan-cache.mjs）的纯函数/文件边界测试。
// 不联网、不碰真实 data/：全部在 os.tmpdir() 的临时目录里跑。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SCANNER_VERSION, MAX_ENTRIES, scanCacheRoot, sourceIdFor, fileSourceId, scanCacheKey,
  readScanCache, writeScanCache, pruneScanCache, scanCacheStats,
} from '../plugins/dsh-genzai-sim-agi/tools/lib/scan-cache.mjs';

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p49-scan-cache-'));
const root = path.join(tmp, 'scan-cache');
const cleanup = () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} };

function baseEntry({
  key = null, sourceId = 'bv:BV1jtns6XEvL:cid:42971103877', from = 0, to = 31,
  mode = 'storyboard', threshold = 'auto', createdAt = new Date().toISOString(),
} = {}) {
  const finalKey = key ?? scanCacheKey({ sourceId, from, to, mode, threshold });
  return {
    key: finalKey, sourceId, bvid: 'BV1jtns6XEvL', cid: 42971103877,
    from, to, span: Number((to - from).toFixed(3)), mode, threshold,
    createdAt, elapsedMs: 4200, scanMode: 'rawvideo',
    cuts: [{ t: 5.29, score: 12.3 }],
    scores: [{ t: 0, score: 0 }, { t: 0.1, score: 1 }],
    stats: { frames: 310, p90: 4.59, cutCount: 1, duration: 31 },
  };
}

try {
  // ── sourceId / key ──
  ok(sourceIdFor({ bvid: 'BV1jtns6XEvL', cid: 42971103877 }) === 'bv:BV1jtns6XEvL:cid:42971103877', 'B站 sourceId 含 cid');
  ok(sourceIdFor({ bvid: 'BV1jtns6XEvL', cid: 0 }) === '' && sourceIdFor({ bvid: 'BV1jtns6XEvL' }) === '', '没有 cid 不给 sourceId（绝不用 cid=0）');
  ok(sourceIdFor({ bvid: '', cid: 1 }) === '', '没有 BV 不给 sourceId');

  const localFile = path.join(tmp, '本地 视频.mp4');
  fs.writeFileSync(localFile, 'abc');
  const sidA = fileSourceId(localFile);
  ok(/^file:/.test(sidA) && sidA.endsWith(':3'), '本地 sourceId 带 size=3', sidA);
  fs.writeFileSync(localFile, 'abcd');
  const sidB = fileSourceId(localFile);
  ok(sidB !== sidA, '本地文件 size 变了 sourceId 就变');
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(localFile, future, future);
  const sidC = fileSourceId(localFile);
  ok(sidC !== sidB, '本地文件 mtime 变了 sourceId 就变');
  ok(fileSourceId(path.join(tmp, '不存在.mp4')) === '', '本地文件不存在 sourceId 为空');

  const k1 = scanCacheKey({ sourceId: sidA, from: 0, to: 31 });
  ok(/^[0-9a-f]{40}$/.test(k1), 'key 是 40 位 sha1');
  ok(k1 === scanCacheKey({ sourceId: sidA, from: 0, to: 31 }), '同参数 key 稳定');
  ok(k1 !== scanCacheKey({ sourceId: sidA, from: 0, to: 30 }), '窗口不同 key 不同');
  ok(k1 !== scanCacheKey({ sourceId: sidA, from: 0, to: 31, mode: 'uniform' }), 'mode 不同 key 不同');
  ok(k1 !== scanCacheKey({ sourceId: sidA, from: 0, to: 31, threshold: '3' }), 'threshold 不同 key 不同');
  ok(k1 !== scanCacheKey({ sourceId: sidA, from: 0, to: 31, scannerVersion: 2 }), 'scannerVersion 不同 key 不同');
  ok(scanCacheKey({ sourceId: '', from: 0, to: 31 }) === '', '没有 sourceId 不给 key');

  // ── 写 / 读命中 ──
  const e1 = baseEntry();
  const w1 = writeScanCache(e1, { root });
  ok(w1.ok && w1.file.endsWith(`${e1.key}.json`), '写入成功且文件名 = key.json', JSON.stringify(w1));
  const r1 = readScanCache(e1.key, { root, retentionDays: 7 });
  ok(r1.hit === true && r1.entry.cuts.length === 1 && r1.entry.scannerVersion === SCANNER_VERSION, '读回命中且 schema 字段在');
  ok(r1.entry.version === 1 && r1.entry.key === e1.key, '读回 version/key 正确');
  const tmpLeft = fs.readdirSync(root).filter((name) => name.endsWith('.tmp'));
  ok(tmpLeft.length === 0, '写读后没有 .tmp 残留', tmpLeft.join(','));

  // 覆盖写同一 key（原子替换）
  const e1b = { ...e1, cuts: [{ t: 1.5, score: 2 }], elapsedMs: 999 };
  ok(writeScanCache(e1b, { root }).ok, '同 key 覆盖写成功');
  const r1b = readScanCache(e1.key, { root, retentionDays: 7 });
  ok(r1b.hit && r1b.entry.cuts[0].t === 1.5 && r1b.entry.elapsedMs === 999, '覆盖写后读到新内容');
  ok(fs.readdirSync(root).filter((name) => name.endsWith('.tmp')).length === 0, '覆盖写后没有 .tmp 残留');

  // ── 损坏 / 版本 / key 不符 → miss，不抛 ──
  const corruptKey = scanCacheKey({ sourceId: 'bv:BVcorrupt:cid:1', from: 0, to: 10 });
  fs.writeFileSync(path.join(root, `${corruptKey}.json`), '{not json');
  const rc = readScanCache(corruptKey, { root });
  ok(rc.hit === false && rc.reason === 'corrupt', '损坏 JSON 当 miss');

  const vKey = scanCacheKey({ sourceId: 'bv:BVversion:cid:1', from: 0, to: 10 });
  fs.writeFileSync(path.join(root, `${vKey}.json`), JSON.stringify({ ...baseEntry({ key: vKey, sourceId: 'bv:BVversion:cid:1', to: 10 }), version: 2 }));
  ok(readScanCache(vKey, { root }).reason === 'version', 'version 不符当 miss');

  const svKey = scanCacheKey({ sourceId: 'bv:BVscanner:cid:1', from: 0, to: 10 });
  fs.writeFileSync(path.join(root, `${svKey}.json`), JSON.stringify({ ...baseEntry({ key: svKey, sourceId: 'bv:BVscanner:cid:1', to: 10 }), scannerVersion: 99 }));
  ok(readScanCache(svKey, { root }).reason === 'version', 'scannerVersion 不符当 miss');

  const mismatchKey = scanCacheKey({ sourceId: 'bv:BVkey:cid:1', from: 0, to: 10 });
  fs.writeFileSync(path.join(root, `${mismatchKey}.json`), JSON.stringify({
    ...baseEntry({ key: mismatchKey, sourceId: 'bv:BVkey:cid:1', to: 10 }),
    version: 1, scannerVersion: SCANNER_VERSION,
    key: scanCacheKey({ sourceId: 'other', from: 0, to: 10 }),
  }));
  ok(readScanCache(mismatchKey, { root }).reason === 'key', 'key 不符当 miss');

  // ── 过期 → miss 且文件被删 ──
  const expKey = scanCacheKey({ sourceId: 'bv:BVexpired:cid:1', from: 0, to: 10 });
  const expiredAt = Date.now() - 8 * 24 * 60 * 60 * 1000;
  const old = new Date(expiredAt).toISOString();
  // 写入时把 now 也设成"当时"，否则 writeScanCache 的顺手清理会立刻删掉这条过期缓存。
  writeScanCache(baseEntry({ key: expKey, sourceId: 'bv:BVexpired:cid:1', to: 10, createdAt: old }), { root, now: expiredAt });
  ok(fs.existsSync(path.join(root, `${expKey}.json`)), '过期样本已写入（写入时 now 也在过去）');
  const re = readScanCache(expKey, { root, retentionDays: 7 });
  ok(re.hit === false && re.reason === 'expired', '超过 7 天当 miss');
  ok(!fs.existsSync(path.join(root, `${expKey}.json`)), '过期文件顺手删掉');
  const keep = readScanCache(e1.key, { root, retentionDays: 7, now: Date.now() + 3 * 24 * 60 * 60 * 1000 });
  ok(keep.hit === true, '3 天内仍命中');

  // ── 超量淘汰（用 maxEntries 缩小版模拟 2000）──
  const evictRoot = path.join(tmp, 'evict-cache');
  fs.mkdirSync(evictRoot, { recursive: true });
  const now = Date.now();
  const evictKeys = [];
  for (let i = 0; i < 6; i += 1) {
    const key = scanCacheKey({ sourceId: `bv:BVevict${i}:cid:1`, from: 0, to: 10 });
    const entry = { ...baseEntry({ key, sourceId: `bv:BVevict${i}:cid:1`, to: 10 }), cuts: [{ t: i, score: 1 }] };
    writeScanCache(entry, { root: evictRoot, maxEntries: 100 });
    const file = path.join(evictRoot, `${key}.json`);
    const t = new Date(now - (6 - i) * 60 * 1000);
    fs.utimesSync(file, t, t);
    evictKeys.push(key);
  }
  const pruned = pruneScanCache({ root: evictRoot, maxEntries: 5, retentionDays: 0 });
  const left = fs.readdirSync(evictRoot).filter((name) => name.endsWith('.json'));
  ok(left.length === 4, '超过 maxEntries 时删到 90%（6 → 4）', String(left.length));
  ok(!left.includes(`${evictKeys[0]}.json`) && !left.includes(`${evictKeys[1]}.json`), '最旧的先删');
  ok(pruned.removed === 2 && pruned.errors.length === 0, 'prune 统计正确', JSON.stringify(pruned));
  ok(MAX_ENTRIES === 2000, '默认上限是 2000');

  // ── 显式超限：不写缓存 ──
  const hugeKey = scanCacheKey({ sourceId: 'bv:BVhuge:cid:1', from: 0, to: 10 });
  const huge = writeScanCache({ ...baseEntry({ key: hugeKey, sourceId: 'bv:BVhuge:cid:1', to: 10 }), junk: 'x'.repeat(2 * 1024 * 1024 + 100) }, { root });
  ok(huge.ok === false && huge.code === 'TOO_LARGE', '单文件超过 2MB 不写缓存');
  ok(!fs.existsSync(path.join(root, `${hugeKey}.json`)), '超限没留下文件');

  // ── 统计 ──
  const stats = scanCacheStats({ root });
  ok(stats.files >= 2 && stats.bytes > 0, 'scanCacheStats 有文件/字节');
  ok(scanCacheRoot(path.join(tmp, 'x')) === path.join(tmp, 'x', 'scan-cache'), '缓存根 = <root>/scan-cache');
} finally {
  cleanup();
}

console.log(`✅ test-bili-scan-cache: ${passed} 项断言通过`);
