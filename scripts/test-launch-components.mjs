// @domain release
// 一键启动/停止的接线契约：UI 入口、语音分支、结构化失败码必须同时存在。
// 只读源码，不启动任何服务（真正的启动行为由集成环境手测）。
//
// 2026-11-10：删除旧的 PLATFORM_DISABLED 断言。2026-11-07 起 platforms.start.* 只表示
// 「插件加载时是否自动拉起」，手动「一键启动」明确不受它影响（lib/routes/bridge.js 的
// start-all / start-selected；lib/services/runtime-control.js 的 startSchedulerNow({manual:true})）。
// 不要为了让这条旧断言绿而重新引入会拦住手动启动的闸门。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const index = fs.readFileSync(path.join(root, 'plugins/dsh-genzai-sim-agi/lib/index.js'), 'utf8');
const launchService = fs.readFileSync(path.join(root, 'plugins/dsh-genzai-sim-agi/lib/services/launch.js'), 'utf8');
const startupService = fs.readFileSync(path.join(root, 'plugins/dsh-genzai-sim-agi/lib/services/startup.js'), 'utf8');
const bridgeRoute = fs.readFileSync(path.join(root, 'plugins/dsh-genzai-sim-agi/lib/routes/bridge.js'), 'utf8');
const backend = [index, launchService, startupService, bridgeRoute].join('\n');

for (const action of ['start-selected', 'stop-selected']) {
  assert.ok(backend.includes(action), `后端必须支持 ${action}`);
}
assert.ok(backend.includes('NO_COMPONENTS'), '空选择必须返回结构化错误');
assert.ok(backend.includes('VOICE_BRIDGE_DOWN'), '语音依赖桥接必须返回可行动错误');
// 旧断言「平台开关关闭必须返回 PLATFORM_DISABLED」已删除：见文件头的 2026-11-07 语义说明。
assert.ok(backend.includes("'QQ（含 SnowLuma）'"), '启动项标签必须包含 SnowLuma');
assert.ok(backend.includes("stopSchedulerNow"), '一键停止必须能停 B站生物钟');
// P36-R3：桌宠进进程卡；停止顺序 本地语音 → 桌宠 → QQ → B站（桥接最后停，避免孤儿进程）。
assert.ok(backend.includes("['voice', 'pet', 'qq', 'bili']"), '停止顺序必须先语音/桌宠，再桥接');
assert.ok(backend.includes("'pet'"), '桌宠必须能进一键启动列表');
assert.ok(backend.includes('PET_NOT_INSTALLED') && backend.includes('PET_ELECTRON_MISSING'), '桌宠失败要给可行动的错误码');

// UI 入口/按钮/失败提示由 scripts/test-ui-contract.mjs 直接渲染 OverviewTab/Shell 断言（B2 去脆化）；
// 启动/停止行为由 plugins/dsh-genzai-sim-agi/scripts/test-service-launch.mjs 覆盖。
console.log('✅ 一键启动/停止接线通过');
