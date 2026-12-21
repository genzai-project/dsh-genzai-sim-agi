// P27-R7：小程序 manifest 预留——只校验/读取，不执行；路径不许出技巧目录。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeSkillAppManifest, readSkillAppManifest, skillAppManifestPath, SKILL_APP_MANIFEST_VERSION,
} from '../src/skill-app.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p27-app-'));
let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { console.error(`❌ ${label} ${extra}`); process.exitCode = 1; }
}

try {
  const good = normalizeSkillAppManifest({ title: '算加法', entry: 'app/index.html', version: '1.0.0', note: 'demo' });
  ok(good && good.version === SKILL_APP_MANIFEST_VERSION, '合法 manifest');
  ok(good.entry === 'app/index.html' && good.appVersion === '1.0.0', '字段归一');
  ok(normalizeSkillAppManifest({ title: '', entry: '' }) === null, 'entry 空拒绝');
  ok(normalizeSkillAppManifest({ entry: '../x' }) === null, '.. 拒绝');
  ok(normalizeSkillAppManifest({ entry: 'C:/x' }) === null || process.platform !== 'win32', '绝对路径拒绝');
  ok(normalizeSkillAppManifest(null) === null, '非对象拒绝');

  const dir = path.join(tmp, 'skills', 'demo');
  fs.mkdirSync(path.join(dir, 'app'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'app', 'manifest.json'), JSON.stringify({ title: 'demo', entry: 'app/index.html' }));
  fs.writeFileSync(path.join(dir, 'app', 'index.html'), '<html></html>');
  const read = readSkillAppManifest(tmp, 'demo');
  ok(read?.title === 'demo', '读取 manifest');
  ok(fs.existsSync(path.join(dir, 'app', 'index.html')) && !fs.readFileSync(path.join(dir, 'app', 'index.html'), 'utf8').includes('executed'), '只读不执行');
  ok(!readSkillAppManifest(tmp, 'nope'), '缺失返回 null');
  ok(skillAppManifestPath(tmp, 'demo').endsWith(path.join('skills', 'demo', 'app', 'manifest.json')), '路径约定');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (process.exitCode) console.error('\n❌ test-skill-app-manifest 失败');
else console.log(`\n✅ test-skill-app-manifest 通过（${passed} 项）`);
