// P34-R5：交接阈值 30/35 万、QQ 换会话说明、上下文卡与死键。
import { readSupervisorSource } from './lib/supervisor-source.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SUBSYSTEMS_CONFIG, normalizeSubsystemsConfig } from '../src/subsystems/config.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

// 1) 默认与归一化：30 万提醒 / 35 万强制，强制线不能低于提醒线。
ok(DEFAULT_SUBSYSTEMS_CONFIG.main.contextBudgetTokens === 300000, '默认提醒线 30 万');
ok(DEFAULT_SUBSYSTEMS_CONFIG.main.forceAtTokens === 350000, '默认强制线 35 万');
const lower = normalizeSubsystemsConfig({ main: { contextBudgetTokens: 400000, forceAtTokens: 350000 } });
ok(lower.main.forceAtTokens === 400000, '强制线不会低于提醒线', String(lower.main.forceAtTokens));
const example = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8'));
ok(example.subsystems.main.contextBudgetTokens === 300000, 'config.example 提醒线 30 万');
ok(example.subsystems.main.forceAtTokens === 350000, 'config.example 强制线 35 万');

// 2) supervisor 把强制线传给判定函数，不再用 1.05 倍/提醒次数。
const supervisor = readSupervisorSource(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'subsystems'));
ok(supervisor.includes('forceAtTokens'), 'supervisor 传 forceAtTokens');
ok(!supervisor.includes('1.05 倍'), 'supervisor 不再用 1.05 倍措辞');

// 3) QQ 预设变化换会话时，下一条消息带一次「换会话」说明。
const bridge = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');
ok(bridge.includes('presetHandoff'), 'bridge 记录 presetHandoff');
ok(bridge.includes('【换会话】') && bridge.includes('这是接续，不是第一次'), 'bridge 注入换会话说明');
ok(bridge.includes('state.presetHandoff = null'), '换会话说明只注入一次');

// 4) 开关页上下文卡 + 运行参数（P39 换成五系统上下文·会话寿命卡）。
const overview = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'src-ui', '07-overview.js'), 'utf8');
ok(overview.includes('上下文 · 会话寿命'), '开关页有上下文·会话寿命卡');
ok(overview.includes('提醒 / 强制') && overview.includes('contextForceTokens'), '上下文卡显示提醒/强制线');
ok(overview.includes('30 万提醒、35 万强制'), '交接按钮说明 30/35 万');

// 5) 死键（rollover*）不再出现在代码与模板里（data/backups 与“退役键清单”测试不算）。
const scanDirs = ['src', 'plugins', 'docs'];
let hits = [];
for (const dir of scanDirs) {
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!/\.(js|mjs|json|md)$/.test(entry.name)) continue;
      const text = fs.readFileSync(full, 'utf8');
      if (/rollover(Enabled|ContextTokens|Turns|Summary|KeepRecent|SummaryMaxChars|MinTurns)/.test(text)) hits.push(full);
    }
  };
  walk(path.join(ROOT, dir));
}
ok(hits.length === 0, '代码/文档里不再有 rollover 死键', hits.join(', '));

if (failures) {
  console.error(`\n❌ test-p34-session-handoff 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p34-session-handoff 通过');
