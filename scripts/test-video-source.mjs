// P53-R3：视频取源层（适配器注册 / 本地边界 / B站 适配器映射 / 核心不 import B站 API）。
// 纯/夹具：不联网、不跑 ffmpeg。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-video-source-'));
process.env.GENZAI_DATA_HOME = TMP;
fs.mkdirSync(path.join(TMP, 'videos'), { recursive: true });
fs.writeFileSync(path.join(TMP, 'videos', 'clip.mp4'), Buffer.alloc(4096, 0x41));
fs.writeFileSync(path.join(TMP, 'videos', 'clip.srt'), '1\n00:00:01,000 --> 00:00:03,000\n你好\n', 'utf8');

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

const { registerAdapter, listAdapters, resolveSource } = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/source.mjs');
const localAdapter = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/adapters/local.mjs');

try {
  // ── 适配器注册 / 未知类型 ──
  registerAdapter('fixture', { resolve: async (spec) => ({ ok: true, src: { id: spec, kind: 'fixture', title: '夹具' } }) });
  ok(listAdapters().includes('fixture') && listAdapters().includes('bili') && listAdapters().includes('file'), '适配器注册表含 fixture/bili/file');
  const fx = await resolveSource({ kind: 'fixture', spec: 'x1' });
  ok(fx.ok && fx.src.id === 'x1' && fx.src.title === '夹具', 'registerAdapter 后可直接取源');
  const unknown = await resolveSource({ kind: 'nope', spec: 'x' });
  ok(!unknown.ok && unknown.code === 'VIDEO_SOURCE_UNKNOWN_KIND', '未知 kind 给 VIDEO_SOURCE_UNKNOWN_KIND');
  assert.throws(() => registerAdapter('', { resolve() {} }), /kind/, '空 kind 拒绝');
  assert.throws(() => registerAdapter('bad', {}), /resolve/, '缺 resolve 拒绝');

  // ── 本地适配器：安全边界与元数据 ──
  const probe = () => ({ ok: true, duration: 47, width: 1280, height: 720, hasAudio: true });
  const loc = await resolveSource({ kind: 'file', spec: 'clip.mp4', opts: { probe } });
  ok(loc.ok, '本地文件可取源', JSON.stringify(loc));
  ok(loc.src.kind === 'file' && loc.src.id === 'clip' && loc.src.title === 'clip', '本地 id/标题');
  ok(loc.src.owner === '本地' && loc.src.duration === 47 && loc.src.qualityText === '本地文件', '本地 UP/时长/画质文案');
  ok(loc.src.video.kind === 'file' && loc.src.video.file === path.join(TMP, 'videos', 'clip.mp4'), 'video 指向本地文件');
  const sub = await loc.src.subtitles();
  ok(sub.ok && sub.source === 'sidecar-srt' && sub.lines.length === 1, 'sidecar 字幕（.srt）');
  const abs = await resolveSource({ kind: 'file', spec: path.join(TMP, 'videos', 'clip.mp4') });
  ok(!abs.ok && abs.code === 'LOCAL_VIDEO_ABSOLUTE', '绝对路径拒绝');
  const trav = await resolveSource({ kind: 'file', spec: '..\\outside.mp4' });
  ok(!trav.ok && trav.code === 'LOCAL_VIDEO_TRAVERSAL', '.. 穿越拒绝');
  const ext = await resolveSource({ kind: 'file', spec: 'clip.exe' });
  ok(!ext.ok && ext.code === 'LOCAL_VIDEO_EXT', '非白名单扩展名拒绝');
  const list = localAdapter.list({ root: path.join(TMP, 'videos') });
  ok(list.ok && list.items.length >= 1 && list.items.some((item) => item.name === 'clip.mp4'), '本地列表');

  // ── B站 适配器：mock view/playurl（不联网） ──
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url).includes('x/web-interface/view')) {
      return { json: async () => ({ code: 0, data: { aid: 123, cid: 456, title: '测试片', owner: { name: 'UP主', mid: '9' }, duration: 96, tname: '动画' } }) };
    }
    return { json: async () => ({ code: 0, data: { quality: 64, accept_quality: [64], durl: [{ url: 'https://cdn.example/v.mp4', size: 1234, backup_url: [] }] } }) };
  };
  const bi = await resolveSource({ kind: 'bili', spec: 'BV1xx411c7mD', opts: { fetchImpl } });
  ok(bi.ok, 'B站 mock 可取源', JSON.stringify(bi));
  ok(bi.src.kind === 'bili' && bi.src.id === 'BV1xx411c7mD' && bi.src.meta.cid === 456, 'B站 id/cid 透传');
  ok(bi.src.title === '测试片' && bi.src.owner === 'UP主' && bi.src.duration === 96, 'B站 元数据');
  ok(bi.src.qualityText === '720P' && bi.src.video.kind === 'url' && bi.src.video.url.startsWith('https://cdn.example/'), '直链与画质');
  ok(calls.length >= 2 && !bi.src.dash, '默认走 720P（不进 DASH）');

  // 高清不可用 → 回 720P + 通知文案
  const highFetch = async (url) => {
    if (String(url).includes('fnval=16')) return { json: async () => ({ code: 0, data: { dash: { video: [] } } }) };
    return fetchImpl(url);
  };
  const hi = await resolveSource({ kind: 'bili', spec: 'BV1xx411c7mD', opts: { fetchImpl: highFetch, high: true } });
  ok(hi.ok && Array.isArray(hi.src.notices) && hi.src.notices.some((line) => /高清源不可用/.test(line)), '高清不可用回 720P 并给提示');
  ok(!hi.src.dash && hi.src.qualityText === '720P', '回退后画质仍是 720P');

  // ── 静态扫描：核心不 import B站 API（B站 只允许出现在 adapters/bili.mjs） ──
  const coreDir = path.join(PLUGIN, 'tools', 'lib', 'video');
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.mjs')) files.push(full);
    }
  };
  walk(coreDir);
  const biliAdapter = path.join(coreDir, 'adapters', 'bili.mjs');
  const forbidden = /(?:api\.bilibili\.com|from\s+['"][^'"]*video-source\.mjs|from\s+['"][^'"]*subtitle-source\.mjs|fetchBiliSubtitleLines|resolvePlayInfo)/;
  const offenders = files.filter((file) => file !== biliAdapter)
    .filter((file) => forbidden.test(fs.readFileSync(file, 'utf8')))
    .map((file) => path.relative(ROOT, file).replace(/\\/g, '/'));
  ok(offenders.length === 0, '视频核心（除 adapters/bili.mjs）不 import B站 API', offenders.join(','));
  const biliText = fs.readFileSync(biliAdapter, 'utf8');
  ok(biliText.includes('video-source.mjs') && biliText.includes('subtitle-source.mjs') && biliText.includes('api.bilibili') === false,
    'B站 API 只在 adapters/bili.mjs（经 video-source/subtitle-source）');
  const shell = fs.readFileSync(path.join(PLUGIN, 'tools', 'commands', 'bili-watch.mjs'), 'utf8');
  ok(!forbidden.test(shell), 'bili-watch 薄壳不直接 import B站 API');
  ok(shell.split(/\r?\n/).length <= 300, 'bili-watch 薄壳 ≤300 行');
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`✅ test-video-source: ${passed} 项断言通过`);
