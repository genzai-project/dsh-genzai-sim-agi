// P4-R3：预设覆盖的运行时注册（agent/created → systemPrompt.context）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  platformForPreset, presetIdOf, buildRuntimeOverrideText, attachPresetOverride,
  registerPresetOverrideRuntime, CONTEXT_NAME, CONTEXT_ORDER,
  HARD_CONTEXT_NAME, HARD_CONTEXT_ORDER,
} from '../plugins/dsh-genzai-sim-agi/lib/preset-runtime.js';
import { splitPresetSections } from '../src/preset-sections.js';
import { extractPresetPrefix } from '../src/preset-prompt.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

ok(platformForPreset('qq-chat-v2') === 'qq', 'qq-chat-v2 → qq');
ok(platformForPreset('genzai-main') === 'main', 'genzai-main → main');
ok(platformForPreset('genzai-bili') === 'bili', 'genzai-bili → bili');
ok(platformForPreset('genzai-paint') === 'paint', 'genzai-paint → paint');
ok(platformForPreset('genzai-work-safe') === 'work', 'genzai-work-safe → work');
ok(platformForPreset('standard') === '' && platformForPreset('') === '', '未知预设不接管');
ok(presetIdOf({ session: { header: { agentPreset: 'qq-chat-v2' } } }) === 'qq-chat-v2', '从 session.header 取 preset');
ok(presetIdOf({ presetId: 'genzai-bili' }) === 'genzai-bili', '从 presetId 取 preset');

const qq = extractPresetPrefix(fs.readFileSync(new URL('../dsh/agent-presets/qq-chat-v2/agent.cordis.yml', import.meta.url), 'utf8'));
const section = splitPresetSections(qq).sections.find((item) => item.title === '身份');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-preset-runtime-'));
try {
  ok(buildRuntimeOverrideText({ characterDir: tmp, presetId: 'qq-chat-v2' }) === '', '没有覆盖文件时为空');
  fs.writeFileSync(path.join(tmp, 'preset-overrides.json'), `${JSON.stringify({
    version: 1,
    presets: { 'qq-chat-v2': { sections: { [section.id]: { title: section.title, body: '运行时覆盖正文' } } } },
  }, null, 2)}\n`, 'utf8');
  const block = buildRuntimeOverrideText({ characterDir: tmp, presetId: 'qq-chat-v2' });
  ok(block.includes('【预设覆盖') && block.includes('运行时覆盖正文'), '有覆盖时生成覆盖块');
  ok(block.includes('【身份】'), '覆盖块带小节标题');
  ok(buildRuntimeOverrideText({ characterDir: tmp, presetId: 'standard' }) === '', '未知预设不生成');
  // P57-R5：paint 只补共享硬边界，不启用预设覆盖块（没有 PRESET_FILES 项）。
  ok(buildRuntimeOverrideText({ characterDir: tmp, presetId: 'genzai-paint' }) === '', 'paint 没有预设覆盖块（只挂共享硬边界）');

  // 事件注册 + context 形状 + 角色切换
  let handler = null;
  const ctx = {
    on(event, fn) { assert.equal(event, 'agent/created'); handler = fn; return () => {}; },
  };
  let current = { id: 'c1', dir: tmp };
  const seen = [];
  const reg = registerPresetOverrideRuntime(ctx, {
    readCharacter: () => current,
    buildText: (input) => { seen.push(input); return 'BLOCK-TEXT'; },
  });
  ok(reg.ok === true && typeof handler === 'function', 'agent/created 监听已注册');
  let contexts = [];
  const agent = {
    session: { header: { agentPreset: 'qq-chat-v2' } },
    ctx: { systemPrompt: { context(config) { contexts.push(config); } } },
  };
  handler({ agent });
  const overrideCtx = contexts.find((item) => item?.name === CONTEXT_NAME);
  const hardCtx = contexts.find((item) => item?.name === HARD_CONTEXT_NAME);
  ok(overrideCtx?.order === CONTEXT_ORDER, '覆盖 context 名称/顺序正确');
  ok(overrideCtx?.text?.() === 'BLOCK-TEXT', '覆盖 context.text 返回覆盖块');
  ok(hardCtx?.order === HARD_CONTEXT_ORDER, '共享硬边界 context 名称/顺序正确');
  ok(String(hardCtx?.text?.() ?? '').includes('【硬边界'), '共享硬边界 context 返回正文');
  ok(seen[0]?.presetId === 'qq-chat-v2' && seen[0]?.platform === 'qq', 'buildText 收到 preset/平台');
  current = { id: 'c2', dir: tmp };
  ok(overrideCtx?.text?.() === '', '角色切换后覆盖块为空（不跨角色）');
  ok(String(hardCtx?.text?.() ?? '').includes('【硬边界'), '共享硬边界不随角色切换消失');

  // P57-R5：genzai-paint 之前漏挂共享硬边界；补 platform 后必须注册 HARD_CONTEXT_NAME。
  contexts = [];
  const paintAgent = {
    session: { header: { agentPreset: 'genzai-paint' } },
    ctx: { systemPrompt: { context(c) { contexts.push(c); } } },
  };
  current = { id: 'c1', dir: tmp };
  handler({ agent: paintAgent });
  const paintHard = contexts.find((item) => item?.name === HARD_CONTEXT_NAME);
  ok(paintHard?.order === HARD_CONTEXT_ORDER, 'genzai-paint 注册共享硬边界 context');
  ok(String(paintHard?.text?.() ?? '').includes('【硬边界'), 'genzai-paint 共享硬边界有正文');
  const paintOverride = contexts.find((item) => item?.name === CONTEXT_NAME);
  paintOverride?.text?.();
  ok(seen.at(-1)?.presetId === 'genzai-paint' && seen.at(-1)?.platform === 'paint', 'paint 的 buildText 收到 platform=paint');

  // 非 GENZAI / 无角色 / 无 systemPrompt 都不抛
  contexts = [];
  handler({ agent: { session: { header: { agentPreset: 'standard' } }, ctx: { systemPrompt: { context(c) { contexts.push(c); } } } } });
  ok(contexts.length === 0, '未知 preset 不注册 context');
  current = null;
  handler({ agent });
  ok(contexts.length === 0, '无当前角色不注册 context');
  current = { id: 'c1', dir: tmp };
  const noSp = attachPresetOverride({ session: { header: { agentPreset: 'qq-chat-v2' } }, ctx: {} }, { readCharacter: () => current, buildText: () => 'X' });
  ok(noSp.ok === false && noSp.reason === 'no-system-prompt', '无 systemPrompt 时安全返回');

  // default buildText 走真实文件
  let realContexts = [];
  const realAgent = {
    session: { header: { agentPreset: 'qq-chat-v2' } },
    ctx: { systemPrompt: { context(c) { realContexts.push(c); } } },
  };
  const attached = attachPresetOverride(realAgent, { readCharacter: () => ({ id: 'c1', dir: tmp }) });
  const realContext = realContexts.find((item) => item?.name === CONTEXT_NAME);
  ok(attached.ok === true && realContext?.text?.().includes('运行时覆盖正文'), '默认 buildText 读真实覆盖文件');

  // ctx.on 不可用
  const noEvents = registerPresetOverrideRuntime({}, {});
  ok(noEvents.ok === false && noEvents.reason === 'no-events', '无事件服务时安全返回');

  const indexSource = fs.readFileSync(new URL('../plugins/dsh-genzai-sim-agi/lib/index.js', import.meta.url), 'utf8');
  ok(indexSource.includes("from './preset-runtime.js'") && indexSource.includes('registerPresetOverrideRuntime(ctx'), '插件 apply 已接运行时注册');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-preset-runtime 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-preset-runtime 通过');
