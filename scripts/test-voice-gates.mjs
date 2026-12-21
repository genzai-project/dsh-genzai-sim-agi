// 回归：语音配置戳 + 语音页开关存在。
// 闸门 code/hint（VOICE_DISABLED / VOICE_TOOL_DISABLED）已由
// test-bridge-voice-send-routes.mjs 直接调路由断言（B3 去脆化）；
// 保存冲突（CONFIG_STALE/baseStamp）由 test-config-save-stamps.mjs 覆盖；
// MCP 常注册由 test-mcp-composite-tools / test-preset-tools 覆盖。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
};

// 1) 配置版本戳：文件改动后戳变化；缺失戳不过期（兼容旧客户端）
{
  const { fileStamp, isStale } = await import('../src/config-stamps.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-stamp-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, '{"a":1}');
  const s1 = fileStamp(file);
  ok(Boolean(s1), '有文件的戳非空');
  await new Promise((r) => setTimeout(r, 15));
  fs.writeFileSync(file, '{"a":2}');
  const s2 = fileStamp(file);
  ok(s1 !== s2, '文件改动后戳变化');
  ok(isStale(s1, s2) === true, '旧戳对不上新戳 → 过期');
  ok(isStale(s2, s2) === false, '同戳 → 未过期');
  ok(isStale('', s2) === false, '没带戳（旧客户端）→ 不过期');
  ok(isStale(s2, '') === false, '读不到当前文件 → 不过期');
  ok(fileStamp(path.join(dir, 'nope.json')) === '', '文件不存在 → 空戳');
  fs.rmSync(dir, { recursive: true, force: true });
}

// 2) 语音页：总闸/工具开关/保存条必须仍在（少量 UI 文案检查；其余改行为测试）
{
  const src = fs.readFileSync(path.resolve('plugins/dsh-genzai-sim-agi/lib/client.js'), 'utf8');
  ok(src.includes('启用语音发送'), '语音页必须有总闸卡片');
  ok(src.includes('socialV2.tools.') && src.includes('sendVoice'), '语音页必须能切「发语音」工具');
  ok(src.includes('保存并生效'), '语音设置必须能通过底部保存条写盘');
}

if (failures) { console.error(`\n${failures} 项失败`); process.exit(1); }
console.log('\n✅ test-voice-gates 通过');
