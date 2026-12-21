// 发布数据边界门禁（P15-R3）：个人数据绝不能被装进发布包。
//
// 判据只有三条，但每条都必须真的能失败：
//   ① 数据清单里每个分组都标了 publishExcluded；
//   ② 仓库内的数据路径（项目 config.json / roles/ / state/）都在排除表里；
//   ③ 已生成的 install-manifest 不含任何数据文件，且版本与 package.json 一致。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXCLUDE_DIRS, EXCLUDE_FILES, filterTracked, isReleasePathAllowed } from './release-excludes.mjs';
import { isProtectedUserPath } from '../src/install-record.js';
import { DATA_GROUPS } from '../src/data-inventory.js';

const root = fileURLToPath(new URL('..', import.meta.url));
let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

// ① 分组标记
ok(DATA_GROUPS.length >= 8, '数据分组至少 8 类');
for (const group of DATA_GROUPS) {
  ok(group.publishExcluded === true, `分组 ${group.id} 必须标记 publishExcluded`);
}
ok(DATA_GROUPS.some((g) => g.protected && g.id === 'security'), '安全组必须是 protected');

// ② 排除表覆盖仓库内数据路径
for (const dir of ['state', 'roles', 'characters', 'backups', 'logs', 'release']) {
  ok(EXCLUDE_DIRS.has(dir), `排除目录缺 ${dir}`);
}
for (const file of ['config.json', 'bili.config.json', '.installed-meta.json', '.installed-manifest.json']) {
  ok(EXCLUDE_FILES.has(file), `排除文件缺 ${file}`);
}

// 过滤器的阳性/阴性用例：不能"规则写错但永远绿"
const dropped = filterTracked([
  'state/bridge.log',
  'config.json',
  'bili.config.json',
  'roles/小咪.md',
  'plugins/x/characters/a.json',
  'release/install-manifest.json',
  '.installed-meta.json',
  'node_modules/foo/index.js',
  'some/state/nested.json',
]);
ok(dropped.length === 0, '数据/依赖/清单路径都被过滤', dropped.join(','));
const kept = filterTracked([
  'src/bridge.js',
  'plugins/dsh-genzai-sim-agi/lib/index.js',
  'docs/README.md',
  'package.json',
  'scripts/test-audit.mjs',
  'dist/installer/install.mjs',
  'dist/README.md',
  'release/README.md',
]);
ok(kept.length === 8, '普通代码/文档/安装器不被误杀', kept.join(','));
ok(filterTracked(['release/install-manifest.json']).length === 0, '安装清单自身不进 files（避免自引用）');
ok(filterTracked(['dist/other.exe', 'release/other.txt']).length === 0, 'dist/ 与 release/ 的非白名单文件仍排除');
ok(filterTracked(['data/x', 'config.json', '.genzai-install.json', '.env', 'x/y.log', '_work/a', '.tmp-x/a', '.git/config']).length === 0, '数据/记录/密钥/日志/证据仍全部排除');
// P78-S2：内部台账不进用户发行包（主人原话/轮次/交接/验收/逐案例/归档），随包文档仍保留。
ok(filterTracked([
  'docs/DECISIONS.md', 'docs/ROUNDS.md', 'docs/SESSION-BRIEF.md', 'docs/PROJECT-STATE.md',
  'docs/ACCEPTANCE.md', 'docs/DEV-SPEED.md', 'docs/cases/2026-12-20-x.md', 'docs/archive/P15.md',
]).length === 0, '内部台账/逐案例/归档不进用户发行包');
ok(filterTracked(['docs/RELEASE.md', 'docs/THIRD-PARTY.md', 'docs/ACKNOWLEDGEMENTS.md', 'docs/README.md']).length === 4, '随包文档（发布说明/第三方/致谢/文档索引）仍保留');

// 仓库内的数据分组路径必须命中排除规则
for (const group of DATA_GROUPS) {
  for (const item of group.items) {
    if (item.root !== 'project') continue; // ~/.dsh 下的路径本来就不在仓库里
    const first = String(item.path).split('/')[0];
    const base = String(item.path).split('/').pop();
    ok(EXCLUDE_DIRS.has(first) || EXCLUDE_FILES.has(base), `项目内数据路径未被排除：${item.path}`);
  }
}

// ③ 清单本身
const manifestFile = path.join(root, 'release', 'install-manifest.json');
ok(fs.existsSync(manifestFile), '缺少 release/install-manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
const keys = Object.keys(manifest.files ?? {});
ok(keys.length > 500, '清单文件数异常（太少说明生成错了）');
const leaked = keys.filter((rel) => !isReleasePathAllowed(rel) || isProtectedUserPath(rel));
ok(leaked.length === 0, '清单里混进了数据文件', leaked.slice(0, 5).join(','));
const internalDocs = keys.filter((rel) => /^docs\/(DECISIONS|ROUNDS|SESSION-BRIEF|PROJECT-STATE|ACCEPTANCE|DEV-SPEED)\.md$/.test(rel)
  || rel.startsWith('docs/cases/') || rel.startsWith('docs/archive/'));
ok(internalDocs.length === 0, '清单里没有内部台账/逐案例/归档（用户包不该带主人原话与内部案例）', internalDocs.slice(0, 5).join(','));
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
assert.equal(manifest.version, pkg.version, '清单版本与 package.json 不一致');

console.log(`✅ test-release-data-boundary：${passed} 项断言通过（清单 ${keys.length} 个文件）`);
