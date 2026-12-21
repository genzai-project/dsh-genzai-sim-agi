// P2-R3：提示词合成器——顺序、变体、指针、模板、预算裁剪、预览脱敏。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { composePrompt, renderTemplate, buildPointerLine, PREVIEW_SCENE_VARS } from '../src/prompt-compose.js';
import { addCustomSegment, saveSegment, resetSegmentFactory, reorderSegments, listPromptSegments } from '../src/prompt-modules.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-compose-'));

try {
  // ── 1. 预览：段齐、顺序来自 layout、敏感值打码 ─────────────────────────
  {
    const preview = composePrompt({ characterDir: tmp, scope: 'qq', variant: 'wake', preview: true });
    ok(preview.ok === true && preview.parts.length > 15, `预览段数（${preview.parts.length}）`);
    ok(preview.missing.length === 0, '预览不报缺失');
    ok(preview.text.includes('预览已隐藏'), '令牌/验证码打码');
    ok(!preview.text.includes('{{'), '模板变量已替换');
    const ids = preview.parts.map((part) => part.id);
    ok(ids[0] === 'self-who' && ids[1] === 'self-unity' && ids[2] === 'qq-head', '前三段是身份/一体性/这一面');
    for (const id of ['qq-head', 'qq-framework', 'qq-tools', 'qq-wake-steps', 'qq-wake-tail']) {
      ok(ids.includes(id), `预览包含 ${id}`);
    }
    ok(!ids.includes('safety') && !ids.includes('identity'), '全局 7 段不再进 QQ');
    ok(!ids.includes('bili-command-prompt'), '不混入 B站 命令段');
    // P55-R8：QQ 事件收 4 类（首次/被叫/定时/补历史），旧 7 段不再出现。
    for (const id of ['qq-reason-bootstrap', 'qq-reason-called', 'qq-reason-timer', 'qq-reason-catchup']) {
      ok(ids.includes(id), `事件段 ${id} 在注册表/预览里`);
    }
    for (const id of ['qq-reason-timeout', 'qq-reason-reply-check', 'qq-reason-proactive', 'qq-reason-history', 'qq-reason-backlog', 'qq-reason-poke']) {
      ok(!ids.includes(id), `旧事件段 ${id} 已删除`);
    }
  }

  // ── 1.5 预览场景：QQ 群聊/私聊只换样例，不碰运行时 ──────────────────
  {
    const privatePreview = composePrompt({
      characterDir: tmp, scope: 'qq', variant: 'wake', preview: true, includeText: true,
      ids: ['qq-head', 'qq-status'], ctx: PREVIEW_SCENE_VARS.private,
    });
    ok(privatePreview.text.includes('QQ 私聊') && privatePreview.text.includes('对端：主人'), '私聊预览带对端');
    ok(!privatePreview.text.includes('群聊「测试群」'), '私聊预览不带群聊标题');
    const groupPreview = composePrompt({
      characterDir: tmp, scope: 'qq', variant: 'wake', preview: true, includeText: true,
      ids: ['qq-head', 'qq-status'], ctx: PREVIEW_SCENE_VARS.group,
    });
    ok(groupPreview.text.includes('群聊「测试群」') && groupPreview.text.includes('参与：'), '群聊预览带群专属行');
  }

  // ── 2. provider：字符串 / 变量对象 / 缺省 ──────────────────────────────
  {
    const composed = composePrompt({
      characterDir: tmp,
      scope: 'qq',
      variant: 'wake',
        ctx: { maxOutbound: 8, unread: 3 },
      providers: {
        'qq-time': '【现在】2026-11-16 18:00:00 +08:00（周一，Asia/Shanghai）',
        'qq-token': 'REAL_TOKEN_SHOULD_NOT_APPEAR',
      },
    });
    ok(composed.text.includes('【现在】2026-11-16'), 'provider 字符串生效');
    ok(composed.missing.includes('qq-head'), '没有 provider 的动态段记 missing');
    ok(!composed.parts.some((part) => part.id === 'qq-head'), 'missing 段不进入正文');
    ok(composed.text.includes('最多 8 条'), 'P74-R21：模块模板仍用 ctx 变量渲染（maxOutbound）');
    ok(composed.text.includes('REAL_TOKEN_SHOULD_NOT_APPEAR'), '非预览按 provider 原样输出（真实令牌要进模型）');
  }

  // ── 2.5 动态段模板：{{text}} 代表运行时内容 ───────────────────────────
  {
    saveSegment(tmp, { platform: 'qq', id: 'qq-time', body: '【时间】{{text}}' });
    const templated = composePrompt({
      characterDir: tmp, scope: 'qq', variant: 'wake',
      providers: { 'qq-time': '2026-11-16 19:00:00 +08:00' },
    });
    ok(templated.text.includes('【时间】2026-11-16 19:00:00 +08:00'), '动态段 {{text}} 模板生效');
    resetSegmentFactory(tmp, { platform: 'qq', id: 'qq-time' });
    const empty = composePrompt({
      characterDir: tmp, scope: 'qq', variant: 'wake',
      providers: { 'qq-time': '' },
    });
    ok(!empty.parts.some((part) => part.id === 'qq-time'), '空动态内容跳过，不变成“未提供”');
  }

  // ── 3. 预览即使 provider 给了真实值也必须打码 ──────────────────────────
  {
    const preview = composePrompt({
      characterDir: tmp,
      scope: 'qq',
      variant: 'wake',
      preview: true,
      providers: { 'qq-token': 'REAL_TOKEN_SHOULD_NOT_APPEAR' },
    });
    ok(!preview.text.includes('REAL_TOKEN_SHOULD_NOT_APPEAR'), '预览强制打码令牌');
    ok(preview.text.includes('预览已隐藏'), '打码文案在');
  }

  // ── 4. 指针化自定义段：正文不内联 ──────────────────────────────────────
  {
    const added = addCustomSegment(tmp, {
      platform: 'qq', scope: 'global', title: '群规补充',
      body: '本群不聊政治，晚上 11 点后安静。', guide: '先看群规', inject: 'pointer',
    });
    const composed = composePrompt({ characterDir: tmp, scope: 'qq', variant: 'wake', preview: true });
    const part = composed.parts.find((item) => item.id === added.id);
    ok(part && composed.text.includes('home_prompt(action="read"'), '自定义指针段注入地址');
    ok(!composed.text.includes('本群不聊政治'), '自定义段正文不内联');
    ok(composed.text.includes('先看群规'), '指引词内联');
    const main = composePrompt({ characterDir: tmp, scope: 'main', variant: 'bootstrap', preview: true });
    ok(main.parts.some((item) => item.id === added.id), '全局自定义段出现在主循环');
  }

  // ── 5. 内联自定义段 ─────────────────────────────────────────────────────
  {
    const added = addCustomSegment(tmp, { platform: 'qq', title: '固定开场', body: '先说一句你好。', inject: 'inline' });
    const composed = composePrompt({ characterDir: tmp, scope: 'qq', variant: 'wake', preview: true });
    ok(composed.text.includes('先说一句你好。'), '内联自定义段直接注入');
    ok(composed.parts.some((item) => item.id === added.id), '内联段在 parts 里');
  }

  // ── 6. 变体过滤 ────────────────────────────────────────────────────────
  {
    const wake = composePrompt({ characterDir: tmp, scope: 'bili', variant: 'wake', preview: true });
    const command = composePrompt({ characterDir: tmp, scope: 'bili', variant: 'command', preview: true });
    ok(wake.parts.some((item) => item.id === 'bili-time'), 'B站 唤醒有时间');
    ok(!wake.parts.some((item) => item.id === 'bili-command-prompt'), '唤醒不含命令段');
    ok(command.parts.some((item) => item.id === 'bili-command-prompt'), '命令变体含命令段');
    ok(!command.parts.some((item) => item.id === 'bili-workflow' || item.id === 'bili-steps'), '命令变体不含看视频流程');
  }

  // ── 7. 预算裁剪：只裁低优先级 ─────────────────────────────────────────
  {
    const composed = composePrompt({
      characterDir: tmp,
      scope: 'qq',
      variant: 'wake',
      preview: true,
      ids: ['qq-time', 'qq-status'],
      budget: { maxChars: 60 },
    });
    ok(composed.chars <= 60, `正文不超预算（${composed.chars}）`);
    ok(composed.trimmed.length > 0, '有段被裁');
    const ids = composed.parts.map((item) => item.id);
    ok(ids.includes('qq-time'), '时间（tier 0）不被裁');
    ok(!ids.includes('qq-status'), '状态段（tier 1）被裁');
  }

  // ── 8. 排序 / 关闭由 layout 决定 ──────────────────────────────────────
  {
    const before = composePrompt({ characterDir: tmp, scope: 'qq', variant: 'wake', preview: true }).parts.map((item) => item.id);
    const next = [...before];
    const idx = next.indexOf('qq-expression');
    next.splice(idx, 1);
    next.unshift('qq-expression');
    reorderSegments(tmp, { platform: 'qq', ids: next });
    const after = composePrompt({ characterDir: tmp, scope: 'qq', variant: 'wake', preview: true }).parts.map((item) => item.id);
    ok(after[0] === 'qq-expression', '排序后第一段改变');
    saveSegment(tmp, { platform: 'qq', id: 'qq-expression', enabled: false });
    const off = composePrompt({ characterDir: tmp, scope: 'qq', variant: 'wake', preview: true }).parts.map((item) => item.id);
    ok(!off.includes('qq-expression'), '关闭后不再出现');
  }

  // ── 9. 工具函数 ────────────────────────────────────────────────────────
  {
    ok(renderTemplate('a {{x}} b', { x: 1 }) === 'a 1 b', '模板替换');
    ok(renderTemplate('a {{x}} b', {}) === 'a （未提供） b', '缺变量可读占位');
    const pointer = buildPointerLine({ id: 'custom-1', title: '群规', guide: '先看群规。' });
    ok(pointer.includes('【群规】先看群规；') && pointer.includes('home_prompt(action="read", id="custom-1")'), '指针行格式');
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-prompt-preview 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-prompt-preview 通过');
