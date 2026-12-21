// 限制失败必须带设置路径/当前值/上限，并进入诊断页错误报告（L1，不弹窗）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readBridgeSource } from './lib/bridge-src.mjs';
const bridge = readBridgeSource();
// 2026-11-10：发送路由拆到 src/bridge/routes/* 后，reportLimitEvent 的调用点也搬了；
// 行为没变，测试跟随实现位置（纯扫描漂移）。
const bridgeSend = fs.readFileSync(path.resolve('src/bridge/routes/send.js'), 'utf8');
// 路由表在第四十五刀迁到 route-assembly.js；/api/socialV2/limit-mute 的注册行在那里。
const bridgeRouteAssembly = fs.readFileSync(path.resolve('src/bridge/route-assembly.js'), 'utf8');
const mcp = fs.readFileSync(path.resolve('src/mcp-snowluma-safe.js'), 'utf8');
assert.ok(bridge.includes('SEND_RATE_LIMIT'), '发送频率必须有结构化 code');
assert.ok(bridge.includes("'socialV2.send.maxSendPerMinute'"), '必须指出具体配置项');
assert.ok(bridge.includes("level: 'L1'"), '限制提醒不能弹 L2/L3，必须 L1');
assert.ok((bridge + bridgeSend).includes('reportLimitEvent(key, rateLimit)'), '发送频率失败必须生成错误报告');
assert.ok(bridge.includes('FISH_GUARD_SEND_BLOCK') && bridge.includes('TOKEN_GUARD_SEND_LIMIT'), '鱼群/Token 发送上限也要报告');
assert.ok(mcp.includes("body?.hint ? `；建议：${body.hint}`"), 'MCP 必须把 hint 传给模型');
// UI 卡片/按钮由 scripts/test-ui-contract.mjs 直接渲染 LimitReportCard 断言（B2 去脆化）。
assert.ok(bridge.includes('60 * 60 * 1000'), '同一限制必须 1 小时才重复报告');
const socialV2Admin = fs.readFileSync('src/bridge/routes/social-v2-admin.js', 'utf8');
assert.ok(bridge.includes('readLimitMutes') && (bridge + socialV2Admin + bridgeRouteAssembly).includes('/api/socialV2/limit-mute'), '必须支持永久不再显示');
console.log('✅ 限制失败报告通过');
