// P14-R4：四板块必读清单 / QQ 语言模式段 / 迁移幂等 / 模板渲染。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_LAYOUTS, PROMPT_SEGMENTS, REGISTRY_VERSION, findSegmentDef,
} from '../src/prompt-modules.js';
import { planFor } from '../src/prompt-plan.js';
import { composePrompt } from '../src/prompt-compose.js';
import { migrateStore } from './migrate-p14-r4-prompt.mjs';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✓ ${label}`);
  else { failures += 1; console.error(`✗ ${label} ${extra}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-r4-checklist-'));
try {
  ok(REGISTRY_VERSION >= 30, 'registry 30');
ok(PROMPT_SEGMENTS.length === 130, '130 段（P80-S6 加游戏 12 段）');

  // 默认布局：清单都在，QQ 语言模式回到布局且不再退役
  ok(DEFAULT_LAYOUTS.main.includes('main-checklist'), '主循环布局含 main-checklist');
  ok(DEFAULT_LAYOUTS.qq.includes('qq-checklist') && DEFAULT_LAYOUTS.qq.includes('qq-language-mode'),
    'QQ 布局含清单 + 语言模式');
  ok(DEFAULT_LAYOUTS.bili.includes('bili-checklist'), 'B站 布局含 bili-checklist');
  ok(DEFAULT_LAYOUTS.work.includes('work-checklist'), '工作布局含 work-checklist');
  const langDef = findSegmentDef('qq-language-mode', 'qq');
  ok(Boolean(langDef), 'qq-language-mode 仍在注册表');
  ok(String(langDef?.factoryBody || '').includes('{{modeLabel}}') && String(langDef?.factoryBody || '').includes('{{audienceLabel}}'),
    '语言模式段用模板变量');

  // 各阶段都带上清单
  const mainTick = planFor({ characterDir: tmp, platform: 'main', stage: 'tick' });
  ok(mainTick.ids.includes('main-checklist'), '主循环 tick 带清单');
  const mainBoot = planFor({ characterDir: tmp, platform: 'main', stage: 'bootstrap' });
  ok(mainBoot.ids.includes('main-checklist'), '主循环首轮带清单');

  const qqWake = planFor({ characterDir: tmp, platform: 'qq', stage: 'wake' });
  ok(qqWake.ids.includes('qq-checklist') && qqWake.ids.includes('qq-language-mode'), 'QQ 唤醒带清单 + 语言模式');
  const qqReminder = planFor({ characterDir: tmp, platform: 'qq', stage: 'reminder' });
  ok(!qqReminder.ids.includes('qq-language-mode'), 'QQ 提醒不再塞语言模式（省字数）');

  const biliWake = planFor({ characterDir: tmp, platform: 'bili', stage: 'wake' });
  ok(biliWake.ids.includes('bili-checklist') && biliWake.ids.includes('bili-language-mode'), 'B站 唤醒带清单 + 语言模式');
  const workReview = planFor({ characterDir: tmp, platform: 'work', stage: 'review' });
  ok(workReview.ids.includes('work-checklist'), '工作审阅带清单');

  // 模板渲染（只测这一段）
  const composed = composePrompt({
    characterDir: tmp,
    scope: 'qq',
    variant: 'wake',
    ids: ['qq-language-mode'],
    providers: {
      'qq-language-mode': { mode: 'scene', modeLabel: '场景', audience: 'owner', audienceLabel: '主人' },
    },
    ctx: {},
  });
  ok(composed.ok !== false && composed.text.includes('当前 场景') && composed.text.includes('对主人'),
    'QQ 语言模式渲染成“当前 场景（对主人）”', composed.text);
  ok(!composed.text.includes('home_language_mode') && composed.text.includes('按这个模式的口吻说话'), 'P74-R21：QQ 语言模式不再要求 QQ 看不到的 home_language_mode，直接按注入模式说话');

  // 迁移：布局只补缺失、正文只改旧句、幂等
  const store = {
    version: 4,
    registryVersion: 18,
    layout: {
      main: ['main-time', 'main-head', 'main-token'],
      qq: ['qq-time', 'qq-head', 'qq-token'],
      bili: ['bili-time', 'bili-self'],
      work: ['work-time', 'work-head'],
    },
    segments: {
      'main-expression': { body: '【内心与规划】只写第一人称内心，不对主人喊话；需要主人知道写心念/规划/命令；每个事件至少更新一项内心/规划，不重复读。' },
      'qq-expression': { body: '【QQ 表达】\n- 不要客服腔。\n- 语言模式用 home_language_mode 读。' },
      'work-task': { body: '自定义不动' },
    },
  };
  const r1 = migrateStore(store);
  ok(r1.changed === true, '迁移有改动');
  ok(store.registryVersion >= 19, '迁移至少写到 registry 19（后续由 19→20 清洗）');
  ok(store.layout.main.join(',').includes('main-token,main-checklist'), '主循环清单插在 token 后');
  ok(store.layout.qq.join(',').includes('qq-token,qq-checklist,qq-language-mode'), 'QQ 清单 + 语言模式插在 token 后');
  ok(store.layout.bili.join(',').includes('bili-self,bili-checklist'), 'B站 清单插在 self 后');
  ok(store.layout.work.join(',').includes('work-head,work-checklist'), '工作清单插在 head 后');
  ok(store.segments['main-expression'].body.includes('至少更新两项'), '旧“一项”改成“两项”');
  ok(!store.segments['qq-expression'].body.includes('语言模式用 home_language_mode 读'), 'QQ 表达里旧语言模式句移除');
  ok(store.segments['work-task'].body === '自定义不动', '自定义正文不动');
  const r2 = migrateStore(store);
  ok(r2.changed === false, '第二次迁移幂等');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

assert.ok(true);
if (failures) {
  console.error(`\n✗ test-p14-prompt-checklist 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✓ test-p14-prompt-checklist 通过');
