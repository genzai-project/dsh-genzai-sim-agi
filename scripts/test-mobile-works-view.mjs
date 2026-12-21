#!/usr/bin/env node
/**
 * P65-R11：作品页纯逻辑门禁（筛选 / 重名归未归属 / 月份边界 / 空态 / 排序 / 下载文件名 / 播放器邻居）。
 *
 * 钉住：
 * 1. 组合筛选：类型 + 角色 + 月份 + 分组；隐藏（回收站）永远不进主列表；
 * 2. 角色只按 `work.character` 名字**唯一匹配**名册：重名、无名、名册里没有 → 未归属，不硬塞；
 * 3. 月份从 `at` 取本地 `YYYY-MM`；坏时间不参与月份筛选；
 * 4. 空态三选一：她还没做过东西 / 这一类还没有 / 这个分组还没有（或这样筛还没有）；
 * 5. 排序：时间倒序、坏时间最后、同时间按 id 稳定；
 * 6. 下载文件名：清洗 `\\/:*?"<>|` 与控制字符、扩展名来自 mime/类型、不重复后缀、最长 80 字；
 * 7. 播放器：上一首/下一首到边界返回 -1、时长/进度格式化；
 * 8. 列表计数：类型 tab 的数字受其它筛选影响，但不受当前类型影响。
 *
 * 只读源码/纯函数，不连网关、不碰 DOM。
 * 运行：node scripts/test-mobile-works-view.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MOBILE = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'mobile');
const view = await import(pathToFileURL(path.join(MOBILE, 'works-view.js')).href);

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); process.exit(1); }
  passed += 1;
}
const eq = (actual, expected, label) => ok(
  JSON.stringify(actual) === JSON.stringify(expected),
  label,
  `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`,
);

const local = (y, m, d, h = 12) => new Date(y, m - 1, d, h, 0, 0).toISOString();
const ITEMS = [
  { id: 'p_aaaaaaaaaaaaaaaaaaaa', type: 'image', title: '海边', at: local(2026, 12, 7), character: '小鲸鱼', groups: ['g_1'] },
  { id: 'p_bbbbbbbbbbbbbbbbbbbb', type: 'image', title: '云', at: local(2026, 12, 1), character: '小鲸鱼', groups: [] },
  { id: 'v_cccccccccccccccccccc', type: 'video', title: '晚霞', at: local(2026, 11, 30), character: '她', groups: ['g_2'], durationMs: 12500 },
  { id: 'mu_dddddddddddddddddddd', type: 'music', title: '夜曲', at: local(2026, 11, 5), character: '', groups: [] },
  { id: 'p_eeeeeeeeeeeeeeeeeeee', type: 'image', title: '旧画', at: '', character: '小鲸鱼', groups: [] },
  { id: 'p_ffffffffffffffffffff', type: 'image', title: '收起', at: local(2026, 12, 8), character: '小鲸鱼', groups: ['g_1'], hidden: true },
];
const ROSTER = ['小鲸鱼', '她', '大肥鱼'];

// ── 1. 月份 / 名册 ───────────────────────────────────────────────────────
eq(view.monthOf(local(2026, 12, 7)), '2026-12', '月份键来自 at');
eq(view.monthOf('bad'), '', '坏时间月份为空');
eq(view.monthLabel('2026-12'), '2026 年 12 月', '月份显示成中文');
eq(view.monthLabel('bad'), 'bad', '坏月份键原样返回');
eq(JSON.stringify(view.monthOptions(ITEMS)), JSON.stringify([
  { value: '2026-12', label: '2026 年 12 月' },
  { value: '2026-11', label: '2026 年 11 月' },
]), '月份 chip 只列有作品的月份，倒序');
ok(!view.monthOptions(ITEMS).some((row) => row.value === ''), '没有 at 的作品不产月份 chip');

eq(view.characterOf({ character: '小鲸鱼' }, ROSTER), '小鲸鱼', '名册唯一匹配');
eq(view.characterOf({ character: '大肥鱼' }, ['小鲸鱼', '大肥鱼', '大肥鱼']), '', '重名 → 未归属');
eq(view.characterOf({ character: '不存在' }, ROSTER), '', '名册里没有 → 未归属');
eq(view.characterOf({ character: '' }, ROSTER), '', '无名字 → 未归属');
eq(view.characterOf({ character: '小鲸鱼' }, []), '', '没有名册 → 未归属（宁可不显示）');

const chars = view.characterOptions(ITEMS, ROSTER);
eq(JSON.stringify(chars.map((row) => [row.value, row.count])), JSON.stringify([
  ['小鲸鱼', 3],
  ['她', 1],
  [view.UNASSIGNED_KEY, 1],
]), '角色 chip：唯一名字 + 未归属（隐藏不计）');
eq(chars.at(-1).label, '未归属', '未归属 chip 文案');
eq(view.characterOptions(ITEMS, ['小鲸鱼', '小鲸鱼', '她', '大肥鱼']).at(-1).count, 4, '重名让所有同名作品归未归属');

// ── 2. 组合筛选 ─────────────────────────────────────────────────────────
const ids = (list) => list.map((item) => item.id);
eq(ids(view.filterWorks(ITEMS, { type: 'image', roster: ROSTER })), [ITEMS[0].id, ITEMS[1].id, ITEMS[4].id], '按类型（隐藏排除、坏时间排最后）');
eq(ids(view.filterWorks(ITEMS, { type: 'image', character: '小鲸鱼', roster: ROSTER })).length, 3, '角色筛选');
eq(ids(view.filterWorks(ITEMS, { type: 'image', character: '她', roster: ROSTER })).length, 0, '换一个角色就空了');
eq(ids(view.filterWorks(ITEMS, { type: 'image', character: view.UNASSIGNED_KEY, roster: ROSTER })).length, 0, '未归属筛选（画里没有）');
eq(ids(view.filterWorks(ITEMS, { type: 'music', character: view.UNASSIGNED_KEY, roster: ROSTER })), [ITEMS[3].id], '未归属筛选命中音乐');
eq(ids(view.filterWorks(ITEMS, { month: '2026-12', roster: ROSTER })), [ITEMS[0].id, ITEMS[1].id], '月份筛选（隐藏不计、坏时间不命中）');
eq(ids(view.filterWorks(ITEMS, { group: 'g_1', roster: ROSTER })), [ITEMS[0].id], '分组筛选');
eq(ids(view.filterWorks(ITEMS, { group: 'g_2', type: 'video', roster: ROSTER })), [ITEMS[2].id], '分组 + 类型');
eq(ids(view.filterWorks(ITEMS, { character: '小鲸鱼', month: '2026-12', group: 'g_1', roster: ROSTER })), [ITEMS[0].id], '四条件组合');
eq(view.filterWorks(ITEMS, { type: 'music', roster: ROSTER })[0].character, '', '音乐无角色');
ok(view.filterWorks(ITEMS, { roster: ROSTER }).every((item) => item.hidden !== true), '隐藏永远不在主列表');
eq(view.filterWorks(null, {}).length, 0, '空列表不炸');

// 计数：类型 tab 数字受角色/月份/分组影响，不受类型影响。
const counts = view.countsByType(ITEMS, { character: '小鲸鱼', roster: ROSTER });
eq(counts.image, 3, '计数：角色筛选后画 3 件');
eq(counts.video, 0, '计数：角色筛选后视频 0 件');
eq(counts.total, 3, '计数：合计');
eq(view.countsByType(ITEMS, { roster: ROSTER }).total, 5, '计数：不筛选时 5 件（隐藏排除）');

// ── 3. 空态三选一 ───────────────────────────────────────────────────────
const none = view.emptyStateOf({ allItems: [], visibleItems: [], filter: { type: 'image' } });
eq(none.title, 'ta 还没做过东西', '空态：ta 还没做过东西');
const typeOnly = view.emptyStateOf({ allItems: ITEMS, visibleItems: [], filter: { type: 'video' } });
eq(typeOnly.title, '这一类还没有', '空态：这一类还没有');
const groupEmpty = view.emptyStateOf({
  allItems: ITEMS, visibleItems: [], filter: { type: 'image', group: 'g_9', groupName: '海边' },
});
eq(groupEmpty.title, '这个分组还没有', '空态：这个分组还没有');
ok(groupEmpty.note.includes('海边'), '分组空态带上分组名');
const filtered = view.emptyStateOf({
  allItems: ITEMS, visibleItems: [], filter: { type: 'image', character: '她', month: '2026-12' },
});
eq(filtered.title, '这样筛还没有', '空态：组合筛选没有');
eq(view.emptyStateOf({ allItems: ITEMS, visibleItems: [ITEMS[0]], filter: {} }).title, '', '有结果不显示空态');

// ── 4. 排序 ─────────────────────────────────────────────────────────────
const sorted = view.sortWorks(ITEMS);
eq(sorted[0].id, ITEMS[5].id, '排序：隐藏条目不特殊处理（列表层再排）但时间最新');
eq(sorted.at(-1).id, ITEMS[4].id, '排序：坏时间最后');
eq(view.sortWorks(ITEMS).map((item) => item.id).join(','), ITEMS.slice().sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0) || String(b.id).localeCompare(String(a.id))).map((item) => item.id).join(','), '排序与实现同口径（同时间 id 倒序）');
ok(view.sortWorks(ITEMS) !== ITEMS && ITEMS[0].id === 'p_aaaaaaaaaaaaaaaaaaaa', '排序不改入参');

// ── 5. 下载文件名 / 方式 ────────────────────────────────────────────────
eq(view.downloadExtension({ mime: 'image/png' }), 'png', '扩展名来自 mime（png）');
eq(view.downloadExtension({ mime: 'audio/mpeg' }), 'mp3', '扩展名来自 mime（mp3）');
eq(view.downloadExtension({ type: 'video' }), 'mp4', '扩展名回退到类型（视频）');
eq(view.downloadExtension({}), 'bin', '未知类型给 bin');
eq(view.downloadFileName({ title: '海边', type: 'image', mime: 'image/png' }), '海边.png', '标题 + 扩展名');
eq(view.downloadFileName({ title: 'a/b\\c:d*e?f"g<h>i|j', type: 'image', mime: 'image/png' }), 'a b c d e f g h i j.png', '非法字符清洗成空格');
eq(view.downloadFileName({ title: '她\u0000的\u001f画', type: 'image', mime: 'image/png' }), '她 的 画.png', '控制字符清洗');
eq(view.downloadFileName({ title: '海边.png', type: 'image', mime: 'image/png' }), '海边.png', '同一个扩展名不重复');
eq(view.downloadFileName({ title: '  ...  ', type: 'image', mime: 'image/png' }), 'ta 想给你的作品.png', '空标题给兜底名');
eq(Array.from(view.downloadFileName({ title: '名'.repeat(120), type: 'image', mime: 'image/png' }).replace(/\.png$/, '')).length, 80, '标题最长 80 字');
ok(!/[\\/:*?"<>|]/.test(view.downloadFileName({ title: 'a/b:c', type: 'music', mime: 'audio/wav' })), '文件名里没有分隔符');
eq(view.downloadPlan({ bridge: true, hasUrl: true, bytes: 10 }), 'shell', '有壳桥优先壳');
eq(view.downloadPlan({ bridge: false, hasUrl: true, bytes: 10 }), 'anchor', '没有壳回落 <a download>');
eq(view.downloadPlan({ bridge: true, hasUrl: false, bytes: 0 }), 'none', '没有字节/URL 就不下');

// ── 6. 播放器邻居 / 时长 / 进度 ─────────────────────────────────────────
eq(view.neighborIndex(0, 3, 1), 1, '下一首');
eq(view.neighborIndex(2, 3, 1), -1, '最后一首没有下一首');
eq(view.neighborIndex(0, 3, -1), -1, '第一首没有上一首');
eq(view.neighborIndex(-1, 3, 1), -1, '没有当前曲目');
eq(view.formatDuration(12500), '0:12', '时长 12.5s → 0:12');
eq(view.formatDuration(0), '--:--', '没有时长给 --:--');
eq(view.formatDuration(61000), '1:01', '分钟进位');
eq(view.progressPercent(5000, 12500), 40, '进度 40%');
eq(view.progressPercent(0, 0), 0, '没有时长进度 0');
eq(view.progressPercent(99999, 1000), 100, '超过时长按 100');
eq(view.artistOf({ character: '小鲸鱼' }), '小鲸鱼', '播放条角色名');
eq(view.artistOf({}), 'ta', '没有角色名写「ta」');

// ── 7. 分组点 / 隐藏字段容错（旧后端）──────────────────────────────────
eq(view.groupIdsOf({ groups: ['g_1', 'g_1', 'g_2'] }).join(','), 'g_1,g_2', '分组 id 去重');
eq(view.groupIdsOf({ groups: null }).length, 0, '旧后端没有 groups → 空');
eq(view.groupIdsOf({ groups: Array.from({ length: 40 }, (_, i) => `g_${i}`) }).length, 20, '最多 20 个分组点');
eq(view.filterWorks([{ id: 'x', type: 'image', hidden: undefined }], {}).length, 1, 'hidden 缺省当作未隐藏');
eq(view.filterWorks([{ id: 'x', type: 'image', hidden: true }], {}).length, 0, 'hidden:true 排除');

// ── 8. 静态：不许 innerHTML / 内联 style；audio 只有一条 ────────────────
const page = fs.readFileSync(path.join(MOBILE, 'pages', 'works.js'), 'utf8');
const mini = fs.readFileSync(path.join(MOBILE, 'mini-player.js'), 'utf8');
ok(!/innerHTML/.test(page + mini), '作品页/播放条不用 innerHTML');
ok(!/\.style\.|style=/.test(page + mini), '作品页/播放条不写内联 style');
ok(/createMiniPlayer/.test(mini) && /new Audio|#mini-audio/.test(mini), '播放条只有一个 audio 入口');
ok(fs.readFileSync(path.join(MOBILE, 'index.html'), 'utf8').includes('id="mini-audio"'), 'index 里有全局 audio');
ok((fs.readFileSync(path.join(MOBILE, 'app.js'), 'utf8').match(/createMiniPlayer\(/g) || []).length === 1, 'app.js 只建一次迷你播放条（全局单例）');

if (passed) console.log(`✓ test-mobile-works-view（${passed} 断言：组合筛选/重名未归属/月份边界/空态/排序/下载文件名/播放器邻居）`);
process.exit(0);
