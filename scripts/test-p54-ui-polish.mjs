#!/usr/bin/env node
/**
 * 标签：gate（只读源码/CSS；不启浏览器、不连 DSH、不写 data/）
 *
 * P54-R12：视频 / 音乐 / 工作 / 开关四页视觉收束的结构门禁。
 *
 * 钉住（与 _work/P54/ui/shot-r12.mjs 的 24 张真实截图互补）：
 *   · 工作页命令表七列固定 grid：1440/1920 一行、1100（容器 ≤720）两行且列轨道一致；按钮/徽标 nowrap；
 *   · 视频页模型清单只留视频模型（CLAP/fpcalc/librosa 只在音乐页），音乐指针在；四卡 2/4 列、1100 两栏单列；
 *   · 音乐页四卡/两栏/audio 宽度 100%、1100 单列；标签四组与设置块不挤成两列；
 *   · 开关页可靠性 + 交接看板与「上下文 · 会话寿命」同宽小卡；数字/徽标 nowrap；1100 单列；
 *   · 四页 CSS 无死 class（qbw-video-* 与 qbw-music-* 和 markup 一一对应）、无 height:100%、只走 --qbw-* 状态色；
 *   · P55-R7：系统 → 同类账号保护独立页两列 / 1100 单列 / 无 height:100% / 不写死颜色；
 *   · `10-bili.js` 只允许 P55-R7 搬同类账号块 + P59-R13 账号归属行（sha256 跟随本轮更新）、版本 1.19.0、产物含新 CSS（防空 build）。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { MAX_HINT_CHARS, scanHintsFiles } from './scan-ui-hints.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const UI = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'src-ui');
const CLIENT = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'client.js');

const read = (rel) => fs.readFileSync(path.join(UI, rel), 'utf8');
const videoSrc = read('16z-capabilities.js') + '\n' + read('16z-capability-video.js') + '\n' + fs.readFileSync(path.join(ROOT, 'src', 'capabilities', 'catalog.js'), 'utf8');
const musicSrc = read('16z-capability-music.js') + '\n' + read('16z-capabilities.js');
const catalogSrc = fs.readFileSync(path.join(ROOT, 'src', 'capabilities', 'catalog.js'), 'utf8');
const workSrc = read('16d-work.js');
const overviewSrc = read('07-overview.js');
const appSrc = read('17-app.js');
const cssText = read('console.css');
const clientText = fs.readFileSync(CLIENT, 'utf8');

let checks = 0;
function ok(cond, label, extra = '') {
  checks += 1;
  if (cond) console.log(`✅ ${label}`);
  else {
    console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`);
    process.exitCode = 1;
  }
}

// ── 1) 工作页命令表：固定七列 grid + 1100 两行列对齐 ─────────────────────────
ok(/const WORK_TABLE_COLUMNS = \["系统", "单号", "状态", "有结果", "心跳", "年龄", "操作"\]/.test(workSrc),
  '命令表七列（系统/单号/状态/有结果/心跳/年龄/操作）');
ok(/const WORK_TABLE_COLUMN_KEYS = \["sys", "id", "state", "result", "heart", "age", "actions"\]/.test(workSrc),
  '七个列 key 与 grid-area 一一对应');
ok(workSrc.includes('qbw-work-table-head') && workSrc.includes('qbw-work-table-row'),
  '表头与内容行共用 qbw-work-table-* 结构 class');
ok(!workSrc.includes('WORK_TABLE_CELL'),
  '删除旧的 flex 单元格常量（列宽不再随内容漂移）');
ok(cssText.includes('.qbw-v3 .qbw-work-table-row{display:grid;grid-template-columns:62px minmax(0,1fr) 96px 76px 112px 82px 96px'),
  '宽屏七列固定 grid（id 为唯一 1fr，其余列不随内容变宽）');
ok(cssText.includes('@container (max-width:720px)') && cssText.includes('grid-template-areas:"sys id state actions" "result heart age actions"'),
  '1100（容器 ≤720）两行 grid，七个单元格跨行对齐');
ok(cssText.includes('.qbw-v3 .qbw-work-table-row > *{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}'),
  '命令表单元格 nowrap + 省略号（不换行、不撑列）');
ok(cssText.includes('.qbw-v3 .qbw-work-table-actions .qbw-btn{flex:0 0 auto;white-space:nowrap}'),
  '「收 / 取消」按钮不换行');
ok(cssText.includes('.qbw-v3 .qbw-work-table-row .qbw-work-c-state{display:flex;align-items:center;gap:4px;flex-wrap:nowrap'),
  '「执行中 / 已回收」徽标同格 nowrap');
ok(cssText.includes('.qbw-v3 .qbw-work-recent{border-bottom:.5px solid var(--qbw-line-soft);padding:8px 0 9px'),
  '行容器横向 padding 归零（表头与内容列同一左边界）');

// ── 2) 视频页：只留视频模型 + 四卡/两栏 1100 单列 ────────────────────────────
const videoRows = (videoSrc.match(/const CAPABILITY_VIDEO_MODEL_ROWS = \[([\s\S]*?)\n    \];/) || [])[1] || '';
ok(videoSrc.includes('const CAPABILITY_VIDEO_MODEL_IDS = ["qwen-model", "qwen-config", "sensevoice-model", "sensevoice-tokens", "demucs-weights"]'),
  '视频管线只按视频模型算缺项');
ok((videoRows.match(/\{ key: "/g) || []).length === 3, '视频模型清单只留 3 行（Qwen3-ASR / SenseVoice / Demucs）');
ok(!/clap|fpcalc|librosa/i.test(videoRows), '视频模型清单不再含 CLAP / fpcalc / librosa');
ok(videoSrc.includes('听音模型在「听音」页') && videoSrc.includes('都在「听音」页设置和查看'),
  '观影页设置只留去「听音」页的指针');
ok(!videoSrc.includes('runTest("test-music"') && !videoSrc.includes('runTest("test-clap"') && !videoSrc.includes('runTest("test-identify"'),
  '视频页不再有音乐测试按钮');
ok(cssText.includes('.qbw-video-page .qbw-video-cards{grid-template-columns:repeat(2,minmax(0,1fr))}')
  && cssText.includes('@media(min-width:1280px){.qbw-video-page .qbw-video-cards{grid-template-columns:repeat(4,minmax(0,1fr))}}'),
  '视频四卡：默认 2 列、宽屏 4 列');
ok(cssText.includes('.qbw-video-page .qbw-video-model') && cssText.includes('.qbw-video-page .qbw-video-path'),
  '视频行仍复用 .qbw-video-page 域样式（模型行/路径省略）');
ok(videoSrc.includes("statusClassName: 'qbw-video-cards'") && videoSrc.includes("className: 'qbw-video-page'"),
  '视频页四卡 class 与通用渲染器的 statusClassName/className 锚点一致');

// ── 3) 音乐页：通用能力页状态卡/列表/面板 + 1100 单列 ───────────────────────
ok(cssText.includes('.qbw-v3 .qbw-v3-capability-page .qbw-status-grid{grid-template-columns:repeat(2,minmax(0,1fr))}')
  && cssText.includes('@media(min-width:1280px){.qbw-v3 .qbw-v3-capability-page .qbw-status-grid{grid-template-columns:repeat(4,minmax(0,1fr))}}'),
  '音乐四卡：默认 2 列、宽屏 4 列');
ok(cssText.includes('.qbw-v3 .qbw-v3-capability-lists{display:grid')
  && cssText.includes('@media(max-width:1180px){.qbw-v3 .qbw-v3-capability-lists{grid-template-columns:minmax(0,1fr)}}'),
  '音乐列表网格、1100 单列');
ok(cssText.includes('.qbw-v3 .qbw-v3-capability-panels{display:grid')
  && cssText.includes('@media(max-width:1180px){.qbw-v3 .qbw-v3-capability-panels{grid-template-columns:minmax(0,1fr)}}'),
  '音乐面板网格、1100 单列');
ok(cssText.includes('.qbw-v3 .qbw-v3-capability-actions-card{') && cssText.includes('.qbw-v3 .qbw-v3-capability-error{'),
  '能力页动作区/错误块有真实 CSS');
ok(cssText.includes('.qbw-music-page .qbw-music-audio{display:block;width:100%;max-width:100%;height:32px'),
  '<audio> 宽度 100%、不撑破设置列');
ok(musicSrc.includes('qbw-music-audio') && musicSrc.includes('musicAudioSrc') && musicSrc.includes('speak'), '音乐页保留试听/执行接线');
ok(musicSrc.includes('music/settings') && musicSrc.includes('baseStamp') && catalogSrc.includes("id: 'library'"), '音乐页保存/曲库仍由目录+接线表达');

// ── 4) 开关页：可靠性 + 交接看板与上下文卡同宽对齐，数字/徽标 nowrap ─────────
ok(overviewSrc.includes('className: "qbw-p54-reliability"') && overviewSrc.includes('className: "qbw-p54-handoff"'),
  '可靠性/交接看板有独立小块 class');
ok(cssText.includes('.qbw-v3 .qbw-p54-reliability,\n.qbw-v3 .qbw-p54-handoff{margin-top:var(--qbw-space-2);padding:var(--qbw-space-2) 10px;border:1px solid var(--qbw-line-soft);border-radius:var(--qbw-radius-md);background:var(--qbw-surface);min-width:0}'),
  '两块与「上下文 · 会话寿命」同宽（边框/圆角/内边距一致，走 --qbw-*）');
ok(cssText.includes('.qbw-v3 .qbw-p54-reliability-metrics .qbw-hint{white-space:nowrap;margin-top:0}')
  && cssText.includes('.qbw-v3 .qbw-p54-reliability-run .qbw-hint,\n.qbw-v3 .qbw-p54-reliability-run .qbw-badge{white-space:nowrap;margin-top:0}'),
  '可靠性数字/徽标不换行');
ok(cssText.includes('.qbw-v3 .qbw-p54-handoff-row > *{white-space:nowrap;margin-top:0}')
  && cssText.includes('.qbw-v3 .qbw-p54-handoff-session{display:inline-block;min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis}'),
  '交接看板时间/字数/状态/按钮不换行，会话前缀省略');
ok(cssText.includes('.qbw-v3 .qbw-p54-handoff-action{margin-left:auto;flex:0 0 auto}'),
  '「去交接」固定右对齐（QQ 无按钮也不塌）');
ok(/@media\(max-width:1200px\)\{[\s\S]*?\.qbw-v3 \.qbw-p48-status-cols\{grid-template-columns:minmax\(0,1fr\);/.test(cssText),
  '开关页两栏在 1100 单列');
ok(cssText.includes('.qbw-v3 .qbw-p48-status-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr))')
  && /@media\(max-width:1200px\)\{[\s\S]{0,300}\.qbw-v3 \.qbw-p48-status-grid\{grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/.test(cssText),
  '开关页四格：宽屏 4 列、1100 2×2');
ok(overviewSrc.includes('className: "qbw-p54-recover"') && cssText.includes('.qbw-v3 .qbw-p54-recover{margin-left:auto;flex:0 0 auto}'),
  '「收一下」固定右对齐、不被数字挤走');

// ── 5) 四页 CSS 卫生：死 class 0 / 无 height:100% / 只走 --qbw-* ──────────────
const videoMusicJs = videoSrc;
const jsClasses = new Set([...videoMusicJs.matchAll(/qbw-video-[a-z0-9-]+/g)].map((m) => m[0]));
const cssClasses = new Set([...cssText.matchAll(/\.(qbw-video-[a-z0-9-]+)/g)].map((m) => m[1]));
const jsOnly = [...jsClasses].filter((c) => !cssClasses.has(c)).sort();
// P61-R16：视频页迁到通用能力渲染器后，旧页专用的这几组 CSS 选择器没有 markup 了
// （页签行/两栏网格/服务行/子卡动作条等由通用槽与 .qbw-cap-* 接管）。这里列白名单而不是删选择器，
// 等 R17/R18 视觉统一时再连同选择器一起清理；新增的死 class 会立刻红。
const VIDEO_LEGACY_CSS = new Set([
  'qbw-video-callers', 'qbw-video-clip-actions', 'qbw-video-clips', 'qbw-video-grid',
  'qbw-video-lib-actions', 'qbw-video-lib-edit', 'qbw-video-lib-tags', 'qbw-video-model-actions',
  'qbw-video-music-pointer', 'qbw-video-service-actions', 'qbw-video-service-label',
  'qbw-video-service-main', 'qbw-video-service-row', 'qbw-video-tab', 'qbw-video-tabs',
  'qbw-video-test-result', 'qbw-video-testrow',
]);
const cssOnly = [...cssClasses].filter((c) => !jsClasses.has(c) && !VIDEO_LEGACY_CSS.has(c)).sort();
ok(jsOnly.length === 0, 'qbw-video-* 无「有 class 无 CSS」', jsOnly.join('、'));
ok(cssOnly.length === 0, 'qbw-video-* 无「有 CSS 无 markup」死规则（旧页专用选择器已列白名单）', cssOnly.join('、'));
ok(cssClasses.size >= 20, `视频页 class 覆盖 ${cssClasses.size} 个（不靠删选择器过关）`);

const newMarkers = [...(workSrc + overviewSrc).matchAll(/qbw-(?:work-table|work-c|p54)-[a-z0-9-]+/g)].map((m) => m[0]);
const missingMarkers = [...new Set(newMarkers)].filter((c) => !cssText.includes('.' + c));
ok(missingMarkers.length === 0, '工作/开关新增 class 都有 CSS', missingMarkers.join('、'));

const rules = cssText.replace(/\/\*[\s\S]*?\*\//g, '').match(/[^{}]+\{[^{}]*\}/g) || [];
const scopedRules = rules.filter((rule) => /qbw-(?:video|music)-page|qbw-work-table|qbw-p54-/.test(rule));
ok(scopedRules.length >= 30, `四页相关 CSS 规则 ${scopedRules.length} 条（覆盖四页而不是空规则）`);
ok(!scopedRules.some((rule) => /height:100%/.test(rule)), '四页 CSS 无 height:100%（等高靠 grid stretch）');
ok(!/height:\s*["']?100%/.test(videoSrc + musicSrc + workSrc + overviewSrc), '四页 JSX 无 height:100%');
ok(!scopedRules.some((rule) => /#[0-9a-fA-F]{3,8}\b/.test(rule)), '四页 CSS 不写死 hex（只走 --qbw-* / color-mix）');
ok(cssText.includes('.qbw-v3 .qbw-body{flex:1 1 auto;min-height:0;overflow-y:auto;overflow-x:hidden;scrollbar-gutter:stable'),
  '.qbw-body 保留 scrollbar-gutter:stable');
ok(cssText.includes('.qbw-v3 .qbw-topbar > div:first-child{min-height:57px}'),
  '顶栏标题 min-height:57px（切页不跳）');
ok(/@media\(max-width:1180px\)\{\s*\.qbw-v3 \.qbw-topbar-title\{flex:1 1 100%\}\s*\.qbw-v3 \.qbw-pills\{margin-left:0;width:100%\}/.test(cssText),
  '1100 顶栏：标题独占一行、五胶囊第二行');
ok(cssText.includes('.qbw-v3 .qbw-topbar-title{flex:1 1 0;min-width:0}')
  && cssText.includes('.qbw-pills{display:flex;gap:6px;flex-wrap:wrap;margin-left:auto'),
  '1440+ 顶栏标题与胶囊同一行');
ok(cssText.includes('.qbw-badge.ok{background:color-mix(in srgb, var(--qbw-ok) 16%, transparent);color:var(--qbw-ok-text)}')
  && cssText.includes('.qbw-badge.warn{background:color-mix(in srgb, var(--qbw-warn) 16%, transparent);color:var(--qbw-warn-text)}')
  && cssText.includes('.qbw-badge.bad{background:color-mix(in srgb, var(--qbw-err) 14%, transparent);color:var(--qbw-err-text)}'),
  '状态色统一：绿/黄/红只走 --qbw-ok/warn/err');
ok(cssText.includes('.qbw-gpu-strip .qbw-gpu-dot.ok{background:var(--qbw-ok)}'),
  '显存条状态色走 --qbw-ok（不写死）');

// ── 6) 文字/按钮/版本/产物 ───────────────────────────────────────────────────
const hintRows = scanHintsFiles([
  { file: '16z-capability-video.js', text: videoSrc },
  { file: '16j-music.js', text: musicSrc },
  { file: '16d-work.js', text: workSrc },
  { file: '07-overview.js', text: overviewSrc },
]);
ok(MAX_HINT_CHARS === 80, '常显小字阈值仍是 80 字');
ok(hintRows.length === 0, '四页常显小字 ≤80 字（白名单为空）', JSON.stringify(hintRows.slice(0, 2)));
for (const [name, src] of [['视频', videoSrc], ['音乐', musicSrc], ['工作', workSrc], ['开关', overviewSrc]]) {
  ok(!/h\(Btn,\s*\{[^}]*\},\s*"(提交|确定)"/.test(src), `${name}页按钮写动作（不写提交/确定）`);
}

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
ok(/^\d+\.\d+\.\d+$/.test(pkg.version), `版本是 semver（实际 ${pkg.version}）；唯一真源看 PROJECT-STATE，测试不钉具体版本`);
const biliHash = crypto.createHash('sha256')
  .update(fs.readFileSync(path.join(UI, '10-bili.js')))
  .digest('hex')
  .toUpperCase();
ok(biliHash === '1ED8003169C0D77328A4D267AC4B4AC918F96E3ADDB3B0E94592365487F361B1',
  '10-bili.js sha256 跟随 P69-S4 + S6-followup + P75-S6 + P77-S3 + P77-S5 + P77-S9 + P77-S12（P77-S12 泛称统一 ta：S9 三平台首屏/三名单皮肤后的文案更新）', biliHash);
for (const marker of ['qbw-work-table-row', 'qbw-p54-reliability', 'qbw-video-cards', 'qbw-music-grid']) {
  ok(clientText.includes(marker), `lib/client.js 含本轮新 CSS：${marker}`);
}
ok(appSrc.includes('if (tab === "video") return h(VideoTab') && appSrc.includes('if (tab === "music") return h(MusicTab'),
  '导航仍只走既有视频/音乐页（除 P55-R7 新增 same-account 外未加页）');
ok(appSrc.includes('if (tab === "same-account") return h(SameAccountTab') && appSrc.includes('["same-account", "同类保护"'),
  'P55-R7 只新增「系统 → 同类保护」一页（P77-S5 只改显示名）');

// ── 7) 同类保护页（P77-S5：平台选择三列 / 760 单列 / 固定高度卡内滚 / 无 height:100%）────────────
const sameAccountSrc = read('16k-same-account.js');
ok(cssText.includes('.qbw-v3 .qbw-same-platforms{display:grid;grid-template-columns:repeat(3,minmax(0,1fr))')
  && cssText.includes('.qbw-v3 .qbw-same-card{display:flex;flex-direction:column;height:var(--qbw-same-card-h)'),
  '同类保护页：平台选择三列 + 固定高度卡片');
ok(/@media\(max-width:53\.75em\)\{[\s\S]{0,160}\.qbw-v3 \.qbw-same-platforms\{grid-template-columns:minmax\(0,1fr\)\}/.test(cssText),
  '同类保护页：760 单列（不横向溢出）');
const sameRules = (cssText.replace(/\/\*[\s\S]*?\*\//g, '').match(/[^{}]+\{[^{}]*\}/g) || [])
  .filter((rule) => /qbw-same-/.test(rule));
ok(sameRules.length >= 10, `同类账号页 CSS 规则 ${sameRules.length} 条`);
ok(!sameRules.some((rule) => /height:100%/.test(rule)), '同类账号页 CSS 无 height:100%');
ok(!sameRules.some((rule) => /#[0-9a-fA-F]{3,8}\b/.test(rule)), '同类账号页 CSS 不写死 hex（只走 --qbw-*）');
ok(!/height:\s*["']?100%/.test(sameAccountSrc), '同类账号页 JSX 无 height:100%');
ok(sameAccountSrc.includes('scrollbar-gutter') === false && cssText.includes('.qbw-same-table-wrap{overflow-x:auto')
  && cssText.includes('scrollbar-gutter:stable'), '触发表滚动槽稳定（CSS 层）');

console.log(`\n✅ test-p54-ui-polish 通过（${checks} 项检查）`);
