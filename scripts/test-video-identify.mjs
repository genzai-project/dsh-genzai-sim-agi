// P53-R9：听歌识曲（identify.mjs）——fpcalc mock / 无 key / 限流 / 缓存 / 只传指纹不出音频。
// 纯 mock + 临时数据根：不联网、不读真实 key、不碰真实 data/。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-video-identify-'));
if (!TMP.startsWith(os.tmpdir())) throw new Error(`临时目录越界：${TMP}`);
process.env.GENZAI_DATA_HOME = TMP;
process.env.GENZAI_VIDEO_ROOT = path.join(TMP, 'video-root');
delete process.env.GENZAI_ACOUSTID_KEY;

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

const identifyMod = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/identify.mjs');
const identifyCli = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/identify-cli.mjs');

const videoRoot = path.join(TMP, 'video-root');
const dataTmp = path.join(TMP, 'video', 'tmp');
fs.mkdirSync(path.join(videoRoot, 'bin'), { recursive: true });
fs.mkdirSync(dataTmp, { recursive: true });
const fpcalcExe = path.join(videoRoot, 'bin', 'fpcalc.exe');
fs.writeFileSync(fpcalcExe, 'fake');
const fakeWav = path.join(dataTmp, 'input.wav');
fs.writeFileSync(fakeWav, 'RIFF0000WAVEfmt ');
const FP = 'AQAAE9kYAAAAAAASJJJJJJJJJJJJJJ';

function spawnOk() {
  return {
    status: 0,
    stdout: JSON.stringify({ duration: 70.1, fingerprint: FP, version: 1 }),
    stderr: '',
  };
}

try {
  // ── 1. 参数解析 ─────────────────────────────────────────────────────────
  {
    const parsed = identifyCli.parseIdentifyArgs(['BV1abc', '--from', '00:10', '--to', '01:10', '--json', '--no-cache']);
    ok(parsed.ok === true && parsed.bvid === 'BV1abc' && parsed.from === '00:10' && parsed.to === '01:10', 'identify 参数解析');
    ok(parsed.json === true && parsed.cache === false, 'identify 开关解析');
    ok(identifyCli.parseIdentifyArgs(['--local', 'a.mp4']).ok === true, 'identify --local 通过');
    ok(identifyCli.parseIdentifyArgs([]).code === 'IDENTIFY_ARGS', 'identify 空参数拒绝');
    ok(identifyCli.parseIdentifyArgs(['BV1', '--local', 'a.mp4']).code === 'IDENTIFY_ARGS', 'identify BV+local 互斥');
    ok(identifyCli.parseIdentifyArgs(['BV1', '--bogus']).code === 'IDENTIFY_ARGS', 'identify 未知参数拒绝');
    ok(identifyCli.parseIdentifyArgs(['BV1', '--to', 'abc']).code === 'IDENTIFY_ARGS', 'identify 非法时间拒绝');
  }

  // ── 2. fpcalc 解析 / 失败 ──────────────────────────────────────────────
  {
    const fp = identifyMod.fingerprint(fakeWav, { fpcalc: fpcalcExe, spawnSyncImpl: spawnOk });
    ok(fp.ok === true, '指纹成功');
    ok(fp.duration === 70.1 && fp.fingerprint === FP && fp.chars === FP.length, '时长/指纹/字符数');
    const args = [];
    identifyMod.fingerprint(fakeWav, {
      fpcalc: fpcalcExe,
      spawnSyncImpl: (exe, argv) => { args.push(...argv); return spawnOk(); },
    });
    ok(args[0] === '-json' && args.includes('-length') && args.includes('120'), 'fpcalc 只用 -json -length 120');
    ok(args[args.length - 1] === fakeWav, 'fpcalc 输入是本地 wav');

    const missing = identifyMod.fingerprint(path.join(TMP, 'nope.wav'), { fpcalc: fpcalcExe });
    ok(missing.ok === false && missing.code === 'FPCALC_FILE_MISSING', '缺文件拒绝');
    const noExe = identifyMod.fingerprint(fakeWav, { fpcalc: path.join(TMP, 'no-fpcalc.exe') });
    ok(noExe.ok === false && noExe.code === 'FPCALC_NOT_FOUND', '缺 fpcalc 拒绝');
    const badExit = identifyMod.fingerprint(fakeWav, { fpcalc: fpcalcExe, spawnSyncImpl: () => ({ status: 2, stdout: '', stderr: 'boom' }) });
    ok(badExit.ok === false && badExit.code === 'FPCALC_FAILED', 'fpcalc 非零退出');
    const empty = identifyMod.fingerprint(fakeWav, { fpcalc: fpcalcExe, spawnSyncImpl: () => ({ status: 0, stdout: '{"duration":70}', stderr: '' }) });
    ok(empty.ok === false && empty.code === 'FPCALC_EMPTY', '没指纹给 FPCALC_EMPTY');
    const timeout = identifyMod.fingerprint(fakeWav, {
      fpcalc: fpcalcExe,
      spawnSyncImpl: () => ({ status: null, stdout: '', stderr: '', error: { code: 'ETIMEDOUT', message: 'timed out' } }),
    });
    ok(timeout.ok === false && timeout.code === 'FPCALC_TIMEOUT', '超时给 FPCALC_TIMEOUT');
  }

  // ── 3. key seam：环境 / 文件 / 形状 ────────────────────────────────────
  {
    const none = identifyMod.acoustidKeyStatus({ env: {}, root: videoRoot });
    ok(none.configured === false && none.source === '', '没有 key = 未配置');
    const write = identifyMod.writeAcoustIdKey('testKey_1234', { root: videoRoot });
    ok(write.ok === true, 'key 写入文件');
    ok(fs.existsSync(identifyMod.acoustidKeyFile({ root: videoRoot })), 'key 文件存在');
    ok(!JSON.stringify(write).includes('testKey_1234'), '写入结果不回显 key');
    const fileStatus = identifyMod.acoustidKeyStatus({ env: {}, root: videoRoot });
    ok(fileStatus.configured === true && fileStatus.source === 'file', '文件 seam 已配置');
    const envStatus = identifyMod.acoustidKeyStatus({ env: { GENZAI_ACOUSTID_KEY: 'envKey_12345' }, root: videoRoot });
    ok(envStatus.configured === true && envStatus.source === 'env', '环境 seam 已配置');
    const invalid = identifyMod.acoustidKeyStatus({ env: { GENZAI_ACOUSTID_KEY: 'bad key!!' }, root: videoRoot });
    ok(invalid.configured === false && invalid.invalid === true, '非法 key 按未配置');
    fs.rmSync(identifyMod.acoustidKeyFile({ root: videoRoot }), { force: true });
  }

  // ── 4. AcoustID 响应解析 ───────────────────────────────────────────────
  {
    const matches = identifyMod.parseAcoustidResponse({
      status: 'ok',
      results: [
        { score: 0.82, recordings: [{ id: 'r1', title: '歌 B', artists: [{ name: '艺人 B' }], releasegroups: [{ title: '专辑 B' }] }] },
        { score: 0.97, recordings: [{ id: 'r2', title: '歌 A', artists: [{ name: '艺人 A' }], releasegroups: [{ title: '专辑 A' }] }] },
        { score: 0.97, recordings: [{ id: 'r2b', title: '歌 A', artists: [{ name: '艺人 A' }] }] },
      ],
    });
    ok(matches.length === 2, '按歌名+艺人去重');
    ok(matches[0].title === '歌 A' && matches[0].score === 0.97 && matches[0].releasegroup === '专辑 A', '按 score 排序并取发行组');
    ok(identifyMod.parseAcoustidResponse({ status: 'error' }).length === 0, '错误响应没有匹配');
    ok(identifyMod.parseAcoustidResponse({ status: 'ok', results: [{ score: 0.5, recordings: [{ title: '' }] }] }).length === 0, '空歌名丢弃');
  }

  // ── 5. 无 key：不发请求，返回 ACOUSTID_KEY_MISSING ─────────────────────
  {
    let fetched = 0;
    const result = await identifyMod.lookupAcoustId({
      fingerprint: FP, duration: 70, env: {}, root: videoRoot,
      fetchImpl: async () => { fetched += 1; return { ok: true, status: 200, json: async () => ({ status: 'ok', results: [] }) }; },
    });
    ok(result.ok === false && result.code === 'ACOUSTID_KEY_MISSING', '没有 key 给 ACOUSTID_KEY_MISSING');
    ok(result.configured === false, '结果标记未配置');
    ok(fetched === 0, '没有 key 时 0 出网');
  }

  // ── 6. 有 key：只传指纹 / 缓存 30 天 ───────────────────────────────────
  {
    const calls = [];
    const body = {
      status: 'ok',
      results: [{
        score: 0.99,
        recordings: [{ id: 'rec-1', title: '哪里都是你', artists: [{ name: '队长' }], releasegroups: [{ title: '哪里都是你' }] }],
      }],
    };
    const fetchImpl = async (url) => {
      calls.push(String(url));
      return { ok: true, status: 200, json: async () => body };
    };
    const cacheFile = path.join(TMP, 'music', 'acoustid.jsonl');
    const first = await identifyMod.lookupAcoustId({
      fingerprint: FP, duration: 70, key: 'lookupKey123', env: {}, root: videoRoot,
      fetchImpl, cacheFile, rateLimiter: identifyMod.createRateLimiter({ sleepImpl: async () => {} }),
      now: () => Date.parse('2026-12-05T00:00:00Z'),
    });
    ok(first.ok === true && first.matches[0].title === '哪里都是你' && first.matches[0].artist === '队长', '匹配结果');
    ok(calls.length === 1, '有 key 才查一次');
    const url = decodeURIComponent(calls[0]);
    ok(url.includes('client=lookupKey123') && url.includes('fingerprint=') && url.includes('duration=70'), 'URL 带 client/指纹/时长');
    ok(url.includes('meta=recordings+releasegroups'), 'meta 带 recordings+releasegroups');
    ok(!url.includes(fakeWav) && !url.includes('input.wav') && !url.includes(TMP), 'URL 不含音频路径');
    ok(fs.existsSync(cacheFile), 'AcoustID 缓存落盘');

    const second = await identifyMod.lookupAcoustId({
      fingerprint: FP, duration: 70, key: 'lookupKey123', env: {}, root: videoRoot,
      fetchImpl, cacheFile, rateLimiter: identifyMod.createRateLimiter({ sleepImpl: async () => {} }),
      now: () => Date.parse('2026-12-06T00:00:00Z'),
    });
    ok(second.ok === true && second.cached === true && calls.length === 1, '第二次命中缓存');

    const expired = identifyMod.readAcoustidCache(identifyMod.cacheRecordKey(FP, 70), {
      file: cacheFile, now: () => Date.parse('2027-02-01T00:00:00Z'),
    });
    ok(expired.hit === false, '超过 30 天不命中');

    const noMatch = await identifyMod.lookupAcoustId({
      fingerprint: 'OTHER-FP', duration: 70, key: 'lookupKey123', env: {}, root: videoRoot,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ status: 'ok', results: [] }) }),
      cacheFile, rateLimiter: identifyMod.createRateLimiter({ sleepImpl: async () => {} }),
      now: () => Date.parse('2026-12-07T00:00:00Z'),
    });
    ok(noMatch.ok === false && noMatch.code === 'NO_MATCH', '没有匹配给 NO_MATCH');
    const noMatchAgain = await identifyMod.lookupAcoustId({
      fingerprint: 'OTHER-FP', duration: 70, key: 'lookupKey123', env: {}, root: videoRoot,
      fetchImpl: async () => { throw new Error('不应再请求'); },
      cacheFile, rateLimiter: identifyMod.createRateLimiter({ sleepImpl: async () => {} }),
      now: () => Date.parse('2026-12-07T01:00:00Z'),
    });
    ok(noMatchAgain.cached === true && noMatchAgain.code === 'NO_MATCH', 'NO_MATCH 也缓存');
  }

  // ── 7. 限流：任意 1 秒最多 3 次 ────────────────────────────────────────
  {
    let clock = 0;
    const limiter = identifyMod.createRateLimiter({
      maxPerSecond: 3, now: () => clock, sleepImpl: async (ms) => { clock += ms; },
    });
    const times = [];
    for (let i = 0; i < 4; i += 1) {
      await limiter.wait();
      times.push(clock);
    }
    ok(times[0] === 0, '第一次不等');
    ok(times[1] - times[0] >= 333 && times[2] - times[1] >= 333, '后续至少间隔 333ms');
    ok(times[3] >= 1000, '第 4 次落在 1 秒之后');
    ok(identifyMod.createRateLimiter({ maxPerSecond: 3, sleepImpl: async () => {} }).intervalMs >= 334, '限流间隔 ≥334ms');
  }

  // ── 8. identify 全流程：无 key 也出指纹 ────────────────────────────────
  {
    const result = await identifyMod.identify({
      source: { id: 'BV1song', duration: 70, video: { kind: 'file', file: fakeWav } },
      wav: fakeWav,
      env: {}, root: videoRoot,
      cacheFile: path.join(TMP, 'music', 'acoustid2.jsonl'),
      deps: {
        fingerprint: () => ({ ok: true, duration: 70, fingerprint: FP, chars: FP.length, ms: 20 }),
        probeSpawnSync: () => ({ status: 0, stdout: '', stderr: 'Duration: 00:01:10.00' }),
      },
    });
    ok(result.ok === false && result.code === 'ACOUSTID_KEY_MISSING', 'identify 无 key 给可读结果');
    ok(result.fingerprint === FP && result.fingerprintChars === FP.length, '无 key 仍出指纹');
    ok(result.configured === false, 'identify 标记未配置');

    const matched = await identifyMod.identify({
      source: { id: 'BV1song', duration: 70, video: { kind: 'file', file: fakeWav } },
      wav: fakeWav, env: {}, root: videoRoot, now: () => 1,
      deps: {
        fingerprint: () => ({ ok: true, duration: 70, fingerprint: FP, chars: FP.length, ms: 20 }),
        probeSpawnSync: () => ({ status: 0, stdout: '', stderr: 'Duration: 00:01:10.00' }),
        lookupAcoustId: async () => ({ ok: true, matches: [{ score: 0.9, title: 'X', artist: 'Y' }], cached: false, ms: 5 }),
        acoustidKeyStatus: () => ({ configured: true, source: 'file' }),
      },
    });
    ok(matched.ok === true && matched.best.title === 'X' && matched.matches.length === 1, 'identify 有匹配');
    ok(matched.configured === true, 'identify 标记已配置');
  }
} finally {
  console.log(`将删除临时目录：${TMP}`);
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`✅ test-video-identify: ${passed} 项断言通过`);
