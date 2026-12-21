// P30：深色语义层 + 关于页外观卡 + A 类参数补全的源码契约。
// 渲染细节见 test-ui-render / test-ui-contrast；这里只钉源码里必须存在的接口与位置。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const app = read('plugins/dsh-genzai-sim-agi/src-ui/17-app.js');
const about = read('plugins/dsh-genzai-sim-agi/src-ui/16c-about.js');
const aboutCode = about.replace(/\/\*[\s\S]*?\*\//g, '');
const css = read('plugins/dsh-genzai-sim-agi/src-ui/console.css');
const schema = read('plugins/dsh-genzai-sim-agi/src-ui/05-schema.js');
const params = read('plugins/dsh-genzai-sim-agi/src-ui/16e-params.js');

// R2：深色语义层必须在 body 作用域，不能只靠 :root。
assert.ok(css.includes('body[data-ds-dark-theme]{'), '缺少 body[data-ds-dark-theme] 深色语义层');
for (const token of ['--qbw-surface', '--qbw-surface-2', '--qbw-text', '--qbw-muted', '--qbw-brand', '--qbw-on-brand']) {
  assert.ok(css.includes(`${token}:`), `缺少主题变量 ${token}`);
}
assert.ok(css.includes('.qbw-appearance'), '缺少外观卡样式');
assert.ok(css.includes('.qbw-theme-choice'), '缺少外观选项样式');

// R3：外观卡接 DSH 主题服务，读写同一个 ui-theme；不存第二份偏好。
assert.ok(app.includes('const inject = ["slots", "theme"];'), '插件 inject 没有声明 theme 服务');
assert.ok(app.includes('setConsoleThemeBridge('), 'apply(ctx) 没有接主题桥');
assert.ok(app.includes('ctx.theme.getTheme()'), '主题桥没有读 DSH 主题');
assert.ok(app.includes('ctx.theme.setTheme(id)'), '主题桥没有写 DSH 主题');
assert.ok(app.includes('theme: CONSOLE_THEME_ACCESS'), 'AboutTab 没有拿到主题桥');
assert.ok(about.includes('function ThemeAppearanceCard'), '缺少外观卡组件');
assert.ok(about.includes('function useThemeSnapshot'), '缺少主题订阅 hook');
assert.ok(!about.includes('useSyncExternalStore'), '测试用极小 React 不支持 useSyncExternalStore');
for (const text of ['外观', '浅色', '深色', '跟随系统', '界面配色']) {
  assert.ok(about.includes(text), `外观卡缺少文案：${text}`);
}
assert.ok(about.includes('aria-pressed'), '外观选项缺少 aria-pressed');
assert.ok(about.includes('当前 DSH 未提供主题服务'), '主题服务缺失时没有只读兜底');

// 位置（P77-S11）：About 两栏之后进入下方统一折叠区，外观卡在更新记录之前。
const grid = about.indexOf('className: "qbw-about-grid"');
const folds = about.indexOf('className: "qbw-about-folds"');
const card = about.indexOf('ThemeAppearanceCard, { theme, toast }');
const record = about.indexOf('id: "about-changelog"');
assert.ok(grid >= 0 && folds > grid && card > folds && record > card, '外观卡收入下方统一折叠区，位于两栏之后、更新记录之前');

// R4：bilibili 同类账号保护 20 项 + QQ 表情匹配 2 项必须进目录。
for (const path of [
  'fishGuard.sampleSize', 'fishGuard.maxFishTopLevel', 'fishGuard.maxFishMids', 'fishGuard.includeHotSample',
  'fishGuard.extraFishMids', 'fishGuard.exemptMids', 'fishGuard.failCooldownMinutes',
  'fishGuard.gatherEnabled', 'fishGuard.gatherMaxReplies', 'fishGuard.gatherMaxFishReplies',
  'fishGuard.gatherMaxAgeHours', 'fishGuard.gatherCooldownHours',
  'fishGuard.likeEnabled', 'fishGuard.maxLikesPerDay', 'fishGuard.maxLikesPerRun', 'fishGuard.likeFishReplies',
  'fishGuard.likeGapMinMs', 'fishGuard.likeGapMaxMs', 'fishGuard.likeAfterCommentMs', 'fishGuard.failedLikeCooldownHours',
  'socialV2.sticker.match.topK', 'socialV2.sticker.match.minScore',
]) {
  assert.ok(schema.includes(`F("${path}"`), `A 类字段没有进 schema：${path}`);
}
for (const group of ['同类保护（B站）· 判定与采样', '同类保护（B站）· 聚拢回复', '同类保护（B站）· 给鱼点赞']) {
  assert.ok(schema.includes(group), `A 类分组缺失：${group}`);
}
assert.ok(params.includes('点赞|聚拢|语音|TTS'), '参数中心风险正则没有覆盖点赞/聚拢/语音');

// R5：QQ 语音 TTS 8 项 + directBypassDay；updates 三项只在 About。
for (const path of [
  'socialV2.voice.tts.enabled', 'socialV2.voice.tts.route', 'socialV2.voice.tts.baseUrl',
  'socialV2.voice.tts.endpoints.local', 'socialV2.voice.tts.endpoints.cloud',
  'socialV2.voice.tts.timeoutMs', 'socialV2.voice.tts.maxChars', 'socialV2.voice.tts.character',
  'socialV2.tokenGuard.directBypassDay',
]) {
  assert.ok(schema.includes(`F("${path}"`), `R5 字段没有进 schema：${path}`);
}
assert.ok(schema.includes('语音合成（TTS）'), '缺少语音合成（TTS）分组');
assert.ok(schema.includes('const UPDATES_FIELDS'), '缺少 UPDATES_FIELDS');
assert.ok(!aboutCode.includes('UPDATES_FIELDS') && !aboutCode.includes('自动检查更新'), 'P77-S11：旧自动检查更新组件模型已从 About 移除（新引擎不再承载）');
assert.ok(!params.includes('UPDATES_FIELDS'), 'updates.* 不应进参数中心');

// 参数中心仍可正常搜索/兜底。
for (const text of ['function ParameterCenter', '只看和默认不同', '原始参数树']) {
  assert.ok(params.includes(text), `参数中心缺少：${text}`);
}

console.log('✓ test-p30-ui');
