// P45-R2：九节脊梁定义（5 个草案段 + SPINE_LAYOUTS）；不改 DEFAULT_LAYOUTS / registry 29。
import {
  PROMPT_SEGMENTS, REGISTRY_VERSION, DEFAULT_LAYOUTS, SPINE_SEGMENTS, SPINE_LAYOUTS,
  SPINE_SECTION_ORDER, SPINE_SECTION_IDS, spineSectionOf,
} from '../src/prompt-modules.js';
import { SPINE_TYPE_SPECS } from '../src/prompt-types.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

ok(REGISTRY_VERSION >= 30, 'registry 30');
ok(PROMPT_SEGMENTS.length === 130, '正式注册表 130 段（P80-S6 追加游戏 12 段）');
ok(SPINE_SEGMENTS.length === 6, '6 个脊梁段（R9 加 spine-continue）');
ok(SPINE_SEGMENTS.map((item) => item.id).sort().join(',') === 'spine-address-book,spine-continue,spine-heartbeat,spine-loop,spine-recovery,spine-task-ledger', '新段 id 与映射一致');
ok(SPINE_SEGMENTS.every((item) => item.type > 0 && item.typeLabel), '脊梁段都有类型');
ok(SPINE_SEGMENTS.every((item) => PROMPT_SEGMENTS.some((def) => def.id === item.id)), '脊梁段已并入正式注册表');
ok(Object.keys(SPINE_TYPE_SPECS).length === 6, '脊梁类型表 6 条');

const defaultCounts = Object.fromEntries(Object.entries(DEFAULT_LAYOUTS).map(([key, value]) => [key, value.length]));
ok(JSON.stringify(defaultCounts) === JSON.stringify({ main: 19, qq: 28, wechat: 26, bili: 42, work: 23, paint: 17, game: 20 }), 'DEFAULT_LAYOUTS 切到九节脊梁（P80-S6 加游戏 20 段）', JSON.stringify(defaultCounts));
ok(Object.keys(DEFAULT_LAYOUTS).every((key) => DEFAULT_LAYOUTS[key] === SPINE_LAYOUTS[key]), '默认布局就是 SPINE_LAYOUTS');
ok(DEFAULT_LAYOUTS.qq.includes('qq-wake-tail'), 'D1 qq-wake-tail 保持 KEEP');
ok(PROMPT_SEGMENTS.filter((item) => item.retired).length === 0, '退役段已删除（无 retired 元数据）');
ok(!PROMPT_SEGMENTS.some((item) => item.id === 'main-pointer' || item.id === 'main-status'), 'main-pointer/main-status 定义已删');

ok(SPINE_SECTION_ORDER.length === 9, '九节顺序 9 条');
ok(Object.keys(SPINE_SECTION_IDS).join(',') === '1,2,3,4,5,6,7,8,9', '九节 id 连续');

const allIds = new Set([...PROMPT_SEGMENTS, ...SPINE_SEGMENTS].map((item) => item.id));
for (const [face, ids] of Object.entries(SPINE_LAYOUTS)) {
  const missing = ids.filter((id) => !allIds.has(id));
  const dup = ids.filter((id, index) => ids.indexOf(id) !== index);
  const noSection = ids.filter((id) => spineSectionOf(id) === 0);
  const sections = ids.map((id) => spineSectionOf(id));
  const monotonic = sections.every((section, index) => index === 0 || section >= sections[index - 1]);
  ok(missing.length === 0, `${face} 布局 id 都有定义`, missing.join(','));
  ok(dup.length === 0, `${face} 布局无重复`, dup.join(','));
  ok(noSection.length === 0, `${face} 每段都归九节`, noSection.join(','));
  ok(monotonic, `${face} 布局按九节顺序`, sections.join(','));
  ok(ids[0] === 'self-who' && ids[1] === 'self-unity', `${face} 从身份/一体开始`);
}
for (const item of SPINE_SEGMENTS) {
  ok(Object.values(SPINE_LAYOUTS).some((ids) => ids.includes(item.id)), `${item.id} 至少进一个布局`);
  ok(!/你/.test(item.factoryBody), `${item.id} 出厂正文不写“你”`);
}
ok(SPINE_LAYOUTS.main.includes('spine-task-ledger') && !SPINE_LAYOUTS.paint.includes('spine-task-ledger'), '任务台账只在主循环布局');
// P45-R6：画画 15 段（mapping §4.5）；paint-writeback 退役不进脊梁。
ok(SPINE_LAYOUTS.paint.length === 17 && SPINE_LAYOUTS.paint.at(-1) === 'spine-address-book', 'paint 脊梁 17 段', String(SPINE_LAYOUTS.paint.length));
ok(!SPINE_LAYOUTS.paint.includes('paint-writeback'), 'paint-writeback 不进脊梁');
ok(SPINE_LAYOUTS.paint.includes('paint-framework') && SPINE_LAYOUTS.paint.includes('paint-task'), 'paint 脊梁含框架/任务');
// P80-S6：游戏 20 段（九节；三档/看-说-动/复盘都进布局）。
ok(SPINE_LAYOUTS.game.length === 20 && SPINE_LAYOUTS.game.at(-1) === 'spine-address-book', 'game 脊梁 20 段', String(SPINE_LAYOUTS.game.length));
ok(['game-head', 'game-mode', 'game-framework', 'game-tools', 'game-boundary', 'game-recap', 'game-memory'].every((id) => SPINE_LAYOUTS.game.includes(id)), 'game 脊梁含身份/档位/框架/工具/边界/复盘/记忆');
// P45-R7：工作 22 段（mapping §4.4）；work-writeback 退役不进脊梁。
ok(SPINE_LAYOUTS.work.length === 23 && SPINE_LAYOUTS.work.at(-1) === 'spine-address-book', 'work 脊梁 23 段', String(SPINE_LAYOUTS.work.length));
ok(!SPINE_LAYOUTS.work.includes('work-writeback'), 'work-writeback 不进脊梁');
ok(SPINE_LAYOUTS.work.includes('work-framework') && SPINE_LAYOUTS.work.includes('work-now-waiting'), 'work 脊梁含框架/阶段段');

if (failures) {
  console.error(`\n❌ test-prompt-spine-defs 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-prompt-spine-defs 通过');
