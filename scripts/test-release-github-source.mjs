// @domain release
// P77-S2：GitHub Releases 正式 release 的元数据/资产路径（完全用假 fetch，不访问真实网络）。
// 验证：只接受 draft=false & prerelease=false；只从 github.com 资产取清单与 zip；令牌只发 api.github.com。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createZip } from '../plugins/dsh-genzai-sim-agi/lib/release-zip.mjs';
import { createReleaseUpdateService } from '../plugins/dsh-genzai-sim-agi/lib/release-engine.js';
import { writeInstallRecord } from '../src/install-record.js';

let passed = 0;
const ok = (cond, label, extra = '') => {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
};
const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-release-github-'));
const target = path.join(base, 'app');
fs.mkdirSync(target, { recursive: true });
fs.writeFileSync(path.join(target, 'package.json'), '{"name":"genzai","version":"1.31.0"}\n');
writeInstallRecord(target, { version: '1.31.0', source: 'github-fixture' });
const version = '1.32.0';
const prog = {
  'package.json': `${JSON.stringify({ name: 'genzai', version }, null, 2)}\n`,
  'src/bridge.js': 'export const v = "1.32.0";\n',
};
const files = Object.fromEntries(Object.entries(prog).map(([rel, content]) => [rel, sha(Buffer.from(content))]));
const manifestText = JSON.stringify({ schemaVersion: 1, version, source: 'github-fixture', generatedAt: '2026-12-21T00:00:00.000Z', files });
const pkgMeta = JSON.stringify({ schemaVersion: 1, kind: 'genzai-release-package', version, channel: 'stable', minVersion: '0.0.0', commit: 'abc', builtAt: '2026-12-21T00:00:00.000Z', notes: 'github fixture' });
const zipBuf = createZip([
  ...Object.entries(prog).map(([name, data]) => ({ name, data: Buffer.from(data), mtime: new Date('2026-12-21T00:00:00Z') })),
  { name: 'release/install-manifest.json', data: manifestText, mtime: new Date('2026-12-21T00:00:00Z') },
  { name: 'release/update-manifest.json', data: pkgMeta, mtime: new Date('2026-12-21T00:00:00Z') },
], { mtime: new Date('2026-12-21T00:00:00Z') });
const apiUrl = 'https://api.github.com/repos/acme/genzai/releases/latest';
const manifestUrl = 'https://github.com/acme/genzai/releases/download/v1.32.0/update-manifest.json';
const zipUrl = 'https://github.com/acme/genzai/releases/download/v1.32.0/genzai-1.32.0-win-x64.zip';
const external = {
  schemaVersion: 1, kind: 'genzai-release-update', channel: 'stable', version, minVersion: '0.0.0',
  publishedAt: '2026-12-21T00:00:00.000Z', notes: 'GitHub Release 模拟说明',
  asset: { name: 'genzai-1.32.0-win-x64.zip', url: 'genzai-1.32.0-win-x64.zip', sha256: sha(zipBuf), size: zipBuf.length },
};
function makeFetch({ release = {}, manifest = external, manifestStatus = 200, zipStatus = 200 } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const headers = Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    calls.push({ url, headers });
    if (url === apiUrl) {
      const body = {
        draft: false, prerelease: false, tag_name: 'v1.32.0',
        assets: [{ name: 'update-manifest.json', browser_download_url: manifestUrl }, { name: 'genzai-1.32.0-win-x64.zip', browser_download_url: zipUrl }],
        ...release,
      };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url === manifestUrl) {
      if (manifestStatus !== 200) return new Response('missing', { status: manifestStatus });
      return new Response(JSON.stringify(manifest), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url === zipUrl) {
      if (zipStatus !== 200) return new Response('missing', { status: zipStatus });
      return new Response(zipBuf, { status: 200, headers: { 'content-length': String(zipBuf.length), 'content-type': 'application/zip' } });
    }
    return new Response('unexpected', { status: 418 });
  };
  return { fetchImpl, calls };
}
const logs = [];
const makeSvc = (fetchImpl, name) => createReleaseUpdateService({
  targetDir: target, stateDir: path.join(base, `state-${name}`), source: 'github:acme/genzai',
  fetchImpl, noSpawn: true, githubToken: () => 'FAKE_GITHUB_TOKEN_DO_NOT_LOG', now: () => new Date('2026-12-21T07:00:00Z'), log: (line) => logs.push(String(line)),
});
try {
  {
    const { fetchImpl, calls } = makeFetch();
    const svc = makeSvc(fetchImpl, 'ok');
    const checked = await svc.check();
    ok(checked.state === 'available' && checked.available.version === version, 'GitHub 正式 Release → check available', JSON.stringify({ state: checked.state, code: checked.code, error: checked.error }));
    ok(checked.available.sourceType === 'github-release' && checked.source.type === 'github-release' && checked.source.official === true, '状态标明来源为 GitHub Release 正式通道');
    ok(calls.length === 2 && calls[0].url === apiUrl && calls[1].url === manifestUrl, '先取 latest release 元数据，再取 update-manifest.json 资产');
    ok(calls[0].headers.authorization === 'Bearer FAKE_GITHUB_TOKEN_DO_NOT_LOG', '令牌只用于 api.github.com 元数据请求');
    ok(!('authorization' in calls[1].headers), '清单下载请求不带令牌');
    const staged = await svc.download();
    ok(staged.state === 'staged' && staged.pending?.to === version, 'GitHub 资产下载/校验/暂存成功', JSON.stringify({ state: staged.state, code: staged.code, error: staged.error }));
    ok(calls.length === 3 && calls[2].url === zipUrl && !('authorization' in calls[2].headers), 'zip 从正式 Release 资产下载且不带令牌');
    ok(!JSON.stringify(checked).includes('FAKE_GITHUB_TOKEN') && !JSON.stringify(staged).includes('FAKE_GITHUB_TOKEN') && logs.every((l) => !l.includes('FAKE_GITHUB_TOKEN')), '令牌不进状态/日志');
    const cancelled = svc.cancel();
    ok(cancelled.code === 'UPDATE_CANCELLED' && cancelled.pending === null, 'GitHub 场景暂存可取消');
  }
  for (const [label, release, want] of [
    ['预发布', { prerelease: true }, 'UPDATE_NO_STABLE_RELEASE'],
    ['草稿', { draft: true }, 'UPDATE_NO_STABLE_RELEASE'],
    ['缺少清单资产', { assets: [{ name: 'other.zip', browser_download_url: zipUrl }] }, 'UPDATE_MANIFEST_MISSING'],
  ]) {
    const { fetchImpl, calls } = makeFetch({ release });
    const svc = makeSvc(fetchImpl, `case-${want}-${label}`);
    const s = await svc.check();
    ok(s.state === 'error' && s.code === want, `${label} → error/${want}`, `${s.state}/${s.code}`);
    ok(calls.length === 1, `${label} 不继续拉取清单/下载`);
    ok(s.available === null, `${label} 不提供可下载更新`);
  }
  {
    const { fetchImpl } = makeFetch({ release: { assets: [{ name: 'update-manifest.json', browser_download_url: 'https://evil.example/u/update-manifest.json' }] } });
    const svc = makeSvc(fetchImpl, 'bad-host');
    const s = await svc.check();
    ok(s.state === 'error' && s.code === 'UPDATE_ASSET_INVALID', 'GitHub 清单资产不在官方 GitHub 域名 → 拒绝');
  }
  {
    const { fetchImpl, calls } = makeFetch({ manifest: { ...external, asset: { ...external.asset, url: 'https://evil.example/genzai.zip' } } });
    const svc = makeSvc(fetchImpl, 'bad-zip-host');
    const s = await svc.check();
    ok(s.state === 'error' && s.code === 'UPDATE_ASSET_INVALID', 'GitHub Release 清单里的 zip 不在官方域名 → 拒绝');
    ok(calls.length === 2, '拒绝的非官方 zip 地址未发起下载');
  }
  {
    const { fetchImpl } = makeFetch({ manifest: { ...external, asset: { ...external.asset, url: 'http://github.com/acme/genzai/releases/download/v1.32.0/genzai.zip' } } });
    const svc = makeSvc(fetchImpl, 'http-zip');
    const s = await svc.check();
    ok(s.state === 'error' && s.code === 'UPDATE_SOURCE_INSECURE', '清单里的 http 下载地址被拒绝（只允许 HTTPS）');
  }
  {
    const { fetchImpl } = makeFetch({ manifestStatus: 404 });
    const svc = makeSvc(fetchImpl, 'manifest404');
    const s = await svc.check();
    ok(s.state === 'error' && s.code === 'UPDATE_HTTP_404', 'GitHub Release 清单资产 404 → UPDATE_HTTP_404');
  }
  {
    const { fetchImpl } = makeFetch({ zipStatus: 500 });
    const svc = makeSvc(fetchImpl, 'zip500');
    ok((await svc.check()).state === 'available', 'GitHub zip 500 场景检查仍正常');
    const s = await svc.download();
    ok(s.state === 'error' && s.code === 'UPDATE_HTTP_500' && s.pending === null, 'GitHub zip 下载 500 → error/UPDATE_HTTP_500');
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  const probe = path.resolve(base);
  if (!probe.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`临时目录越界：${probe}`);
  console.log(`将删除临时目录：${probe}`);
  fs.rmSync(probe, { recursive: true, force: true });
}
if (process.exitCode) process.exit(process.exitCode);
console.log(`✅ test-release-github-source：${passed} 项通过`);
