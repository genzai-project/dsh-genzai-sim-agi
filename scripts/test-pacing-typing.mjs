#!/usr/bin/env node
// @domain bridge,mobile,config-security
/**
 * P74-S5 R15：统一发送节奏（纯函数，假随机/不真等）+ 配置默认值 + 三端接线 + 手机「对方正在输入…」接线。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PACING_DEFAULTS, normalizePacingConfig, countEffectiveChars, computeBubbleDelay, planBubbleDelays,
} from '../src/pacing.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let checks = 0;
const ok = (c, m) => { checks += 1; assert.ok(c, m); };
const eq = (a, b, m) => { checks += 1; assert.deepEqual(a, b, m); };
const seq = (...values) => { let i = 0; return () => values[i++ % values.length]; };

// ── 1. 有效字数：去空白后的 Unicode 码点数（中英文/emoji 各 1）────────────────────────────
eq(countEffectiveChars('你好 世界\nabc'), 7, '有效字数：去空白码点数');
eq(countEffectiveChars('  \t\n '), 0, '全空白 = 0');
eq(countEffectiveChars('😀👍'), 2, 'emoji 按码点计');
eq(countEffectiveChars(null), 0, 'null 安全');

// ── 2. 默认与归一 ──────────────────────────────────────────────────────────────────────
eq(PACING_DEFAULTS.firstDelayMs, 800, '默认第一条停顿 800ms');
eq(PACING_DEFAULTS.perCharMinMs, 80, '每字 0.08s 起');
eq(PACING_DEFAULTS.perCharMaxMs, 150, '每字 0.15s 止');
eq([PACING_DEFAULTS.gapMinMs, PACING_DEFAULTS.gapMaxMs], [1200, 15000], '限制 1.2–15s');
eq(PACING_DEFAULTS.mediaDelayMs, 600, '媒体固定短停顿 600ms');
eq(normalizePacingConfig(undefined).enabled, true, '默认启用');
eq(normalizePacingConfig({ enabled: false }).enabled, false, '可关闭回退旧间隔');
{
  const n = normalizePacingConfig({ perCharMinMs: 300, perCharMaxMs: 100, gapMinMs: 9000, gapMaxMs: 1000, gapBaseMs: -5, firstDelayMs: 'x' });
  eq(n.perCharMaxMs, 300, 'perCharMax < min 时取相等');
  eq(n.gapMaxMs, 9000, 'gapMax < min 时取相等');
  eq(n.gapBaseMs, 0, '负值夹到 0');
  eq(n.firstDelayMs, 800, '非法值回退默认');
}

// ── 3. 条间延迟：短/长/随机区间/clamp/媒体/第一条 ───────────────────────────────────────────
{
  // 1 个字 + 最小每字 80ms → 800+80=880 → 夹到下限 1200
  eq(computeBubbleDelay({ text: '嗯' }, {}, seq(0, 0)), 1200, '很短的前一条 → 下限 1200ms');
  // 10 个字，r1=0.5 → 每字 115ms：800+1150=1950（r2=0 → 抖动 0）
  eq(computeBubbleDelay({ text: '一二三四五六七八九十' }, {}, seq(0.5, 0)), 1950, '10 字 → 1950ms');
  // 同样 10 字 r1=0 → 每字 80ms：800+800=1600；r1=1 → 150ms：2300
  eq(computeBubbleDelay({ text: '一二三四五六七八九十' }, {}, seq(0, 0)), 1600, '每字 80ms 端');
  eq(computeBubbleDelay({ text: '一二三四五六七八九十' }, {}, seq(1, 0)), 2300, '每字 150ms 端');
  // 30 字 r1=1 → 800+4500=5300 ≤ 15000
  eq(computeBubbleDelay({ text: '字'.repeat(30) }, {}, seq(1, 0)), 5300, '30 字 → 5300ms');
  // 超长 300 字 → 夹到上限 15000
  eq(computeBubbleDelay({ text: '字'.repeat(300) }, {}, seq(1, 0)), 15000, '超长 → 上限 15000ms');
  // 抖动：r2=1 时加 jitterMaxMs
  eq(computeBubbleDelay({ text: '一二三四五六七八九十' }, { jitterMinMs: 100, jitterMaxMs: 300 }, seq(0.5, 1)), 2250, '抖动计入');
  // 可配置：每字固定 100ms、base 500、min 0、max 5000
  eq(computeBubbleDelay({ text: '字'.repeat(10) }, { gapBaseMs: 500, perCharMinMs: 100, perCharMaxMs: 100, gapMinMs: 0, gapMaxMs: 5000 }, seq(0, 0)), 1500, '配置化');
  // 媒体固定短停顿
  for (const kind of ['image', 'sticker', 'voice', 'emoji']) eq(computeBubbleDelay({ kind, text: '很长的文字不该参与' }, { gapBaseMs: 9999 }, seq(1, 1)), 600, `${kind} → 固定 mediaDelayMs`);
  eq(computeBubbleDelay({ kind: 'voice' }, { mediaDelayMs: 350 }, seq()), 350, '媒体停顿可配置');
}
{
  const plan = planBubbleDelays(['嗯', '一二三四五六七八九十', { kind: 'image' }], {}, seq(0.5, 0));
  eq(plan.length, 3, '每条气泡之前一个延迟');
  eq(plan[0], 800, '第一条之前是阅读/思考停顿');
  eq(plan[1], 1200, '第二条按第一条（1 个字）算 → 下限 1200ms');
  eq(plan[2], 1950, '第三条按第二条（10 个字）算 → 1950ms（前一条是文本，不按媒体）');
  eq(planBubbleDelays([], {}, seq()).length, 0, '空列表');
  eq(planBubbleDelays(['只有一个'], {}, seq())[0], 800, '单条只有首条停顿');
}

// ── 4. 默认值进 config defaults / template / example ────────────────────────────────────
{
  const example = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8'));
  const pacing = example.socialV2?.send?.pacing;
  ok(pacing && typeof pacing === 'object', 'config.example.json 的 socialV2.send.pacing 存在');
  for (const [k, v] of Object.entries(PACING_DEFAULTS)) eq(pacing[k], v, `example pacing.${k} = ${v}`);
  const defaults = fs.readFileSync(path.join(ROOT, 'src/config-defaults.js'), 'utf8');
  ok(defaults.includes('"pacing": {') && defaults.includes('"perCharMinMs": 80') && defaults.includes('"gapMaxMs": 15000'), 'config-defaults 带 pacing 默认值');
  const tpl = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/config-example.template.json'), 'utf8'));
  ok(tpl.socialV2?.send?.pacing && typeof tpl.socialV2.send.pacing === 'object', 'config-example 模板带 pacing 键序');
}

// ── 5. 三端接线（静态 + 语义）：QQ/微信统一节奏、延迟后仍走原发送校验/幂等 ───────────────────
{
  const sendChain = fs.readFileSync(path.join(ROOT, 'src/bridge/send-chain.js'), 'utf8');
  ok(sendChain.includes("from '../pacing.js'") && sendChain.includes('planBubbleDelays('), 'QQ send-chain 走统一 pacing');
  ok(/mode !== 'fixed' && sendCfg && sendCfg\.pacing && sendCfg\.pacing\.enabled !== false/.test(sendChain), 'QQ：pacing 启用时替换旧 auto/byLength；fixed 显式间隔仍优先');
  ok(sendChain.includes('computeGapsV2'), 'QQ 仍通过 computeGapsV2 原出口给延迟（不绕过限频/幂等/防刷屏）');
  const wxSvc = fs.readFileSync(path.join(ROOT, 'src/bridge/wechat/tool-service.js'), 'utf8');
  ok(wxSvc.includes("from '../../pacing.js'") && wxSvc.includes('computeBubbleDelay('), '微信 tool-service 走统一 pacing');
  ok(wxSvc.includes('firstBubbleDelay()') && wxSvc.includes('await sleep(firstDelay)'), '微信：第一条气泡前短暂停顿（走注入 sleep，不真等）');
  ok(wxSvc.indexOf('firstDelay') < wxSvc.indexOf('const outcome = await attemptEntry(snapshot, record, cfg, typingDraft)'), '微信：首条停顿后才进入原 attemptEntry（延迟结束仍过发送安全校验/幂等；R29 草稿开启时 holdMs 替代 firstDelay）');
  ok(wxSvc.includes('pacingInterval(cfg.send, { kind: \'text\'') && wxSvc.includes('attemptEntry(snapshot, record, cfg, typingDraft)'), '微信：条间延迟仍在下一条 attemptEntry 之前（校验/失败语义不变）');
  const boot = fs.readFileSync(path.join(ROOT, 'src/bridge/console-boot.js'), 'utf8');
  ok(boot.includes('getPacingConfig: () => { try { return loadConfig()?.socialV2?.send?.pacing || null; }'), 'console-boot 把 cfg.socialV2.send.pacing 注入微信 outbox（QQ/微信/手机同一份配置形状）');
}

// ── 6. 手机「对方正在输入…」：宿主 ephemeral + SSE 广播 + PWA 显示/撤掉 ──────────────────────
{
  const host = fs.readFileSync(path.join(ROOT, 'plugins/dsh-genzai-sim-agi/lib/mobile-chat.js'), 'utf8');
  ok(host.includes('TYPING_TTL_MS') && host.includes('action: \'typing\''), '宿主广播 action:typing');
  ok(/await setTyping\(round\.characterId, true\)/.test(host), '消息被主循环接受后开始显示正在输入');
  // P74-S5 R16 补丁：assistant 记录进入逐角色 FIFO（首条/条间延迟后广播）；整个序列结束（或睡眠取消）才 setTyping(false)。
  ok(host.includes("from '../../../src/pacing.js'") && host.includes('computeBubbleDelay(') && host.includes('flushRecordQueue'), '手机角色回复生产链走统一 pacing（逐条延迟队列）');
  ok(host.includes('void setTyping(charId, true)') && host.includes('await setTyping(charId, false)') && /await setTyping\(id, false\)/.test(host), '她的回复期间保持正在输入；序列结束/取消路径撤掉');
  ok((host.match(/await setTyping\(round\.characterId, false\)/g) || []).length >= 3, '发送失败/异常/主循环不可用路径都撤掉');
  ok(host.includes('typingNow') && !/writeFileSync\([^)]*typing/.test(host), 'typing 只在内存（不入库、不当聊天正文）');
  ok(/setTyping,\s*\n\s*typingState:/.test(host), 'mobile-chat 导出 setTyping/typingState（测试可读）');

  const app = fs.readFileSync(path.join(ROOT, 'plugins/dsh-genzai-sim-agi/mobile/app.js'), 'utf8');
  ok(app.includes("if (action === 'typing')") && app.includes('chat.setTyping?.(payload.typing === true)'), 'PWA 处理 typing 事件并交给聊天页');
  ok(app.includes('chat.setTyping?.(false); // P74-S5 R15：切房间/重载时清掉上一间'), '切房间/重载清掉正在输入');

  const chat = fs.readFileSync(path.join(ROOT, 'plugins/dsh-genzai-sim-agi/mobile/pages/chat.js'), 'utf8');
  // P77-S10：typing 不再是消息列表底部的一行，只喂给顶部唯一状态位 #chat-presence。
  ok(chat.includes("text: 'ta 正在输入…', kind: 'busy'") && chat.includes("if (typing) return { text: 'ta 正在输入…'"), '聊天页在顶部状态模型显示蓝色「ta 正在输入…」');
  ok(!chat.includes('typingNode') && !chat.includes('msg-typing') && !chat.includes('typing-indicator') && !/list\.append\(typing/.test(chat), '消息列表不再渲染/追加任何底部 typing 行');
  ok(/if \(next === typing\) return;\s*typing = next;\s*\/\/[^\n]*\n?\s*refreshStatusLabel\(\);/.test(chat), 'setTyping 只刷新顶部状态标签（不重绘消息列表）');
  ok(/if \(String\(kind\) !== 'online' && typing\) typing = false;/.test(chat), '连接非 online（断线/重连中/未验证）→ 撤掉 typing');
  ok(/if \(linkDown && typing\) typing = false;/.test(chat), '链路断 → 撤掉 typing');
  ok(chat.includes('setTyping,') && chat.includes('isTyping: () => typing'), '聊天页导出 setTyping/isTyping');
  const css = fs.readFileSync(path.join(ROOT, 'plugins/dsh-genzai-sim-agi/mobile/mobile.css'), 'utf8');
  ok(!css.includes('.msg-typing') && !css.includes('.typing-indicator') && css.includes('.topbar-status.is-busy'), '旧底部 typing 样式已删除；顶部 busy 仍为强调蓝');
  const routing = fs.readFileSync(path.join(ROOT, 'src/bridge/wechat/runtime.js'), 'utf8');
  ok(!/typing-foreground|setWechatTyping/.test(routing) && !fs.readFileSync(path.join(ROOT, 'src/bridge/routes/social-v2-wait.js'), 'utf8').includes('typing'), 'QQ/微信不声称有「正在输入」；本阶段只做统一节奏 + 可选接口');
}

console.log(`✓ test-pacing-typing (${checks} checks)`);
