// P11-R3：工作迁移脚本（dry-run / apply / 备份 / 幂等 / 自定义段 / work-head 保留 / 空布局）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_LAYOUTS, PROMPT_SEGMENTS } from './prompt-modules-v38.mjs';
import {
  NEW_BODIES, applyWorkPromptMigration, planWorkPromptMigration,
} from './migrate-p11-work-prompt.mjs';

const OLD_LAYOUT = [
  'work-time', 'identity', 'work-head', 'safety', 'tool-protocol', 'work-token',
  'pointer-address', 'source', 'admin', 'memory-rules', 'token-usage', 'work-task',
  'work-status', 'work-goal', 'work-constraints', 'work-plan', 'work-risk', 'work-files',
  'work-commands', 'work-verify', 'work-rollback', 'work-code', 'work-outside-code',
  'work-dirs', 'work-allowed-roots', 'work-backup', 'work-limits', 'work-writeback',
  'work-review-writeback', 'work-boundary', 'work-levels', 'work-danger', 'work-now',
  'work-now-review', 'work-now-plan', 'work-now-code', 'work-now-waiting',
  'work-review', 'work-execute', 'work-safety',
];
const WORK_HEAD = '【GENZAI · 工作子系统】\n这是当前角色手改的工作头。';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const read = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'prompt-modules.json'), 'utf8'));
const readOverrides = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'preset-overrides.json'), 'utf8'));
const write = (dir, store) => fs.writeFileSync(path.join(dir, 'prompt-modules.json'),
  `${JSON.stringify(store, null, 2)}\n`, 'utf8');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p11-migrate-'));
try {
  const dir = path.join(tmp, 'old');
  fs.mkdirSync(dir, { recursive: true });
  write(dir, {
    version: 4,
    registryVersion: 17,
    layout: { work: [...OLD_LAYOUT, 'custom-x'] },
    segments: {
      'work-head': { title: '工作子系统头', body: WORK_HEAD, updatedAt: '2026-01-01' },
      'custom-x': { title: '我的自定义段', scope: 'work', body: '自定义正文', guide: '自定义指引', inject: 'inline' },
    },
    defaults: {},
  });
  fs.writeFileSync(path.join(dir, 'preset-overrides.json'), `${JSON.stringify({
    version: 1,
    presets: {
      'genzai-work': {
        sections: { 'sec-1': { title: '身份', body: '旧的自定义身份', updatedAt: '2026-01-01' } },
        updatedAt: '2026-01-01',
      },
    },
  }, null, 2)}\n`, 'utf8');

  const before = fs.readFileSync(path.join(dir, 'prompt-modules.json'), 'utf8');
  const plan = planWorkPromptMigration(JSON.parse(before), { presetOverrides: ['genzai-work'] });
  ok(plan.current.length === 41, '读到旧布局 41（40 + 自定义）', String(plan.current.length));
  const plannedKnown = plan.next.filter((id) => DEFAULT_LAYOUTS.work.includes(id) || id === 'custom-x');
  ok(plannedKnown.length === DEFAULT_LAYOUTS.work.length + 1, `目标布局 ${DEFAULT_LAYOUTS.work.length}+自定义（旧的已删段随后由 19→20 清掉）`, String(plan.next.length));
  ok(plan.next.slice(0, DEFAULT_LAYOUTS.work.length).every((id, index) => id === DEFAULT_LAYOUTS.work[index]), `目标前 ${DEFAULT_LAYOUTS.work.length} 段等于默认`);
  ok(plan.next.at(-1) === 'custom-x', '自定义段排在末尾');
  ok(Object.keys(plan.bodies).length === 7, '写 7 段正文', String(Object.keys(plan.bodies).length));
  ok(plan.bodies['work-framework'] === PROMPT_SEGMENTS.find((item) => item.id === 'work-framework').factoryBody,
    '正文取注册表出厂');
  ok(plan.alreadyNew === false, '旧库不是已迁移');
  ok(fs.readFileSync(path.join(dir, 'prompt-modules.json'), 'utf8') === before, 'dry-run 不写文件');

  const backupRoot = path.join(tmp, 'backups');
  const applied = applyWorkPromptMigration(dir, { plan, backupRoot });
  ok(fs.existsSync(applied.backup), '备份目录存在');
  ok(fs.existsSync(path.join(applied.backup, 'MANIFEST.txt')), '备份 MANIFEST 存在');
  ok(fs.existsSync(path.join(applied.backup, 'prompt-modules.json')), '备份 prompt-modules.json');
  ok(fs.existsSync(path.join(applied.backup, 'preset-overrides.json')), '备份 preset-overrides.json');
  ok(applied.written.length === 7, '写入 7 段', applied.written.join(','));
  ok(applied.presetReset.includes('genzai-work'), '移除 genzai-work 预设覆盖');

  const after = read(dir);
  ok(after.registryVersion >= 30, '迁移后 registry 30', String(after.registryVersion));
  ok(after.layout.work.length === DEFAULT_LAYOUTS.work.length + 1, `迁移后 ${DEFAULT_LAYOUTS.work.length}+自定义`);
  ok(after.layout.work.slice(0, DEFAULT_LAYOUTS.work.length).every((id, index) => id === DEFAULT_LAYOUTS.work[index]), `迁移后前 ${DEFAULT_LAYOUTS.work.length} 段等于默认`);
  ok(after.layout.work.at(-1) === 'custom-x', '迁移后自定义段仍在末尾');
  ok(Object.entries(NEW_BODIES).every(([id, body]) => String(after.segments?.[id]?.body ?? '') === String(body)),
    '7 段正文写入');
  ok(after.segments['work-head']?.body === WORK_HEAD, 'work-head 手改保留');
  ok(after.segments['custom-x']?.body === '自定义正文', '自定义正文未改');
  ok(!after.layout.work.includes('work-status') && !after.layout.work.includes('global-style'), '退役段不在布局');
  ok(readOverrides(dir).presets['genzai-work'] === undefined, '预设覆盖已移除');

  const second = planWorkPromptMigration(after, { presetOverrides: [] });
  ok(second.alreadyNew === true, '二次迁移判定已是最新');

  // 空布局：不补段、不备份。
  const emptyDir = path.join(tmp, 'empty');
  fs.mkdirSync(emptyDir, { recursive: true });
  write(emptyDir, { version: 4, registryVersion: 17, layout: { work: [] }, segments: {}, defaults: {} });
  const emptyPlan = planWorkPromptMigration(read(emptyDir));
  ok(emptyPlan.empty === true && emptyPlan.next.length === 0, '空布局不补段');
  const emptyResult = applyWorkPromptMigration(emptyDir, { plan: emptyPlan, backupRoot });
  ok(emptyResult.skipped === 'empty-layout', '空布局跳过');
  ok(read(emptyDir).layout.work.length === 0, '空布局仍为空');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-p11-work-migration 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p11-work-migration 通过');
