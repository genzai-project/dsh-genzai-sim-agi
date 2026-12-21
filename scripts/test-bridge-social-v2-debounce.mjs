// M-6 回归：social-v2 热路径落盘去抖 + 关键路径 flush。
//
// 旧行为：每条入站消息/拍一拍/发送回执都会同步 stringify 整份状态并写盘+rename；
// 群多、消息密时 IO 抖动。新行为：热路径 1.5s 合并；退出/关键路径前必须 flush。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const KEY = 'group:456';
const h = await bridgeHarness();
try {
  const file = path.join(h.temp, 'state', 'social-v2.json');
  // 启动时 loadSocialV2State 会落一次盘；记下基线内容。
  const baseline = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  h.appendSocialV2Message(KEY, '甲', '第一条', '第一条', false, false, 'm1');
  h.appendSocialV2Message(KEY, '乙', '第二条', '第二条', false, false, 'm2');
  // 给去抖窗口留一点时间：文件应仍是基线（没有同步写）。
  await new Promise((r) => setTimeout(r, 150));
  const during = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  assert.equal(during, baseline, '去抖窗口内不应同步写盘');
  assert.equal(during.includes('第一条'), false);

  // flush 后必须全部落盘。
  h.flushSocialV2State();
  const flushed = JSON.parse(fs.readFileSync(file, 'utf8'));
  const texts = (flushed.conversations?.[KEY]?.unread ?? []).map((m) => m.text);
  assert.ok(texts.includes('第一条') && texts.includes('第二条'), 'flush 后两条消息都必须在文件里');

  // 关键路径的“立即写”也要能把待写状态一起落盘（saveSocialV2State 会取消定时器）。
  h.appendSocialV2Message(KEY, '丙', '第三条', '第三条', false, false, 'm3');
  h.saveSocialV2State();
  const immediate = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok((immediate.conversations?.[KEY]?.unread ?? []).some((m) => m.text === '第三条'),
    '立即保存必须包含待写消息');
} finally {
  await h.close();
}

// NF-2：所有退出路径都必须 flush（SIGINT/SIGTERM/uncaughtException/exit）。
// 这条只能在源码层断言：真正的 handler 只在进程退出时执行，单元测试无法触发（也不该触发）。
{
  const source = fs.readFileSync(path.resolve('src/bridge.js'), 'utf8');
  const paths = [
    ['SIGINT', /process\.on\('SIGINT'[\s\S]*?flushSocialV2OnExit\(\)/],
    ['SIGTERM', /process\.on\('SIGTERM'[\s\S]*?flushSocialV2OnExit\(\)/],
    ['uncaughtException', /process\.on\('uncaughtException'[\s\S]*?flushSocialV2OnExit\(\)/],
    ['exit', /process\.on\('exit'[\s\S]*?flushSocialV2OnExit\(\)/],
  ];
  for (const [label, pattern] of paths) {
    assert.match(source, pattern, `${label} 退出路径必须 flush socialV2 去抖状态（M-6/NF-2）`);
  }
}

console.log('bridge social-v2 debounce tests OK');
