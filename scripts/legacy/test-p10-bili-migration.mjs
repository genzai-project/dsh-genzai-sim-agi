// P10-R3：B站 迁移脚本（dry-run / apply / 备份 / 幂等 / 自定义段保留）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_LAYOUTS, PROMPT_SEGMENTS,
} from './prompt-modules-v38.mjs';
import {
  NEW_BODIES, applyBiliPromptMigration, planBiliPromptMigration,
} from './migrate-p10-bili-prompt.mjs';

const OLD_LAYOUT = [
  'bili-wake-head', 'bili-time', 'identity', 'bili-token', 'safety', 'tool-protocol',
  'pointer-address', 'token-usage', 'source', 'admin', 'memory-rules', 'bili-self', 'bili-admin',
  'bili-language-mode', 'bili-alignment', 'bili-qq-memory', 'bili-memory-card', 'bili-command-table',
  'bili-tools', 'bili-selftest', 'bili-silent-mode', 'bili-quota', 'bili-bestslot', 'bili-ta-progress',
  'bili-share-via', 'bili-attack', 'bili-comment-digest', 'bili-diary-push', 'bili-tail',
  'bili-event-skip-slot', 'bili-event-skip-night', 'bili-event-dm', 'bili-event-listen',
  'bili-event-live', 'bili-event-dynamic-slot', 'bili-event-dynamic-catchup',
  'bili-event-attack', 'bili-event-ta',
  'bili-command', 'bili-command-prompt', 'bili-command-content', 'bili-command-guide',
];

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const read = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'prompt-modules.json'), 'utf8'));
const write = (dir, store) => fs.writeFileSync(path.join(dir, 'prompt-modules.json'),
  `${JSON.stringify(store, null, 2)}\n`, 'utf8');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p10-migrate-'));
try {
  const dir = path.join(tmp, 'old');
  fs.mkdirSync(dir, { recursive: true });
  write(dir, {
    version: 4,
    registryVersion: 16,
    layout: { bili: OLD_LAYOUT },
    segments: {},
    defaults: {},
  });
  fs.writeFileSync(path.join(dir, 'preset-overrides.json'),
    `${JSON.stringify({ version: 1, presets: {} }, null, 2)}\n`, 'utf8');

  const before = fs.readFileSync(path.join(dir, 'prompt-modules.json'), 'utf8');
  const plan = planBiliPromptMigration(JSON.parse(before));
  ok(plan.current.length === 42, '读到旧布局 42 段', String(plan.current.length));
  const plannedKnown = plan.next.filter((id) => DEFAULT_LAYOUTS.bili.includes(id));
  ok(plannedKnown.length === DEFAULT_LAYOUTS.bili.length, `目标布局 ${DEFAULT_LAYOUTS.bili.length} 段（旧的已删段随后由 19→20 清掉）`, String(plan.next.length));
  ok(DEFAULT_LAYOUTS.bili.every((id, index) => plan.next[index] === id), `前 ${DEFAULT_LAYOUTS.bili.length} 段等于默认布局`);
  ok(Object.keys(plan.bodies).length === 9, '写 9 段正文', String(Object.keys(plan.bodies).length));
  ok(plan.bodies['bili-steps'] === PROMPT_SEGMENTS.find((item) => item.id === 'bili-steps').factoryBody,
    '正文取注册表出厂');
  ok(plan.alreadyNew === false, '旧库不是已迁移');
  ok(fs.readFileSync(path.join(dir, 'prompt-modules.json'), 'utf8') === before, 'dry-run 不写文件');

  const backupRoot = path.join(tmp, 'backups');
  const applied = applyBiliPromptMigration(dir, { plan, backupRoot });
  ok(fs.existsSync(applied.backup), '备份目录存在');
  ok(fs.existsSync(path.join(applied.backup, 'MANIFEST.txt')), '备份 MANIFEST 存在');
  ok(fs.existsSync(path.join(applied.backup, 'prompt-modules.json')), '备份 prompt-modules.json');
  ok(applied.written.length === 9, '写入 9 段', applied.written.join(','));
  ok(applied.presetReset === false, '本来没有预设覆盖');

  const after = read(dir);
  ok(after.registryVersion >= 30, '迁移后 registry 30', String(after.registryVersion));
  ok(after.layout.bili.length === DEFAULT_LAYOUTS.bili.length, `迁移后 ${DEFAULT_LAYOUTS.bili.length} 段`);
  ok(after.layout.bili.every((id, index) => id === DEFAULT_LAYOUTS.bili[index]), '迁移后顺序等于默认');
  ok(Object.entries(NEW_BODIES).every(([id, body]) => String(after.segments?.[id]?.body ?? '') === String(body)),
    '9 段正文写入');
  ok(!after.segments?.['bili-workflow'] && !after.segments?.['bili-tail'], '退役段没有新覆盖');

  const second = planBiliPromptMigration(after);
  ok(second.alreadyNew === true, '二次迁移判定已是最新');

  // 自定义段：保留在末尾，正文不动。
  const customDir = path.join(tmp, 'custom');
  fs.mkdirSync(customDir, { recursive: true });
  write(customDir, {
    version: 4,
    registryVersion: 16,
    layout: { bili: ['bili-time', 'custom-x'] },
    segments: {
      'custom-x': {
        title: '我的自定义段', body: '自定义正文', guide: '自定义指引', scope: 'bili', inject: 'inline',
      },
    },
    defaults: {},
  });
  const customPlan = planBiliPromptMigration(read(customDir));
  ok(customPlan.next[customPlan.next.length - 1] === 'custom-x', '自定义段排在末尾');
  applyBiliPromptMigration(customDir, { plan: customPlan, backupRoot });
  const customAfter = read(customDir);
  ok(customAfter.layout.bili[customAfter.layout.bili.length - 1] === 'custom-x', '迁移后自定义段仍在末尾');
  ok(customAfter.segments['custom-x'].body === '自定义正文', '自定义正文未改');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-p10-bili-migration 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p10-bili-migration 通过');
