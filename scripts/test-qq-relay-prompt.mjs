// P23：提示词——主动/退出两种状态、主人私聊接线、主循环“要点+态度”、旧口径不再出现。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findSegmentDef } from '../src/prompt-modules.js';
import { composePrompt } from '../src/prompt-compose.js';
import { relayPromptVars } from '../src/relay-policy.js';
import { readBridgeSource } from './lib/bridge-src.mjs';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-qq-relay-prompt-'));
try {
  const active = composePrompt({
    characterDir: tmp, scope: 'qq', variant: 'wake',
    providers: { 'qq-takeover': { takeoverKey: 'private:10001', ...relayPromptVars(true) } },
    ids: ['qq-takeover'],
  });
  const inactive = composePrompt({
    characterDir: tmp, scope: 'qq', variant: 'wake',
    providers: { 'qq-takeover': { takeoverKey: 'private:10001', ...relayPromptVars(false) } },
    ids: ['qq-takeover'],
  });
  ok(active.ok === true && active.text.includes('主循环正在接管'), 'active 注入“正在接管”');
  ok(inactive.ok === true && inactive.text.includes('这段主循环让你自己来'), 'inactive 注入“让你自己来”');
  ok(active.text.includes('8000') && active.text.includes('90'), '注入 8 秒/90 秒');
  ok(active.text.includes('联系不上主循环了') && active.text.includes('relayUnreachable'), '注入联系不上/退出');
  ok(active.text.includes('回完先等对方接') && active.text.includes('不主动结束话题'), '注入私聊“先接话/不主动结束”');
  ok(active.text.includes('home_memory_access(action="submit"') && active.text.includes('一次性只读'),
    'P74-R21：接管段改成普通会话只能提交跨会话记忆申请、批准后一次性只读');
  ok(!active.text.includes('我必须 home_command(ask)'), 'P52-F2：不再写“必须先 ask 才能读别处”旧口径');
  ok(!active.text.includes('原样发') && !active.text.includes('卡了一下'), '旧口径不出现');

  const qqFramework = String(findSegmentDef('qq-framework')?.factoryBody ?? '');
  ok(qqFramework.includes('传声筒') && qqFramework.includes('answer 是要点+态度'), 'QQ 框架改成传声筒');
  ok(!qqFramework.includes('原样发'), 'QQ 框架不再原样发');
  const qqBoundary = String(findSegmentDef('qq-boundary')?.factoryBody ?? '');
  ok(qqBoundary.includes('不加新事实') && qqBoundary.includes('要点/态度'), 'QQ 边界保住事实/态度');
  const wakeSteps = String(findSegmentDef('qq-wake-steps')?.factoryBody ?? '');
  ok(wakeSteps.includes('主人私聊：我先按【主人私聊 · 接管与分流】'), 'QQ 醒来步骤先分流');
  const reminder = String(findSegmentDef('spine-loop')?.byPlatform?.qq?.body ?? '');
  ok(reminder.includes('连续 5 分钟无新消息静默结束本轮') && reminder.includes('可传 followUpAfterMs'),
    'P74-R21：QQ 循环变体改成 5 分钟静默等待/补发提醒');
  const qqTools = String(findSegmentDef('qq-tools')?.factoryBody ?? '');
  ok(qqTools.includes('takeover=true/false'), 'QQ 工具速查带 takeover');

  const mainFramework = String(findSegmentDef('main-framework')?.factoryBody ?? '');
  ok(mainFramework.includes('要点 + 态度/边界') && mainFramework.includes('takeover=true/false'), '主循环框架给要点/态度+开关');
  ok(mainFramework.includes('同一个人的六个面') && mainFramework.includes('我的其他面'), '主循环框架说明六个面是同一个我（P73-S2 加微信）');
  const mainTools = String(findSegmentDef('main-tools')?.factoryBody ?? '');
  ok(mainTools.includes('takeover=true/false') && mainTools.includes('takeover（主人私聊'), '主循环工具速查带 takeover action');
  ok(findSegmentDef('main-tick-steps') === null, '主循环 tick 段已删除（内容并入 spine-loop）');
  const map = String(findSegmentDef('project-map')?.factoryBody ?? '');
  ok(map.includes('同一个我') && map.includes('六个面'), '项目地图说明六个面是同一个我（P73-S2 加微信）');

  const wake = fs.readFileSync(new URL('../src/bridge/wake.js', import.meta.url), 'utf8');
  ok(wake.includes('isOwnerPrivate') && wake.includes('ownerQQ') && wake.includes('readRelayTakeover'), 'wake 只对主人私聊读 relay 状态');
  ok(wake.includes("'qq-takeover': isOwnerPrivate"), '非主人私聊 provider=null');
  const inbound = fs.readFileSync(new URL('../src/bridge/inbound.js', import.meta.url), 'utf8');
  ok(inbound.includes('ensureRelayTakeover'), 'inbound 自动进入接管');
  const bridge = readBridgeSource();
  ok(bridge.includes('resetRelayTakeover') && bridge.includes('hasPendingRelayAsk'), 'bridge 启动重置 + close 闸');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-qq-relay-prompt 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-qq-relay-prompt 通过');
