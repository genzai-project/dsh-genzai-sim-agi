// @domain release
// P77-S2：安装形态判定（git 优先 → distribution → unknown）、安装记录幂等、受保护用户路径。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  detectInstallKind, describeInstall, readInstallRecord, writeInstallRecord, isProtectedUserPath,
  INSTALL_RECORD_FILE,
} from '../src/install-record.js';

let passed = 0;
const ok = (cond, label, extra = '') => {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
};
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-install-record-'));
if (!base.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`临时目录越界：${base}`);
const makeDir = (name) => { const dir = path.join(base, name); fs.mkdirSync(dir, { recursive: true }); return dir; };
try {
  const empty = makeDir('empty');
  ok(detectInstallKind(empty) === 'unknown', '空目录 = unknown');
  ok(detectInstallKind(path.join(base, 'missing')) === 'unknown', '不存在目录 = unknown');
  fs.writeFileSync(path.join(empty, 'package.json'), JSON.stringify({ name: 'genzai', version: '1.31.0' }));
  ok(detectInstallKind(empty) === 'unknown', '只有 package.json 不算发行版凭证');

  fs.writeFileSync(path.join(empty, '.installed-meta.json'), JSON.stringify({ version: '1.31.0', at: new Date().toISOString() }));
  ok(detectInstallKind(empty) === 'distribution', '旧 .installed-meta.json 仍算发行版凭证');
  ok(describeInstall(empty).evidence === 'legacy-installed-meta', '旧凭证 evidence 标明 legacy');

  const legacyOnly = makeDir('legacy-only');
  fs.writeFileSync(path.join(legacyOnly, '.installed-meta.json'), JSON.stringify({ version: '1.30.0', at: new Date().toISOString() }));
  ok(detectInstallKind(legacyOnly) === 'distribution', '只有旧 meta 也算发行版');
  fs.writeFileSync(path.join(legacyOnly, '.installed-meta.json'), JSON.stringify({ foo: 1 }));
  ok(detectInstallKind(legacyOnly) === 'unknown', '旧 meta 无效（无 version）= unknown');

  const dist = makeDir('dist');
  fs.writeFileSync(path.join(dist, 'package.json'), JSON.stringify({ name: 'genzai', version: '1.31.0' }));
  const first = writeInstallRecord(dist, { version: '1.31.0', source: 'release-installer', now: new Date('2026-12-20T01:00:00Z') });
  ok(first.schemaVersion === 1 && first.version === '1.31.0' && first.installId, '写记录含 schema/version/installId');
  ok(/^[A-Za-z0-9._-]{8,80}$/.test(first.installId), 'installId 字符集安全');
  ok(detectInstallKind(dist) === 'distribution', '新记录 → distribution');
  ok(describeInstall(dist).evidence === 'install-record', '新记录 evidence=install-record');
  const second = writeInstallRecord(dist, { version: '1.31.0', source: 'release-installer', now: new Date('2026-12-20T02:00:00Z') });
  ok(second.installId === first.installId, '重复写保留 installId');
  ok(second.installedAt === first.installedAt, '重复写保留 installedAt');
  ok(second.updatedAt !== first.updatedAt, '重复写刷新 updatedAt');
  ok(readInstallRecord(dist).version === '1.31.0', '读回记录版本正确');
  ok(describeInstall(dist).version === '1.31.0', 'describeInstall 取 package.json 版本');
  ok(!JSON.stringify(describeInstall(dist)).includes(base), 'describeInstall 不含绝对路径');

  const corrupt = makeDir('corrupt');
  fs.writeFileSync(path.join(corrupt, INSTALL_RECORD_FILE), '{bad json');
  ok(detectInstallKind(corrupt) === 'unknown', '坏记录 JSON = unknown');
  fs.writeFileSync(path.join(corrupt, INSTALL_RECORD_FILE), JSON.stringify({ schemaVersion: 1, installId: 'abc', version: '1.0.0', installedAt: new Date().toISOString(), source: 'x' }));
  ok(detectInstallKind(corrupt) === 'unknown', 'installId 太短/字段不合规 = unknown');

  const gitDir = makeDir('git-dir');
  fs.mkdirSync(path.join(gitDir, '.git'));
  writeInstallRecord(gitDir, { version: '1.31.0', source: 'test' }).installId;
  // 上一行应在 .git 存在时抛错，不会执行到这里。
  ok(false, 'git 目录写记录必须抛错');
} catch (error) {
  if (error?.code === 'UPDATE_DEV_WORKSPACE') passed += 1;
  else { console.error(error); process.exit(1); }
}
try {
  const gitFile = makeDir('git-file');
  fs.writeFileSync(path.join(gitFile, '.git'), 'gitdir: ../some-worktree\n');
  fs.writeFileSync(path.join(gitFile, 'package.json'), JSON.stringify({ version: '2.0.0' }));
  fs.writeFileSync(path.join(gitFile, INSTALL_RECORD_FILE), JSON.stringify({ schemaVersion: 1, installId: 'valid-install-id', version: '2.0.0', installedAt: new Date().toISOString(), source: 'test' }));
  ok(detectInstallKind(gitFile) === 'git', 'git worktree（.git 文件）优先于安装记录');
  let threw = false;
  try { writeInstallRecord(gitFile, { version: '2.0.0', source: 'test' }); } catch (e) { threw = e.code === 'UPDATE_DEV_WORKSPACE'; }
  ok(threw, 'worktree 中写安装记录被拒绝（UPDATE_DEV_WORKSPACE）');
  ok(describeInstall(gitFile).kind === 'git', 'describeInstall 保持 git 优先');

  // 数据根 / 配置文件 / 密钥 / 运行期目录全部受保护；程序文件不受保护。
  for (const rel of ['data/bridge.json', 'data/state/x.json', 'config.json', 'plugins/x/config.json', 'bili.config.json', ['data', 'characters', 'placeholder.md'].join('/'), 'roles/a.md', 'uploads/x.png', 'models/m.bin', 'voice-packs/v/model.bin', 'node_modules/x/index.js', '.git/config', '.installed-meta.json', '.installed-manifest.json', '.genzai-install.json', 'secrets.json', '.env', '.env.local', 'certs/a.pem', 'logs/a.log', 'debug.log', 'plugins/x/pet/a.js', 'backups/x/a', 'staging/x', 'a/../b', 'C:/x', '/etc/passwd', 'a\\b', 'CON', 'dir/aux.txt', 'trailing. ', '', 'x/nul'] ) {
    ok(isProtectedUserPath(rel) === true, `受保护路径：${JSON.stringify(rel)}`);
  }
  for (const rel of ['package.json', 'src/bridge.js', 'plugins/dsh-genzai-sim-agi/lib/index.js', 'scripts/apply-update.mjs', 'docs/README.md', 'dist/installer/install.mjs', 'release/install-manifest.json', 'LICENSE', '.github/workflows/a.yml', 'config.example.json']) {
    ok(isProtectedUserPath(rel) === false, `程序文件不被误判为受保护：${rel}`);
  }
} finally {
  const probe = path.resolve(base);
  if (!probe.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`拒绝删除越界路径：${probe}`);
  console.log(`将删除临时目录：${probe}`);
  fs.rmSync(probe, { recursive: true, force: true });
}
console.log(`✅ test-install-record：${passed} 项通过`);
