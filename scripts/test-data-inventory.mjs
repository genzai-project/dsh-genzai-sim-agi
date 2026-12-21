// 数据清单（P15-R3 / P16-R4）：分组、封顶、汇总；根只有 data / state / program。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DATA_GROUPS, buildInventory, collectGroupFiles, collectAllFiles, summarizeFiles,
} from '../src/data-inventory.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-inventory-'));
const data = path.join(tmp, 'data');
const state = path.join(tmp, 'data', 'state');
const program = path.join(tmp, 'program');
for (const dir of [data, state, program]) fs.mkdirSync(dir, { recursive: true });
const roots = { data, state, program };

// 造一点数据
fs.writeFileSync(path.join(data, 'config.json'), '{"a":1}', 'utf8');
fs.writeFileSync(path.join(data, 'bridge.json'), '{"b":1}', 'utf8');
fs.mkdirSync(path.join(data, 'characters', 'char-x'), { recursive: true });
fs.writeFileSync(path.join(data, 'characters', 'char-x', 'card.json'), '{}', 'utf8');
fs.mkdirSync(path.join(data, 'memory', 'char-x'), { recursive: true });
fs.writeFileSync(path.join(data, 'memory', 'char-x', 'long.jsonl'), '{"a":1}\n', 'utf8');
fs.writeFileSync(path.join(state, 'security-events.jsonl'), '{}\n', 'utf8');
fs.writeFileSync(path.join(state, 'sessions.json'), '{}', 'utf8');
fs.mkdirSync(path.join(program, 'roles'), { recursive: true });
fs.writeFileSync(path.join(program, 'roles', 'a.md'), 'hi', 'utf8');

// 分组清单
const configFiles = collectGroupFiles('config', roots);
ok(configFiles.some((f) => f.rel === 'config.json' && f.base === data), '配置组能列出 data/config.json');
ok(configFiles.some((f) => f.rel === 'bridge.json' && f.base === data), '配置组能列出 data/bridge.json');
ok(collectGroupFiles('characters', roots).some((f) => f.rel === 'characters/char-x/card.json'), '角色组 rel 带目录前缀');
ok(collectGroupFiles('memory', roots).length >= 1, '记忆组能列出文件');
ok(collectGroupFiles('conversations', roots).some((f) => f.rel === 'sessions.json'), '会话组从 state 根读');
ok(collectGroupFiles('security', roots).some((f) => f.rel === 'security-events.jsonl'), '安全组能列出事件文件');
ok(collectGroupFiles('nope', roots).length === 0, '未知分组返回空');
ok(!collectAllFiles(roots).some((f) => f.base === program), '程序根不再算用户数据（roles 只是示例）');

// 汇总
const summary = summarizeFiles([
  { bytes: 10, mtimeMs: 1000 },
  { bytes: 5, mtimeMs: 3000 },
]);
ok(summary.files === 2 && summary.bytes === 15, '汇总文件数与字节');
ok(summary.updatedAt === new Date(3000).toISOString(), '汇总取最新 mtime');

// 全量清单
const inventory = buildInventory({ roots, maskPath: (value) => value.split(tmp).join('<ROOT>') });
ok(inventory.groups.length === DATA_GROUPS.length, '清单覆盖全部组');
ok(inventory.generatedAt.includes('T'), '带生成时间');
const configGroup = inventory.groups.find((g) => g.id === 'config');
ok(configGroup.files >= 2 && configGroup.bytes > 0, '配置组有文件与体积');
ok(configGroup.locations.every((loc) => !loc.includes(tmp)), '位置已脱敏');
ok(configGroup.publishExcluded === true, '配置组标记不进发布包');
ok(inventory.groups.find((g) => g.id === 'security').protected === true, '安全组标记受保护');
ok(buildInventory({ roots, groupIds: ['memory'], maskPath: (v) => v }).groups.length === 1, '可按分组筛选');

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`✅ test-data-inventory：${passed} 项断言通过`);
