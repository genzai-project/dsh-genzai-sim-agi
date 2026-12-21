// 「我的数据」服务（P15-R3）：导出脱敏 / 归档可恢复 / 受保护组拒删 / 桥接运行时拒搬。
// 全部在临时目录里跑：DSH_HOME / SURFCORE_ROOT 指向 tmp，绝不碰真实数据。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-privacy-data-'));
process.env.DSH_HOME = tmp;
process.env.SURFCORE_ROOT = tmp;
process.env.SURFCORE_BILI_CONFIG = path.join(tmp, 'surfcore', 'bili.config.json');
fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
fs.writeFileSync(path.join(tmp, 'src', 'bridge.js'), '// fixture\n', 'utf8');
fs.writeFileSync(path.join(tmp, 'config.json'), '{"ownerQQ":"10001"}\n', 'utf8');

const surfcore = path.join(tmp, 'surfcore');
const bridge = path.join(tmp, 'state');
fs.mkdirSync(surfcore, { recursive: true });
fs.mkdirSync(bridge, { recursive: true });

const SECRET = 'sk-LIVETEST0123456789ABCDEF';
fs.writeFileSync(path.join(surfcore, 'config.json'), JSON.stringify({ snowluma: { accessToken: SECRET }, theme: 'dark' }, null, 2), 'utf8');
fs.mkdirSync(path.join(surfcore, 'memory', 'char-x'), { recursive: true });
fs.writeFileSync(path.join(surfcore, 'memory', 'char-x', 'long.jsonl'), '{"title":"测试"}\n', 'utf8');
fs.mkdirSync(path.join(surfcore, 'characters', 'char-x'), { recursive: true });
fs.writeFileSync(path.join(surfcore, 'characters', 'char-x', 'card.json'), '{"values":{}}', 'utf8');
fs.writeFileSync(path.join(bridge, 'security-events.jsonl'), '{"action":"x"}\n', 'utf8');

const { createPrivacyDataService } = await import('../plugins/dsh-genzai-sim-agi/lib/privacy-data.js');
const service = createPrivacyDataService({ pluginLog: () => {} });

// ── 清单 ────────────────────────────────────────────────────────────────
const status = service.status();
ok(status.ok === true, 'status ok');
ok(status.groups.length >= 8, '清单有全部分组');
ok(status.logContent.mode === 'off', '日志内容默认 off');
ok(status.bridgeRunning === false, '桥接未运行');
const configGroup = status.groups.find((g) => g.id === 'config');
ok(configGroup.files >= 1, '配置组有文件');
ok(configGroup.locations.every((loc) => !loc.includes(tmp)), '位置脱敏');
ok(JSON.stringify(status).includes(SECRET) === false, '清单里没有密钥原文');

// ── 导出：脱敏 ──────────────────────────────────────────────────────────
const exported = service.exportData(['config', 'memory']);
ok(exported.ok === true, '导出成功');
ok(exported.files >= 2, '导出文件数');
ok(exported.masked >= 1, `导出报告脱敏处数（${exported.masked}）`);
const exportDir = path.join(surfcore, 'exports', exported.id);
const exportedConfig = fs.readFileSync(path.join(exportDir, 'config', 'data', 'config.json'), 'utf8');
ok(exportedConfig.includes('<已配置>'), '密钥字段被替换成占位');
ok(exportedConfig.includes(SECRET) === false, '导出文件不含密钥原文');
ok(fs.existsSync(path.join(exportDir, 'export.json')), '导出带清单');
const exportManifest = JSON.parse(fs.readFileSync(path.join(exportDir, 'export.json'), 'utf8'));
ok(exportManifest.masked >= 1 && exportManifest.note.includes('不含密钥'), '导出清单记录脱敏');

// ── 归档：可恢复 + 冲突改名 ─────────────────────────────────────────────
const archived = service.archiveData(['memory'], { confirm: true });
ok(archived.ok === true, '归档成功');
ok(fs.existsSync(path.join(surfcore, 'memory', 'char-x', 'long.jsonl')) === false, '归档后原文件不在了');
ok(service.status().trash.length >= 1, '归档列表里能看到');
const trashId = service.status().trash[0].id;
ok(fs.existsSync(path.join(surfcore, 'trash', trashId, 'manifest.json')), '归档带清单');

// 恢复：目标不存在 → 回原位
const restored = service.restoreData(trashId);
ok(restored.ok === true && restored.restored >= 1, '恢复成功');
ok(fs.existsSync(path.join(surfcore, 'memory', 'char-x', 'long.jsonl')), '文件回到原位');

// 再归档一次、先造一个同名文件 → 恢复时改名，不覆盖
const archived2 = service.archiveData(['memory'], { confirm: true });
fs.mkdirSync(path.join(surfcore, 'memory', 'char-x'), { recursive: true });
fs.writeFileSync(path.join(surfcore, 'memory', 'char-x', 'long.jsonl'), '手动新内容', 'utf8');
const restored2 = service.restoreData(archived2.id);
ok(restored2.ok === true && restored2.currentConflicts >= 1, '冲突时改名而不是覆盖');
ok(fs.readFileSync(path.join(surfcore, 'memory', 'char-x', 'long.jsonl'), 'utf8') === '手动新内容', '原文件没被覆盖');

// ── 拒绝：受保护组 / 没确认 / 桥接在跑 ─────────────────────────────────
const protectedRun = service.archiveData(['security'], { confirm: true });
ok(protectedRun.ok === false && protectedRun.code === 'DATA_PROTECTED', '安全组拒绝归档');

const noConfirm = service.archiveData(['memory'], {});
ok(noConfirm.ok === false && noConfirm.code === 'DATA_CONFIRM', '没确认拒绝归档');

fs.writeFileSync(path.join(bridge, 'bridge.lock'), '1234', 'utf8');
const running = service.archiveData(['characters'], { confirm: true });
ok(running.ok === false && running.code === 'BRIDGE_RUNNING' && running.status === 409, '桥接在跑拒绝搬角色数据');
fs.rmSync(path.join(bridge, 'bridge.lock'), { force: true });

// 缓存组在桥接运行时允许归档（不要求停桥接）
fs.writeFileSync(path.join(bridge, 'bridge.lock'), '1234', 'utf8');
fs.mkdirSync(path.join(bridge, 'voice-tts'), { recursive: true });
fs.writeFileSync(path.join(bridge, 'voice-tts', 'a.bin'), 'x', 'utf8');
ok(service.archiveData(['cache'], { confirm: true }).ok === true, '缓存组可以随时归档');
fs.rmSync(path.join(bridge, 'bridge.lock'), { force: true });

// ── 日志内容开关 ────────────────────────────────────────────────────────
const mode = service.setLogContent('summary');
ok(mode.ok === true && mode.logContent.mode === 'summary', '切换日志内容模式');
ok(service.status().logContent.mode === 'summary', '清单里反映新模式');

// ── 非法归档 id ────────────────────────────────────────────────────────
ok(service.restoreData('../../etc').ok === false, '非法 id 被拒');

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`✅ test-privacy-data：${passed} 项断言通过`);
