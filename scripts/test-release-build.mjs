// @domain release
// @slow 使用 git 子进程与临时仓库验证从提交对象构建发行包
// P77-S2：release-build 只从干净 git 提交打包；排除个人数据/证据；保留安装器/许可/文档；外部清单/SHA/说明一致。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildRelease, notesFromChangelog } from './release-build.mjs';
import { inspectZip } from '../plugins/dsh-genzai-sim-agi/lib/release-zip.mjs';
import { normalizeReleaseManifest } from '../plugins/dsh-genzai-sim-agi/lib/release-engine.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
const ok = (cond, label, extra = '') => {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
};
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-release-build-'));
const repo = path.join(base, 'repo');
const out1 = path.join(base, 'out1');
const out2 = path.join(base, 'out2');
const write = (rel, text) => { const file = path.join(repo, ...rel.split('/')); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
try {
  fs.mkdirSync(repo, { recursive: true });
  for (const rel of ['scripts/release-manifest.mjs', 'scripts/release-excludes.mjs', 'scripts/release-build.mjs', 'plugins/dsh-genzai-sim-agi/lib/release-zip.mjs']) {
    const dst = path.join(repo, ...rel.split('/'));
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(path.join(ROOT, ...rel.split('/')), dst);
  }
  write('package.json', JSON.stringify({ name: 'genzai', version: '9.9.9', type: 'module' }, null, 2) + '\n');
  write('CHANGELOG.md', '# 变更\n\n## 未发布 · 后续\n\n不应被选中。\n\n## 9.9.9（2026-12-21，候选说明）\n\n- 仅测试夹具：候选说明来自此段。\n- 第二条说明。\n\n## 9.9.8（旧）\n\n- 旧版。\n');
  write('LICENSE', 'Apache License 2.0 fixture\n');
  write('NOTICE', 'The GENZAI Project Authors fixture\n');
  write('README.md', '# fixture\n');
  write('src/bridge.js', 'export const fixture = true;\n');
  write('docs/guide.md', '# 用户指南\n');
  write('dist/README.md', '# installer\n');
  write('dist/installer/install.mjs', '// installer fixture\n');
  write('dist/installer/check.bat', '@echo off\r\nchcp 65001 >nul\r\n');
  write('release/README.md', '# release fixture\n');
  write('release/other.txt', 'not included\n');
  write('scripts/apply-update.mjs', '// updater fixture\n');
  write('dsh/agent-presets/main/preset.yml', 'name: main\n');
  write('data/bridge.json', '{"token":"fake-secret-not-included"}\n');
  write('config.json', '{"secret":"fake"}\n');
  write('bili.config.json', '{"cookie":"fake"}\n');
  write('.env', 'FAKE_TOKEN=notincluded\n');
  write('node_modules/pkg/index.js', 'module.exports = 1;\n');
  write('_work/evidence.md', '# not included\n');
  write('logs/a.log', 'log\n');
  write('assets/pet.png', Buffer.from('fake png'));
  write('roles/private.md', 'personal role\n');
  write('.tmp-x/cache.js', 'cache\n');
  write('certs/a.pem', 'fake key\n');
  write('debug.log', 'debug\n');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Fixture'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'genzai-fixture@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: repo });
  execFileSync('git', ['add', '-f', '-A'], { cwd: repo });
  execFileSync('git', ['commit', '-q', '-m', 'fixture initial'], { cwd: repo });
  const gen = execFileSync(process.execPath, [path.join(repo, 'scripts', 'release-manifest.mjs')], { cwd: repo, encoding: 'utf8' });
  ok(/install-manifest:/.test(gen), '夹具安装清单从 HEAD 生成');
  const manifestText = fs.readFileSync(path.join(repo, 'release', 'install-manifest.json'), 'utf8');
  ok(manifestText.includes('dist/installer/install.mjs'), '新口径安装清单包含 dist/installer');
  ok(manifestText.includes('release/README.md'), '新口径安装清单包含 release/README.md');
  ok(!manifestText.includes('release/install-manifest.json'), '安装清单不包含自身（避免自引用）');
  ok(!manifestText.includes('"data/'), '安装清单不含 data/');
  ok(!manifestText.includes('_work/'), '安装清单不含 _work');
  execFileSync('git', ['add', '-f', 'release/install-manifest.json'], { cwd: repo });
  execFileSync('git', ['commit', '-q', '-m', 'chore(release): manifest fixture'], { cwd: repo });
  ok(execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }).trim() === '', '夹具工作区干净');

  ok(notesFromChangelog('## 未发布\n- no\n\n## 1.2.3（x）\n- yes\n\n## 1.2.2\n- no\n', '1.2.3').includes('yes'), 'CHANGELOG 版本段提取正确');
  ok(notesFromChangelog('## 未发布 · 1.2.3\n- no\n', '1.2.3') === '', '未发布段不算正式版本说明');
  ok(notesFromChangelog('## 1.2.4（未发布状态说明，但仍是正式版本段）\n- yes\n', '1.2.4').includes('yes'), '正式版本标题正文提到“未发布”不影响提取');

  const oldEpoch = process.env.SOURCE_DATE_EPOCH;
  process.env.SOURCE_DATE_EPOCH = '1797811200';
  let built;
  try { built = buildRelease({ root: repo, ref: 'HEAD', outRoot: out1, minVersion: '1.0.0', quiet: true }); }
  finally { if (oldEpoch === undefined) delete process.env.SOURCE_DATE_EPOCH; else process.env.SOURCE_DATE_EPOCH = oldEpoch; }
  const zipFile = path.join(out1, '9.9.9', 'genzai-9.9.9-win-x64.zip');
  ok(fs.existsSync(zipFile), '输出带版本的发行 zip');
  const zipBuf = fs.readFileSync(zipFile);
  ok(built.zipSha === sha(zipBuf), '构建回执 sha256 与 zip 字节一致');
  const shaText = fs.readFileSync(`${zipFile}.sha256`, 'utf8');
  ok(shaText === `${built.zipSha}  genzai-9.9.9-win-x64.zip\n`, '外部 .sha256 文件为 sha256sum 兼容格式');
  const zip = inspectZip(zipBuf, { maxTotalBytes: 128 * 1024 * 1024 });
  const names = new Set(zip.files.map((f) => f.name));
  for (const rel of ['package.json', 'CHANGELOG.md', 'LICENSE', 'NOTICE', 'README.md', 'docs/guide.md', 'dist/README.md', 'dist/installer/install.mjs', 'dist/installer/check.bat', 'release/README.md', 'scripts/apply-update.mjs', 'scripts/release-manifest.mjs', 'dsh/agent-presets/main/preset.yml', 'release/install-manifest.json', 'release/update-manifest.json']) {
    ok(names.has(rel), `发行 zip 保留 ${rel}`);
  }
  const forbidden = [...names].filter((name) => /(^|\/)(data|node_modules|_work|assets|roles|logs|\.tmp-x|certs)(\/|$)|(^|\/)(config\.json|bili\.config\.json|\.env|debug\.log|\.installed-meta\.json|\.installed-manifest\.json|\.genzai-install\.json)$|\.(log|pem)$/.test(name));
  ok(forbidden.length === 0, '发行 zip 不含数据/密钥/依赖/证据/日志/缓存', forbidden.join('、'));
  const inZipManifest = JSON.parse(zip.files.find((f) => f.name === 'release/install-manifest.json').data.toString('utf8'));
  const headManifest = execFileSync('git', ['show', 'HEAD:release/install-manifest.json'], { cwd: repo, encoding: 'utf8' });
  ok(JSON.stringify(inZipManifest) === JSON.stringify(JSON.parse(headManifest)), '包内 install-manifest 逐字节来自提交');
  for (const file of zip.files.filter((f) => f.name !== 'release/install-manifest.json' && f.name !== 'release/update-manifest.json')) {
    ok(inZipManifest.files[file.name] === file.sha256, `包内逐文件哈希与清单一致：${file.name}`);
  }
  const inZipMeta = JSON.parse(zip.files.find((f) => f.name === 'release/update-manifest.json').data.toString('utf8'));
  ok(inZipMeta.kind === 'genzai-release-package' && inZipMeta.version === '9.9.9' && inZipMeta.channel === 'stable', '包内版本元数据字段正确');
  ok(!('asset' in inZipMeta) && !('sha256' in inZipMeta), '包内元数据不写自引用的 zip sha256/size');
  ok(inZipMeta.notes.includes('候选说明来自此段'), '包内版本说明来自 CHANGELOG 正式版本段');
  const external = JSON.parse(fs.readFileSync(path.join(out1, '9.9.9', 'update-manifest.json'), 'utf8'));
  const normalized = normalizeReleaseManifest(external);
  ok(normalized.version === '9.9.9' && normalized.asset.size === zipBuf.length && normalized.asset.sha256 === built.zipSha, '外部 update-manifest 可被更新引擎规范化校验');
  ok(normalized.minVersion === '1.0.0' && external.publishedAt === new Date(1797811200 * 1000).toISOString(), '外部清单 minVersion/发布时间正确');
  ok(/9\.9\.9/.test(fs.readFileSync(path.join(out1, '9.9.9', 'candidate-notes.md'), 'utf8')), '候选说明已生成');
  const externalText = fs.readFileSync(path.join(out1, '9.9.9', 'update-manifest.json'), 'utf8') + fs.readFileSync(path.join(out1, '9.9.9', 'build-receipt.json'), 'utf8') + fs.readFileSync(path.join(out1, '9.9.9', 'candidate-notes.md'), 'utf8');
  ok(!externalText.includes(base) && !/[A-Za-z]:\\\\/.test(externalText), '清单/回执/候选说明不含本机绝对路径');
  ok(!externalText.includes('fake-secret-not-included'), '清单/回执不含夹带密钥内容');

  // 确定性：同一提交 + 同一 SOURCE_DATE_EPOCH → 同一 zip 字节。
  const oldEpoch2 = process.env.SOURCE_DATE_EPOCH;
  process.env.SOURCE_DATE_EPOCH = '1797811200';
  let built2;
  try { built2 = buildRelease({ root: repo, outRoot: out2, minVersion: '1.0.0', quiet: true }); }
  finally { if (oldEpoch2 === undefined) delete process.env.SOURCE_DATE_EPOCH; else process.env.SOURCE_DATE_EPOCH = oldEpoch2; }
  ok(built2.zipSha === built.zipSha, '确定性构建：同提交/同时间 zip sha256 相同');

  // 未提交改动 → 拒绝。
  fs.appendFileSync(path.join(repo, 'docs', 'guide.md'), '\n未提交改动\n');
  let dirtyCode = '';
  try { buildRelease({ root: repo, outRoot: out1, minVersion: '1.0.0', quiet: true }); } catch (error) { dirtyCode = error.code; }
  ok(dirtyCode === 'RELEASE_WORKTREE_DIRTY', '工作区不干净时 release-build 拒绝出包', dirtyCode);
  execFileSync('git', ['checkout', '--', 'docs/guide.md'], { cwd: repo });
  ok(!fs.existsSync(path.join(repo, '_work', 'P77', 'release')), '构建输出不会落进被检查的仓库工作区');
} finally {
  const probe = path.resolve(base);
  if (!probe.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`临时目录越界：${probe}`);
  console.log(`将删除临时目录：${probe}`);
  fs.rmSync(probe, { recursive: true, force: true });
}
console.log(`✅ test-release-build：${passed} 项通过`);
