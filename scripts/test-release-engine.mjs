// @domain release
// @slow 通过独立进程 apply-update.mjs 模拟 DSH 完全退出后的更新/回滚
// P77-S2：发行版更新状态机全链路（file 模拟源）：unconfigured/available/up-to-date、校验失败、暂存取消、
// 退出后应用、备份替换、用户文件不变、成功回执、手动回滚、自动回滚、回滚失败重试、中断恢复、开发工作区拒绝。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createZip, inspectZip } from '../plugins/dsh-genzai-sim-agi/lib/release-zip.mjs';
import {
  createReleaseUpdateService, normalizeReleaseManifest, parseReleaseSource,
} from '../plugins/dsh-genzai-sim-agi/lib/release-engine.js';
import { createUpdatesService } from '../plugins/dsh-genzai-sim-agi/lib/updates.js';
import { writeInstallRecord, detectInstallKind, readInstallRecord } from '../src/install-record.js';
import { applyReleasePending, readTransaction, releaseStatePaths, rollbackFromBackup } from './lib/release-transaction.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXED_NOW = () => new Date('2026-12-21T02:03:04.000Z');
const DEAD_PID = 9_999_999;
let passed = 0;
const ok = (cond, label, extra = '') => {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
};
const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hashFile = (file) => sha(fs.readFileSync(file));
const snapshot = (dir) => {
  const out = {};
  const walk = (rel = '') => {
    const curr = path.join(dir, rel);
    for (const entry of fs.readdirSync(curr, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      const full = path.join(curr, entry.name);
      if (entry.isDirectory()) walk(childRel);
      else if (entry.isFile()) out[childRel] = hashFile(full);
    }
  };
  walk();
  return out;
};
const writeJson = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`); };
const writeFile = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-release-engine-'));

function makeTarget(name, version = '1.31.0', withRecord = true) {
  const dir = path.join(base, name);
  writeFile(path.join(dir, 'package.json'), `${JSON.stringify({ name: 'genzai', version, type: 'module' }, null, 2)}\n`);
  writeFile(path.join(dir, 'src', 'bridge.js'), 'export const bridgeVersion = "old";\n');
  writeFile(path.join(dir, 'a.txt'), 'old a\n');
  writeFile(path.join(dir, 'b.txt'), 'same b\n');
  writeFile(path.join(dir, 'data', 'bridge.json'), '{"token":"FAKE_LOCAL_SECRET_MUST_NOT_LEAK"}\n');
  writeFile(path.join(dir, 'data', 'state', 'role.json'), '{"role":"用户角色记忆"}\n');
  writeFile(path.join(dir, 'data', 'characters', 'card.md'), '私有角色卡\n');
  writeFile(path.join(dir, 'data', 'uploads', 'pic.bin'), Buffer.from([0, 1, 2, 3, 255]));
  writeFile(path.join(dir, 'config.json'), '{"userConfig":true,"token":"FAKE_CONFIG_SECRET"}\n');
  writeFile(path.join(dir, 'user-extra.txt'), '用户自己多放的文件，不能被删除或覆盖\n');
  writeFile(path.join(dir, 'user-dir', 'note.txt'), '额外目录里的笔记\n');
  if (withRecord) writeInstallRecord(dir, { version, source: 'fixture-installer', now: new Date('2026-12-20T00:00:00Z') });
  return dir;
}

function makePackage({ name, version, files, viaManifestFiles = null }) {
  const programFiles = files || {
    'package.json': `${JSON.stringify({ name: 'genzai', version, type: 'module' }, null, 2)}\n`,
    'src/bridge.js': `export const bridgeVersion = "${version}";\n`,
    'a.txt': `new a ${version}\n`,
    'b.txt': 'same b\n',
    'c.txt': `new file ${version}\n`,
  };
  const hashes = {};
  for (const [rel, content] of Object.entries(programFiles)) hashes[rel] = sha(Buffer.from(content));
  const listed = viaManifestFiles || programFiles;
  const manifestFiles = {};
  for (const [rel, content] of Object.entries(listed)) manifestFiles[rel] = sha(Buffer.from(content));
  const installManifest = { schemaVersion: 1, version, source: 'fixture', generatedAt: '2026-12-21T00:00:00.000Z', files: manifestFiles };
  const packageMeta = { schemaVersion: 1, kind: 'genzai-release-package', version, channel: 'stable', minVersion: '0.0.0', commit: 'fixture', builtAt: '2026-12-21T00:00:00.000Z', notes: `fixture ${version}` };
  const entries = Object.entries(programFiles).map(([rel, content]) => ({ name: rel, data: Buffer.from(content), mtime: new Date('2026-12-21T00:00:00Z') }));
  entries.push({ name: 'release/install-manifest.json', data: `${JSON.stringify(installManifest, null, 2)}\n` });
  entries.push({ name: 'release/update-manifest.json', data: `${JSON.stringify(packageMeta, null, 2)}\n` });
  entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  // 显式让 package.json 在清单第一位，故障注入测试依赖这个稳定顺序。
  const ordered = { schemaVersion: 1, version, source: 'fixture', generatedAt: installManifest.generatedAt, files: {} };
  if ('package.json' in manifestFiles) ordered.files['package.json'] = manifestFiles['package.json'];
  for (const [rel, hash] of Object.entries(manifestFiles)) if (rel !== 'package.json') ordered.files[rel] = hash;
  const orderedBytes = `${JSON.stringify(ordered, null, 2)}\n`;
  const idx = entries.findIndex((e) => e.name === 'release/install-manifest.json');
  entries[idx] = { ...entries[idx], data: Buffer.from(orderedBytes) };
  const zipBuf = createZip(entries, { mtime: new Date('2026-12-21T00:00:00Z') });
  return { programFiles, zipBuf };
}

function makeSource(name, pkg, overrides = {}) {
  const dir = path.join(base, 'sources', name);
  fs.mkdirSync(dir, { recursive: true });
  const zipName = overrides.zipName || 'genzai-1.32.0-win-x64.zip';
  fs.writeFileSync(path.join(dir, zipName), pkg.zipBuf);
  const external = {
    schemaVersion: 1, kind: 'genzai-release-update', channel: 'stable',
    version: overrides.version || '1.32.0', minVersion: overrides.minVersion || '0.0.0',
    publishedAt: '2026-12-21T00:00:00.000Z', notes: 'fixture notes',
    asset: { name: zipName, url: zipName, sha256: overrides.sha256 || sha(pkg.zipBuf), size: overrides.size || pkg.zipBuf.length },
  };
  const manifestFile = path.join(dir, 'update-manifest.json');
  writeJson(manifestFile, external);
  return { dir, manifestFile, external };
}

function service(target, stateDir, source, extra = {}) {
  const logs = [];
  const svc = createReleaseUpdateService({
    targetDir: target, stateDir, source,
    noSpawn: true, now: FIXED_NOW, log: (line) => logs.push(String(line)), ...extra,
  });
  return { svc, logs };
}

function runHelper(stateDir, target, waitPid = DEAD_PID) {
  const pendingFile = path.join(stateDir, 'pending.json');
  const pending = JSON.parse(fs.readFileSync(pendingFile, 'utf8'));
  pending.waitPid = waitPid;
  writeJson(pendingFile, pending);
  const result = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'apply-update.mjs'), '--pending', pendingFile, '--target', target, '--state-dir', stateDir], {
    cwd: ROOT, encoding: 'utf8', windowsHide: true, timeout: 60000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '' },
  });
  return { ...result, pending };
}

async function freshStaged(name) {
  const target = makeTarget(`${name}-target`);
  const stateDir = path.join(base, `${name}-state`);
  const pkg = makePackage({ name, version: '1.32.0' });
  const source = makeSource(`${name}-source`, pkg);
  const { svc, logs } = service(target, stateDir, source.manifestFile);
  const checked = await svc.check();
  ok(checked.state === 'available' && checked.available.version === '1.32.0', `${name}: check available`);
  const staged = await svc.download();
  ok(staged.state === 'staged' && staged.pending.needRestart === true, `${name}: download 后暂存待重启`, JSON.stringify(staged).slice(0, 300));
  return { target, stateDir, source, pkg, svc, logs, staged };
}

try {
  // ── 1. unconfigured / git / unknown / 清单校验 ──────────────────────────────
  {
    const target = makeTarget('unconfigured', '1.31.0');
    const { svc } = service(target, path.join(base, 'unconfigured-state'), '');
    const s0 = svc.status();
    ok(s0.state === 'unconfigured' && s0.code === 'UPDATE_UNCONFIGURED' && s0.source.configured === false, '无发布源初始即 unconfigured（不假装最新）');
    ok(s0.available === null && s0.install.kind === 'distribution', 'unconfigured 时 available 为空、形态为发行版');
    const sc = await svc.check();
    ok(sc.state === 'unconfigured' && sc.code === 'UPDATE_UNCONFIGURED', '无发布源 check 仍 unconfigured');
    const sd = await svc.download();
    ok(sd.state === 'unconfigured' && sd.pending === null, '无发布源 download 被拒绝');
    ok(!fs.existsSync(path.join(base, 'unconfigured-state', 'pending.json')), 'unconfigured 不建 pending');

    const gitTarget = path.join(base, 'git-target');
    writeFile(path.join(gitTarget, 'package.json'), '{"name":"genzai","version":"1.31.0"}\n');
    fs.mkdirSync(path.join(gitTarget, '.git'));
    writeFile(path.join(gitTarget, 'a.txt'), 'old\n');
    writeInstallRecord(gitTarget, { version: '1.31.0', source: 'test' }).installId;
  }
  {
    // 上一块的 writeInstallRecord 是故意验证 git 优先；如果没抛错这里补救报错。
    ok(false, 'git 工作区写安装记录必须被拒绝');
  }
} catch (error) {
  if (error?.code === 'UPDATE_DEV_WORKSPACE') passed += 1;
  else { console.error(error); process.exit(1); }
}

try {
  const gitTarget = path.join(base, 'git-target');
  const pkg = makePackage({ name: 'git', version: '1.32.0' });
  const source = makeSource('git-source', pkg);
  const gitState = path.join(base, 'git-state');
  const { svc } = service(gitTarget, gitState, source.manifestFile);
  const before = snapshot(gitTarget);
  const c = await svc.check();
  ok(c.state === 'dev-workspace' && c.code === 'UPDATE_DEV_WORKSPACE' && c.install.kind === 'git', 'git 工作区优先 → dev-workspace');
  const d = await svc.download();
  ok(d.state === 'dev-workspace' && d.code === 'UPDATE_DEV_WORKSPACE', 'git 工作区 download/apply 拒绝');
  ok(JSON.stringify(snapshot(gitTarget)) === JSON.stringify(before), 'git 工作区拒绝后文件完全不变');
  ok(!fs.existsSync(path.join(gitState, 'pending.json')), 'git 工作区不建 pending');
  // 旧 /api/updates 的手动 zip 入口与旧 zip helper 也必须拒绝开发工作区（S11 切换前的旧入口保护）。
  const legacyState = path.join(base, 'legacy-git-state');
  const legacy = createUpdatesService({ stateDir: legacyState, components: () => [], installTarget: gitTarget });
  const legacyLocal = await legacy.installLocalZip('anything.zip', { target: gitTarget });
  ok(legacyLocal.ok === false && legacyLocal.code === 'UPDATE_DEV_WORKSPACE', '旧 installLocalZip 手动 zip 在 git 工作区返回 UPDATE_DEV_WORKSPACE', JSON.stringify(legacyLocal));
  ok(JSON.stringify(snapshot(gitTarget)) === JSON.stringify(before), '旧手动 zip 被拒绝后 git 工作区不变');
  const legacyStaging = path.join(base, 'legacy-staging');
  writeFile(path.join(legacyStaging, 'package.json'), '{"version":"9.9.9"}');
  const legacyPending = path.join(legacyState, 'updates-pending.json');
  writeJson(legacyPending, { kind: 'zip', component: 'legacy-fixture', target: gitTarget, staging: legacyStaging, to: '9.9.9', waitPid: DEAD_PID });
  const legacyHelper = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'apply-update.mjs'), '--pending', legacyPending], { cwd: ROOT, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  ok(legacyHelper.status === 4, '旧 zip helper 面对 git 工作区的 pending 非 0 退出');
  const legacyFailed = JSON.parse(fs.readFileSync(`${legacyPending}.failed`, 'utf8'));
  ok(legacyFailed.code === 'UPDATE_DEV_WORKSPACE' && !fs.existsSync(legacyPending), '旧 zip helper 留下 UPDATE_DEV_WORKSPACE 证据并清除 pending');
  ok(JSON.stringify(snapshot(gitTarget)) === JSON.stringify(before), '旧 zip helper 启动恢复拒绝后 git 工作区不变');

  const unknownTarget = path.join(base, 'unknown-target');
  writeFile(path.join(unknownTarget, 'package.json'), '{"name":"genzai","version":"1.31.0"}\n');
  writeFile(path.join(unknownTarget, 'a.txt'), 'old\n');
  const { svc: us } = service(unknownTarget, path.join(base, 'unknown-state'), source.manifestFile);
  const u = await us.check();
  ok(u.state === 'blocked' && u.code === 'UPDATE_INSTALL_UNKNOWN' && u.install.kind === 'unknown', '无凭证目录 → blocked/UPDATE_INSTALL_UNKNOWN');
  const ub = snapshot(unknownTarget);
  const ud = await us.download();
  ok(ud.code === 'UPDATE_INSTALL_UNKNOWN' && JSON.stringify(snapshot(unknownTarget)) === JSON.stringify(ub), '无凭证目录不可下载覆盖');

  ok(parseReleaseSource('http://example.com/update-manifest.json').valid === false, '非回环 http 源被拒绝');
  ok(parseReleaseSource('http://example.com/update-manifest.json').code === 'UPDATE_SOURCE_INSECURE', '非回环 http 报 UPDATE_SOURCE_INSECURE');
  ok(parseReleaseSource('https://example.com/update-manifest.json').valid === true, 'HTTPS 清单源合法');
  ok(parseReleaseSource('github:The-GENZAI-Project/genzai').type === 'github-release', 'github:owner/repo 解析为 GitHub Release 源');
  ok(parseReleaseSource('http://127.0.0.1:8765/update-manifest.json').valid === true, '回环 HTTP 模拟源合法');
  let channelErr = '';
  try { normalizeReleaseManifest({ ...source.external, channel: 'beta' }); } catch (e) { channelErr = e.code; }
  ok(channelErr === 'UPDATE_CHANNEL_UNSUPPORTED', '只接受 stable 通道');
  let preErr = '';
  try { normalizeReleaseManifest({ ...source.external, version: '1.32.0-dev.1' }); } catch (e) { preErr = e.code; }
  ok(preErr === 'UPDATE_MANIFEST_INVALID', '正式渠道拒绝预发布版本');
  let hashErr = '';
  try { normalizeReleaseManifest({ ...source.external, asset: { ...source.external.asset, sha256: 'abc' } }); } catch (e) { hashErr = e.code; }
  ok(hashErr === 'UPDATE_MANIFEST_INVALID', '清单拒绝非法 sha256');
} catch (error) { console.error(error); process.exit(1); }

// ── 2. 主链路：check available → cancel → 重新下载暂存 → 退出后 helper 应用 → applied → up-to-date → 手动回滚 ──
try {
  const target = makeTarget('main');
  const stateDir = path.join(base, 'main-state');
  const pkg = makePackage({ name: 'main', version: '1.32.0' });
  const source = makeSource('main-source', pkg);
  const userBefore = snapshot(target);
  const { svc, logs } = service(target, stateDir, source.manifestFile);

  const checked = await svc.check();
  ok(checked.state === 'available' && checked.code === 'UPDATE_AVAILABLE', 'check → available');
  ok(checked.available.version === '1.32.0' && checked.available.sha256 === sha(pkg.zipBuf) && checked.available.size === pkg.zipBuf.length, 'available 带版本/说明/sha256/size');
  ok(checked.available.notes === 'fixture notes' && checked.install.currentVersion === '1.31.0', 'available 说明与当前版本正确');
  ok(JSON.stringify(snapshot(target)) === JSON.stringify(userBefore), 'check 只读，不改任何目标文件');

  const staged = await svc.download();
  ok(staged.state === 'staged' && staged.pending?.operation === 'update' && staged.pending?.to === '1.32.0', 'download → 校验 → staged（待重启）', JSON.stringify({ state: staged.state, code: staged.code, error: staged.error, hint: staged.hint, pending: staged.pending }));
  ok(staged.lastResult === null && staged.available === null, 'staged 尚未应用（无成功回执/available 清空）');
  ok(detectInstallKind(target) === 'distribution' && fs.readFileSync(path.join(target, 'package.json'), 'utf8').includes('1.31.0'), '暂存阶段目标版本仍是旧版');
  const pendingPath = path.join(stateDir, 'pending.json');
  const txn = JSON.parse(fs.readFileSync(pendingPath, 'utf8')).txn;
  ok(/^rel-[A-Za-z0-9-]+$/.test(txn), 'pending 事务 id 安全');
  ok(fs.existsSync(releaseStatePaths(stateDir).staging) && fs.existsSync(path.join(releaseStatePaths(stateDir).staging, txn, 'payload', 'package.json')), 'staging 载荷存在');
  ok(staged.pending && !('target' in staged.pending) && !JSON.stringify(staged).includes(base), 'API 状态不含绝对本机路径');

  const cancelled = await svc.cancel();
  ok(cancelled.state === 'idle' && cancelled.code === 'UPDATE_CANCELLED', '暂存待重启可取消');
  ok(!fs.existsSync(pendingPath) && !fs.existsSync(path.join(releaseStatePaths(stateDir).staging, txn)), '取消清理 pending 与暂存');
  ok(JSON.stringify(snapshot(target)) === JSON.stringify(userBefore), '取消后目标完全未动');

  const rechecked = await svc.check();
  ok(rechecked.state === 'available', '取消后可重新检查到 available');
  const staged2 = await svc.download();
  ok(staged2.state === 'staged', '重新下载并暂存');
  const pendingBefore = JSON.parse(fs.readFileSync(pendingPath, 'utf8'));
  const txn2 = pendingBefore.txn;
  const backupDir = path.join(releaseStatePaths(stateDir).backups, txn2);
  ok(!fs.existsSync(backupDir), '应用前不创建备份目录（尚未退出 DSH）');

  const helper = runHelper(stateDir, target);
  ok(helper.status === 0, '独立 helper 成功应用（exit 0）', `${helper.status} ${helper.stdout} ${helper.stderr}`);
  ok(String(helper.stdout).includes('status=applied'), 'helper 输出 applied 终态');
  ok(!String(helper.stdout).includes(base) && !String(helper.stderr).includes(base), 'helper 输出不含绝对本机路径/目标路径');
  const journal = readTransaction(stateDir, txn2);
  ok(journal?.status === 'applied' && journal.verified === true && journal.version === '1.32.0', '成功回执 applied 且已验证版本');
  ok(fs.existsSync(pendingPath) === false && !fs.existsSync(path.join(releaseStatePaths(stateDir).staging, txn2)), '成功后清理 pending 与暂存');
  ok(fs.existsSync(path.join(backupDir, 'manifest.json')), '成功后保留备份 manifest');
  ok(fs.existsSync(path.join(backupDir, 'files', 'a.txt')) && fs.readFileSync(path.join(backupDir, 'files', 'a.txt'), 'utf8') === 'old a\n', '备份保留被覆盖文件的旧内容');
  ok(!fs.existsSync(path.join(backupDir, 'files', 'c.txt')), '备份不为原不存在的新增文件伪造旧内容');
  const bm = JSON.parse(fs.readFileSync(path.join(backupDir, 'manifest.json'), 'utf8'));
  ok(bm.files['a.txt'].existed === true && bm.files['c.txt'].existed === false && bm.overwrittenCount === 4 && bm.fileCount === 5, '备份 manifest 只记录清单文件及 existed 标志');
  ok(!JSON.stringify(bm).includes(base) && !JSON.stringify(journal).includes(base), '备份 manifest / 回执不含绝对路径');
  ok(fs.readFileSync(path.join(target, 'package.json'), 'utf8').includes('1.32.0'), '目标 package.json 已更新');
  ok(fs.readFileSync(path.join(target, 'a.txt'), 'utf8') === 'new a 1.32.0\n' && fs.readFileSync(path.join(target, 'src', 'bridge.js'), 'utf8').includes('1.32.0'), '被覆盖程序文件已替换为新版');
  ok(fs.readFileSync(path.join(target, 'c.txt'), 'utf8') === 'new file 1.32.0\n', '新版本新增的程序文件已落盘');
  ok(fs.readFileSync(path.join(target, 'b.txt'), 'utf8') === 'same b\n', '未变程序文件保持正确');
  ok(fs.readFileSync(path.join(target, 'user-extra.txt'), 'utf8').startsWith('用户自己多放') && fs.existsSync(path.join(target, 'user-dir', 'note.txt')), '用户额外文件/目录未删除');
  const newManifest = JSON.parse(fs.readFileSync(path.join(target, '.installed-manifest.json'), 'utf8'));
  ok(newManifest.version === '1.32.0' && newManifest.files['package.json'], '成功写入 .installed-manifest.json');
  const record = readInstallRecord(target);
  ok(record.version === '1.32.0' && record.installId && record.source === 'release-update', '安装记录刷新到新版本并保留 installId/source 语义');
  ok(record.installId === userBefore['.genzai-install.json'] || record.installId.length >= 8, '安装记录 installId 有效');
  ok(fs.existsSync(path.join(target, '.installed-meta.json')) === false, '不伪造旧 .installed-meta.json（原不存在）');
  // 数据/配置/密钥/角色/记忆/上传/日志类型文件全部与更新前一致。
  const userAfter = snapshot(target);
  for (const rel of Object.keys(userBefore)) {
    if (['package.json', 'src/bridge.js', 'a.txt', '.genzai-install.json'].includes(rel)) continue;
    ok(userAfter[rel] === userBefore[rel], `更新不改用户文件/非目标程序文件：${rel}`);
  }
  ok(!fs.existsSync(path.join(target, 'data', 'evil.txt')), 'data 下没有被更新器新增任何文件');
  const applyLog = fs.readFileSync(releaseStatePaths(stateDir).log, 'utf8');
  ok(applyLog.includes('已应用并验证') && !applyLog.includes(base), 'apply.log 有成功记录且不含绝对路径');
  ok(!fs.readFileSync(path.join(target, 'package.json'), 'utf8').includes('FAKE_LOCAL_SECRET'), '密钥未进入程序文件');
  ok(logs.every((line) => !line.includes(base)), '服务日志不含绝对路径');

  const { svc: svc2 } = service(target, stateDir, source.manifestFile);
  const appliedStatus = svc2.status();
  ok(appliedStatus.state === 'applied' && appliedStatus.code === 'UPDATE_APPLIED', '重启后初始展示成功回执');
  ok(appliedStatus.lastResult?.status === 'applied' && appliedStatus.install.currentVersion === '1.32.0', 'lastResult/currentVersion 反映已更新');
  const up = await svc2.check();
  ok(up.state === 'up-to-date' && up.code === 'UPDATE_UP_TO_DATE', '同版本 check → up-to-date');
  ok(up.available === null && up.rollbackAvailable === true && up.rollbackTarget === txn2, 'up-to-date 仍可回滚已应用事务');

  // 手动回滚（退出后独立进程执行）：还原旧程序文件、删除新增文件、用户额外文件/数据不变、备份保留。
  const rbPendingResult = svc2.rollback();
  ok(rbPendingResult.state === 'staged' && rbPendingResult.pending.operation === 'rollback' && rbPendingResult.code === 'UPDATE_ROLLBACK_PENDING_RESTART', '手动回滚先进入待重启状态');
  const rbPending = JSON.parse(fs.readFileSync(pendingPath, 'utf8'));
  ok(rbPending.kind === 'rollback' && rbPending.sourceTxn === txn2 && rbPending.txn.startsWith('rb-'), '回滚 pending 指向原备份事务');
  const rbHelper = runHelper(stateDir, target);
  ok(rbHelper.status === 0, '回滚 helper 成功（exit 0）', `${rbHelper.status} ${rbHelper.stdout} ${rbHelper.stderr}`);
  const rbJournal = readTransaction(stateDir, rbPending.txn);
  ok(rbJournal.status === 'rolled-back' && rbJournal.verified === true && rbJournal.code === 'UPDATE_ROLLED_BACK', '手动回滚终态 rolled-back');
  ok(fs.readFileSync(path.join(target, 'package.json'), 'utf8').includes('1.31.0'), '回滚恢复 package.json 旧版本');
  ok(fs.readFileSync(path.join(target, 'a.txt'), 'utf8') === 'old a\n' && fs.readFileSync(path.join(target, 'src', 'bridge.js'), 'utf8').includes('old'), '回滚恢复被覆盖文件旧内容');
  ok(!fs.existsSync(path.join(target, 'c.txt')), '回滚删除更新新增的程序文件 c.txt');
  ok(fs.existsSync(path.join(target, 'user-extra.txt')) && fs.existsSync(path.join(target, 'user-dir', 'note.txt')), '回滚不删除用户额外文件');
  ok(!fs.existsSync(path.join(target, '.installed-manifest.json')), '回滚恢复“原本不存在”的安装清单副本');
  const rbRecord = readInstallRecord(target);
  ok(rbRecord.version === '1.31.0' && rbRecord.installId === JSON.parse(fs.readFileSync(path.join(backupDir, 'records', '.genzai-install.json'), 'utf8')).installId, '回滚恢复原安装记录（版本/installId 一致）');
  const userAfterRollback = snapshot(target);
  for (const rel of Object.keys(userBefore)) {
    if (['package.json', 'src/bridge.js', 'a.txt'].includes(rel)) continue;
    ok(userAfterRollback[rel] === userBefore[rel], `回滚不改用户文件：${rel}`);
  }
  ok(fs.existsSync(path.join(backupDir, 'manifest.json')), '手动回滚后原备份继续保留');
  const { svc: svc3 } = service(target, stateDir, source.manifestFile);
  const afterRb = svc3.status();
  ok(afterRb.state === 'rolled-back' && afterRb.lastResult?.status === 'rolled-back', '重启后展示已回滚结果');
} catch (error) { console.error(error); process.exit(1); }

// ── 3. 校验失败：坏哈希 / 大小不符 / 坏 zip / 清单含受保护路径 / minVersion ─────────────────
try {
  const pkg = makePackage({ name: 'bad', version: '1.32.0' });
  const cases = [];
  const target1 = makeTarget('bad-sha');
  const s1 = makeSource('bad-sha', pkg, { sha256: '0'.repeat(64) });
  cases.push(['bad-sha', target1, s1, 'UPDATE_SHA256_MISMATCH']);
  const target2 = makeTarget('bad-size');
  const s2 = makeSource('bad-size', pkg, { size: pkg.zipBuf.length + 7 });
  cases.push(['bad-size', target2, s2, 'UPDATE_SIZE_MISMATCH']);
  const target3 = makeTarget('bad-zip');
  const junk = Buffer.from('this is not a zip file, definitely broken');
  const s3 = makeSource('bad-zip', { zipBuf: junk }, { sha256: sha(junk), size: junk.length });
  cases.push(['bad-zip', target3, s3, 'UPDATE_ZIP_INVALID']);
  const target4 = makeTarget('bad-protected');
  const evilFiles = {
    'package.json': `${JSON.stringify({ name: 'genzai', version: '1.32.0' })}\n`,
    'a.txt': 'new a\n',
    'data/evil.txt': 'must never be written\n',
  };
  const evilPkg = makePackage({ name: 'bad-protected', version: '1.32.0', files: evilFiles });
  const s4 = makeSource('bad-protected', evilPkg);
  cases.push(['bad-protected', target4, s4, 'UPDATE_PROTECTED_PATH']);
  for (const [name, target, source, wantCode] of cases) {
    const stateDir = path.join(base, `${name}-state`);
    const before = snapshot(target);
    const { svc } = service(target, stateDir, source.manifestFile);
    const c = await svc.check();
    ok(c.state === 'available', `${name}: check available（清单本身合法时才进入下载）`);
    const d = await svc.download();
    ok(d.state === 'failed-verify' && d.code === wantCode, `${name}: ${wantCode} → failed-verify`, `${d.state}/${d.code} ${d.error}`);
    ok(Boolean(d.error) && Boolean(d.hint), `${name}: 失败带 error/hint`);
    ok(JSON.stringify(snapshot(target)) === JSON.stringify(before), `${name}: 校验失败当前安装完全不变`);
    ok(!fs.existsSync(path.join(stateDir, 'pending.json')), `${name}: 不建 pending`);
    const staging = releaseStatePaths(stateDir).staging;
    const leftovers = fs.existsSync(staging) ? fs.readdirSync(staging) : [];
    ok(leftovers.length === 0, `${name}: 暂存清理干净`, leftovers.join(','));
  }
  ok(!fs.existsSync(path.join(base, 'bad-protected', 'data', 'evil.txt')), '受保护路径 data/evil.txt 从未写出');
  // minVersion 阻断：不下载，不把更高版本当可用更新。
  const targetMin = makeTarget('min-version');
  const sMin = makeSource('min-version', pkg, { minVersion: '1.31.5' });
  const { svc: minSvc } = service(targetMin, path.join(base, 'min-state'), sMin.manifestFile);
  const minCheck = await minSvc.check();
  ok(minCheck.state === 'blocked' && minCheck.code === 'UPDATE_MIN_VERSION' && minCheck.available === null, '当前版本低于 minVersion → blocked/UPDATE_MIN_VERSION');
} catch (error) { console.error(error); process.exit(1); }

// ── 4. 自动回滚（写入中途磁盘/占用类失败）────────────────────────────────────
try {
  const fx = await freshStaged('auto-rollback');
  const before = snapshot(fx.target);
  const pendingFile = path.join(fx.stateDir, 'pending.json');
  const txn = JSON.parse(fs.readFileSync(pendingFile, 'utf8')).txn;
  let touched = false;
  const result = applyReleasePending({
    pendingFile, targetDir: fx.target, stateRoot: fx.stateDir, now: () => new Date('2026-12-21T03:00:00Z'), log: () => {},
    faultInjector: (phase, info) => {
      if (phase === 'after-file' && info.applied === 2) { touched = true; return 'EBUSY'; }
      return null;
    },
  });
  ok(touched, '故障注入发生在已替换 2 个文件之后');
  ok(result.ok === false && result.status === 'rolled-back' && result.code === 'apply.target-busy-or-denied', '写入失败 → 自动回滚 → rolled-back', `${result.status}/${result.code}`);
  ok(result.failure?.code === 'apply.target-busy-or-denied' && result.restored === true && result.rollback?.restored >= 2, '回执保留失败原因与恢复计数');
  ok(fs.readFileSync(path.join(fx.target, 'package.json'), 'utf8').includes('1.31.0'), '自动回滚恢复 package.json');
  ok(fs.readFileSync(path.join(fx.target, 'src', 'bridge.js'), 'utf8').includes('old'), '自动回滚恢复已替换文件');
  ok(!fs.existsSync(path.join(fx.target, 'c.txt')) && !fs.existsSync(path.join(fx.target, '.installed-manifest.json')), '自动回滚清理新文件/新清单副本');
  ok(JSON.stringify(snapshot(fx.target)) === JSON.stringify(before), '自动回滚后目标与更新前逐文件一致');
  ok(fs.existsSync(path.join(releaseStatePaths(fx.stateDir).backups, txn, 'manifest.json')), '自动回滚保留备份');
  ok(!fs.existsSync(pendingFile), '自动回滚后 pending 清理');
  const journal = readTransaction(fx.stateDir, txn);
  ok(journal.status === 'rolled-back' && journal.failure?.code === 'apply.target-busy-or-denied' && journal.restored === true, '事务日志记录 failed-apply 后 rolled-back');
  const { svc } = service(fx.target, fx.stateDir, fx.source.manifestFile);
  const s = svc.status();
  ok(s.state === 'rolled-back' && s.code === 'apply.target-busy-or-denied', '重启后状态诚实显示 rolled-back 与原失败码');
  ok(s.rollbackAvailable === false, '没有“已应用”事务时不可手动回滚');
  const noRb = svc.rollback();
  ok(noRb.code === 'UPDATE_NOTHING_TO_ROLLBACK', '无可回滚事务返回 UPDATE_NOTHING_TO_ROLLBACK');
} catch (error) { console.error(error); process.exit(1); }

// ── 5. 回滚也失败（第三方改了目标）→ rollback-failed；修复冲突后按 id 手动重试成功 ─────────────
try {
  const fx = await freshStaged('rollback-failed');
  const before = snapshot(fx.target);
  const pendingFile = path.join(fx.stateDir, 'pending.json');
  const txn = JSON.parse(fs.readFileSync(pendingFile, 'utf8')).txn;
  const result = applyReleasePending({
    pendingFile, targetDir: fx.target, stateRoot: fx.stateDir, now: () => new Date('2026-12-21T04:00:00Z'), log: () => {},
    faultInjector: (phase, info) => {
      if (phase === 'after-file' && info.applied === 2) {
        // 模拟回滚前第三方改动了即将还原的 a.txt：回滚不得覆盖它，应报 rollback-failed。
        fs.writeFileSync(path.join(fx.target, 'a.txt'), 'third-party conflict\n');
        return 'EPERM';
      }
      return null;
    },
  });
  ok(result.status === 'rollback-failed' && result.code === 'UPDATE_ROLLBACK_FAILED', '回滚遇到被第三方改动的文件 → rollback-failed', `${result.status}/${result.code}`);
  ok(result.rollback?.conflicts?.some((c) => c.rel === 'a.txt' && c.reason === 'target-changed-since-update'), '冲突报告列出 a.txt 与原因');
  ok(fs.readFileSync(path.join(fx.target, 'a.txt'), 'utf8') === 'third-party conflict\n', '回滚失败不覆盖第三方改动');
  ok(Boolean(result.hint) && result.hint.includes('备份'), 'rollback-failed 提示备份保留与手动恢复');
  ok(fs.existsSync(path.join(releaseStatePaths(fx.stateDir).backups, txn, 'manifest.json')), 'rollback-failed 保留备份');
  let { svc } = service(fx.target, fx.stateDir, fx.source.manifestFile);
  let st = svc.status();
  ok(st.state === 'rollback-failed' && st.rollbackAvailable === true && st.rollbackTarget === txn, 'rollback-failed 状态可重试回滚');
  // 冲突文件不存在于任何“已应用/旧版”的可信哈希：手动回滚重试仍应失败（不猜）。
  let retry = svc.rollback({ txn });
  ok(retry.pending?.operation === 'rollback', 'rollback 动作按 id 生成重试 pending');
  const retryTxn1 = JSON.parse(fs.readFileSync(pendingFile, 'utf8')).txn;
  let helper = runHelper(fx.stateDir, fx.target);
  st = readTransaction(fx.stateDir, retryTxn1);
  ok(helper.status === 4 && st.status === 'rollback-failed', '冲突未消除时手动重试仍 rollback-failed（不覆盖冲突文件）');
  ok(fs.readFileSync(path.join(fx.target, 'a.txt'), 'utf8') === 'third-party conflict\n', '重试失败仍保留第三方内容');
  // 人工确认 a.txt 可以被更新后的新版替换（或解决冲突），再次回滚应成功。
  fs.writeFileSync(path.join(fx.target, 'a.txt'), fx.pkg.programFiles['a.txt']);
  ({ svc } = service(fx.target, fx.stateDir, fx.source.manifestFile));
  retry = svc.rollback({ txn });
  ok(retry.pending?.operation === 'rollback', '冲突修复后再次按 id 回滚');
  helper = runHelper(fx.stateDir, fx.target);
  ok(helper.status === 0, '冲突修复后回滚 helper 成功', `${helper.status} ${helper.stdout}`);
  const targetNow = snapshot(fx.target);
  for (const rel of ['package.json', 'src/bridge.js', 'a.txt', 'b.txt', 'data/bridge.json', 'data/state/role.json', 'config.json', 'user-extra.txt', 'user-dir/note.txt']) {
    ok(targetNow[rel] === before[rel], `重试回滚后恢复原文件：${rel}`);
  }
  ok(!fs.existsSync(path.join(fx.target, 'c.txt')) && !fs.existsSync(path.join(fx.target, '.installed-manifest.json')), '重试回滚清理新版新增文件');
  const original = readTransaction(fx.stateDir, txn);
  ok(original.status === 'rolled-back' && original.recoveredBy, '重试成功后原事务收敛为 rolled-back 并记录 recoveredBy');
} catch (error) { console.error(error); process.exit(1); }

// ── 6. 中断恢复（模拟进程被杀）→ 下次启动自动回滚；开发工作区 pending 启动恢复拒绝写目标 ─────────
try {
  const fx = await freshStaged('interrupted');
  const before = snapshot(fx.target);
  const pendingFile = path.join(fx.stateDir, 'pending.json');
  const txn = JSON.parse(fs.readFileSync(pendingFile, 'utf8')).txn;
  const interrupted = applyReleasePending({
    pendingFile, targetDir: fx.target, stateRoot: fx.stateDir, now: () => new Date('2026-12-21T05:00:00Z'), log: () => {},
    faultInjector: (phase, info) => phase === 'after-file' && info.applied === 2,
  });
  ok(interrupted.ok === false && interrupted.code === 'UPDATE_INTERRUPTED' && interrupted.interrupted === true, '写入中途被杀返回中断标记，不立即回滚');
  let j = readTransaction(fx.stateDir, txn);
  ok(j.status === 'applying' && j.interrupted === true && fs.existsSync(pendingFile), '中断后 journal 停留在 applying、pending 保留');
  ok(fs.readFileSync(path.join(fx.target, 'package.json'), 'utf8').includes('1.32.0'), '中断时目标确实处于半更新状态');
  ok(!fs.readFileSync(path.join(fx.target, 'package.json'), 'utf8').includes(base), '中断测试不写绝对路径');
  ok(!fs.existsSync(path.join(fx.stateDir, 'pending.json.started')), '直接中断场景没有存活 helper 标记');
  const { svc } = service(fx.target, fx.stateDir, fx.source.manifestFile);
  const recovered = svc.recoverOnStartup({ spawn: false });
  ok(recovered.changed === true, '下次启动 recoverOnStartup 执行恢复');
  j = readTransaction(fx.stateDir, txn);
  ok(j.status === 'rolled-back' && j.code === 'UPDATE_INTERRUPTED' && j.recovered === true, '中断事务被恢复为 rolled-back/UPDATE_INTERRUPTED');
  ok(JSON.stringify(snapshot(fx.target)) === JSON.stringify(before), '中断恢复后目标逐文件回到更新前（用户文件不变）');
  ok(!fs.existsSync(pendingFile), '中断恢复清理 pending');
  ok(fs.existsSync(path.join(releaseStatePaths(fx.stateDir).backups, txn, 'manifest.json')), '中断恢复保留备份');
  ok(svc.status().state === 'rolled-back' && svc.status().code === 'UPDATE_INTERRUPTED', '恢复后状态诚实显示中断/已回滚');

  // 已有 pending 的开发工作区：启动恢复同样拒绝写目标。
  const fx2 = await freshStaged('pending-git');
  const before2 = snapshot(fx2.target);
  fs.mkdirSync(path.join(fx2.target, '.git'));
  const pending2 = path.join(fx2.stateDir, 'pending.json');
  const txn2 = JSON.parse(fs.readFileSync(pending2, 'utf8')).txn;
  const { svc: svc2 } = service(fx2.target, fx2.stateDir, fx2.source.manifestFile);
  ok(svc2.status().state === 'dev-workspace', '出现 .git 后状态立即 dev-workspace（即使已有 pending）');
  const rec2 = svc2.recoverOnStartup({ spawn: false });
  ok(rec2.changed === true, '启动恢复处理了开发工作区的 pending');
  const j2 = readTransaction(fx2.stateDir, txn2);
  ok(j2.status === 'rolled-back' && j2.code === 'UPDATE_DEV_WORKSPACE' && j2.restored === false, '启动恢复记录 UPDATE_DEV_WORKSPACE 且未恢复写入');
  ok(JSON.stringify(snapshot(fx2.target)) === JSON.stringify(before2), '启动恢复拒绝写后 git 目标逐文件不变');
  ok(!fs.existsSync(pending2), '拒绝后的 pending 被清理');
  const out2 = svc2.status();
  ok(out2.state === 'dev-workspace' && out2.code === 'UPDATE_DEV_WORKSPACE', '启动恢复后仍显示 dev-workspace，lastResult 保留拒绝原因');
  ok(out2.lastResult?.code === 'UPDATE_DEV_WORKSPACE', 'lastResult 暴露 UPDATE_DEV_WORKSPACE');
  // 直接让 helper 在 git 工作区应用同样拒绝。
  const fx3 = await freshStaged('helper-git');
  const before3 = snapshot(fx3.target);
  fs.mkdirSync(path.join(fx3.target, '.git'));
  const pendingFile3 = path.join(fx3.stateDir, 'pending.json');
  const txn3 = JSON.parse(fs.readFileSync(pendingFile3, 'utf8')).txn;
  const refused = applyReleasePending({ pendingFile: pendingFile3, targetDir: fx3.target, stateRoot: fx3.stateDir, now: () => new Date(), log: () => {} });
  ok(refused.ok === false && refused.code === 'UPDATE_DEV_WORKSPACE', 'helper 在 git 工作区拒绝写目标');
  ok(JSON.stringify(snapshot(fx3.target)) === JSON.stringify(before3), 'helper 拒绝后 git 目标完全未动');
  ok(!fs.existsSync(path.join(fx3.stateDir, 'transactions', `${txn3}.json`)) && fs.existsSync(pendingFile3), 'helper 拒绝时不建事务日志、不写任何目标/备份');
  // staging 之后源清单被替换成恶意/损坏包：helper 仍会重验暂存哈希，不信任下载时一次校验。
  const fx4 = await freshStaged('staging-tampered');
  const payloadA = path.join(releaseStatePaths(fx4.stateDir).staging, JSON.parse(fs.readFileSync(path.join(fx4.stateDir, 'pending.json'), 'utf8')).txn, 'payload', 'a.txt');
  fs.writeFileSync(payloadA, 'tampered after staging');
  const tamperRes = applyReleasePending({ pendingFile: path.join(fx4.stateDir, 'pending.json'), targetDir: fx4.target, stateRoot: fx4.stateDir, now: () => new Date(), log: () => {} });
  ok(tamperRes.ok === false && tamperRes.code === 'UPDATE_STAGING_HASH_MISMATCH', 'helper 应用前重验暂存哈希，发现暂存被改 → 拒绝');
  ok(fs.readFileSync(path.join(fx4.target, 'package.json'), 'utf8').includes('1.31.0'), '暂存被改时目标保持旧版');
} catch (error) { console.error(error); process.exit(1); }

try {
  // rollbackFromBackup 对非发行版/未知目录不猜：没有备份时明确失败。
  const noBackup = rollbackFromBackup({ targetDir: path.join(base, 'no-target'), stateRoot: path.join(base, 'no-state'), txn: 'rel-missing' });
  ok(noBackup.ok === false && noBackup.code === 'rollback.no-backup', '无备份回滚明确失败 rollback.no-backup');
} catch (error) { console.error(error); process.exit(1); }

// 最终清理并确认没有测试夹具误写进项目目录。
const probe = path.resolve(base);
if (!probe.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`临时目录越界：${probe}`);
console.log(`将删除临时目录：${probe}`);
fs.rmSync(probe, { recursive: true, force: true });
console.log(`✅ test-release-engine：${passed} 项通过`);
