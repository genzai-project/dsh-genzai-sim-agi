// P8-R3：QQ 提示词迁移（v15→v16）——布局/正文/预设/自定义段/幂等。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_LAYOUTS, PROMPT_SEGMENTS, readPromptModules,
} from './prompt-modules-v38.mjs';
import {
  NEW_BODIES, applyQqPromptMigration, planQqPromptMigration,
} from './migrate-p8-qq-prompt.mjs';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p8-migrate-'));
const storePath = path.join(tmp, 'prompt-modules.json');
const oldQq = [
  'qq-time', 'identity', 'qq-token', 'safety', 'tool-protocol', 'pointer-address', 'token-usage', 'admin',
  'memory-rules', 'qq-identity', 'qq-conversation', 'qq-voice', 'qq-initial-prompt', 'qq-memory-card',
  'qq-bili-memory', 'qq-inner', 'qq-skills', 'qq-alignment', 'qq-slang', 'qq-language-mode', 'qq-rules-pointer',
  'qq-decision-tree', 'qq-scene', 'anti-ai', 'proactive', 'qq-closure', 'closure', 'qq-sticker', 'sticker',
  'qq-sticker-match', 'qq-reply-timing', 'qq-token-guard', 'qq-presleep', 'qq-status', 'qq-wake-config',
  'qq-memory-status', 'qq-participation', 'qq-fishguard', 'qq-snapshot', 'qq-folded', 'qq-history-note',
  'qq-wake-tail', 'qq-reason-bootstrap', 'qq-reason-timeout', 'qq-reason-reply-check', 'qq-reason-proactive',
  'qq-reason-history', 'qq-reason-backlog', 'qq-reason-poke', 'custom-demo',
];
const store = {
  version: 4,
  registryVersion: 15,
  updatedAt: '2026-11-20T00:00:00.000Z',
  layout: { qq: oldQq, main: ['main-time', 'main-head', 'main-token', 'main-framework', 'main-tools'] },
  segments: {
    'custom-demo': { title: '自定义段', scope: 'qq', body: '自定义正文', inject: 'inline', updatedAt: '2026-11-20T00:00:00.000Z' },
  },
  defaults: {},
  languageMode: { qq: 'scene', bili: 'sim' },
};

try {
  fs.writeFileSync(storePath, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
  const plan = planQqPromptMigration(store);
  // P55-R8：旧 store 没有新 reason 段（called/timer/catchup），迁移保持关闭，不硬塞。
  const NEW_REASON_IDS = ['qq-reason-called', 'qq-reason-timer', 'qq-reason-catchup'];
  const expectedNext = DEFAULT_LAYOUTS.qq.filter((id) => !NEW_REASON_IDS.includes(id));
  const plannedKnown = plan.next.filter((id) => DEFAULT_LAYOUTS.qq.includes(id) || id === 'custom-demo');
  ok(plannedKnown.length === expectedNext.length + 1,
    `目标布局 ${expectedNext.length}+自定义（已知 ${plannedKnown.length} / 全部 ${plan.next.length}；旧的已删段不搬回）`);
  ok(plan.next.slice(0, expectedNext.length).every((id, index) => id === expectedNext[index]),
    `${expectedNext.length} 段顺序正确`);
  ok(!plan.next.some((id) => ['qq-reason-timeout', 'qq-reason-reply-check', 'qq-reason-proactive', 'qq-reason-history', 'qq-reason-backlog', 'qq-reason-poke'].includes(id)),
    'P55-R8 删掉的 6 个旧 reason 段不再搬回布局');
  ok(plan.next.includes('custom-demo'), '自定义段留在末尾');
  ok(Object.keys(plan.bodies).length === 14, `写入正文 14 段（${Object.keys(plan.bodies).length}）`);
  ok(plan.bodies['qq-framework'].includes('【QQ 框架】'), '新正文来自注册表');
  ok(plan.bodies['qq-tools'].includes('qq_get_self_image'), '工具表包含看图工具');

  const applied = applyQqPromptMigration(tmp, { plan, backupRoot: path.join(tmp, 'backup') });
  ok(applied.ok === true && applied.written.length === 14, 'apply 写入 14 段');
  ok(fs.existsSync(applied.backup) && fs.existsSync(path.join(applied.backup, 'prompt-modules.json')), '备份存在');
  const after = readPromptModules(tmp);
  ok(after.registryVersion >= 30, '迁移后 registry 30');
  ok(after.layout.qq.length === expectedNext.length + 1, `迁移后 qq 布局 ${expectedNext.length}+自定义（${after.layout.qq.length}）`);
  ok(after.layout.qq.includes('custom-demo'), '自定义段保留');
  ok(after.layout.main.slice(0, 3).join(',') === 'self-who,self-unity,main-head'
    && after.layout.main.includes('spine-loop') && after.layout.main.includes('spine-address-book')
    && !after.layout.main.includes('project-map'),
    '主循环迁移到 registry 30 九节（地图并入地址簿）', after.layout.main.join(','));
  const framework = after.segments['qq-framework']?.body ?? '';
  ok(framework.includes('【QQ 框架】'), 'qq-framework 正文已写入');

  const rawAfter = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  ok(planQqPromptMigration(rawAfter).alreadyNew === true, '第二次迁移识别为已是新版');

  const sparse = planQqPromptMigration({ layout: { qq: ['qq-time'] } });
  ok(sparse.next.includes('qq-time') && !sparse.next.includes('qq-token'), '旧布局没有的保留段不强行打开');
  ok(sparse.next.includes('spine-loop') && !sparse.next.includes('qq-reminder'), '九节新段追加、退役提醒不再追加');
  ok(!PROMPT_SEGMENTS.find((item) => item.id === 'qq-snapshot'), 'qq-snapshot 定义已删除');
  ok(NEW_BODIES['qq-head'].includes('{{headText}}'), 'headText 模板进正文');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-p8-qq-migration 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p8-qq-migration 通过');
