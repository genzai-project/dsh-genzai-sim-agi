// 提示词段 API v3：GET 段/旧模块/预设、保存/恢复、自定义、排序、初始化、复制、预览。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPromptModulesHandler } from '../lib/routes/prompt-modules.js';
import { promptModuleBody, promptModuleExtra, readPromptModules } from '../../../src/prompt-modules.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-prompt-route-'));
const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-prompt-route2-'));
try {
  const responses = [];
  let body = {};
  const handler = createPromptModulesHandler({
    json: (res, status, data) => responses.push({ status, data }),
    readBody: async () => body,
    readCurrentCharacter: () => ({ id: 'c1', name: '测试', dir: tmp }),
    characterPaths: (id) => ({ dir: id === 'c2' ? tmp2 : tmp }),
  });
  const url = (platform) => ({ searchParams: new URLSearchParams({ platform }) });
  const last = () => responses[responses.length - 1];

  // ── GET ────────────────────────────────────────────────────────────────
  await handler({ method: 'GET' }, {}, url('qq'));
  ok(last().status === 200 && last().data.segments?.length > 20, 'GET 段列表');
  ok(last().data.modules?.length >= 8, 'GET 保留旧 modules 列表');
  ok(last().data.layout?.length > 10, 'GET 带布局');
  ok(last().data.version, 'GET 带版本');
  ok(last().data.presetReference?.includes('【身份】') && last().data.presetFile.includes('qq-chat-v2'), 'GET 带预设原文（身份层）');
  const qqPresetSections = last().data.presetSections ?? [];
  const qqFactory = last().data.presetReference;
  ok(qqPresetSections.length >= 1, 'GET 带预设小节');
  ok(last().data.presetEffective === qqFactory && last().data.presetOverrideBlock === '', '无覆盖时生效预设=工厂原文');
  ok(last().data.presetPresets?.length === 1 && last().data.presetId === 'qq-chat-v2', 'GET 带预设列表/id');
  // P24/P31 起硬边界走运行时共享块（dsh/agent-presets/_shared/hard-boundary.md），预设层只剩身份。
  ok(qqPresetSections.every((section) => !section.safety), '预设层不再承载安全段（硬边界走运行时共享块）');
  ok(last().data.languageModes?.modes?.length === 3, 'GET 带三个语言模式');
  ok(last().data.languageModeMax === 4000, 'GET 带语言模式字数上限');
  const boundary = last().data.segments.find((item) => item.id === 'qq-boundary');
  ok(boundary?.kind === 'module' && boundary.locked === false && boundary.readable === undefined, '边界段是普通可改段');
  ok(boundary.body.includes('边界') && boundary.chars > 20, '边界段默认带全文');
  ok(last().data.readables === undefined, '不再返回按需读取清单');
  ok(last().data.pointerMode === undefined, 'GET 不再暴露完整/指针模式开关');

  await handler({ method: 'GET' }, {}, url('work'));
  ok(last().data.presets?.length === 3, '工作返回三个预设');
  ok(last().data.presetPresets?.length === 3, '工作预设列表三个');
  ok(last().data.presetSections?.length >= 1, '工作默认预设带小节');

  // ── 保存 / 恢复 ────────────────────────────────────────────────────────
  body = { platform: 'qq', id: 'qq-expression', body: '【反AI味】API 覆盖' };
  await handler({ method: 'POST' }, {}, url('qq'));
  ok(last().status === 200 && last().data.saved === true, 'POST 保存模块');
  ok(readPromptModules(tmp).segments['qq-expression']?.body === '【反AI味】API 覆盖', '保存落盘');
  body = { platform: 'qq', id: 'qq-expression', title: '反 AI 味（我的）' };
  await handler({ method: 'POST' }, {}, url('qq'));
  ok(last().data.segments.find((item) => item.id === 'qq-expression')?.title === '反 AI 味（我的）', '模块名可保存');

  const boundaryFull = boundary.body;
  body = { platform: 'qq', id: 'qq-boundary', body: `${boundaryFull}\n不替群友做决定。` };
  await handler({ method: 'POST' }, {}, url('qq'));
  ok(last().status === 200, '边界段直接保存（和普通可改段一致）');
  ok(promptModuleExtra(tmp, 'qq', 'qq-boundary') === '', 'inline 段不走 append');
  ok(last().data.segments.find((item) => item.id === 'qq-boundary').body.includes('不替群友做决定'), '边界全文落盘');
  body = { platform: 'qq', id: 'qq-boundary', body: '   ' };
  await handler({ method: 'POST' }, {}, url('qq'));
  ok(last().status === 200, '清空正文按恢复出厂处理');
  ok(last().data.segments.find((item) => item.id === 'qq-boundary').body === boundaryFull, '清空后回出厂全文');
  body = { platform: 'qq', id: 'qq-boundary', action: 'reset' };
  await handler({ method: 'POST' }, {}, url('qq'));

  body = { platform: 'qq', id: 'qq-time', body: '【时间】{{text}}' };
  await handler({ method: 'POST' }, {}, url('qq'));
  ok(last().status === 200 && readPromptModules(tmp).segments['qq-time']?.body.includes('{{text}}'), '动态段模板可保存');
  body = { platform: 'qq', id: 'qq-time', action: 'reset-factory' };
  await handler({ method: 'POST' }, {}, url('qq'));

  body = { platform: 'qq', id: 'qq-expression', action: 'reset' };
  await handler({ method: 'POST' }, {}, url('qq'));
  ok(last().status === 200, 'reset 200');
  ok(readPromptModules(tmp).segments['qq-expression'] === undefined, 'reset 回 fallback');

  // ── 排序 / 自定义 ──────────────────────────────────────────────────────
  body = { platform: 'qq', id: 'qq-wake-tail', enabled: false };
  await handler({ method: 'POST' }, {}, url('qq'));
  ok(!readPromptModules(tmp).layout.qq.includes('qq-wake-tail'), '关闭后移出布局');

  body = { platform: 'qq', action: 'add-custom', title: '群规补充', body: '本群不聊政治。', guide: '先看群规', inject: 'pointer', scope: 'global' };
  await handler({ method: 'POST' }, {}, url('qq'));
  ok(last().status === 200 && last().data.id, '新建自定义段');
  const customId = last().data.id;
  ok(readPromptModules(tmp).layout.main.includes(customId), '全局自定义段进主循环布局');

  body = { platform: 'qq', action: 'reorder', ids: (() => {
    const layout = [...readPromptModules(tmp).layout.qq];
    [layout[0], layout[1]] = [layout[1], layout[0]];
    return layout;
  })() };
  await handler({ method: 'POST' }, {}, url('qq'));
  ok(last().status === 200 && readPromptModules(tmp).layout.qq[0] !== 'qq-time', '排序保存');

  body = { platform: 'qq', action: 'remove-custom', id: customId };
  await handler({ method: 'POST' }, {}, url('qq'));
  ok(last().status === 200 && !readPromptModules(tmp).segments[customId], '删除自定义段');

  // ── 预览（含脱敏） ─────────────────────────────────────────────────────
  body = { platform: 'qq', action: 'preview', variant: 'wake' };
  await handler({ method: 'POST' }, {}, url('qq'));
  ok(last().status === 200 && last().data.preview?.parts?.length > 10, '预览返回段表');
  ok(last().data.preview.text.includes('预览已隐藏'), '预览令牌打码');
  ok(!last().data.preview.text.includes('{{'), '预览模板已替换');
  ok(last().data.preview.parts.some((part) => part.id === 'qq-boundary'), '边界段进预览正文');
  ok(last().data.readables === undefined, '预览不再返回按需读取清单');
  ok(last().data.pointerMode === undefined, '预览不再暴露完整/指针模式开关');
  ok(last().data.preset?.effective === qqFactory, '预览带预设工厂/生效文本');
  ok(last().data.stage === 'wake', '预览返回阶段');
  {
    const qqLayout = readPromptModules(tmp).layout.qq;
    const qqIndex = qqLayout.indexOf('qq-time');
    const qqEntry = last().data.entries?.find((entry) => entry.id === 'qq-time');
    ok(qqEntry && qqEntry.step === qqIndex + 1, 'entries 与清单位置对齐');
  }
  ok(!last().data.preview.text.includes('【QQ 框架】'), '地址段不内联进预览');
  ok(last().data.skipped === undefined || Array.isArray(last().data.skipped), 'skipped 字段存在时是数组');

  body = { platform: 'bili', action: 'preview', stage: 'command' };
  await handler({ method: 'POST' }, {}, url('bili'));
  ok(last().status === 200 && last().data.stage === 'command', 'B站 命令阶段预览');
  ok(last().data.entries?.some((entry) => entry.id === 'bili-command-prompt'), '命令阶段 entries 含命令段');
  ok(!last().data.entries?.some((entry) => entry.id === 'bili-workflow'), '命令阶段不含看视频流程');

  // ── 预设层：保存 / diff / 恢复 / 排序（P24 起预设只剩身份；硬边界走共享块）────────
  const plainSection = qqPresetSections[0];
  ok(Boolean(plainSection), '找到可编辑的预设小节（身份）');
  body = { platform: 'qq', action: 'preset-save', preset: 'qq-chat-v2', id: plainSection.id, body: `${plainSection.referenceBody}\n（路由测试补充）` };
  await handler({ method: 'POST' }, {}, url('qq'));
  ok(last().status === 200 && last().data.presetEffective.includes('（路由测试补充）'), 'preset-save 写入并返回生效文本');
  ok(typeof last().data.presetOverrideBlock === 'string' && last().data.presetOverrideBlock.length > 0, 'preset-save 返回覆盖块');

  body = { platform: 'qq', action: 'preset-diff', preset: 'qq-chat-v2' };
  await handler({ method: 'POST' }, {}, url('qq'));
  ok(last().status === 200 && last().data.sections.some((section) => section.changed && section.diff?.added > 0), 'preset-diff 返回改动');

  body = { platform: 'qq', action: 'preset-reorder', preset: 'qq-chat-v2', ids: qqPresetSections.map((section) => section.id) };
  await handler({ method: 'POST' }, {}, url('qq'));
  ok(last().status === 200 && last().data.order?.[0] === qqPresetSections[0].id, 'preset-reorder 保存');

  body = { platform: 'qq', action: 'preset-reset', preset: 'qq-chat-v2', id: plainSection.id };
  await handler({ method: 'POST' }, {}, url('qq'));
  ok(last().status === 200 && !last().data.presetEffective.includes('（路由测试补充）'), 'preset-reset 单节恢复');

  body = { platform: 'qq', action: 'preset-reset-all', preset: 'qq-chat-v2' };
  await handler({ method: 'POST' }, {}, url('qq'));
  ok(last().status === 200 && last().data.presetEffective === qqFactory, 'preset-reset-all 恢复整份');

  // ── 语言模式：初始化 / 保存 / 默认 / 恢复 ──────────────────────────────
  body = { platform: 'qq', action: 'language-init' };
  await handler({ method: 'POST' }, {}, url('qq'));
  ok(last().status === 200 && last().data.created?.length === 6, 'language-init 初始化 6 条技巧');
  ok(last().data.languageModes?.modes?.[1]?.variants?.owner?.body?.includes('仿真'), 'language-init 后列表带正文');

  body = { platform: 'qq', action: 'language-save', mode: 'sim', audience: 'owner', body: '路由测试正文：短句。' };
  await handler({ method: 'POST' }, {}, url('qq'));
  ok(last().status === 200 && last().data.languageModes?.modes?.[1]?.variants?.owner?.body === '路由测试正文：短句。', 'language-save 保存正文');
  ok(last().data.languageModes.modes[1].variants.owner.chars > 0, 'language-save 回传字数');

  body = { platform: 'qq', action: 'language-default', mode: 'min' };
  await handler({ method: 'POST' }, {}, url('qq'));
  ok(last().status === 200 && last().data.languageModes?.defaults?.qq === 'min', 'language-default 保存默认');

  body = { platform: 'qq', action: 'language-reset', mode: 'sim', audience: 'owner' };
  await handler({ method: 'POST' }, {}, url('qq'));
  ok(last().status === 200 && last().data.languageModes?.modes?.[1]?.variants?.owner?.body?.includes('像真人'), 'language-reset 恢复默认正文');

  body = { platform: 'qq', action: 'language-save', mode: 'sim', audience: 'owner', body: '   ' };
  await handler({ method: 'POST' }, {}, url('qq'));
  ok(last().status === 409 && last().data.code === 'LANGUAGE_EMPTY', '语言模式空正文 409');

  // ── 一键初始化 / 复制 ─────────────────────────────────────────────────
  body = { platform: 'qq', action: 'init-all' };
  await handler({ method: 'POST' }, {}, url('qq'));
  ok(last().status === 200 && readPromptModules(tmp).layout.qq.length > 10, '一键初始化回默认布局');

  body = { platform: 'qq', action: 'copy-to', targetId: 'c2' };
  await handler({ method: 'POST' }, {}, url('qq'));
  ok(last().status === 200, '复制到其他角色');
  ok(last().data.language?.bodies === 6, '复制时带 6 条语言模式正文');

  body = { platform: 'qq', action: 'copy-to', targetId: 'c1' };
  await handler({ method: 'POST' }, {}, url('qq'));
  ok(last().status === 400 && last().data.code === 'PROMPT_COPY_TARGET', '不能复制给自己');

  body = { platform: 'qq', action: 'nope' };
  await handler({ method: 'POST' }, {}, url('qq'));
  ok(last().status === 400 && last().data.code === 'PROMPT_ACTION', '未知动作 400');

  body = { platform: 'nope', id: 'anti-ai', body: 'x' };
  await handler({ method: 'POST' }, {}, url('nope'));
  ok(last().status === 400, '未知平台 400');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(tmp2, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-prompt-modules-route 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-prompt-modules-route 通过');
