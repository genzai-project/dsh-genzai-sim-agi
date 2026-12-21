// @domain docs
// 2026-11-01 验收报告 A–D 的回归：结构化 403 / 密钥打码 / 目的历史不串文案 / 超时 code 必填。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readBridgeSource } from './lib/bridge-src.mjs';

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
};

// 1) 明确密钥形态：必须打码；正常文本/哈希不能误伤
{
  const { SECRET_TOKEN_RE } = await import('../src/sensitive.js');
  const hits = (text) => new RegExp(SECRET_TOKEN_RE.source, 'g').test(text);
  ok(hits('github_pat_11ABCDEFG0123456789_abcdefghijklmnop'), 'github_pat_ 被识别');
  ok(hits('ghp_abcdefghijklmnopqrstuvwxyz0123456789'), 'ghp_ 被识别');
  ok(hits('sk-proj-abcdefghijklmnopqrstuvwxyz'), 'sk- 被识别');
  ok(hits('AKIAABCDEFGHIJKLMNOP'), 'AKIA 被识别');
  ok(hits('Bearer abcdefghijklmnopqrstuvwxyz.012345'), 'Bearer 被识别');
  ok(!hits('这是普通消息，没有密钥'), '普通消息不误伤');
  ok(!hits('d41d8cd98f00b204e9800998ecf8427e'), '32 位 md5 不误伤');
}

// 2) 桥接接线：A / B / D 的关键分支必须存在
{
  const bridge = readBridgeSource();
  const consoleSource = fs.readFileSync(path.resolve('src/bridge/console-server.js'), 'utf8');
  const notifications = fs.readFileSync(path.resolve('src/bridge/routes/notifications.js'), 'utf8');
  const backend = [bridge, consoleSource, notifications].join('\n');
  ok(backend.includes("url.pathname === '/api/notify/owner'"), 'notify/owner 进入 agent-token 白名单');
  ok(backend.includes("url.pathname === '/api/notice/timeout'"), 'notice/timeout 进入白名单');
  ok(backend.includes("code: 'CONSOLE_ONLY'"), '外层通用 403 带 code/hint');
  ok(backend.includes("TIMEOUT_CODE_REQUIRED"), '空 code 返回结构化 400');
  ok(!/body\\.code \\?\\? 'TIMEOUT'/.test(backend), '不再默认 TIMEOUT');
  ok(bridge.includes('noteSecretInInbound'), '入站密钥检测存在');
  ok(bridge.includes('SECRET_TOKEN_RE'), '日志/活动脱敏使用 SECRET_TOKEN_RE');
  ok(bridge.includes("new RegExp(SECRET_TOKEN_RE.source, 'g'), '***'"), 'redactKnownTokensOnly 也打码密钥');
  ok(/function appendPublicFeed[\s\S]{0,300}redactSensitiveText/.test(bridge), '公共群消息日志也打码（同类漏洞）');
  // P69-S1（D4 BE-16）：公开群消息 feed 有实际写入点，且只写群聊（私信结构性排除）。
  ok(/function recordInboundMemoryInbox\(args\) \{[\s\S]{0,200}args\?\.kind !== 'group'[\s\S]{0,220}appendPublicFeed\(/.test(bridge),
    '群消息公开 feed 挂在 inbound 记忆 inbox 同一处（只群聊）');
  ok(bridge.includes('recordMemoryInboxEvent: recordInboundMemoryInbox'), 'inbound 的 recordMemoryInboxEvent 走 feed 包装层');
  const memorySource = fs.readFileSync(path.resolve('plugins/dsh-genzai-sim-agi/lib/memory.js'), 'utf8');
  ok(memorySource.includes("qq-public-feed.jsonl"), '读侧（QQ→B站 脱敏记忆）仍读同一个 feed 文件，写读同源');
}

if (failures) { console.error(`\n${failures} 项失败`); process.exit(1); }
console.log('\n✅ 验收报告 A–D 回归通过');
