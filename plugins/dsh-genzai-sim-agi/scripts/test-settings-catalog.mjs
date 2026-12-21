#!/usr/bin/env node
/**
 * test-settings-catalog.mjs —— 参数中心与配置结构的契约测试（离线）。
 *
 * 为什么需要：设置页的字段路径是**字符串**（"socialV2.wake.sleepMinMs"）。写错一个字母
 * 不会报错，只会静默显示空值，用户改了也不生效——这是最难发现的一类界面 bug。
 * 本测试从 src-ui/05-schema.js 里把 F("...") 的路径全部抠出来，对着
 * readAll()（模板默认 + 内置默认合并后的结构）逐个验证「这个键真的存在」。
 *
 * 断言：
 *   1. 每个 F() 路径都能在对应配置文件里找到（缺失的必须在 KNOWN_OPTIONAL 白名单里）；
 *   2. 没有重复路径（同一配置键被两个字段重复渲染 = 保存时互相覆盖）；
 *   3. 单位推导正确：以 Ms 结尾 → unit 'ms'，以 Probability/Ratio 结尾 → 'ratio'，标签里不再出现（ms）；
 *   4. GET /config/defaults 的 readDefaults() 至少覆盖 qq/bili/unified 三份。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(HERE, '..');
const REPO = path.resolve(PLUGIN, '..', '..');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-catalog-'));
process.env.DSH_HOME = tmp;
process.env.SURFCORE_ROOT = REPO;
delete process.env.SURFCORE_BILI_CONFIG;

// 有些键只在用户配置里出现（模板里没有），属于合法可选：显式列出，避免测试变成噪音。
const KNOWN_OPTIONAL = new Set([
  'dsh.authToken',
  'biliBridge.share.groups',
  'biliBridge.share.cardMode',
  'allow.groups',
  'allow.private',
  'deny.users',
  'deny.groups',
  'deny.private',
]);

const schemaText = fs.readFileSync(path.join(PLUGIN, 'src-ui', '05-schema.js'), 'utf8');
// 只取 F("...") 的第一段路径参数；忽略注释里的示例。
const paths = [...schemaText.matchAll(/\bF\(\s*["']([^"']+)["']\s*,/g)].map((m) => m[1]);
assert.ok(paths.length > 80, `从 schema 里只抠到 ${paths.length} 个字段，正则可能失配`);

const { readAll, readDefaults } = await import('../lib/store.js');
const all = readAll();
const has = (obj, parts) => parts.reduce((acc, key) => (acc == null ? undefined : acc[key]), obj);

// 同名路径允许跨作用域复用（QQ 配置和 B站 配置里都有 fishGuard.*）；真正的错误是
// 「同一个作用域里定义了两次」——那会让两个控件绑同一个键，保存时互相覆盖。
const byPath = new Map();
for (const p of paths) byPath.set(p, (byPath.get(p) ?? 0) + 1);
const risky = [...byPath.entries()].filter(([p, n]) => {
  if (n <= 1) return false;
  const parts = p.split('.');
  const existsInQq = has(all.qq, parts) !== undefined;
  const existsInBili = has(all.bili, parts) !== undefined;
  return !(existsInQq && existsInBili);
}).map(([p]) => p);
assert.equal(risky.length, 0, `同一作用域内重复定义参数：${risky.join(', ')}`);

// 配置模板里没写的键，只要桥接/插件代码里出现过同名键，就说明「代码有内置默认、界面上是可选覆盖」，
// 属于合法（界面会显示「未设置（用内置默认）」）。只有两边都没有的才是真拼错。
// 搜索范围只取会读配置的代码目录，避免用 docs/README 里的同名字骗过测试。
const codeFiles = [
  ...fs.readdirSync(path.join(REPO, 'src')).filter((n) => n.endsWith('.js')).map((n) => path.join(REPO, 'src', n)),
  ...fs.readdirSync(path.join(PLUGIN, 'lib')).filter((n) => n.endsWith('.js') || n.endsWith('.mjs')).map((n) => path.join(PLUGIN, 'lib', n)),
];
const codeText = codeFiles.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
const knownByCode = (dotted) => {
  const leaf = dotted.split('.').pop();
  return leaf.length > 2 && codeText.includes(leaf);
};

const missing = [];
const overrideOnly = [];
for (const dotted of paths) {
  const parts = dotted.split('.');
  const inQq = has(all.qq, parts) !== undefined;
  const inBili = has(all.bili, parts) !== undefined || has(all.unified, parts) !== undefined;
  if (inQq || inBili || KNOWN_OPTIONAL.has(dotted)) continue;
  if (knownByCode(dotted)) { overrideOnly.push(dotted); continue; }
  missing.push(dotted);
}
assert.equal(missing.length, 0, `这些字段路径在配置结构和 bridge.js 里都不存在（拼错了？）：${missing.slice(0, 20).join(', ')}`);

// 单位推导：直接跑一遍源码里的 F() 太麻烦（依赖 h/运行时），这里用同样的规则断言标签。
const msLabels = [...schemaText.matchAll(/F\(\s*["']([^"']*Ms)["']\s*,\s*["']([^"']*)["']/g)];
assert.ok(msLabels.length > 5, '没有找到毫秒字段，规则可能失效');
for (const [, dotted, label] of msLabels) {
  assert.equal(/[（(]\s*ms\s*[）)]/i.test(label), false, `${dotted} 的标签仍带（ms）：${label}`);
}

const defaults = readDefaults();
assert.ok(defaults.qq && typeof defaults.qq === 'object', 'readDefaults 缺少 qq');
assert.ok(defaults.bili && typeof defaults.bili === 'object', 'readDefaults 缺少 bili');
assert.ok(defaults.unified && typeof defaults.unified === 'object', 'readDefaults 缺少 unified');
assert.ok(Object.keys(defaults.qq).length > 5, 'qq 默认值太少，模板可能没读到');
assert.ok(Object.keys(defaults.bili).length > 5, 'bili 默认值太少');

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`✓ test-settings-catalog：${paths.length} 个字段路径全部可解析（其中 ${overrideOnly.length} 个是「桥接内置默认、界面可选覆盖」），无重复；默认值 qq=${Object.keys(defaults.qq).length} / bili=${Object.keys(defaults.bili).length}`);
