// 测试标签：gate / live / manual。
//
// 设计：test-audit.mjs 里的清单默认就是 gate；这里只维护**非 gate** 的显式标签，
// 避免把 200+ 个 gate 测试复制两份。scripts/test-test-tags.mjs 会校验：
//   · 每个 scripts/test-*.mjs 恰好一个标签（未列出的默认 gate）；
//   · gate 清单里不能出现 live/manual；
//   · 每个非 gate 标签都必须有理由。
//
// 分类规则（2026-11-11 B1）：
//   gate   = 离线/临时夹具可稳定跑，不写真实 profile/state，不发 QQ；
//   live   = 需要 DSH/SnowLuma/QQ/B站/网络/真实控制台；只分类，不在 audit 里跑；
//   manual = 需要人看界面、安装器/发布/写 profile，或环境不可控。
export const TAG_VALUES = Object.freeze(['gate', 'live', 'manual']);

// 插件目录（`plugins/dsh-genzai-sim-agi/scripts/`）的测试：68 条在总门禁里，其余 47 条由
// **插件自己的** `npm test`（`plugins/dsh-genzai-sim-agi/package.json`）覆盖。P61-R5 逐条核对后
// 只登记非 gate 的这 47 条——不把它们塞进总门禁（会把 649 条冲成 696 条，且和插件 npm test 重复跑）。
// 键用**相对仓库根的完整路径**（短名会和根 `scripts/` 里的同名测试撞车，例如
// `test-persona-layers.mjs` / `test-prompt-modules-route.mjs` 根目录也有一个 gate 版本）。
const PLUGIN_TEST_REASON = '插件自带测试：由 plugins/dsh-genzai-sim-agi/package.json 的 `test` 脚本覆盖，不进总门禁（改插件时单独 `npm test`）';
const pluginManual = (names) => Object.fromEntries(names.map((name) => [name, { tag: 'manual', reason: PLUGIN_TEST_REASON }]));

export const NON_GATE_TAGS = Object.freeze({
  ...pluginManual([
    'plugins/dsh-genzai-sim-agi/scripts/test-admin-bili-prompt.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-admin-config-api.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-align-label-api.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-align.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-automation-config-api.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-bili-automation.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-bridge-status.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-character-api.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-client-contract.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-client-scope.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-config-save-no-start.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-doctor.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-host-smoke.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-http-guard.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-kind-signals.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-memory-card-api.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-msgfeed-oid.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-persona-layers.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-persona.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-pet-api.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-pet-chat.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-platform-start-host.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-privacy.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-prompt-modules-route.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-settings-catalog.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-snowluma-install.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-store.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-subsystem-bili.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-subsystem-main-tick.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-subsystem-paint-runtime.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-subsystem-supervisor.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-subsystem-work.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-ui-build.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-ui-contrast.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-ui-render.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-update-helper-env.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-updates-pending.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-updates-version.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-updates-voice.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-updates.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-voice-health.mjs',
    'plugins/dsh-genzai-sim-agi/scripts/test-voice-progress-instance.mjs',
  ]),
  // live：真发 QQ / 需要活 DSH/SnowLuma/B站/网络/真实控制台
  'test-bili-card.mjs': { tag: 'live', reason: '真把 B站卡私聊发给 owner，需要 SnowLuma/QQ' },
  'test-bili-dynamics.mjs': { tag: 'live', reason: '需要 state/bili-dynamics-state.json 基线，来自真实桥接运行' },
  'test-bili-memory.mjs': { tag: 'live', reason: '需要真实分享素材/观看历史，空状态会直接失败' },
  'test-dsh-auth.mjs': { tag: 'live', reason: '需要正在运行的 DSH 鉴权端点' },
  'test-dsh-session-retire.mjs': { tag: 'live', reason: '需要正在运行的 DSH 会话' },
  'test-dsh-v2-wait.mjs': { tag: 'live', reason: '需要真建 qq-chat-v2 会话并向 DSH 提问' },
  'test-mcp-exec.mjs': { tag: 'live', reason: '要连 @snowluma/mcp 的 write 模式执行动作' },
  'test-mcp-safe.mjs': { tag: 'live', reason: '安全 MCP 集成校验；有活桥接时可能真正走到发送链路，默认不进门禁' },
  'test-onebot-connection.mjs': { tag: 'live', reason: '需要 SnowLuma OneBot WebSocket 网关' },
  'test-mcp-web-search.mjs': { tag: 'live', reason: '要访问真实网络搜索/抓取' },
  'test-vision-media.mjs': { tag: 'live', reason: '需要真实模型/视觉媒体配置与网络' },
  'test-voice-preview.mjs': { tag: 'live', reason: '需要 GUI 语音服务在运行' },
  'test-live-qq-preflight.mjs': { tag: 'live', reason: '需要真实 SnowLuma + 桥接 + DSH；C1 手动预检' },
  'test-live-qq-observe.mjs': { tag: 'live', reason: '读取真实桥接 state/日志；C1 手动观察' },
  'test-windows-dpapi.mjs': { tag: 'live', reason: '调用真实 Windows DPAPI（CurrentUser）；D2 手动验证' },

  // manual：安装器/发布/需要人看界面
  'test-setup-dsh-idempotent.mjs': { tag: 'manual', reason: '安装器幂等性，依赖 pnpm/dsh 环境；发布前人工跑' },
});

export function tagFor(name) {
  const key = String(name ?? '');
  const entry = NON_GATE_TAGS[key];
  return entry && (entry.tag === 'live' || entry.tag === 'manual') ? entry.tag : 'gate';
}

export function tagCounts(names = []) {
  const counts = { gate: 0, live: 0, manual: 0 };
  for (const name of names) counts[tagFor(name)] += 1;
  return counts;
}

export function nonGateCounts() {
  const counts = { live: 0, manual: 0 };
  for (const entry of Object.values(NON_GATE_TAGS)) counts[entry.tag] += 1;
  return counts;
}
