// @domain release
// @isolated 起本地回环 HTTP 模拟源（动态端口，仅 127.0.0.1）
// P77-S2：本地 HTTP 模拟源走同一检查/下载/校验代码路径：HTTP 500、断网中断、下载取消、暂存取消。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { createZip } from '../plugins/dsh-genzai-sim-agi/lib/release-zip.mjs';
import { createReleaseUpdateService } from '../plugins/dsh-genzai-sim-agi/lib/release-engine.js';
import { writeInstallRecord } from '../src/install-record.js';

let passed = 0;
const ok = (cond, label, extra = '') => {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-release-http-'));
const target = path.join(base, 'app');
const stateDir = path.join(base, 'state');
const write = (rel, content) => { const f = path.join(target, ...rel.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, content); };
const snapshot = () => {
  const out = {};
  const walk = (rel = '') => {
    for (const e of fs.readdirSync(path.join(target, rel), { withFileTypes: true })) {
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(child);
      else if (e.isFile()) out[child] = sha(fs.readFileSync(path.join(target, child)));
    }
  };
  walk();
  return out;
};
write('package.json', '{"name":"genzai","version":"1.31.0","type":"module"}\n');
write('src/bridge.js', 'export const v = "old";\n');
write('data/bridge.json', '{"token":"FAKE_HTTP_SECRET"}\n');
write('config.json', '{"user":true}\n');
write('user-extra.txt', 'do not touch\n');
writeInstallRecord(target, { version: '1.31.0', source: 'http-fixture' });

const version = '1.32.0';
const bigRandom = crypto.randomBytes(360 * 1024);
const oldBlob = crypto.randomBytes(1);
const programFiles = {
  'package.json': `${JSON.stringify({ name: 'genzai', version, type: 'module' }, null, 2)}\n`,
  'src/bridge.js': `export const v = "${version}";\n`,
  'payload.bin': bigRandom,
};
const hashes = Object.fromEntries(Object.entries(programFiles).map(([rel, content]) => [rel, sha(Buffer.from(content))]));
const installManifest = { schemaVersion: 1, version, source: 'http-fixture', generatedAt: '2026-12-21T00:00:00.000Z', files: hashes };
const pkgMeta = { schemaVersion: 1, kind: 'genzai-release-package', version, channel: 'stable', minVersion: '0.0.0', commit: 'http-fixture', builtAt: '2026-12-21T00:00:00.000Z', notes: 'http fixture' };
const zipBuf = createZip([
  ...Object.entries(programFiles).map(([name, data]) => ({ name, data: Buffer.isBuffer(data) ? data : Buffer.from(data), mtime: new Date('2026-12-21T00:00:00Z') })),
  { name: 'release/install-manifest.json', data: `${JSON.stringify(installManifest, null, 2)}\n`, mtime: new Date('2026-12-21T00:00:00Z') },
  { name: 'release/update-manifest.json', data: `${JSON.stringify(pkgMeta, null, 2)}\n`, mtime: new Date('2026-12-21T00:00:00Z') },
].sort((a, b) => a.name < b.name ? -1 : 1), { mtime: new Date('2026-12-21T00:00:00Z') });

let mode = 'normal';
const sockets = new Set();
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/update-manifest.json') {
    if (mode === 'manifest500') { res.writeHead(500, { 'content-type': 'text/plain' }); res.end('upstream error'); return; }
    const external = {
      schemaVersion: 1, kind: 'genzai-release-update', channel: 'stable', version,
      minVersion: '0.0.0', publishedAt: '2026-12-21T00:00:00.000Z', notes: 'HTTP 模拟源说明',
      asset: { name: 'pkg.zip', url: 'pkg.zip', sha256: sha(zipBuf), size: zipBuf.length },
    };
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(JSON.stringify(external)) });
    res.end(JSON.stringify(external));
    return;
  }
  if (url.pathname === '/pkg.zip') {
    if (mode === 'zip500') { res.writeHead(500); res.end('no zip'); return; }
    if (mode === 'slow') {
      res.writeHead(200, { 'content-type': 'application/zip', 'content-length': zipBuf.length });
      let offset = 0;
      const timer = setInterval(() => {
        if (res.destroyed || res.writableEnded) { clearInterval(timer); return; }
        const end = Math.min(zipBuf.length, offset + 16 * 1024);
        res.write(zipBuf.subarray(offset, end));
        offset = end;
        if (offset >= zipBuf.length) { clearInterval(timer); res.end(); }
      }, 35);
      res.on('close', () => clearInterval(timer));
      return;
    }
    if (mode === 'disconnect') {
      res.writeHead(200, { 'content-type': 'application/zip', 'content-length': zipBuf.length });
      res.write(zipBuf.subarray(0, 32 * 1024));
      setTimeout(() => { try { res.destroy(); } catch {} }, 25);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/zip', 'content-length': zipBuf.length });
    res.end(zipBuf);
    return;
  }
  res.writeHead(404); res.end('not found');
});
server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });

try {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const source = `http://127.0.0.1:${port}/update-manifest.json`;
  const svc = createReleaseUpdateService({ targetDir: target, stateDir, source, noSpawn: true, now: () => new Date('2026-12-21T06:00:00Z'), log: () => {} });
  const before = snapshot();

  mode = 'normal';
  let s = await svc.check();
  ok(s.state === 'available' && s.available.version === version && s.available.size === zipBuf.length, '本地 HTTP 源 check → available');

  mode = 'manifest500';
  // 新服务避开上次 available 的短路，重新请求清单。
  const svc500 = createReleaseUpdateService({ targetDir: target, stateDir: path.join(base, 'state500'), source, noSpawn: true, now: () => new Date('2026-12-21T06:10:00Z'), log: () => {} });
  s = await svc500.check();
  ok(s.state === 'error' && s.code === 'UPDATE_HTTP_500' && s.available === null, '清单 HTTP 500 → error/UPDATE_HTTP_500（不假装最新）');
  ok(!!s.error && !!s.hint, 'HTTP 失败带 error/hint');
  ok(JSON.stringify(snapshot()) === JSON.stringify(before), '清单 HTTP 500 不改目标');

  mode = 'normal';
  const svcZip = createReleaseUpdateService({ targetDir: target, stateDir: path.join(base, 'statezip'), source, noSpawn: true, now: () => new Date('2026-12-21T06:20:00Z'), log: () => {} });
  ok((await svcZip.check()).state === 'available', 'zip 失败场景 check 正常');
  mode = 'zip500';
  s = await svcZip.download();
  ok(s.state === 'error' && s.code === 'UPDATE_HTTP_500' && s.pending === null, 'zip HTTP 500 → error/UPDATE_HTTP_500', JSON.stringify({ state: s.state, code: s.code, error: s.error, hint: s.hint }));
  ok(JSON.stringify(snapshot()) === JSON.stringify(before), 'zip HTTP 500 不改目标');
  const stagingZip = path.join(base, 'statezip', 'staging');
  ok(!fs.existsSync(stagingZip) || fs.readdirSync(stagingZip).length === 0, 'zip HTTP 失败清理暂存');

  mode = 'disconnect';
  const svcDrop = createReleaseUpdateService({ targetDir: target, stateDir: path.join(base, 'statedrop'), source, noSpawn: true, now: () => new Date('2026-12-21T06:30:00Z'), log: () => {} });
  ok((await svcDrop.check()).state === 'available', '断流场景 check 正常');
  s = await svcDrop.download();
  ok(s.state === 'error' && s.code === 'UPDATE_NETWORK', '下载中途断网/连接被断 → error/UPDATE_NETWORK', `${s.state}/${s.code} ${s.error}`);
  ok(s.pending === null && s.progress === null, '断流后无 pending/进度残留');
  ok(JSON.stringify(snapshot()) === JSON.stringify(before), '下载断流不改目标');
  const dropStaging = path.join(base, 'statedrop', 'staging');
  ok(!fs.existsSync(dropStaging) || fs.readdirSync(dropStaging).length === 0, '断流清理半截暂存文件');

  // 慢速下载 → 取消：必须中断进行中的请求、清理暂存、保留当前安装。
  mode = 'slow';
  const svcCancel = createReleaseUpdateService({ targetDir: target, stateDir: path.join(base, 'statecancel'), source, noSpawn: true, now: () => new Date('2026-12-21T06:40:00Z'), log: () => {} });
  ok((await svcCancel.check()).state === 'available', '取消场景 check 正常');
  const downloading = svcCancel.download();
  let sawProgress = false;
  for (let i = 0; i < 100; i += 1) {
    const st = svcCancel.status();
    if (st.state === 'downloading' && st.progress && st.progress.received > 0) { sawProgress = true; break; }
    await sleep(15);
  }
  ok(sawProgress, '慢速下载期间状态可读且 progress.received > 0');
  const cancelStatus = svcCancel.cancel();
  ok(cancelStatus.state === 'downloading' || cancelStatus.state === 'verifying' || cancelStatus.code === 'UPDATE_CANCELLED', 'cancel 请求被接受');
  s = await downloading;
  ok(s.state === 'idle' && s.code === 'UPDATE_CANCELLED', '取消后的终态 idle/UPDATE_CANCELLED', `${s.state}/${s.code}`);
  ok(s.pending === null && s.progress === null, '取消后无 pending/进度残留');
  ok(JSON.stringify(snapshot()) === JSON.stringify(before), '取消下载不改目标');
  const cancelStaging = path.join(base, 'statecancel', 'staging');
  ok(!fs.existsSync(cancelStaging) || fs.readdirSync(cancelStaging).length === 0, '取消下载清理暂存');

  // 正常 HTTP 下载 → staged；取消暂存同样清理。
  mode = 'normal';
  const svcOk = createReleaseUpdateService({ targetDir: target, stateDir: path.join(base, 'stateok'), source, noSpawn: true, now: () => new Date('2026-12-21T06:50:00Z'), log: () => {} });
  ok((await svcOk.check()).state === 'available', '正常 HTTP 场景 check');
  s = await svcOk.download();
  ok(s.state === 'staged' && s.pending?.to === version, '正常 HTTP 下载/解压/校验 → staged');
  ok(JSON.stringify(snapshot()) === JSON.stringify(before), 'HTTP 暂存阶段不改目标');
  s = svcOk.cancel();
  ok(s.state === 'idle' && s.code === 'UPDATE_CANCELLED' && s.pending === null, '暂存后的更新可取消并清理');
  const okStaging = path.join(base, 'stateok', 'staging');
  ok(!fs.existsSync(okStaging) || fs.readdirSync(okStaging).length === 0, '取消暂存清理 HTTP 暂存');
  ok(svcOk.status().state === 'idle', '取消后不显示待重启');
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  for (const socket of sockets) { try { socket.destroy(); } catch {} }
  await new Promise((resolve) => server.close(resolve));
  const probe = path.resolve(base);
  if (!probe.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`临时目录越界：${probe}`);
  console.log(`将删除临时目录：${probe}`);
  fs.rmSync(probe, { recursive: true, force: true });
}
if (process.exitCode) process.exit(process.exitCode);
console.log(`✅ test-release-engine-http：${passed} 项通过`);
