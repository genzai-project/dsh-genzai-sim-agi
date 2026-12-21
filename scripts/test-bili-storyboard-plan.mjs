// P47-R2：分镜纯算法（token 四组/格数上下限/吸附/档位/打包/覆盖/可读性）。
// 无 IO、无 ffmpeg、不联网。
import {
  imageTokens, suggestCells, buildDensity, allocateCells, mergeShortCells, assignTiers, packRows,
  coverage, readability, planStoryboard, DEFAULT_CANVAS_WIDTH, DEFAULT_BUDGET,
  MIN_CELL_W, MIN_CELL_H, NORMAL_MIN_W, NORMAL_MIN_H, FAST_MIN_W, FAST_MIN_H, MAX_CANVAS_HEIGHT,
  MIN_CELL_SEC, STORYBOARD_PROFILES, chooseStoryboardProfile, shouldAutoDowngrade, downgradeProfile,
} from '../plugins/dsh-genzai-sim-agi/tools/lib/storyboard-plan.mjs';

let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; return; }
  console.error(`❌ ${label} ${extra}`);
  process.exit(1);
}

// ── token 四组 ──
ok(imageTokens(798, 450) === 222, '798×450 = 222', String(imageTokens(798, 450)));
ok(imageTokens(800, 450) === 233, '800×450 = 233', String(imageTokens(800, 450)));
ok(imageTokens(544, 544) === 192, '544×544 = 192（计划口径）', String(imageTokens(544, 544)));
ok(imageTokens(1300, 1300) === 994, '1300×1300 = 994', String(imageTokens(1300, 1300)));
ok(imageTokens(0, 0) === 0 && imageTokens(undefined, 450) === 0, '非正尺寸 = 0');
ok(imageTokens(320, 180) === 192, '地板内小图 = 192');

// ── 格数建议（R2-fix1 四组验收区间） ──
const target31 = suggestCells({ duration: 31, motionP90: 4.59, cuts: Array.from({ length: 2 }, (_, i) => i * 10) });
const target47 = suggestCells({ duration: 47, motionP90: 0.71, cuts: Array.from({ length: 5 }, (_, i) => i * 8) });
const targetLong = suggestCells({ duration: 1755, motionP90: 0.03, cuts: Array.from({ length: 15 }, (_, i) => i * 100) });
const targetSynth = suggestCells({ duration: 30, motionP90: 7.83, cuts: Array.from({ length: 7 }, (_, i) => i * 4) });
ok(target31 >= 4 && target31 <= 6, '31s 建议 4–6 格', String(target31));
ok(target47 >= 6 && target47 <= 9, '47s 建议 6–9 格', String(target47));
ok(targetLong >= 16 && targetLong <= 24, '29:15 建议 16–24 格', String(targetLong));
ok(targetSynth >= 6 && targetSynth <= 9, '30s 合成建议 6–9 格', String(targetSynth));
const durs = [0, 1, 10, 31, 47, 60, 61, 300, 600, 1755, 7200];
const cellsByDur = durs.map((duration) => suggestCells({ duration, motionP90: 20, cuts: [] }));
ok(cellsByDur.every((n) => n >= 4 && n <= 39), '格数始终 4–39', JSON.stringify(cellsByDur));
ok(cellsByDur.every((n, i) => i === 0 || n >= cellsByDur[i - 1]), '格数随时长非递减', JSON.stringify(cellsByDur));
ok(suggestCells({ duration: 31, motionP90: 20, cuts: Array.from({ length: 10 }, (_, i) => i * 3) }) >= suggestCells({ duration: 31, motionP90: 0, cuts: [] }), '切点密不多减格');
ok(suggestCells({ duration: 7200, motionP90: 100, cuts: Array.from({ length: 1000 }, (_, i) => i * 7) }) <= 39, '极端长片不超 39');

// ── 密度 ──
const density = buildDensity({ duration: 20, cuts: [5, 10, 15], lines: [{ from: 5, to: 8, text: '这一句有十个字符左右' }] });
ok(density.bins === 200 && density.binSec === 0.1, '0.1 秒粒度');
ok(density.smoothed.length === density.bins && density.smoothed.every((v) => Number.isFinite(v)), '平滑数组有效');
ok(density.smoothed.some((v, i) => v > 0 && i > 40 && i < 60), '切点附近密度更高');
ok(density.wordDensity.some((v) => v > 0), '台词密度可选生效');
const flat = buildDensity({ duration: 5 });
ok(flat.smoothed.every((v) => Math.abs(v - flat.smoothed[0]) < 1e-9), '无切点/台词 → 均匀');

// ── 分格 + 吸附 ──
const uniform = new Array(200).fill(1);
const snapped = allocateCells({ duration: 20, density: uniform, count: 4, cuts: [5.2] });
ok(snapped.length === 4, '格数精确');
ok(snapped[0].from === 0 && snapped.at(-1).to === 20, '首 0 末 duration');
ok(snapped.every((c, i) => i === 0 || c.from > snapped[i - 1].from), '边界严格递增');
ok(Math.abs(snapped[1].from - 5.2) < 0.011, '边界吸附到 30% 内的真实切点', JSON.stringify(snapped));
const noSnap = allocateCells({ duration: 20, density: uniform, count: 4, cuts: [8] });
ok(Math.abs(noSnap[1].from - 5) < 0.011, '超出 30% 不吸附', JSON.stringify(noSnap));
const dense = allocateCells({ duration: 20, density, count: 6, cuts: [5, 10, 15] });
ok(dense.length === 6 && dense.every((c, i) => i === 0 || c.from >= dense[i - 1].from + 0.4), '最小时长 0.4s');
ok(dense.some((c) => [5, 10, 15].some((t) => Math.abs(c.from - t) < 0.31)), '至少吸到一个切点');

// R7：切点再密也不出 <1.0s 整格（普通/中等节奏）。用 47s 和 29min 窗口的真实切点形状合成。
ok(MIN_CELL_SEC === 1.0, '最小整格口径 1.0s');
const cluster47 = allocateCells({
  duration: 47,
  density: buildDensity({ duration: 47, cuts: [25.9, 26.0, 26.1, 26.2, 26.3, 26.4, 26.5, 39.6, 39.7, 39.8] }),
  count: 7,
  cuts: [25.9, 26.0, 26.1, 26.2, 26.3, 26.4, 26.5, 39.6, 39.7, 39.8],
});
ok(cluster47.length === 7 && cluster47.every((c) => c.to - c.from >= 0.99), '47s 切点密集处不出 0.x 秒碎格', cluster47.map((c) => (c.to - c.from).toFixed(2)).join(','));
const window29 = allocateCells({
  duration: 180,
  density: buildDensity({
    duration: 180,
    cuts: [21.1, 21.2, 40.6, 40.7, 166.1, 166.2, 167.4, 167.5],
    lines: [{ from: 0, to: 180, text: '这是一段贯穿整个窗口的台词'.repeat(12) }],
  }),
  count: 9,
  cuts: [21.1, 21.2, 40.6, 40.7, 166.1, 166.2, 167.4, 167.5],
});
ok(window29.length === 9 && window29.every((c) => c.to - c.from >= 1.0), '29min 窗口 9 格全部 ≥1.0s', window29.map((c) => (c.to - c.from).toFixed(2)).join(','));
ok(window29.every((c, i) => i === 0 ? c.from === 0 : Math.abs(c.from - window29[i - 1].to) < 1e-9), '分格首尾相接全覆盖');
ok(window29.every((c) => Number.isFinite(c.from) && Number.isFinite(c.to)), '分格时间是数字');
ok(buildDensity({ duration: 180, cuts: [21, 40, 166] }).density.every((v) => Number.isFinite(v) && v <= 1 + 0.9 * 4 + 0.45 * 3 + 1e-9), '密度尖峰有上限');
ok(mergeShortCells([{ i: 1, from: 0, to: 0.4 }, { i: 2, from: 0.4, to: 10 }], { minSec: 1, duration: 10 }).length === 1, '短格并给后一格');
ok(mergeShortCells([{ i: 1, from: 0, to: 9.6 }, { i: 2, from: 9.6, to: 10 }], { minSec: 1, duration: 10 }).length === 1, '短格并给前一格');
const merged = mergeShortCells([{ i: 1, from: 0, to: 0.9 }, { i: 2, from: 0.9, to: 5 }, { i: 3, from: 5, to: 5.5 }], { minSec: 1, duration: 5.5 });
ok(merged.length === 1 && merged[0].from === 0 && merged[0].to === 5.5 && merged[0].i === 1, '连续短格合并后编号连续/覆盖完整', JSON.stringify(merged));
ok(mergeShortCells([{ i: 1, from: 0, to: 5 }, { i: 2, from: 5, to: 10 }], { minSec: 1, duration: 10 }).length === 2, '正常格不被合并');

// R7 档位：短/常规/长片与自动降档判定（纯函数）。
ok(chooseStoryboardProfile({ duration: 47 }).name === 'detail', '47s → detail');
ok(chooseStoryboardProfile({ duration: 180 }).name === 'standard', '3min 窗口 → standard');
ok(chooseStoryboardProfile({ duration: 1755 }).name === 'long', '29min → long');
ok(STORYBOARD_PROFILES.detail.maxCells === 12 && STORYBOARD_PROFILES.standard.maxCells === 20 && STORYBOARD_PROFILES.long.maxCells === 24, '档位格数上限');
ok(downgradeProfile(STORYBOARD_PROFILES.detail).name === 'standard' && downgradeProfile(STORYBOARD_PROFILES.standard).name === 'long' && downgradeProfile(STORYBOARD_PROFILES.long).name === 'long', '降档顺序');
ok(shouldAutoDowngrade({ newTokens: 1600, oldTokens: 1000, detailGain: false }) === true, '>1.5× 且细节没多 → 降档');
ok(shouldAutoDowngrade({ newTokens: 1600, oldTokens: 1000, detailGain: true }) === false, '细节更多 → 不降档');
ok(shouldAutoDowngrade({ newTokens: 400, oldTokens: 1000 }) === false, '更便宜 → 不降档');
ok(shouldAutoDowngrade({ newTokens: 0, oldTokens: 1000 }) === false, '没有测量 → 不降档');

// ── 档位 ──
const fastCuts = [19.5, 20, 20.5, 21, 21.5, 22, 22.5, 23, 23.5, 24];
const tiered = assignTiers([
  { i: 1, from: 0, to: 2 },
  { i: 2, from: 20, to: 22 },
], { cuts: fastCuts });
ok(tiered[0].tier === 1 && tiered[1].tier === 4, '长镜头大、快切小', JSON.stringify(tiered.map((c) => c.tier)));
ok(tiered.every((c) => [1, 2, 4, 8].includes(c.tier) && Math.abs(c.factor - 1 / c.tier) < 1e-9), '档位/factor 有效');
ok(tiered.every((c) => c.frameAt >= c.from && c.frameAt <= c.to), 'frameAt 在格内');
ok(tiered[1].cutRate > tiered[0].cutRate, '局部切点率快的那格更高');
const motion = assignTiers([{ i: 1, from: 0, to: 4 }], {
  cuts: [],
  scores: Array.from({ length: 20 }, (_, i) => ({ t: i * 0.2, score: 30 })),
});
ok(motion[0].tier === 4, '连续运镜 +2 档', String(motion[0].tier));

// ── 行打包 ──
const mkCells = (n, tier = 1) => Array.from({ length: n }, (_, i) => ({ i: i + 1, from: i, to: i + 1, tier, factor: 1 / tier }));
const nine = mkCells(9);
const p9 = packRows(nine, { duration: 180 });
ok(p9.width === DEFAULT_CANVAS_WIDTH && p9.height === 447, '9 格（180s）798×447', JSON.stringify({ w: p9.width, h: p9.height }));
ok(p9.tokens === 222 && p9.area === 798 * 447, '9 格 222 token / 面积');
ok(p9.rows.length === 3 && p9.rows.map((r) => r.cells.length).join(',') === '3,3,3', '3 行 × 3 格');
ok(p9.cells.map((c) => c.index).join(',') === '1,2,3,4,5,6,7,8,9', '编号全局连续');
for (const row of p9.rows) {
  const width = row.cells.reduce((n, idx) => n + p9.cells[idx - 1].w, 0);
  ok(width <= p9.width, `第 ${row.y}px 行不超宽`, `${width}>${p9.width}`);
}

// 四组 default：短片 columns=2；正常格 ≥200×112；画布 ≤798×672。
const p31 = packRows(mkCells(6), { duration: 31 });
ok(p31.columns === 2 && p31.width === 798 && p31.height === 672, '31s 6 格 columns=2 / 798×672', JSON.stringify({ c: p31.columns, w: p31.width, h: p31.height }));
ok(p31.minNormalW >= NORMAL_MIN_W && p31.minNormalH >= NORMAL_MIN_H, '31s 正常格 ≥200×112', `${p31.minNormalW}x${p31.minNormalH}`);
ok(p31.tokens === imageTokens(798, 672), '31s token 与画布一致', String(p31.tokens));
const p47 = packRows(mkCells(8), { duration: 47 });
ok(p47.columns === 2 && p47.width === 598 && p47.height === 672, '47s 8 格 columns=2 / 598×672', JSON.stringify({ c: p47.columns, w: p47.width, h: p47.height }));
ok(p47.minNormalW === 299 && p47.minNormalH === 168, '47s 正常格 299×168', `${p47.minNormalW}x${p47.minNormalH}`);
const pLong = packRows(mkCells(16), { duration: 1755 });
ok(pLong.columns === 3 && pLong.width === 600 && pLong.height === 672, '29:15 16 格 600×672', JSON.stringify({ c: pLong.columns, w: pLong.width, h: pLong.height }));
ok(pLong.minNormalW === 200 && pLong.minNormalH === 112, '29:15 正常格 200×112', `${pLong.minNormalW}x${pLong.minNormalH}`);
const pSynth = packRows(mkCells(7), { duration: 30 });
ok(pSynth.columns === 2 && pSynth.width === 598 && pSynth.height === 672, '30s 7 格 598×672', JSON.stringify({ c: pSynth.columns, w: pSynth.width, h: pSynth.height }));
ok(pSynth.minNormalW >= NORMAL_MIN_W && pSynth.minNormalH >= NORMAL_MIN_H, '30s 正常格 ≥200×112');

const p39 = packRows(mkCells(39), { duration: 300 });
ok(p39.area <= DEFAULT_BUDGET, '39 格面积不超预算', `${p39.area}`);
ok(p39.width <= DEFAULT_CANVAS_WIDTH && p39.height <= MAX_CANVAS_HEIGHT, '39 格画布 ≤798×672');
ok(readability({ normalMinW: p39.minNormalW, normalMinH: p39.minNormalH }).ok === false, '39 格正常格过低要报警');
const fast39 = packRows(mkCells(39, 8), { duration: 300 });
ok(fast39.minFastW === FAST_MIN_W && fast39.minFastH === FAST_MIN_H, '1/8 快切格 100×56', `${fast39.minFastW}x${fast39.minFastH}`);
ok(readability({ normalMinW: 300, normalMinH: 168, fastMinW: fast39.minFastW, fastMinH: fast39.minFastH }).ok === true, '快切格 100×56 允许');
ok(readability({ normalMinW: 300, normalMinH: 168, fastMinW: fast39.minFastW, fastMinH: fast39.minFastH }).note.includes('换镜头'), '快切格标注只够看换镜头');

// ── 覆盖 / 可读性 ──
const cov = coverage([{ from: 0, to: 10 }, { from: 10, to: 20 }], { duration: 20 });
ok(cov.complete === true && cov.ratio === 1 && cov.gaps.length === 0, '时间轴全覆盖');
const gapCov = coverage([{ from: 0, to: 10 }, { from: 12, to: 20 }], { duration: 20 });
ok(gapCov.complete === false && gapCov.gaps.length === 1, '空隙能检出');
ok(readability({ normalMinW: NORMAL_MIN_W, normalMinH: NORMAL_MIN_H }).ok === true, '200×112 正常格可读');
ok(readability({ normalMinW: NORMAL_MIN_W - 1, normalMinH: NORMAL_MIN_H }).ok === false
  && readability({ normalMinW: NORMAL_MIN_W - 1, normalMinH: NORMAL_MIN_H }).warn.includes('正常格'), '199×112 正常格报警');

// ── 端到端 ──
const plan = planStoryboard({
  duration: 31,
  cuts: [2, 5, 9, 12, 15, 19, 23, 27],
  motionP90: 20,
});
ok(plan.count >= 4 && plan.count <= 39, '端到端格数 4–39', String(plan.count));
ok(plan.cells.length === plan.count && plan.rects.length === plan.count, '端到端格数一致');
ok(plan.coverage.complete === true, '端到端全覆盖');
ok(plan.width <= DEFAULT_CANVAS_WIDTH && plan.height <= MAX_CANVAS_HEIGHT, '端到端画布 ≤798×672', `${plan.width}x${plan.height}`);
ok(plan.tokens >= 222 && plan.tokens <= 322, '端到端 token 222–322', String(plan.tokens));
ok(plan.pack.minNormalW >= NORMAL_MIN_W && plan.pack.minNormalH >= NORMAL_MIN_H, '端到端正常格 ≥200×112');
ok(plan.cells.every((c) => c.to > c.from && c.frameAt >= c.from && c.frameAt <= c.to), '每格时间有效');

// ── P49-R3：--hd（maxHeight 透传；默认 672 不变；fix1：画布固定 1280 宽）──
const hdPack = { budget: 1_400_000, canvasWidth: 1280, maxHeight: 1080, normalMinW: 426, normalMinH: 240, hdLayout: true, forceCanvasWidth: 1280 };
const hd6 = planStoryboard({ duration: 47, maxCells: 6, ...hdPack });
ok(hd6.width === 1280 && hd6.height === 1080, 'HD 6 格画布 1280×1080', `${hd6.width}x${hd6.height}`);
ok(hd6.pack.minNormalW === 640 && hd6.pack.minNormalH === 360, 'HD 6 格单格 640×360', `${hd6.pack.minNormalW}x${hd6.pack.minNormalH}`);
ok(hd6.tokens >= 600 && hd6.tokens <= 1000, 'HD 6 格 token 600–1000', String(hd6.tokens));
const hd7 = planStoryboard({ duration: 47, maxCells: 12, ...hdPack });
ok(hd7.width === 1280 && hd7.height === 720, 'HD 7 格画布 1280×720（3 列）', `${hd7.width}x${hd7.height}`);
ok(hd7.pack.minNormalW === 426 && hd7.pack.minNormalH === 240, 'HD 7 格单格 426×240', `${hd7.pack.minNormalW}x${hd7.pack.minNormalH}`);
ok(hd7.tokens >= 500 && hd7.tokens <= 700, 'HD 7 格 token 约 550', String(hd7.tokens));
const hd9 = planStoryboard({ duration: 300, maxCells: 9, ...hdPack });
ok(hd9.width === 1280 && hd9.height === 720 && hd9.pack.minNormalW === 426 && hd9.pack.minNormalH === 240,
  'HD 9 格 1280×720 / 426×240', `${hd9.width}x${hd9.height} ${hd9.pack.minNormalW}x${hd9.pack.minNormalH}`);
const hdDefault = planStoryboard({ duration: 47, maxCells: 12 });
const hdExplicit = planStoryboard({ duration: 47, maxCells: 12, maxHeight: MAX_CANVAS_HEIGHT });
ok(hdDefault.height <= MAX_CANVAS_HEIGHT && hdDefault.height === hdExplicit.height && hdDefault.width === hdExplicit.width,
  '默认 maxHeight=672 与显式一致（回归）', `${hdDefault.width}x${hdDefault.height}`);

console.log(`✅ test-bili-storyboard-plan: ${passed} 项断言通过`);
