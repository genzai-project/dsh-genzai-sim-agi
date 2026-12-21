// SnowLuma 未启动时不能弹“断线”告警；只有本次进程真正连过，断开才告警。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readBridgeSource } from './lib/bridge-src.mjs';
const bridge = readBridgeSource();
const botRuntime = fs.readFileSync(path.resolve('src/bridge/bot-runtime.js'), 'utf8');
const client = fs.readFileSync(path.resolve('plugins/dsh-genzai-sim-agi/lib/client.js'), 'utf8');
const index = fs.readFileSync(path.resolve('plugins/dsh-genzai-sim-agi/lib/index.js'), 'utf8');
const overview = fs.readFileSync(path.resolve('plugins/dsh-genzai-sim-agi/lib/routes/overview.js'), 'utf8');
assert.ok(bridge.includes('everConnected'), 'bridge 必须记录是否连过 SnowLuma');
assert.ok(bridge.includes("if (!h.everConnected)"), '未连接过时不能发断线告警');
// 2026-11-10：连接成功置位的代码随 bot 事件注册迁到 src/bridge/bot-runtime.js；
// 行为没变，测试跟随实现位置（纯扫描漂移）。
assert.ok(botRuntime.includes('snowlumaHealth.everConnected = true'), '连接成功必须置 everConnected');
// v1.0 把连接状态放进指标卡；P48-R2 顶栏换成五子系统胶囊后，SnowLuma 健康改在
// 开关页运行参数/进程卡与 QQ 页显示：只有 live（桥接）连过之后，断开才显示异常。
assert.ok(
  client.includes('live.everConnected === true') &&
  client.includes('live.everConnected ? "已断开" : "未启动"') &&
  client.includes('qqLive.everConnected ? "SnowLuma 已断开" : "SnowLuma 未连接"'),
  'UI 只能在连过之后显示连接异常',
);
assert.ok(overview.includes('everConnected: bridge?.snowluma?.everConnected === true'), 'overview 必须带 everConnected');
console.log('✅ SnowLuma 启动告警抑制通过');
