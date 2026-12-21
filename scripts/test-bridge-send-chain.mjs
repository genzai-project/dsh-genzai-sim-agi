// M-7 回归：发送链必须按会话 key 拆开。
//
// 旧实现是一条全局 sendChain：群 A 的发送在等网关/限速时，群 B 的消息也只能排队，
// 多群洪峰会出现「另一个群明明没事却半天发不出去」。新实现同一 key 保序、跨 key 并行。
import assert from 'node:assert/strict';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const waitFor = async (fn, timeoutMs = 1000) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 5));
  }
  return false;
};

const h = await bridgeHarness({ config: { allow: { private: ['123'], groups: ['456', '789'] } } });
try {
  // 让 group:456 的第一条卡在“网关”里，group:789 必须能先发完。
  let release456 = null;
  const started = [];
  const finished = [];
  h.bot.sendGroupMessage = async (id) => {
    started.push(String(id));
    if (String(id) === '456') await new Promise((resolve) => { release456 = resolve; });
    finished.push(String(id));
  };
  const p456 = h.sendToQQ('group:456', 'A');
  assert.equal(await waitFor(() => started.includes('456')), true, 'group:456 应已开始发送并卡住');
  const p789 = h.sendToQQ('group:789', 'B');
  const crossKey = await Promise.race([
    p789.then(() => 'done'),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 800)),
  ]);
  assert.equal(crossKey, 'done', 'group:789 不应被 group:456 的发送阻塞');
  assert.ok(finished.includes('789') && !finished.includes('456'), '跨会话已完成、被卡住的那个还没完成');
  release456();
  await p456;
  assert.ok(finished.includes('456'));

  // 同一 key 仍然严格保序。
  const order = [];
  h.bot.sendGroupMessage = async (id, text) => {
    order.push(String(text));
    await new Promise((r) => setTimeout(r, 10));
  };
  await Promise.all([h.sendToQQ('group:456', 'X'), h.sendToQQ('group:456', 'Y')]);
  assert.deepEqual(order, ['X', 'Y'], '同一会话的两条必须按调用顺序发送');

  // NF-4：M-7 拆链后 sendDelayMs 只作用于同 key；这里补跨 key 的全局最小间隔。
  // 只间隔「开始发送」，不等待前一条完成（M-7 的跨 key 不阻塞仍然成立）。
  {
    h.cfg.sendDelayMs = 120;
    const starts = [];
    h.bot.sendGroupMessage = async () => { starts.push(Date.now()); };
    await Promise.all([
      h.sendToQQ('group:456', 'A1'),
      h.sendToQQ('group:789', 'B1'),
      h.sendToQQ('group:456', 'A2'),
    ]);
    const sorted = [...starts].sort((a, b) => a - b);
    assert.equal(sorted.length, 3, '三条消息都必须发出去');
    for (let i = 1; i < sorted.length; i += 1) {
      assert.ok(sorted[i] - sorted[i - 1] >= 80,
        `跨 key 的发送开始时间必须被全局闸拉开（第 ${i} 个间隔 ${sorted[i] - sorted[i - 1]}ms）`);
    }

    // sendDelayMs=0 = 关闭全局闸（保留用户「不要节流」的显式选择）。
    h.cfg.sendDelayMs = 0;
    starts.length = 0;
    await Promise.all([h.sendToQQ('group:456', 'C1'), h.sendToQQ('group:789', 'D1')]);
    assert.ok(Math.max(...starts) - Math.min(...starts) < 120,
      'sendDelayMs=0 时不应再等全局槽');
  }
} finally {
  await h.close();
}

console.log('bridge send-chain tests OK');
