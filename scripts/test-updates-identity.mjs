// 更新链身份回归：GENZAI 的包名/UA 不再被 surfcore 旧身份挡住；旧 zip 仍兼容。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isTrustedZipInstall, UPDATE_USER_AGENT } from '../plugins/dsh-genzai-sim-agi/lib/updates.js';

let passed = 0;
const ok = (cond, label) => {
  if (!cond) { console.error(`❌ ${label}`); process.exit(1); }
  passed += 1;
};

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-update-identity-'));
const make = (name, pkg, withGit = false) => {
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg), 'utf8');
  if (withGit) fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  return dir;
};

try {
  ok(UPDATE_USER_AGENT === 'genzai-updates', 'UA 用 genzai-updates');
  ok(isTrustedZipInstall(make('genzai', { name: 'genzai', version: '1.0.7' })), '根包名 genzai 可信');
  ok(isTrustedZipInstall(make('plugin', { name: 'dsh-genzai-sim-agi', version: '1.0.7' })), '插件包名可信');
  ok(isTrustedZipInstall(make('old', { name: 'surfcore', version: '0.8.8' })), '旧 surfcore 包名兼容');
  ok(!isTrustedZipInstall(make('unknown', { name: 'other-plugin', version: '1.0.0' })), '陌生包名不可信');
  ok(!isTrustedZipInstall(make('gitcopy', { name: 'genzai', version: '1.0.7' }, true)), 'git 工作副本不可信');
  ok(!isTrustedZipInstall(path.join(base, 'missing')), '不存在的目录不可信');
} finally {
  fs.rmSync(base, { recursive: true, force: true });
}

console.log(`✅ test-updates-identity：${passed} 项通过`);
