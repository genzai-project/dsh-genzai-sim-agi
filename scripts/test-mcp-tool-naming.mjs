// P40-R3：工具命名契约（静态，不需要 DSH/网络）。
//
// 钉住四件事：
//   1. 前缀只有两种：`mcp__genzai__`（主服务）/ `mcp__paint__`（画画）；
//   2. 代码/脚本/插件/preset 里不再出现旧前缀（白名单只有“故意的历史夹具/负向断言”）；
//   3. preset 的 MCP 行：serverName ∈ {genzai, paint}、行 id = mcp-<serverName>、无重复、入口存在；
//   4. 名单（src/tool-scope.js）与服务端注册的工具一一对应；每个 profile 的可见数与基线一致。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadPresetYaml } from './preset-yaml.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scope = await import(pathToFileURL(path.join(ROOT, 'src', 'tool-scope.js')).href);

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
};

// ── 1. 前缀契约 ───────────────────────────────────────────────────────────
ok(scope.MCP_PREFIX === 'mcp__genzai__', '主服务前缀 = mcp__genzai__', scope.MCP_PREFIX);
ok(scope.PAINT_TOOL_PREFIX === 'mcp__paint__', '画画前缀 = mcp__paint__', scope.PAINT_TOOL_PREFIX);
ok(scope.MCP_SERVER_NAME === 'genzai' && scope.PAINT_SERVER_NAME === 'paint', '服务名 = genzai / paint');

// ── 2. 静态扫描：旧前缀/旧服务名（代码 + 当前文档） ─────────────────────────
{
  // 这些文件“故意”提到旧名字：历史夹具模拟旧安装、负向断言证明旧名已退役、legacy 清理名单、
  // 迁移表/历史计划/历史 case/CHANGELOG。除此之外，当前代码与文档都必须是新名字。
  const ALLOW = new Set([
    'scripts/test-mcp-tool-naming.mjs',
    'scripts/check-old-tool-names.mjs',
    'scripts/test-setup-dsh-idempotent.mjs',
    'scripts/test-audit-setup.mjs',
    'scripts/test-dsh-health.mjs',
    'scripts/test-agent-preset-patches.mjs',
    'scripts/test-qq-tool-restrict-events.mjs',
    'src/dsh-health.js',
    'scripts/setup-dsh.mjs',
  ]);
  const allowedDoc = (rel) => rel === 'CHANGELOG.md'
    || rel === 'docs/SESSION-BRIEF.md'
    || rel === 'docs/ROUNDS.md'
    || rel === 'docs/TOOL-NAMING.md'
    || /^docs\/P\d+-PLAN\.md$/.test(rel)
    || rel.startsWith('docs/cases/');
  const FORBIDDEN = [
    /mcp__snowluma(?:-host)?__/,
    /mcp__web-search-safe__/,
    /\bsnowluma_status\b/,
    /\bmcp-snowluma-host\b/,
    /\bmcp-web-search-safe\b/,
    /\bmcp-host-server\b/,
    /serverName:\s*snowluma\b/,
    /id:\s*mcp-snowluma\b/,
    /src[/\\]mcp-host-server\.js/,
    /src[/\\]mcp-web-search-safe\.js/,
  ];
  const roots = ['src', 'scripts', 'plugins', 'dsh', 'roles', 'docs'];
  const extraFiles = ['AGENTS.md', 'CONTRIBUTING.md', 'RULES.md', 'README.md', 'README.en.md', 'CHANGELOG.md'];
  const exts = /\.(js|mjs|cjs|yml|yaml|md)$/i;
  const hits = [];
  const checkFile = (full) => {
    const rel = path.relative(ROOT, full).replace(/\\/g, '/');
    if (ALLOW.has(rel) || allowedDoc(rel)) return;
    fs.readFileSync(full, 'utf8').split(/\r?\n/).forEach((line, index) => {
      for (const re of FORBIDDEN) {
        if (re.test(line)) hits.push(`${rel}:${index + 1} ${line.trim().slice(0, 120)}`);
      }
    });
  };
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (exts.test(entry.name)) checkFile(full);
    }
  };
  for (const rel of roots) walk(path.join(ROOT, rel));
  for (const rel of extraFiles) {
    const full = path.join(ROOT, rel);
    if (fs.existsSync(full)) checkFile(full);
  }
  ok(hits.length === 0, '代码与当前文档里没有旧前缀（白名单除外）', hits.slice(0, 6).join('；'));
}

// ── 3. preset 契约 ─────────────────────────────────────────────────────────
{
  const dir = path.join(ROOT, 'dsh', 'agent-presets');
  const presets = fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  ok(presets.includes('genzai-main') && presets.includes('qq-chat-v2'), `预设目录 ${presets.length} 个`);
  // P80-S6：第三个服务 = game（src/mcp-game-server.js，工具前缀 mcp__game__）。
  const allowedServers = new Set([scope.MCP_SERVER_NAME, scope.PAINT_SERVER_NAME, scope.GAME_SERVER_NAME]);
  for (const preset of presets) {
    const file = path.join(dir, preset, 'agent.cordis.yml');
    if (!fs.existsSync(file)) continue;
    const rows = loadPresetYaml(fs.readFileSync(file, 'utf8'));
    const mcp = rows.filter((row) => row.name === '@deepseek-ai/dsh-mcp-client');
    ok(mcp.length >= 1, `${preset}: 至少一行 MCP 客户端`);
    const servers = mcp.map((row) => row.config?.serverName);
    ok(servers.every((name) => allowedServers.has(name)), `${preset}: serverName 只用 genzai/paint/game`, servers.join(','));
    ok(new Set(servers).size === servers.length, `${preset}: 没有重复 serverName`, servers.join(','));
    ok(mcp.every((row) => row.id === `mcp-${row.config?.serverName}`), `${preset}: 行 id = mcp-<serverName>`,
      mcp.map((row) => `${row.id}→${row.config?.serverName}`).join(','));
    ok(servers.includes(scope.MCP_SERVER_NAME), `${preset}: 挂了主服务 genzai`, servers.join(','));
    ok(!rows.some((row) => /^mcp-snowluma/.test(String(row.id ?? ''))), `${preset}: 没有旧 mcp-snowluma 行`);
  }
}

// ── 4. 名单 ↔ 注册 对账 ────────────────────────────────────────────────────
{
  const registered = new Map();
  const parse = (rel) => {
    const source = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    // P76-S2：home_capability 用 registerTool(zod loose schema) 注册以保留未知字段交给宿主严格拒绝；同样计入对账。
    return [...source.matchAll(/server\.(?:tool|registerTool)\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
  };
  // P73-S4：7 个核心 wx_* 工具在独立模块 src/mcp-wechat-tools.js 注册，同样计入主服务注册清单。
  registered.set(scope.MCP_SERVER_NAME, [...parse('src/mcp-snowluma-safe.js'), ...parse('src/mcp-wechat-tools.js')]);
  registered.set(scope.PAINT_SERVER_NAME, parse('src/mcp-paint-server.js'));
  // P80-S6：游戏服务自己的 10 个工具（游戏面 preset 挂 mcp-game）。
  registered.set(scope.GAME_SERVER_NAME, parse('src/mcp-game-server.js'));

  const main = new Set(registered.get(scope.MCP_SERVER_NAME));
  const listedMain = [
    ...scope.QQ_TOOL_NAMES, ...scope.WX_TOOL_NAMES, ...scope.BILI_TOOL_NAMES, ...scope.VIDEO_TOOL_NAMES, ...scope.HOME_TOOL_NAMES,
    ...scope.GATEWAY_TOOL_NAMES, ...scope.WEB_TOOL_NAMES,
  ].map((name) => name.slice(scope.MCP_PREFIX.length));
  // P73-S6：18 个 wx_*（S4 的 7 个核心 + S6 的 11 个富媒体/语音/朋友圈）与 home_wechat_note 已全部真实注册；
  // P74-S5 R14：新增第 19 个 wx_*（wx_wait_for_messages，统一聊天等待）；PLANNED_WECHAT 归零。
  const WECHAT_CORE_REGISTERED = [
    'wx_status', 'wx_list_chats', 'wx_get_history', 'wx_get_chat_members', 'wx_reply', 'wx_send_message', 'wx_mark_read',
    'wx_wait_for_messages',
    'wx_get_message_images', 'wx_list_stickers', 'wx_send_sticker', 'wx_collect_sticker', 'wx_send_image',
    'wx_transcribe_voice', 'wx_send_voice', 'wx_list_moments', 'wx_like_moment', 'wx_comment_moment', 'wx_publish_moment',
    'home_wechat_note',
  ];
  const PLANNED_WECHAT = [];
  const missingInList = [...main].filter((name) => !listedMain.includes(name));
  const missingInServer = listedMain.filter((name) => !main.has(name) && !PLANNED_WECHAT.includes(name));
  ok(missingInList.length === 0, '主服务注册的工具都在名单里', missingInList.join(','));
  ok(missingInServer.length === 0, '名单里的工具都在主服务注册（无待注册计划工具）', missingInServer.join(','));
  ok(WECHAT_CORE_REGISTERED.every((name) => main.has(name)),
    'S4 的 7 个核心 wx_* + S6 的 11 个富媒体/语音/朋友圈 wx_* + R14 的 wx_wait_for_messages + home_wechat_note 共 20 个已在主服务真实注册',
    WECHAT_CORE_REGISTERED.filter((name) => !main.has(name)).join(','));
  ok(PLANNED_WECHAT.length === 0 && scope.WX_TOOL_NAMES.length === 19,
    'S6 后 PLANNED_WECHAT 11→0，R14 新增 1 个：19 个 wx_* 全部已注册');

  const paint = new Set(registered.get(scope.PAINT_SERVER_NAME));
  ok(paint.size === 4 && ['paint_status', 'paint_image', 'paint_video', 'paint_music'].every((name) => paint.has(name)),
    '画画服务 4 个工具', [...paint].join(','));

  // P80-S6：游戏服务 = 10 个工具，名字与 tool-scope 的 GAME_TOOL_NAMES 一一对应。
  const game = new Set(registered.get(scope.GAME_SERVER_NAME));
  ok(game.size === 10 && [...game].every((name) => scope.GAME_TOOL_NAMES.includes(`${scope.GAME_TOOL_PREFIX}${name}`)),
    '游戏服务 10 个工具与 GAME_TOOL_NAMES 一致', [...game].join(','));
  ok([...game].every((name) => name.startsWith('game_')), '游戏工具统一 game_ 前缀（名字里不带产品名）', [...game].join(','));

  const allNames = [
    ...[...main].map((name) => `${scope.MCP_PREFIX}${name}`),
    ...[...paint].map((name) => `${scope.PAINT_TOOL_PREFIX}${name}`),
    ...[...game].map((name) => `${scope.GAME_TOOL_PREFIX}${name}`),
  ];
  const bad = allNames.filter((name) => !/^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+$/.test(name) || name.length > 64);
  ok(bad.length === 0, '工具名符合 DSH 契约（字符集/≤64）', bad.join(','));
}

// ── 5. 每个 profile 的可见数与基线一致 ─────────────────────────────────────
{
  const registry = [
    ...scope.QQ_TOOL_NAMES, ...scope.WX_TOOL_NAMES, ...scope.BILI_TOOL_NAMES, ...scope.VIDEO_TOOL_NAMES, ...scope.HOME_TOOL_NAMES,
    ...scope.GATEWAY_TOOL_NAMES, ...scope.WEB_TOOL_NAMES,
    `${scope.PAINT_TOOL_PREFIX}paint_status`, `${scope.PAINT_TOOL_PREFIX}paint_image`,
    `${scope.PAINT_TOOL_PREFIX}paint_video`, `${scope.PAINT_TOOL_PREFIX}paint_music`,
  ];
  // P40-R1 基线（改名前）对照：qq 56 → 53，差异三项都说明了——
  // ① 网关探活从“QQ 前缀放行但不注册”改成“显式拒绝”（-1）；
  // ② 名单里两条早被删掉的黑话工具（qq_slang_query/submit）是僵尸条目，R3 清掉（-2）。
  // main/bili/paint/work/dev 与基线一致。
  // P41-R4：QQ 交付工具 `qq_send_file` 新增一个（53 → 54）。
  // P46-R3：主循环新增 `home_console_say`（main 14 → 15）；QQ/B站/画画/工作/开发都不可见。
  // P53-R3：新增 `video_cli`（main 15 → 16、bili 15 → 16）；只给主循环/B站。
  // P54-R14：新增 `home_music`（main 16 → 17、bili 16 → 17）；只给主循环/B站。
  // P55-R5：新增 `home_qq_note`（main 17 → 18、qq 54 → 55）；只给主循环/QQ。
  // P56-R6b：新增 `home_mobile_send`（main 18 → 19）；只给主循环。
  // P66-R21：新增 `home_pet`（main 19 → 20）；只给主循环。
  // P67-S3：新增 `home_eye`（main 20 → 21）；只给主循环。
  const EXPECTED = {
  // P73-S2：home_wechat_note 加给 main（21→22）；新增 wechat 31（18 wx_* + 11 受限 home_* + 2 只读 web）。
  // P74-R4：home_memory_access 开放给普通 QQ/微信会话（submit/list 自己的）：qq 55→56、wechat 31→32。
  // P74-S5 R14：微信新增 wx_wait_for_messages（统一聊天等待）→ wechat 32→33。
  // P76-S2：主循环新增唯一统一能力入口 home_capability（只给 main）→ main 22→23。
  // P80-S6：主循环新增 home_game（只给 main）→ main 23→24；game 面可见 game_* 10 个（不属于 genzai 主服务 registry，见下）。
    main: 24, qq: 55, wechat: 33, bili: 17, paint: 16,
    work: 11, 'work-safe': 11, 'work-danger': 11, dev: 2,
  };
  for (const [profile, expected] of Object.entries(EXPECTED)) {
    const test = profile === 'qq' ? scope.qqAllowedToolFor : (name) => scope.allowedToolFor(profile, name);
    const visible = registry.filter((name) => test(name)).length;
    ok(visible === expected, `${profile}: 可见 ${visible}（基线 ${expected}）`);
  }
}

assert.ok(scope.PROFILES.length >= 7, 'profile 清单未丢');
// P53-R3：新增 video_cli 要换代；描述 ≤180 字（P50 教训），且只给 main/bili。
{
  const source = fs.readFileSync(path.join(ROOT, 'src', 'mcp-snowluma-safe.js'), 'utf8');
  const match = /server\.tool\(\s*['"]video_cli['"]\s*,\s*'([^']*)'/.exec(source);
  ok(Boolean(match), 'MCP 注册了 video_cli');
  ok(match && match[1].length >= 6 && match[1].length <= 180, `video_cli 描述 ${match?.[1]?.length ?? 0} 字（≤180）`);
// P76-S2：新增主循环工具 home_capability → 15→16；P80-S6：新增 home_game → 16→17。
ok(scope.TOOL_GENERATION === 17, 'P80-S6 游戏面入口：工具代际 = 17');
  ok(scope.VIDEO_TOOL_NAMES.includes('mcp__genzai__video_cli'), 'video_cli 在 VIDEO_TOOL_NAMES');
  ok(scope.VIDEO_TOOL_NAMES.every((name) => scope.allowedToolFor('main', name) && scope.allowedToolFor('bili', name)),
    'video_cli 对 main/bili 可见');
  for (const profile of ['paint', 'work', 'work-safe', 'work-danger', 'dev']) {
    ok(scope.VIDEO_TOOL_NAMES.every((name) => !scope.allowedToolFor(profile, name)), `${profile} 看不到 video_cli`);
  }
  ok(scope.VIDEO_TOOL_NAMES.every((name) => !scope.qqAllowedToolFor(name)), 'QQ 看不到 video_cli');
}
// P54-R14：home_music 只给 main/bili；描述 ≤220 字；有 status/deep/speak/stop 四动作。
{
  const source = fs.readFileSync(path.join(ROOT, 'src', 'mcp-snowluma-safe.js'), 'utf8');
  const match = /server\.tool\(\s*['"]home_music['"]\s*,\s*'([^']*)'/.exec(source);
  ok(Boolean(match), 'MCP 注册了 home_music');
  ok(match && match[1].length >= 6 && match[1].length <= 220, `home_music 描述 ${match?.[1]?.length ?? 0} 字（≤220）`);
  ok(source.includes("action: z.enum(['status', 'deep', 'speak', 'stop'])"), 'home_music 四动作');
  ok(scope.HOME_TOOL_NAMES.includes('mcp__genzai__home_music'), 'home_music 在 HOME_TOOL_NAMES');
  ok(scope.allowedToolFor('main', 'mcp__genzai__home_music') && scope.allowedToolFor('bili', 'mcp__genzai__home_music'),
    'home_music 对 main/bili 可见');
  for (const profile of ['paint', 'work', 'work-safe', 'work-danger', 'dev']) {
    ok(!scope.allowedToolFor(profile, 'mcp__genzai__home_music'), `${profile} 看不到 home_music`);
  }
  ok(!scope.qqAllowedToolFor('mcp__genzai__home_music'), 'QQ 看不到 home_music');
}
// P55-R5：home_qq_note 只给 main/qq；描述 ≤220 字；有 list/read/write/append/remove 五动作。
{
  const source = fs.readFileSync(path.join(ROOT, 'src', 'mcp-snowluma-safe.js'), 'utf8');
  const match = /server\.tool\(\s*['"]home_qq_note['"]\s*,\s*'([^']*)'/.exec(source);
  ok(Boolean(match), 'MCP 注册了 home_qq_note');
  ok(match && match[1].length >= 6 && match[1].length <= 220, `home_qq_note 描述 ${match?.[1]?.length ?? 0} 字（≤220）`);
  ok(source.includes("action: z.enum(['list', 'read', 'write', 'append', 'remove'])"), 'home_qq_note 五动作');
  ok(scope.HOME_TOOL_NAMES.includes('mcp__genzai__home_qq_note'), 'home_qq_note 在 HOME_TOOL_NAMES');
  ok(scope.allowedToolFor('main', 'mcp__genzai__home_qq_note'), '主循环可见 home_qq_note');
  ok(scope.qqAllowedToolFor('mcp__genzai__home_qq_note'), 'QQ 可见 home_qq_note');
  for (const profile of ['bili', 'paint', 'work', 'work-safe', 'work-danger', 'dev']) {
    ok(!scope.allowedToolFor(profile, 'mcp__genzai__home_qq_note'), `${profile} 看不到 home_qq_note`);
  }
}
// P56-R6b：home_mobile_send 只给主循环；描述 ≤220 字；有 list/send/recent/status 四动作；无路径参数。
{
  const source = fs.readFileSync(path.join(ROOT, 'src', 'mcp-snowluma-safe.js'), 'utf8');
  const match = /server\.tool\(\s*['"]home_mobile_send['"]\s*,\s*'([^']*)'/.exec(source);
  ok(Boolean(match), 'MCP 注册了 home_mobile_send');
  ok(match && match[1].length >= 6 && match[1].length <= 220, `home_mobile_send 描述 ${match?.[1]?.length ?? 0} 字（≤220）`);
  ok(source.includes("action: z.enum(['list', 'send', 'recent', 'status'])"), 'home_mobile_send 四动作');
  ok(source.includes("readMobileDeliveryHost(dataPaths().home)"), 'home_mobile_send 读 host.json 用数据根');
  const toolBlock = source.slice(source.indexOf("'home_mobile_send'"), source.indexOf("'home_language_mode'"));
  ok(!/path:\s*z\.string\(\)/.test(toolBlock), 'home_mobile_send 没有路径参数');
  ok(scope.HOME_TOOL_NAMES.includes('mcp__genzai__home_mobile_send'), 'home_mobile_send 在 HOME_TOOL_NAMES');
  ok(scope.allowedToolFor('main', 'mcp__genzai__home_mobile_send'), '主循环可见 home_mobile_send');
  for (const profile of ['bili', 'paint', 'work', 'work-safe', 'work-danger', 'dev']) {
    ok(!scope.allowedToolFor(profile, 'mcp__genzai__home_mobile_send'), `${profile} 看不到 home_mobile_send`);
  }
  ok(!scope.qqAllowedToolFor('mcp__genzai__home_mobile_send'), 'QQ 看不到 home_mobile_send');
}
// P66-R21/P67-S4：home_pet 只给主循环；描述 ≤220 字；14 个动作（动作不是新工具）；读 pet host.json。
{
  const source = fs.readFileSync(path.join(ROOT, 'src', 'mcp-snowluma-safe.js'), 'utf8');
  const match = /server\.tool\(\s*['"]home_pet['"]\s*,\s*'([^']*)'/.exec(source);
  ok(Boolean(match), 'MCP 注册了 home_pet');
  ok(match && match[1].length >= 6 && match[1].length <= 220, `home_pet 描述 ${match?.[1]?.length ?? 0} 字（≤220）`);
  const block = source.slice(source.indexOf("'home_pet'"), source.indexOf("'home_eye'"));
  const actions = ['say', 'act', 'quiet', 'look', 'come', 'back', 'stand', 'hide', 'show', 'follow', 'pose', 'expression', 'selfie', 'status', 'form', 'computer'];
  ok(actions.every((action) => block.includes(`'${action}'`)), 'home_pet 16 个动作都在 schema（P71-S9 加 computer 报任务进度；加动作不加工具代际）');
  ok(/expression:\s*z\.enum\(\s*\[[^\]]*'normal'[^\]]*\]\)/s.test(block), 'home_pet 带 expression 枚举（normal…dots）');
  ok(!/server\.tool\(\s*['"]home_pet_(?:move|pose|selfie|status)['"]/.test(source), '不为新动作加新工具名');
  ok(source.includes('readPetHost(dataPaths().home)'), 'home_pet 读 pet host.json 用数据根');
  ok(scope.HOME_TOOL_NAMES.includes('mcp__genzai__home_pet'), 'home_pet 在 HOME_TOOL_NAMES');
  ok(scope.allowedToolFor('main', 'mcp__genzai__home_pet'), '主循环可见 home_pet');
  for (const profile of ['bili', 'paint', 'work', 'work-safe', 'work-danger', 'dev']) {
    ok(!scope.allowedToolFor(profile, 'mcp__genzai__home_pet'), `${profile} 看不到 home_pet`);
  }
  ok(!scope.qqAllowedToolFor('mcp__genzai__home_pet'), 'QQ 看不到 home_pet');
}
// P67-S3：home_eye 只给主循环；描述 ≤220 字；summary/shot 两动作；读 pet host.json；无路径参数。
{
  const source = fs.readFileSync(path.join(ROOT, 'src', 'mcp-snowluma-safe.js'), 'utf8');
  const match = /server\.tool\(\s*['"]home_eye['"]\s*,\s*'([^']*)'/.exec(source);
  ok(Boolean(match), 'MCP 注册了 home_eye');
  ok(match && match[1].length >= 6 && match[1].length <= 220, `home_eye 描述 ${match?.[1]?.length ?? 0} 字（≤220）`);
  ok(source.includes("action: z.enum(['summary', 'shot'])"), 'home_eye 两动作 summary/shot');
  ok(source.includes('readPetHost(dataPaths().home)'), 'home_eye 读 pet host.json 用数据根');
  ok(scope.HOME_TOOL_NAMES.includes('mcp__genzai__home_eye'), 'home_eye 在 HOME_TOOL_NAMES');
  ok(scope.allowedToolFor('main', 'mcp__genzai__home_eye'), '主循环可见 home_eye');
  for (const profile of ['bili', 'paint', 'work', 'work-safe', 'work-danger', 'dev']) {
    ok(!scope.allowedToolFor(profile, 'mcp__genzai__home_eye'), `${profile} 看不到 home_eye`);
  }
  ok(!scope.qqAllowedToolFor('mcp__genzai__home_eye'), 'QQ 看不到 home_eye');
}
console.log(failures === 0 ? '\n✅ test-mcp-tool-naming 通过' : `\n❌ test-mcp-tool-naming 失败 ${failures} 项`);
process.exit(failures === 0 ? 0 : 1);
