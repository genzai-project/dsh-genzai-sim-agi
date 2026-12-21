// QQ scoped 工具限制：deny 标记被重注册冲掉后，tools/change 必须补装；
// 但每次 restrict() 都会 append 一层限制，补装不能只加不卸（P36 卡顿根因）。
//
// P36 契约：
//   · 一次 pass 用**批量** deny 下发（1 次 restrict，不是工具数量次）；
//   · 新层装好后卸掉旧层，限制层数不随 tools/change 增长；
//   · tools/change 先合并 200ms 内的连发；自己触发的同步 change 只跟一轮。
import assert from 'node:assert/strict';
import { apply, allowedToolFor } from '../plugins/dsh-genzai-sim-agi/qq-tool-restrict.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// P71-S8：DSH 0.3.0 profile 启用 CUA 后，cua_run_code/cua 是 Agent 可能拿到的原生工具名；
// 放进“已知名字”集合，QQ 的隐藏名单（QQ_EXTRA_HIDDEN 含 CUA）仍然一次批量下发。
const available = new Set(['bash', 'mcp__genzai__bili_cli', 'mcp__genzai__video_cli', 'cua_run_code', 'cua']);
const layers = []; // 每层是 Set(name)，模拟 DSH 的限制层
const allNames = () => new Set(layers.flatMap((layer) => (layer.disposed ? [] : [...layer.names])));
const stats = { calls: 0, batchCalls: 0, perToolCalls: 0, lastDeny: [], disposed: 0 };
let listener;
let guard;
let syncChange = true;

const originalError = console.error;
console.error = () => {};
try {
  apply({
    on(event, callback) {
      assert.equal(event, 'tools/change');
      listener = callback;
    },
    tools: {
      view() {
        return { restrictableNames: new Set(available) };
      },
      restrict(filter) {
        const deny = filter?.deny;
        assert.ok(Array.isArray(deny), 'restrict 必须收到 deny 数组');
        stats.calls += 1;
        stats.lastDeny = deny;
        if (deny.length === 1) stats.perToolCalls += 1;
        else stats.batchCalls += 1;
        // 模拟 DSH：任何一个未知名字都会让整次 restrict 抛错。
        for (const name of deny) if (!available.has(name)) throw new Error(`unknown global tool: ${name}`);
        const layer = { names: new Set(deny), disposed: false };
        layers.push(layer);
        if (syncChange) listener?.(); // restrict 同步触发 tools/change（P22 踩过递归）
        return () => {
          if (layer.disposed) return;
          layer.disposed = true;
          stats.disposed += 1;
        };
      },
      guard(callback) { guard = callback; },
    },
  });
} catch (error) {
  console.error = originalError;
  throw error;
}

const denied = allNames();
assert.ok(denied.has('bash'), '启动时已存在的危险工具要限制');
assert.equal(denied.has('pwsh'), false, '尚不存在的工具先跳过');
assert.ok(denied.has('mcp__genzai__bili_cli'), 'bili_cli 必须从 QQ 工具表隐藏');
assert.ok(denied.has('mcp__genzai__video_cli'), 'video_cli 必须从 QQ 工具表隐藏');
assert.ok(stats.batchCalls >= 1, '首次下发必须走批量 restrict');
assert.equal(stats.perToolCalls, 0, '已知名字要一次批量下发，不能逐工具 restrict');
assert.ok(stats.lastDeny.length >= 2, `批量 deny 应覆盖所有已知隐藏项（实际 ${stats.lastDeny.length}）`);

// 同步 change 只跟一轮；等它收口后不能无限自我唤醒。
await sleep(700);
const callsAfterSettle = stats.calls;
await sleep(500);
assert.equal(stats.calls, callsAfterSettle, '自触发的 tools/change 不能无限补装');
assert.ok(stats.calls < 10, `事件重试必须有界（实际 ${stats.calls} 次）`);
assert.ok(layers.filter((layer) => !layer.disposed).length <= 2,
  `限制层数必须保持恒定，不能随 change 增长（实际 ${layers.filter((layer) => !layer.disposed).length} 层）`);

// 模拟 MCP 重连：工具重新注册，deny 标记被冲掉，然后 DSH 发 tools/change。
for (const layer of layers) layer.names.clear();
stats.disposed = 0;
listener();
await sleep(500);
const restored = allNames();
assert.ok(restored.has('bash'), '重注册后 tools/change 要把 bash 补回来');
assert.ok(restored.has('mcp__genzai__bili_cli'), '重注册后 bili_cli 仍被隐藏');
assert.ok(restored.has('mcp__genzai__video_cli'), '重注册后 video_cli 仍被隐藏');
assert.ok(stats.disposed >= 1, '补装新层后要卸掉旧层（否则层数会无限增长）');

// 连发 five 次 change：合并后层数仍有界。
for (let i = 0; i < 5; i += 1) { listener(); await sleep(30); }
await sleep(700);
assert.ok(layers.filter((layer) => !layer.disposed).length <= 2,
  `连发 change 后限制层数仍有界（实际 ${layers.filter((layer) => !layer.disposed).length} 层）`);

// 晚注册：新工具出现后，change 也要补装。
available.add('pwsh');
listener();
await sleep(500);
assert.ok(allNames().has('pwsh'), '晚注册的全局危险工具要补装限制');

// guard 口径不变。
assert.match(guard({ name: 'future_untrusted_tool' }), /白名单/);
assert.match(guard({ name: 'mcp__genzai__bili_cli' }), /B站 专用/);
assert.match(guard({ name: 'mcp__genzai__video_cli' }), /只给主循环\/B站/);
assert.match(guard({ name: 'mcp__genzai__home_skill_admin' }), /只给主循环/);
assert.equal(typeof guard({ name: 'mcp__genzai__home_language_mode' }), 'string');
assert.equal(typeof guard({ name: 'todo_write' }), 'string');
assert.match(guard({ name: 'mcp__web-search-safe__fixture' }), /白名单/);
assert.equal(allowedToolFor('mcp__genzai__bili_cli'), false, 'allowedToolFor 与 guard 同源');
assert.equal(allowedToolFor('mcp__genzai__video_cli'), false, 'video_cli 与 guard 同源');
assert.equal(allowedToolFor('mcp__genzai__qq_read'), true);

console.error = originalError;
console.log(`✅ QQ 工具限制补装/层数回归通过（restrict ${stats.calls} 次，批量 ${stats.batchCalls}，逐工具 ${stats.perToolCalls}，已卸 ${stats.disposed} 层）`);
