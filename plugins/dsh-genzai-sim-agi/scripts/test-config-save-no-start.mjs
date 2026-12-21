// 回归：保存配置不能把本来没在跑的桥接“顺手”启动。
// 2026-11-14 现象：点「保存并生效」会无条件走 restart()（stop→start），
// 桥接没跑时也被拉起来，用户看到的是“保存设置意外激活”。
import assert from 'node:assert/strict';
import { restartBridgeIfRunning } from '../lib/bridge-restart.js';

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
};

// 1) 没在跑：只写盘，不重启、不启动
{
  let restarted = 0;
  const notes = [];
  const result = await restartBridgeIfRunning({
    bridgeStatus: async () => ({ running: false }),
    restartBridge: async () => { restarted += 1; return { ok: true }; },
    currentDshUrl: () => 'http://127.0.0.1:9999',
    notes,
  });
  ok(result.ok === true, '未运行：返回 ok');
  ok(result.skipped === 'not-running', '未运行：返回 skipped=not-running');
  ok(restarted === 0, '未运行：绝不调用 restartBridge');
  ok(notes.length === 1 && /不会自动启动/.test(notes[0]), '未运行：给用户一句“不会自动启动”');
}

// 2) 在跑：正常重启
{
  const calls = [];
  const result = await restartBridgeIfRunning({
    bridgeStatus: async () => ({ running: true }),
    restartBridge: async (options) => { calls.push(options); return { ok: true, restarted: true }; },
    currentDshUrl: () => 'http://127.0.0.1:9999',
  });
  ok(result.ok === true && result.restarted === true, '在跑：重启成功');
  ok(calls.length === 1 && calls[0].dshWebUrl === 'http://127.0.0.1:9999', '在跑：传入当前 DSH 地址');
}

// 3) 读不到状态：按未运行处理，失败关闭
{
  let restarted = 0;
  const result = await restartBridgeIfRunning({
    bridgeStatus: async () => { throw new Error('probe failed'); },
    restartBridge: async () => { restarted += 1; return { ok: true }; },
  });
  ok(result.skipped === 'not-running', '状态读取失败：按未运行处理');
  ok(restarted === 0, '状态读取失败：不启动桥接');
}

if (failures) {
  console.error(`\n❌ test-config-save-no-start 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-config-save-no-start 通过');
