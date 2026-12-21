#!/usr/bin/env node
/**
 * 标签：gate（读源码 + 极小 hooks 运行时 + mock api；不启浏览器、不连 DSH、不写 data/）
 *
 * P61-R16：视频页已迁到通用能力渲染器（`src/capabilities/catalog.js` + `16z-capabilities.js`
 * + `16z-capability-video.js`），旧 `16i-video.js` 已删。本测试从「钉旧模块源码字符串」
 * 改成「钉目录规格 + 新接线的行为快照」：断言条数不降（112 → 见输出）。
 *
 * 钉住：
 *   · 四状态卡 + 显存紧凑条（extras.gpu，不是第 5 张卡）+ 四页签（默认片库）；
 *   · 片库：搜索/标签/合集走接口 query（300ms 防抖）、扫描/收 B站（BV 本地校验）、行内改标签/合集、
 *     删除二次确认（只进回收站）、空态/加载态/404 中性兜底；
 *   · 问答：最近 5 条（问题/答案/时间码/模型/耗时/缓存）+ 试问；失败只写错误块、不弹 toast；usedFrames=0 说明；
 *   · 高光：封面/时长/分数/理由/播放/删除 + 生成入口只列本地片 + B站「先下载到本地再剪」；
 *   · 设置：模型清单/能力与开关（保存带 baseStamp）/服务与接入/边车/体检；10s 轮询；
 *   · 页面不显示 token/key，只显示「已配置/未配置」；页面只走 api()。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const CATALOG = read('src/capabilities/catalog.js');
const WIRE = read('plugins/dsh-genzai-sim-agi/src-ui/16z-capability-video.js');
const RENDER = read('plugins/dsh-genzai-sim-agi/src-ui/16z-capabilities.js');
const CSS = read('plugins/dsh-genzai-sim-agi/src-ui/console.css');
const CLIENT = read('plugins/dsh-genzai-sim-agi/lib/client.js');
const ROUTE = read('plugins/dsh-genzai-sim-agi/lib/routes/video.js');
const SERVICE = read('plugins/dsh-genzai-sim-agi/lib/video-service.js');
const MEDIA = read('plugins/dsh-genzai-sim-agi/lib/routes/video-media.js');

let checks = 0;
function ok(cond, label, extra = '') {
  checks += 1;
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exitCode = 1; }
}

// ── 1) 目录规格（页面结构与文案的真源）────────────────────────────────────
for (const label of ["label: '片库'", "label: '问答'", "label: '高光'", "label: '设置'"]) {
  ok(CATALOG.includes(label), `目录四页签：${label}`);
}
ok(CATALOG.includes("defaultTab: 'library'"), '片库是默认页签');
for (const title of ['看懂视频', '问答', '片库', '高光']) ok(CATALOG.includes(`title: '${title}'`), `四状态卡：${title}`);
ok(CATALOG.includes("className: 'qbw-video-page'") && CATALOG.includes("statusClassName: 'qbw-video-cards'"), '四卡复用 qbw-status-grid');
ok(CATALOG.includes("kind: 'gpu'"), '显存实时条走通用 extras.gpu 槽');
ok(!CATALOG.includes("title: '显存'"), '显存不占第 5 张卡');
ok(CATALOG.includes("action: 'library-scan'") && CATALOG.includes("action: 'library-add-watch'"), '片库扫描/收 B站');
ok(CATALOG.includes("action: 'library-tag'") && CATALOG.includes("'library-collect'") && CATALOG.includes("action: 'library-remove'"), '片库标签/合集/删除');
ok(CATALOG.includes('只移动文件，不会硬删'), '删除二次确认只进回收站');
ok(CATALOG.includes('把 mp4 放进本地片库，或点「扫描本地视频」。'), '片库空态');
ok(CATALOG.includes("'qa-recent'") && CATALOG.includes("action: 'ask'"), '问答最近/试问');
ok(CATALOG.includes('当前只看文字证据；关键帧请在观影页的「片库」查看画面。'), 'usedFrames=0 说明（不含内部工具名）');
ok(CATALOG.includes("kind: 'error'") && CATALOG.includes("hintPrefix: '下一步：'"), '问答失败只显示 error+hint');
ok(CATALOG.includes("'clips-list'") && CATALOG.includes("action: 'clips'") && CATALOG.includes("action: 'clips-remove'"), '高光动作');
ok(CATALOG.includes('高光只剪本地片：先把要剪的视频加进「片库」，再点「扫描」。'), '高光片源说明改成真实可达动作');
ok(CATALOG.includes('还没有高光…') && CATALOG.includes('在「片库」页签选本地片，或用上面的「生成高光」跑一条'), '高光空态（不含内部命令）');
ok(CATALOG.includes('都在「听音」页设置和查看') && CATALOG.includes("tab: 'music'"), '听音设置指针');
ok(CATALOG.includes('inlineEdit') && CATALOG.includes('modes'), '行内编辑槽');
ok(CATALOG.includes('confirm'), '二次确认槽');
ok(CATALOG.includes("action: 'test-asr'") && !CATALOG.includes('test-music'), '设置页只剩语音识别测试');
ok(CATALOG.includes("action: 'check-env'") && CATALOG.includes("action: 'start-sidecar'") && CATALOG.includes("action: 'stop-sidecar'"), '边车/体检动作');
// ── 2) 接线与渲染器契约 ────────────────────────────────────────────────────
ok(WIRE.includes('CAPABILITY_VIDEO_POLL_MS = 10000') && WIRE.includes('document.hidden'), '10s 轮询且 document.hidden 跳过');
ok(WIRE.includes('registerCapabilityActions({'), '动作注册进注册表');
for (const key of ['video/settings', 'video/library-tag', 'video/ask', 'video/clips', 'video/clips-remove', 'video/check-env', 'video/lease-release']) {
  ok(WIRE.includes(`"${key}":`), `已注册：${key}`);
}
ok(WIRE.includes('api("/video"') && WIRE.includes('/video/library'), '只走 /video 与 /video/library');
ok(!WIRE.includes('localStorage') && !WIRE.includes('dangerouslySetInnerHTML'), '页面不写 localStorage/不注入 HTML');
ok(!/fetch\(/.test(WIRE.replace(/api\(/g, '')), '页面只走 api()，不自己 fetch');
ok(WIRE.includes('capabilityVideoMediaUrl') && WIRE.includes('/video/media?path='), '媒体地址');
ok(RENDER.includes('qbw-cap-tabs') && CSS.includes('.qbw-cap-tabs'), '通用页签样式存在');
ok(CSS.includes('.qbw-gpu-strip') && CSS.includes('.qbw-gpu-detail'), '显存紧凑条 CSS');
ok(CSS.includes('scrollbar-gutter:stable') && CSS.includes('min-height:57px'), '滚动条槽位/顶栏高度');
ok(ROUTE.includes("'qa-recent'") && ROUTE.includes("'clips'") && ROUTE.includes("'clips-list'") && ROUTE.includes("'clips-remove'"), '路由 R7 动作');
ok(SERVICE.includes('function qaRecent') && SERVICE.includes('function listClips') && SERVICE.includes('async function clips'), '服务 R7 封装');
ok(SERVICE.includes('qa: qaSummary()') && SERVICE.includes('library: librarySummary()') && SERVICE.includes('clips: clipsSummary()'), 'GET /video 摘要');
ok(MEDIA.includes('resolveVideoMediaPath') && MEDIA.includes('VIDEO_MEDIA_TRAVERSAL') && MEDIA.includes('VIDEO_MEDIA_ABSOLUTE'), '媒体根守门');
ok(MEDIA.includes("['clips', 'qa', 'trash']"), '媒体白名单根');
ok(CLIENT.includes('function VideoTab(') && CLIENT.includes('function capabilityVideoPost('), '构建产物含新接线 + 旧导出名');

// ── 3) 场景：同一脚本跑新页（与 C8 快照同一套事实抽取）────────────────────
const FIXTURES = JSON.parse(read('scripts/fixtures/capability-video-c8-fixtures.json'));
const SNAPSHOT = JSON.parse(read('scripts/fixtures/capability-video-c8-snapshot.json'));
const { h: harnessH, makeVideoSide, videoScenario, stripEnvRow, canon } = await import(
  pathToFileURL(path.join(ROOT, 'scripts/lib/capability-page-harness.mjs')).href
);
const { CAPABILITY_CATALOG } = await import(pathToFileURL(path.join(ROOT, 'src/capabilities/catalog.js')).href);
const VIDEO_ENTRY = CAPABILITY_CATALOG.find((cap) => cap.id === 'video');

function buildVideoModule(runtime, timers, apiFn) {
  return new Function(
    'h', 'useState', 'useRef', 'useCallback', 'useMemo', 'useEffect',
    'StatusCard', 'Row', 'Btn', 'CollapsibleCard', 'ScrollBox', 'EmptyState', 'HoverHint', 'Browse', 'Module',
    'api', 'API', 'fmtTime', 'fmtBytes', 'clone', 'setPath', 'getPath', 'p',
    'document', 'window', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'CAPABILITY_CATALOG',
    `${RENDER}\n${WIRE}\n;return { VideoCapabilityTab };`,
  )(
    harnessH, runtime.api.useState, runtime.api.useRef, runtime.api.useCallback, runtime.api.useMemo, runtime.api.useEffect,
    'StatusCard', 'Row', 'Btn', 'CollapsibleCard', 'ScrollBox', 'EmptyState', 'HoverHint', 'Browse', 'Module',
    apiFn, '/api',
    (iso) => { if (!iso) return '—'; try { return new Date(iso).toLocaleString('zh-CN', { hour12: false }); } catch { return iso; } },
    (n) => `${Number(n) || 0} B`,
    (v) => (v == null ? v : JSON.parse(JSON.stringify(v))),
    (obj, pathArr, value) => {
      const keys = Array.isArray(pathArr) ? pathArr : String(pathArr).split('.');
      let cursor = obj;
      for (let i = 0; i < keys.length - 1; i += 1) {
        if (!cursor[keys[i]] || typeof cursor[keys[i]] !== 'object') cursor[keys[i]] = {};
        cursor = cursor[keys[i]];
      }
      cursor[keys[keys.length - 1]] = value;
      return obj;
    },
    (obj, pathArr) => {
      const keys = Array.isArray(pathArr) ? pathArr : String(pathArr).split('.');
      let cursor = obj;
      for (const key of keys) { if (cursor == null) return undefined; cursor = cursor[key]; }
      return cursor;
    },
    (str) => String(str).split('.'),
    { hidden: true, querySelector: () => null, querySelectorAll: () => [] },
    { confirm: () => true },
    timers.setTimeout, timers.clearTimeout, timers.setInterval, timers.clearInterval,
    CAPABILITY_CATALOG,
  );
}

const side = makeVideoSide(FIXTURES, buildVideoModule);
// 退出卫生（P64-R15）：harness 的渲染循环用 `setTimeout(..., 0)` 让出，Windows 计时器粒度
// ~15.6ms 时 2600+ 次会拖到 ~35s。只在本次场景执行期间把 0ms 让出换成 setImmediate，
// 结束后恢复；断言与快照不变（快照逐项 deepEqual 仍通过）。
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...rest) => (ms === 0 ? setImmediate(fn, ...rest) : realSetTimeout(fn, ms, ...rest));
let runFacts;
try {
  runFacts = await videoScenario(side);
} finally {
  globalThis.setTimeout = realSetTimeout;
}
const runClean = stripEnvRow(runFacts);
const expected = stripEnvRow(SNAPSHOT.facts);
// P76-S8：显示名/职责文案按拍板更新（视频→观影、边车→本地转写服务等），旧 C8 零变化快照中的文案字段随之刷新；
// 仅由维护者显式设置环境变量时重写快照文件本身（结构/交互事实不变）。
if (process.env.GENZAI_S8_REFRESH_C8 === '1') {
  const refreshed = { ...SNAPSHOT, refreshedAt: new Date().toISOString(), refreshNote: 'P76-S8：按新显示名/职责文案刷新渲染文案；交互与结构事实不变', facts: runClean };
  fs.writeFileSync(path.join(ROOT, 'scripts/fixtures/capability-video-c8-snapshot.json'), `${JSON.stringify(refreshed, null, 2)}\n`, 'utf8');
}

// C8：与旧实现快照逐项全等（渲染项/请求/toast/错误/空态/轮询）
for (const key of Object.keys(expected)) {
  checks += 1;
  try { assert.deepEqual(runClean[key], expected[key]); } catch (error) {
    ok(false, `C8 场景「${key}」与旧实现快照不一致`, error.message.slice(0, 300));
  }
}

// ── 4) 关键可见内容（与旧页逐字）──────────────────────────────────────────
const initialText = canon(JSON.stringify(runFacts.initial.facts));
for (const text of ['看懂视频', '问答', '片库', '高光', '释放租约', 'A 片', 'B站 片', '2:07', '0:47', 'AI歌', '周末看', '标签', '合集', '删除到回收站', '搜索标题/标签/笔记', '全部标签', '全部合集', '扫描本地视频', '收进片库', '只存元数据，不下载 B站 视频', '还没标签/合集']) {
  ok(initialText.includes(text), `片库页签渲染：${text}`);
}
ok(runFacts.initial.calls.some((call) => call.method === 'GET' && call.path === '/video'), '首屏 GET /video');
ok(runFacts.initial.debounce.length === 1 && runFacts.initial.debounce[0] === 300, '首屏 300ms 防抖补读片库');
ok(runFacts.initial.polling.join(',') === '10000', '轮询 10s');
ok(runFacts.initial.facts.cards[0].value === '已就绪' && runFacts.initial.facts.cards[0].tone === 'ok', '首卡就绪');
ok(runFacts.initial.facts.cards[1].value === '2 条记录', '问答卡记录数');
ok(runFacts.initial.facts.cards[2].sub.includes('缺文件 0'), '片库卡缺文件数');
ok(runFacts.initial.facts.cards[3].value === '2 段', '高光卡段数');
ok(runFacts.initial.facts.images.some((src) => src.includes('/bili/media?path=video%2Fshots%2Fcovers')), '片库封面走 B站 媒体接口');
ok(runFacts.initial.facts.tabs.map((tab) => tab.label).join('|') === '片库|问答|高光|设置', '四页签顺序');
ok(runFacts.initial.facts.tabs[0].selected === 'true', '默认选中片库');
ok(runFacts.scan.calls.some((call) => call.body && call.body.action === 'library-scan') && runFacts.scan.calls.at(-1).path.startsWith('/video/library'), '扫描 POST + 回读');
ok(runFacts.scan.toasts.join('|') === '✓ 扫描完成', '扫描 toast');
ok(CATALOG.includes("label: '本地片库'"), '片库小标题由目录承载');
ok(runFacts.addWatch.badBv.calls.length === 0 && runFacts.addWatch.badBv.toasts[0] === '✗ BV 号不对；示例 BV1YheXzrEAw', 'BV 号本地校验（不请求）');
ok(runFacts.addWatch.calls[0].body.action === 'library-add-watch' && runFacts.addWatch.calls[0].body.bvid === 'BV1YheXzrEAw', '收进片库参数');
ok(runFacts.tag.calls[0].body.tags.join(',') === 'ai歌,流行', '标签按逗号拆分去重');
ok(runFacts.tag.calls[0].body.mode === 'set', '标签 mode=set');
ok(runFacts.collection.calls.length === 3 && runFacts.collection.calls[0].body.action === 'library-collection' && runFacts.collection.calls[1].body.action === 'library-collect', '合集两步：建合集 + 加入');
ok(runFacts.collection.toasts.join('|') === '✓ 已加入合集', '合集 toast');
ok(runFacts.remove.calls.length === 2 && runFacts.remove.calls[0].body.action === 'library-remove', '删除 POST + 回读');
ok(runFacts.remove.toasts.join('|') === '✓ 已移到回收站', '删除 toast');
ok(runFacts.search.debounce[0] === 300 && runFacts.filterTag.calls.some((call) => call.path.includes('q=A+%E7%89%87')), '搜索走接口 query（300ms 防抖后回读）');
ok(runFacts.search.debounce[0] === 300, '搜索 300ms 防抖');
ok(runFacts.filterTag.calls.concat(runFacts.filterCollection.calls).some((call) => call.path.includes('tag=AI%E6%AD%8C')), '标签筛选走接口 query');
ok(runFacts.filterCollection.calls.length >= 1 && runFacts.filterCollection.calls[0].path.startsWith('/video/library'), '合集筛选触发片库回读');
ok(runFacts.refreshLibrary.calls.every((call) => call.path.startsWith('/video/library')) && runFacts.refreshLibrary.calls.length >= 1, '刷新只重读片库');
ok(runFacts.qaTab.calls.length === 1 && runFacts.qaTab.calls[0].body.limit === 5, '问答页签请求 qa-recent limit=5');
const qaText = canon(JSON.stringify(runFacts.qaTab.facts));
for (const text of ['第3分钟为什么好笑', '两版有什么区别', '因为她在第3分钟突然改口', '[03:20]', '[00:01]', 'mock-model', '12ms', '缓存', '片源：BV 号或本地文件名', '发送问题', '问题：第 3 分钟为什么好笑？']) {
  ok(qaText.includes(text), `问答页签渲染：${text}`);
}
ok(runFacts.askEmpty.calls.length === 0 && runFacts.askEmpty.toasts.length === 0 && canon(JSON.stringify(runFacts.askEmpty.facts)).includes('先填片源和问题'), '试问缺片源只写错误块（不请求/不 toast）');
ok(runFacts.ask.calls[0].body.action === 'ask' && runFacts.ask.calls[0].body.frames === 2, '问答请求参数');
ok(runFacts.ask.calls.some((call) => call.body && call.body.action === 'qa-recent') && runFacts.ask.calls.some((call) => call.method === 'GET' && call.path === '/video'), '问答成功后补两次读取');
ok(runFacts.ask.toasts.join('|').startsWith('✓ 已回答；只看文字证据'), '问答成功 toast');
ok(CATALOG.includes("textClassName: 'qbw-video-qa-answer-text'") && CATALOG.includes("badgesFrom: '$videoView.answerBadges'"), '答案块回显槽（文本/徽标来自接线）');
ok(runFacts.askFail.toasts.length === 0 && canon(JSON.stringify(runFacts.askFail.facts)).includes('问答失败'), '问答失败只写错误块');
const clipsText = canon(JSON.stringify(runFacts.clipsTab.facts));
for (const text of ['82 分', '55 分', '台词：哈哈这里', '00:00–00:15', '播放', '删除到回收站', '没有封面', '片短，段数/时长已收', '生成高光']) {
  ok(clipsText.includes(text), `高光页签渲染：${text}`);
}
ok(runFacts.clipsTab.facts.links.length === 2 && runFacts.clipsTab.facts.links[0].href.includes('/video/media?path=clips%2F'), '高光播放走 /video/media');
ok(runFacts.clipEmptySource.calls.length === 0 && clipsTextFor(runFacts.clipEmptySource).includes('先选一部本地片'), '没选本地片时不请求、只写错误块');
ok(runFacts.clipGenerate.calls[0].body.action === 'clips' && runFacts.clipGenerate.calls[0].body.count === 3 && runFacts.clipGenerate.calls[0].body.minSec === 15 && runFacts.clipGenerate.calls[0].body.maxSec === 45, '生成高光参数');
ok(runFacts.clipGenerate.calls.some((call) => call.body && call.body.action === 'clips-list'), '生成后回读高光');
ok(runFacts.clipGenerate.toasts.join('|').startsWith('✓ 已生成 1 段'), '生成高光 toast');
ok(runFacts.clipRemove.calls.some((call) => call.body && call.body.action === 'clips-remove'), '删除高光 POST');
const settingsText = canon(JSON.stringify(runFacts.settingsTab.facts));
for (const text of ['Qwen3-ASR 0.6B', 'SenseVoice', 'Demucs', '就绪', '识别引擎', '无字幕时自动听', '允许云端识别', '识别语言', '多个本机任务共用显存的排队开关', '本机额外模型服务', '最近显存不足', '本地转写服务端口', '空闲自动停（分钟）', '测说话识别', '启动本地转写服务', '停止本地转写服务', '重新体检', '刷新状态', '保存', '重新读取', '都在「听音」页设置和查看', '去听音页', '今日测试 2 次 失败 0']) {
  ok(settingsText.includes(text), `设置页渲染：${text}`);
}
ok(!settingsText.includes('CLAP') && !settingsText.includes('fpcalc') && !settingsText.includes('librosa'), '视频页不再列音乐模型');
ok(!settingsText.includes('测音乐标签') && !settingsText.includes('测 CLAP') && !settingsText.includes('测识曲'), '视频页不再有音乐测试按钮');
ok(settingsText.includes('89.3 MB') && settingsText.includes('已迁移') && settingsText.includes('复制 500'), '服务卡缓存/迁移');
ok(settingsText.includes('未配置'), 'key 只显示已配置/未配置');
ok(!settingsText.includes('GENZAI_ASR_KEY') && !settingsText.includes('GENZAI_ACOUSTID_KEY'), '不显示密钥引用名');
ok(runFacts.save.calls[0].body.action === 'settings' && runFacts.save.calls[0].body.baseStamp, '保存带 baseStamp');
ok(runFacts.save.calls[0].body.settings.sidecar.idleMinutes === 20, '保存带草稿改动');
ok(runFacts.save.toasts.join('|').includes('已保存；下一次调用生效'), '保存 toast');
ok(runFacts.testAsr.calls[0].body.action === 'test-asr' && runFacts.testAsr.calls.some((call) => call.method === 'GET'), '测试后回读 /video');
ok(runFacts.testAsr.toasts.join('|') === '✓ 语音识别正常（110ms）', '测试 toast');
ok(runFacts.checkEnv.calls[0].body.action === 'check-env' && runFacts.checkEnv.toasts.join('|') === '✓ 视频环境核心就绪', '体检动作/toast');
ok(canon(JSON.stringify(runFacts.checkEnv.facts)).includes('环境体检结果'), '体检结果块（R15 缺口⑥）');
ok(runFacts.startSidecar.calls[0].body.action === 'start-sidecar' && runFacts.stopSidecar.calls[0].body.action === 'stop-sidecar', '边车启停动作');
ok(runFacts.refreshStatus.calls.length === 1 && runFacts.refreshStatus.calls[0].path === '/video', '刷新状态只重读 /video');
ok(runFacts.gpuDetail.text.includes('租约 开 排队 0') && runFacts.gpuDetail.text.includes('最近没有显存不足记录'), '显存条展开详情');
ok(runFacts.leaseRelease.calls[0].body.action === 'lease-release' && runFacts.leaseRelease.toasts.join('|') === '✓ 已释放显存租约', '释放租约');
ok(runFacts.statusError.facts.cards.length === 4 && runFacts.statusError.facts.cards[0].value === '已就绪', '读失败时保留上一次数据（同旧页）');
ok(VIDEO_ENTRY && VIDEO_ENTRY.page.tabs.length === 4, '目录四页签');
ok(CATALOG.includes("label: '最近问答'") && CATALOG.includes("title: '试问'"), '问答/试问小标题由目录承载');
ok(CATALOG.includes("label: '高光片段'") && CATALOG.includes("label: '看懂视频要用的本地模型'"), '高光/模型小标题由目录承载');
ok(CATALOG.includes("title: '能力与开关'") && CATALOG.includes("title: '服务与接入'"), '设置/服务小标题由目录承载');
ok(VIDEO_ENTRY && VIDEO_ENTRY.page.actions.length === 17, '目录 17 个动作');

function clipsTextFor(item) { return canon(JSON.stringify(item.facts)); }

if (process.exitCode) {
  console.error(`\n❌ test-p54-video-ui 失败（${checks} 项检查）`);
  process.exit(1);
}
console.log(`\n✅ test-p54-video-ui 通过（${checks} 项检查；含 C8 视频页快照对照）`);
process.exit(0);
