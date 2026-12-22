/**
 * @file scripts/prompt-types-report.mjs
 * @role P6-R1：从注册表 + TYPE_SPECS 生成「提示词类型表」Markdown
 * @usage node scripts/prompt-types-report.mjs            # 打到 stdout
 *        node scripts/prompt-types-report.mjs --write    # 写 docs/PROMPT-TYPES.md
 * @note 只读注册表；不启动桥接、不写角色数据。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_MODULE_BODIES, DEFAULT_LAYOUTS, PROMPT_SEGMENTS, REGISTRY_VERSION } from '../src/prompt-modules.js';
import {
  PROMPT_TYPE, TYPE_DESCRIPTIONS, TYPE_LABELS, TYPE_SPECS,
} from '../src/prompt-types.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'docs', 'PROMPT-TYPES.md');

const SCOPES = Object.freeze([
  ['global', '全局（七板块共用）'],
  ['main', '主循环'],
  ['qq', 'QQ'],
  ['wechat', '微信'],
  ['bili', 'B站'],
  ['work', '工作'],
  ['paint', '画画'],
]);

const scopeCount = (scope) => PROMPT_SEGMENTS.filter((item) => item.scope === scope).length;

function bodyOf(item) {
  return item.defaultKey ? String(DEFAULT_MODULE_BODIES[item.defaultKey] ?? '') : String(item.factoryBody ?? '');
}

function stageText(item) {
  const variants = Array.isArray(item.variants) && item.variants.length ? item.variants.join(' / ') : '';
  const events = Array.isArray(item.events) && item.events.length ? item.events.join(' / ') : '';
  return [variants ? `阶段：${variants}` : '', events ? `事件：${events}` : ''].filter(Boolean).join('；');
}

function pointerText(spec) {
  if (!spec) return '';
  if (spec.type === PROMPT_TYPE.FULL) return '整段';
  if (spec.type === PROMPT_TYPE.TEMPLATE) {
    return `模板${spec.primaryVar ? `·{{${spec.primaryVar}}}` : ''}`;
  }
  if (spec.type === PROMPT_TYPE.VALUE) return `短值·{{${spec.primaryVar}}}`;
  if (!spec.pointer) return '';
  if (spec.pointer.mode === 'book') return '指针·book';
  if (spec.pointer.mode === 'line') return '指针·line';
  if (spec.pointer.mode === 'tool') {
    return `工具·${spec.pointer.tool}${spec.pointer.args ? `（${spec.pointer.args}）` : ''}`;
  }
  if (spec.pointer.mode === 'readback') return '工具·运行时回读';
  return `工具·${spec.pointer.mode}`;
}

function readText(spec) {
  if (!spec) return '';
  if (spec.type === PROMPT_TYPE.TOOL && spec.pointer?.mode === 'tool') return spec.pointer.tool;
  return 'home_prompt(read)';
}

function noteText(spec, item) {
  const notes = [];
  if (spec?.legacy) notes.push(spec.legacy);
  if (spec?.pointerHandled) notes.push(`指针模式由 ${spec.pointerHandled} 代讲`);
  if (spec?.primaryVar) notes.push(`主变量 {{${spec.primaryVar}}}`);
  if (spec?.pointer?.summaryVars?.length) notes.push(`摘要变量 ${spec.pointer.summaryVars.map((v) => `{{${v}}}`).join(' ')}`);
  if (item?.kind === 'module' && item?.inject === 'replace') notes.push('旧 replace 语义（P5 起按普通正文）');
  return notes.join('；');
}

function tableFor(scope) {
  const items = PROMPT_SEGMENTS.filter((item) => item.scope === scope);
  const activeCount = items.length;
  const rows = items.map((item, index) => {
    const spec = TYPE_SPECS[item.id];
    const type = spec ? TYPE_LABELS[spec.type] ?? `未知(${spec.type})` : '未登记';
    const stage = stageText(item);
    return [
      String(index + 1).padStart(2, '0'),
      `\`${item.id}\``,
      item.title,
      type,
      pointerText(spec) || (spec?.type === PROMPT_TYPE.FULL ? '整段' : ''),
      readText(spec),
      String(bodyOf(item).length),
      stage,
      noteText(spec, item),
    ].map((value) => String(value ?? '').replace(/\|/g, '\\|')).join(' | ');
  });
  return [
    `### ${SCOPES.find(([id]) => id === scope)?.[1] ?? scope}（${items.length} 段）`,
    '',
    '| # | id | 标题 | 类型 | 注入/指针 | 读正文 | 当前字数 | 阶段/事件 | 备注 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...rows.map((row) => `| ${row} |`),
    '',
  ].join('\n');
}

function main() {
  const missing = PROMPT_SEGMENTS.filter((item) => !TYPE_SPECS[item.id]);
  const extra = Object.keys(TYPE_SPECS).filter((id) => !PROMPT_SEGMENTS.some((item) => item.id === id));
  if (missing.length || extra.length) {
    console.error(`[prompt-types] 类型表与注册表不一致：缺 ${missing.map((x) => x.id).join(', ') || '无'}；多 ${extra.join(', ') || '无'}`);
    process.exitCode = 1;
    return;
  }

  const counts = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const item of PROMPT_SEGMENTS) counts[TYPE_SPECS[item.id].type] += 1;
  const textOnly = PROMPT_SEGMENTS.filter((item) => String(item.factoryBody).trim() === '{{text}}');
  const nowType45 = textOnly.filter((item) => [4, 5].includes(TYPE_SPECS[item.id].type));
  const nowType3 = textOnly.filter((item) => TYPE_SPECS[item.id].type === 3);

  const lines = [
    `# 提示词类型表（${PROMPT_SEGMENTS.length} 段，registry ${REGISTRY_VERSION}）`,
    '',
    '> 生成：由 `scripts/prompt-types-report.mjs` 从 `src/prompt-modules.js` + `src/prompt-types.js` 生成。',
  `> 状态：registry ${REGISTRY_VERSION}，${PROMPT_SEGMENTS.length} 段（全局 ${scopeCount('global')} / 主循环 ${DEFAULT_LAYOUTS.main.length} / QQ ${DEFAULT_LAYOUTS.qq.length} / 微信 ${DEFAULT_LAYOUTS.wechat.length} / B站 ${DEFAULT_LAYOUTS.bili.length} / 工作 ${DEFAULT_LAYOUTS.work.length} / 画画 ${DEFAULT_LAYOUTS.paint?.length ?? 0} / 游戏 ${DEFAULT_LAYOUTS.game?.length ?? 0}）；地图/框架/工具为地址段，正文按需读；七板块 \`{{text}}\` 为 0。`,
    '> 类型写死在代码里；界面只展示/筛选。主人只控制“模块出不出现”（现有启用键）。',
    `> 版本 ${JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version}（收口版本；仅本地 tag，不 push、不发布）。`,
    '',
    '## 1. 类型定义',
    '',
    '| 类型 | 名字 | 注入方式 | 读正文 |',
    '| --- | --- | --- | --- |',
    `| 1 | ${TYPE_LABELS[1]} | 正文整段进 | home_prompt(read) |`,
    `| 2 | ${TYPE_LABELS[2]} | line：只给一行地址；book：地址簿整段进 | home_prompt(read) |`,
    `| 3 | ${TYPE_LABELS[3]} | 静态骨架 + 变量，整段进 | home_prompt(read) |`,
    `| 4 | ${TYPE_LABELS[4]} | 固定格式短值，整段进 | home_prompt(read) |`,
    `| 5 | ${TYPE_LABELS[5]} | 指针行点名工具，或本轮运行时回读；正文不内联 | 指定工具 / home_prompt(read) |`,
    '',
    ...Object.entries(TYPE_DESCRIPTIONS).map(([type, text]) => `- **类型 ${type}（${TYPE_LABELS[type]}）**：${text}`),
    '',
    '条件块（`variants` / `events` / provider 返回 null）是修饰，不是类型：条件不满足就不注入。',
    '',
    '## 2. 统计',
    '',
    `- 段总数：**${PROMPT_SEGMENTS.length}**`,
    ...Object.entries(counts).map(([type, count]) => `- 类型 ${type}（${TYPE_LABELS[type]}）：**${count}** 段`),
    `- 当前出厂正文等于 \`{{text}}\`：**${textOnly.length}** 段`,
    ...(textOnly.length
      ? [
        `  - 其中转类型 4/5：**${nowType45.length}** 段`,
        `  - 其中转类型 3：**${nowType3.length}** 段（这些不是“长动态整段内联”，改成带变量的模板）`,
      ]
  : ['  - 七板块已清零：不再有 8 个字的 `{{text}}` 动态段。']),
    '',
    '## 3. 各板块清单',
    '',
    ...SCOPES.map(([scope]) => tableFor(scope)),
    '## 4. 指针工具对照',
    '',
    '| 板块 | 类型 5 工具 | 用途 |',
    '| --- | --- | --- |',
    '| 全局 | — | `project-map` 是唯一的全局全文段；按板块阶段注入 |',
    '| 主循环 | — | 状态块为模板；框架/工具见 `main-framework` / `main-tools` 全文段 |',
    '| QQ | `home_prompt(read)`（回读） | 身份对齐/B站 记忆等本轮快照；工具/框架在 `qq-tools`/`qq-framework` 全文 |',
    '| 微信 | — | 框架/工具/边界在 `wechat-framework`/`wechat-tools`/`wechat-boundary` 全文；`wechat-initial-prompt` 是模板；无类型 5 工具；与 QQ 面共用九节脊梁与全局段 |',
    '| B站 | `home_command` / `home_language_mode` / `home_prompt(read)`（回读） | 命令表/命令/语言模式；主编排/对齐/B站记忆/QQ近况本轮快照；角色卡/记忆/技巧走 `home_*` 与 `home://` 地址 |',
    '| 工作 | — | 计划/任务/目录改成类型 3 模板；码/令牌是类型 4 短值；无类型 5 |',
    '| 画画 | — | 任务/参数/收件箱是类型 3 模板；令牌是类型 4 短值；无类型 5 |',
    '',
    '## 5. 备注与待确认',
    '',
    '- P18-R2 删了 58 个退役定义 + 9 个从未启用段（7 条全局 + `token-usage` + `qq-send-limit`）；类型表同步删 67 条。',
    '- P18-R3 加 `project-map`（类型 1，global）；各板块框架改写，边界/清单前置。',
    '- P18-R4 加共用硬边界（不在段注册表里，由 preset-runtime 注入）；6 个 preset 只留身份。',
    '- P18-R5 加 `qq-takeover`/`bili-takeover`（类型 3，条件注入）。',
    '- P19-R1 把 `project-map`/四份框架/四份工具改成 `inject=address`（类型仍是 1），新增 `work-tools`；运行时只注入清单里的 `home://prompt/<id>` 地址，正文按需读；预览展开全文并标 address。',
    '- 旧 store 里的 15 条死覆盖由 registry 19→20 迁移按白名单清洗；20→21 只替换未改过的旧框架正文。',
    '- 类型 5 的 `readback` 只存在桥接进程内存（TTL 15 分钟、有上限、不落盘、不写日志）；桥接不在时 `home_prompt(read)` 会回 `PROMPT_RUNTIME_MISSING`，提示词本身照常工作。',
    '- 主人旧正文原样保留；类型 5 的旧正文不再内联，但不会从 `prompt-modules.json` 删除。',
    `- P73-S2 加第六面微信：追加 18 段专属、默认布局 26 段、registry 39→40（总 ${PROMPT_SEGMENTS.length} 段）；既有 100 段顺序不变；类型分布 ${Object.entries(counts).map(([type, count]) => `${type}:${count}`).join(' / ')}。`,
    `- 当前按 scope 段数：全局 ${scopeCount('global')}；主循环 ${scopeCount('main')}；QQ ${scopeCount('qq')}；微信 ${scopeCount('wechat')}；B站 ${scopeCount('bili')}；工作 ${scopeCount('work')}；画画 ${scopeCount('paint')}；五类类型不能在页面改。`,
    '',
  ];
  const markdown = `${lines.join('\n')}\n`;
  if (process.argv.includes('--write')) {
    fs.writeFileSync(OUT, markdown, 'utf8');
    console.log(`[prompt-types] wrote ${path.relative(ROOT, OUT)} (${markdown.length} chars)`);
  } else {
    process.stdout.write(markdown);
  }
}

main();
