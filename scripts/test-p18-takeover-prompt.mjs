// P18-R5：主人私聊接管段——布局位置、正文、类型、provider 激活/关闭、唤醒/事件接线。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_LAYOUTS, PROMPT_SEGMENTS, REGISTRY_VERSION, findSegmentDef,
} from '../src/prompt-modules.js';
import { TYPE_SPECS } from '../src/prompt-types.js';
import { composePrompt } from '../src/prompt-compose.js';
import { planFor } from '../src/prompt-plan.js';
import { relayPromptVars } from '../src/relay-policy.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-takeover-prompt-'));
try {
  ok(REGISTRY_VERSION >= 30, 'registry 30', String(REGISTRY_VERSION));
ok(PROMPT_SEGMENTS.length === 118, '注册表 118 段（P73-S2 加微信 18 段）', String(PROMPT_SEGMENTS.length));

  const qq = String(findSegmentDef('qq-takeover')?.factoryBody ?? '');
  const bili = String(findSegmentDef('bili-takeover')?.factoryBody ?? '');
  ok(qq.includes('传声筒') && qq.includes('home_command(action="ask"') && qq.includes('context={kind:"takeover"'),
    'QQ 接管段要求 ask + context');
  ok(qq.includes('action="wait"') && qq.includes('answer') && qq.includes('联系不上主循环了') && qq.includes('relayUnreachable'),
    'QQ 接管段含 wait/answer/联系不上');
  ok(qq.includes('home_memory_access(action="submit"') && qq.includes('一次性只读'), 'P74-R21：普通 QQ 跨会话记忆只能提交申请，批准后一次性只读');
  ok(!qq.includes('不自己越界读，也不自己批准'), 'P52-F2：不再写“自己越界读/批准”旧口径');
  ok(!qq.includes('卡了一下') && !qq.includes('原样发'), 'QQ 接管段不再“卡一下/原样发”');
  ok(bili.includes('传话筒') && bili.includes('bili_cli dm') && bili.includes('--dry') && bili.includes('--go'),
    'B站 接管段要求 dm dry→go');

  ok(DEFAULT_LAYOUTS.qq.includes('qq-takeover') && DEFAULT_LAYOUTS.qq.indexOf('qq-takeover') < DEFAULT_LAYOUTS.qq.indexOf('qq-boundary'),
    'QQ 接管段在循环节（边界之前）');
  ok(DEFAULT_LAYOUTS.bili.includes('bili-takeover') && DEFAULT_LAYOUTS.bili.indexOf('bili-takeover') < DEFAULT_LAYOUTS.bili.indexOf('bili-boundary'),
    'B站 接管段在循环节（边界之前）');
  ok(DEFAULT_LAYOUTS.qq.length === 28 && DEFAULT_LAYOUTS.bili.length === 42, 'QQ 27 / B站 41 段');
  ok(TYPE_SPECS['qq-takeover']?.type === 3 && TYPE_SPECS['bili-takeover']?.type === 3, '两段都是类型 3 模板');

  const qqPlan = planFor({ characterDir: tmp, platform: 'qq', stage: 'wake' });
  ok(qqPlan.ok === true && qqPlan.ids.includes('qq-takeover'), 'QQ 唤醒计划含接管段');
  const biliPlan = planFor({ characterDir: tmp, platform: 'bili', stage: 'event', event: 'bili:dm' });
  ok(biliPlan.ok === true && biliPlan.ids.includes('bili-takeover'), 'B站 私信事件计划含接管段');

  const off = composePrompt({
    characterDir: tmp, scope: 'qq', variant: 'wake', providers: { 'qq-takeover': null }, ids: ['qq-takeover'],
  });
  ok(off.ok === true && !String(off.text).includes('传声筒'), 'provider=null 不注入 QQ 接管段');

  const on = composePrompt({
    characterDir: tmp, scope: 'qq', variant: 'wake',
    providers: { 'qq-takeover': { takeoverKey: 'private:10001', ...relayPromptVars(true) } }, ids: ['qq-takeover'],
  });
  ok(on.ok === true && String(on.text).includes('private:10001') && String(on.text).includes('传声筒')
    && String(on.text).includes('主循环正在接管') && String(on.text).includes('90'),
    'provider 激活时注入 QQ 接管段并填 key/状态/90 秒');

  const biliOff = composePrompt({
    characterDir: tmp, scope: 'bili', variant: 'event', providers: { 'bili-takeover': null }, ids: ['bili-takeover'],
  });
  ok(biliOff.ok === true && !String(biliOff.text).includes('传话筒'), 'provider=null 不注入 B站 接管段');
  const biliOn = composePrompt({
    characterDir: tmp, scope: 'bili', variant: 'event', providers: { 'bili-takeover': {} }, ids: ['bili-takeover'],
  });
  ok(biliOn.ok === true && String(biliOn.text).includes('传话筒'), 'provider 激活时注入 B站 接管段');

  // 接线：QQ wake 读 relay 状态；B站 scheduler 继续用 presence；主循环提示词知道 payload.takeover。
  const wake = fs.readFileSync(new URL('../src/bridge/wake.js', import.meta.url), 'utf8');
  ok(wake.includes('readRelayTakeover') && wake.includes('relayPromptVars') && wake.includes("'qq-takeover'"),
    'QQ wake 已接 relay 状态/接管段');
  const scheduler = fs.readFileSync(new URL('../plugins/dsh-genzai-sim-agi/lib/scheduler.js', import.meta.url), 'utf8');
  ok(scheduler.includes('touchOwnerPresence') && scheduler.includes("'bili-takeover'"), 'B站 scheduler 已接 presence/接管段');
  const inbound = fs.readFileSync(new URL('../src/bridge/inbound.js', import.meta.url), 'utf8');
  ok(inbound.includes('touchOwnerPresence') && inbound.includes('ensureRelayTakeover'), 'QQ inbound 已写 presence + relay 状态');
  const mainFramework = String(findSegmentDef('main-framework')?.factoryBody ?? '');
  ok(mainFramework.includes('payload.takeover=true') && mainFramework.includes('takeover=true/false'),
    '主循环框架含 takeover 规则');
  ok(findSegmentDef('main-tick-steps') === null, '主循环 tick 段已删除，takeover 只留在主循环框架');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-p18-takeover-prompt 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p18-takeover-prompt 通过');
