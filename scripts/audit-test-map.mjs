// 区域表：把 gate 测试按「改哪里 / 关心什么」分组，供 `test-audit.mjs --area` 用。
//
// 为什么用正则而不是逐个列文件：318 条逐个登记维护成本高，加一条测试就要改两处；
// 名字对得上就自动归组，对不上的落进 `other`（`--areas` 会显示数量，不会被悄悄漏掉）。
// 一个测试可以同时命中多个区域（例如 bridge 的 wake 测试也属于 qq）；`--area` 取并集。
//
// 新增区域：加一条 `{ id, label, pattern }`，再跑 `node scripts/test-audit-map.mjs` 门禁。
// 约束：pattern 不带 `g` 标志（避免 lastIndex 状态串味）；id 用小写短横线；label 写中文用途。
export const AREAS = Object.freeze([
  {
    id: 'docs',
    label: '文档/术语/规范/清单/编码',
    // 文档轮唯一需要的一组：术语、规范、清单、残留注释、标签门禁、映射门禁、编码。
    // P61-R2/R4：台账、标准册、三道文档收敛门禁（限长 / 单一真源 / 状态页）都归文档区。
    pattern: /(?:terminology|prompt-spec|release-manifest|comment-residue|test-tags|audit-map|encoding|md-to-plain|doc-sync|doc-links|doc-claims|personal-paths|decisions|standards|project-state|doc-size|doc-single-truth|gate-manifest|assert-baseline|script-index)/,
  },
  {
    id: 'prompt',
    label: '提示词段/类型/布局/预设/迁移/快照',
    pattern: /(?:prompt|preset|segment|layout|module|spec|snapshot|migration)/,
  },
  {
    id: 'qq',
    label: 'QQ 会话/唤醒/收尾/工具面（含 MCP 工具与黑话表情）',
    pattern: /(?:qq|mcp|social-v2|socialv2|wake|closure|greeting|fish|slang|sticker|outbox|reply-wait|blacklist|self-identity|identity-guard|presleep|token-guard|relay|private-close-gate)/,
  },
  {
    id: 'bili',
    label: 'B站/视频：选题/观看/问答/片库/高光/评论/动态/分享/作息/本地耳朵',
    // `watch(?!dog)`：turn-watchdog 是主循环卡住恢复，不是 B站 看片；
    // `(?<![a-z])bili`：reliability 里也含 "bili" 四个字母，别把可靠性测试算成 B站。
    // P54-R4/R5/R6：test-video-qa / library* / clips 都落这里，由 `video` 命中。
    // P54-R7：test-video-media-route 与 test-p54-video-ui 同样由 `video` 命中（UI 另命中 ui）。
    // P54-R8：音乐页/迁移（music*）与视频同属音视频面。
    // P54-R9：说话人分离（diarize/speaker）也归这里。
    // P54-R10：Qwen2-Audio 边车（qwen-audio）与 CLAP 标签同属音乐面。
    pattern: /(?:(?<![a-z])bili|video|music|diariz|speaker|qwen|clap|feed|watch(?!dog)|pref-|dynamic|share|night-schedule|asr|listen|gpu|lease)/,
  },
  {
    id: 'work',
    label: '工作子系统：命令表/权限/请求/文件层',
    pattern: /(?:work|command|mailbox|request|principal|capabilit|subsystem|reclaim|audio)/,
  },
  {
    id: 'main',
    label: '主循环：心跳/tick/规划闹钟/卡住恢复/wait 指标/交接看板',
    // P54-R2：turn-watchdog（卡住恢复）与 wait-metrics（wait/唤醒计数）都归主循环；
    // P54-R3：handoff-board 也一样（交接是会话寿命的一部分）。
    pattern: /(?:main|heartbeat|plan-alarm|alarm|tick|watchdog|wait-metrics|handoff)/,
  },
  {
    id: 'ui',
    label: '前端：client 构建/渲染/契约/CSS/控制台',
    // P54-R12：test-p54-ui-polish（四页视觉收束/命令表 grid/死 class 0）由 `ui` 命中。
    // P76-FIX S3：test-p76fix-voice-ui（发声页纯新架构 + 火山备选新配置）按名字同时命中 `ui` 与 `voice-pet`。
    pattern: /(?:ui|client|render|css|tab|theme|shots|console|screenshot)/,
  },
  {
    id: 'bridge',
    label: '桥接内核：回合/投递/发送/补历史/路由/HTTP',
    pattern: /(?:bridge|turn|pump|mux|send|history|lifecycle|inbound|media|route|http|json|queue|events-fallback|single-instance|legacy|integrity)/,
  },
  {
    id: 'character',
    label: '角色之家：角色卡/内心/记忆/技巧/语言模式',
    pattern: /(?:character|persona|memory|skill|card|inner|language|thoughts|emotion)/,
  },
  {
    id: 'config-security',
    label: '配置/密钥/隐私/权限/身份/加固',
    pattern: /(?:config|store|secret|dpapi|acl|privacy|security|exposure|allowlist|harden|safety|safe-fetch|safe-text|identity|sandbox|mask|owner-audit|guard|rate-limit|write-guard|auth-throttle|data-(?:inventory|home|boundary|relocate)|log-content)/,
  },
  {
    id: 'release',
    label: '发布链：清单/安装/版本/更新/bootstrap',
    pattern: /(?:release|manifest|version|install|update|bootstrap|publish|uninstall|patch|setup|node-path|bat-resolver|package-scripts|core-rev-sync)/,
  },
  {
    id: 'voice-pet',
    label: '语音包/云端语音/桌宠',
    pattern: /(?:voice|pet)/,
  },
  {
    id: 'paint',
    label: '画画子系统：队列/网关/服务/媒体/片库/工具',
    // P61-R5：画画一直没独立区域，~30 条 `test-paint-*` 全落 other（R1 审计 A19 的 57 条之一）；
    // 名字带 `paint` 就归这里。插件目录里的 test-paint-api / tools-api 也算（会同时命中 dsh-model）。
    pattern: /(?:paint)/,
  },
  {
    id: 'dsh-model',
    label: 'DSH 兼容/模型/额度/遥测/体检/端口',
    pattern: /(?:dsh|snowluma|model|token|billing|telemetry|context|limit-report|compat|doctor|port|ollama)/,
  },
  {
    id: 'mobile',
    label: '手机端：协议/加密/配对/网关/聊天/图片/安全/端到端',
    // P56：`test-mobile-*` 与 `test-p56-mobile-e2e`。模式锚定名字开头，避免误命中别的 mobile 字样。
    // P57-R4：`test-mobile-remote` 也落这里（出门连接/网段/审计/即时生效）。
    // P57-R6/R7/R8：`test-android-shell` 是安卓壳静态门禁，同属手机端。
    // P61-R5：清单里的路径现在是 `scripts/...` / `plugins/...`，锚定要用 `^|/`，别再写裸 `^test-`。
    pattern: /(?:^|\/)test-mobile-|(?:^|\/)test-p56-mobile-e2e|(?:^|\/)test-android-/,
  },
]);

export const AREA_IDS = Object.freeze(AREAS.map((area) => area.id));

/** 一条测试命中的区域 id（可能 0 个 = 落进 other，也可能多个）。 */
export function areasFor(name) {
  const text = String(name ?? '');
  return AREAS.filter((area) => area.pattern.test(text)).map((area) => area.id);
}

/** 没有被任何区域命中的测试（顺序与入参一致）。 */
export function otherOf(names) {
  return (Array.isArray(names) ? names : []).filter((name) => areasFor(name).length === 0);
}

/** 每个区域的命中数 + other 数量（命中可重叠，加起来会大于总数）。 */
export function areaCounts(names) {
  const list = Array.isArray(names) ? names : [];
  const counts = {};
  for (const area of AREAS) counts[area.id] = 0;
  for (const name of list) {
    for (const id of areasFor(name)) counts[id] = (counts[id] ?? 0) + 1;
  }
  return { counts, other: otherOf(list).length, total: list.length };
}

/**
 * 校验 `--area` 传入的区域 id。
 * 支持 `all`（不做区域筛选）；未知 id 收集到 unknown 里由调用方报错。
 */
export function resolveAreaIds(rawIds) {
  const ids = new Set();
  const unknown = [];
  for (const raw of Array.isArray(rawIds) ? rawIds : []) {
    const id = String(raw ?? '').trim().toLowerCase();
    if (!id) continue;
    if (id === 'all' || id === 'other' || AREA_IDS.includes(id)) ids.add(id);
    else unknown.push(id);
  }
  return { ids, unknown };
}
