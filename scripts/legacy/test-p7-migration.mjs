// P7-R5：主循环提示词迁移脚本（临时角色目录，不碰真实角色）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  NEW_MAIN_BODIES, applyMainPromptMigration, planMainPromptMigration,
} from './migrate-p7-main-prompt.mjs';
import { DEFAULT_LAYOUTS, listPromptSegments } from './prompt-modules-v38.mjs';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p7-migration-'));
const backupRoot = path.join(tmp, 'backups');

try {
  fs.writeFileSync(path.join(tmp, 'prompt-modules.json'), `${JSON.stringify({
    version: 4,
    registryVersion: 13,
    layout: {
      main: ['main-time', 'identity', 'main-head', 'safety', 'tool-protocol', 'main-token',
        'pointer-address', 'memory-rules', 'main-thoughts', 'main-memo', 'main-pointer',
        'main-one-shot-steps', 'main-expression', 'main-boundary', 'main-loop', 'token-usage',
        'main-tick-steps', 'main-bootstrap-steps', 'main-status', 'main-tick-head'],
      qq: ['identity'], bili: ['identity'], work: ['identity'],
    },
    segments: {
      'main-expression': { body: '【表达契约】旧的手改内容。', updatedAt: '2026-01-01T00:00:00.000Z' },
      'main-boundary': { body: '【边界】旧的手改内容。', updatedAt: '2026-01-01T00:00:00.000Z' },
    },
    defaults: {},
  }, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(tmp, 'preset-overrides.json'), `${JSON.stringify({
    version: 1,
    presets: { 'genzai-main': { sections: { sec: { title: '旧节', body: '旧覆盖' } } } },
  }, null, 2)}\n`, 'utf8');

  const before = JSON.parse(fs.readFileSync(path.join(tmp, 'prompt-modules.json'), 'utf8'));
  const plan = planMainPromptMigration(before);
  ok(plan.current.includes('identity') && plan.current.includes('main-loop'), 'dry-run 读到旧布局');
  ok(plan.next.join(',') === DEFAULT_LAYOUTS.main.join(','), 'dry-run 目标是 12 段默认顺序');
  ok(plan.bodies['main-framework'] === NEW_MAIN_BODIES['main-framework'], 'dry-run 带项目框架正文');
  ok(plan.bodies['main-tools'] === NEW_MAIN_BODIES['main-tools'], 'dry-run 带 main-tools 正文');
  ok(plan.bodies['main-expression'] === NEW_MAIN_BODIES['main-expression'], 'dry-run 带合并后的表达正文');
  ok(plan.meta['main-tools'].guide.includes('先按中文名找工具'), 'dry-run 带 main-tools 引导词');
  ok(!fs.existsSync(backupRoot) || fs.readdirSync(backupRoot).length === 0, 'dry-run 不写备份');

  const result = applyMainPromptMigration(tmp, { backupRoot });
  ok(result.ok && fs.existsSync(result.backup), 'apply 生成备份');
  ok(fs.existsSync(path.join(result.backup, 'prompt-modules.json')), '备份含 prompt-modules');
  ok(fs.existsSync(path.join(result.backup, 'preset-overrides.json')), '备份含 preset-overrides');

  const after = JSON.parse(fs.readFileSync(path.join(tmp, 'prompt-modules.json'), 'utf8'));
  ok(after.layout.main.join(',') === DEFAULT_LAYOUTS.main.join(','), '布局切成 12 段', after.layout.main.join(','));
  const listedMain = listPromptSegments(tmp, 'main').segments;
  ok(String(listedMain.find((item) => item.id === 'main-framework')?.body ?? '').includes('【主循环框架】'),
    'main-framework 用新出厂（P7 旧正文覆盖被 20→21 替换）');
  ok(String(listedMain.find((item) => item.id === 'main-tools')?.body ?? '').includes('技巧：home_skill'), 'main-tools 统一格式可用');
  ok(String(listedMain.find((item) => item.id === 'main-tools')?.guide ?? '').includes('先按中文名找工具'), 'main-tools 引导词可用');
  ok(String(after.segments['main-pointer']?.body ?? '').includes('【思维循环】')
    && String(after.segments['main-pointer']?.body ?? '').includes('{{cardUri}}'), 'main-pointer 可读骨架已写入');
  ok(String(after.segments['main-expression']?.body ?? '').includes('【内心与规划】'), 'main-expression 已合并');
  ok(String(after.segments['main-boundary']?.body ?? '').includes('【主循环边界】'), 'main-boundary 已用新正文');
  ok(!after.segments['main-loop'] && !after.segments['main-memo'] && !after.segments['main-thoughts'],
    '旧主循环段不再出现在 store');

  const preset = JSON.parse(fs.readFileSync(path.join(tmp, 'preset-overrides.json'), 'utf8'));
  ok(!preset.presets?.['genzai-main'], 'genzai-main 预设覆盖已移除');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-p7-migration 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p7-migration 通过');
