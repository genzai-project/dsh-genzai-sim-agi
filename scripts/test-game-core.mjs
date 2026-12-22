// @domain main
// P80-S6 游戏子系统（第七面）骨架门禁：
//   1) catalog/registry：game 进唯一目录、subsystem:game:<gameId> 只认 mc/mindustry；
//   2) config：默认关、allowedGames/activePriority/时长/复盘、enabled=false 一律不启；
//   3) token：七桶 → 八桶，旧快照缺 game 按 0；
//   4) tool-scope：GAME_TOOL_NAMES/gameAllowedToolFor/home_game（仅 main）/工具代际 17；
//   5) 提示词：PLATFORMS 加 game、12 段、默认布局 20 段、类型/场景/阶段、registry 42 迁移；
//   6) 两个 preset：源、patch（--check 同源）、bundle patch 列表、工具面（mcp-game scope=game / 不挂 Numen）；
//   7) src/mcp-game-server.js：10 个工具、GENZAI_GAME 解析、假服务看-说-动/复盘、真实环境 GAME_NOT_IMPLEMENTED；
//   8) game-runtime：探活 / 起停 / 只活跃一个 / 切换 / 归档 / 空闲与单局上限 / 假服务；
//   9) lib/routes/game.js：主人面（角色令牌 403）、设置归一、未接线人话。
// 全程离线：不启动游戏/服务、不写 data/、不碰 ~/.dsh；会话用假 sessions，状态写临时目录。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  SUBSYSTEM_CATALOG, SUBSYSTEM_IDS, GAME_IDS, subsystemDef, isGameId,
} from '../src/subsystems/catalog.js';
import { sessionKeyFor, parseSubsystemKey, subsystemWorkspacePath } from '../src/subsystems/registry.js';
import {
  DEFAULT_SUBSYSTEMS_CONFIG, normalizeSubsystemsConfig, subsystemStartDecision,
} from '../src/subsystems/config.js';
import {
  CATEGORY_SCOPES, SCOPES, SCOPE_LABELS, DEFAULT_LIMITS, normalizeUsage, zeroUsage, writeDailyUsage, readDailyUsage,
} from '../src/token-budget.js';
import {
  PROFILES, HOME_TOOL_NAMES, GAME_TOOL_NAMES, GAME_TOOL_PREFIX, GAME_ALLOWED_HOME_TOOL_NAMES,
  gameAllowedToolFor, allowedToolFor, hiddenToolsFor, mcpToolInScope, TOOL_GENERATION,
} from '../src/tool-scope.js';
import { PLATFORMS, REGISTRY_VERSION, PROMPT_SEGMENTS, DEFAULT_LAYOUTS, readPromptModules, migratePromptModules } from '../src/prompt-modules.js';
import { TYPE_SPECS } from '../src/prompt-types.js';
import { SCENARIOS, SCENARIO_GROUPS, defaultScenarioFor } from '../src/prompt-scenarios.js';
import { PLATFORM_STAGES, planFor } from '../src/prompt-plan.js';
import { DAILY_PROMPT_SURFACES } from '../src/prompt-daily.js';
import { buildPatches, PRESETS } from './build-agent-preset-patches.mjs';
import { loadPresetYaml } from '../src/preset-yaml.js';
import {
  GAME_KINDS, GAME_TOOL_SHORT_NAMES, GAME_ACTION_TYPES, GAME_MODES,
  resolveGameKind, gameToolNames, createGameServer, fakeGameClient, dispatchGameAction,
} from '../src/mcp-game-server.js';
import {
  GAME_DEFAULT_PORTS, gameSessionId, detectGames, probeGamePorts, createGameRuntime, mountGameReconcile,
} from '../plugins/dsh-genzai-sim-agi/lib/subsystems/game-runtime.js';
import { createGameHandler, GAME_ROUTE_ACTIONS } from '../plugins/dsh-genzai-sim-agi/lib/routes/game.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const J = (value) => JSON.stringify(value);

const tmpDirs = [];
function tmpDir(tag = 'game') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-p80-${tag}-`));
  tmpDirs.push(dir);
  return dir;
}

// ── 1. catalog / registry ───────────────────────────────────────────────────
{
  ok(SUBSYSTEM_IDS.join(',') === 'main,qq,wechat,bili,work,paint,game', '第七个子系统 game 进唯一目录（顺序在末尾）', SUBSYSTEM_IDS.join(','));
  const def = subsystemDef('game');
  ok(Boolean(def), 'catalog 有 game 定义');
  ok(def.label === '游戏' && def.kind === 'game', 'game 的 label=游戏、kind=game');
  ok(def.dependent === true && def.dispatch === false && def.writeback === false && def.persistent === true,
    'dependent=true / dispatch=false / writeback=false / persistent=true');
  ok(def.sessionKey === 'subsystem:game', 'sessionKey=subsystem:game');
  ok(def.preset === 'genzai-game-mc', '默认 preset=genzai-game-mc');
  ok(J(def.presetByGame) === J({ mc: 'genzai-game-mc', mindustry: 'genzai-game-mindustry' }), 'presetByGame 两个游戏各一份');
  ok(def.workspaceDirName === 'game-agents' && def.workspaceTitle === 'GENZAI-游戏', '工作区 game-agents / GENZAI-游戏');
  ok(J(GAME_IDS) === J(['mc', 'mindustry']), 'GAME_IDS = mc/mindustry');
  ok(isGameId('mc') && isGameId('mindustry') && !isGameId('lol'), 'isGameId 只认 mc/mindustry');
  ok(SUBSYSTEM_CATALOG.length === 7, '目录 7 项', String(SUBSYSTEM_CATALOG.length));
  ok(subsystemWorkspacePath('/proj', 'game').replace(/\\/g, '/').endsWith('state/game-agents'), '游戏工作区路径派生');

  ok(sessionKeyFor('game') === 'subsystem:game' && sessionKeyFor('game', 'mc') === 'subsystem:game:mc', 'sessionKeyFor(game[, gameId])');
  ok(sessionKeyFor('game', 'mindustry') === 'subsystem:game:mindustry', 'sessionKeyFor(game,mindustry)');
  ok(sessionKeyFor('game', 'starfield') === 'subsystem:game', '未知 gameId 不拼半截 key');
  const parsed = parseSubsystemKey('subsystem:game:mc');
  ok(parsed?.id === 'game' && parsed?.kind === 'subsystem' && parsed?.gameId === 'mc', 'parseSubsystemKey 解析 game 后缀');
  ok(parseSubsystemKey('subsystem:game')?.id === 'game', '不带 gameId 的 subsystem:game 也合法');
  ok(parseSubsystemKey('subsystem:game:lol') === null, '未知 gameId 后缀拒绝');
  ok(parseSubsystemKey('subsystem:paint:mc') === null, '只有 work/game 接受后缀');
}

// ── 2. config ──────────────────────────────────────────────────────────────
{
  const d = DEFAULT_SUBSYSTEMS_CONFIG.game;
  ok(d.enabled === false, '游戏默认关（enabled=false）');
  ok(d.autoStartOnDetect === true, 'autoStartOnDetect 默认 true（仅在 enabled 时生效）');
  ok(J(d.allowedGames) === J(['mc', 'mindustry']), 'allowedGames 默认两款都允许');
  ok(J(d.activePriority) === J(['mc', 'mindustry']), 'activePriority 默认 mc 先');
  ok(d.maxSessionMinutes === 180 && d.idleStopMinutes === 10, '单局 180 分钟 / 空闲 10 分钟');
  ok(d.recapOnClose === true, 'recapOnClose 默认 true');
  ok(d.presetByGame?.mc === 'genzai-game-mc' && d.presetByGame?.mindustry === 'genzai-game-mindustry', '默认 presetByGame 与 catalog 一致');
  ok(d.mode === 'off', '默认三态 off');

  const bad = normalizeSubsystemsConfig({ game: {
    enabled: 'yes', mode: 'always', allowedGames: ['mc', 'lol', 'mc'], activePriority: [], maxSessionMinutes: 5,
    idleStopMinutes: 999, recapOnClose: 'no', autoStartOnDetect: 0,
  } }).game;
  ok(bad.enabled === false && bad.mode === 'always', '坏 enabled 回落 false；显式 mode 保留');
  ok(J(bad.allowedGames) === J(['mc']), 'allowedGames 只留合法值', J(bad.allowedGames));
  ok(J(bad.activePriority) === J(['mc', 'mindustry']), '空 activePriority 回落默认，不会变成“什么都不允许”', J(bad.activePriority));
  ok(bad.maxSessionMinutes === 15, 'maxSessionMinutes 下限夹到 15', String(bad.maxSessionMinutes));
  ok(bad.idleStopMinutes === 120, 'idleStopMinutes 上限夹到 120', String(bad.idleStopMinutes));
  ok(bad.recapOnClose === true && bad.autoStartOnDetect === true, '非布尔值回落默认');

  const on = normalizeSubsystemsConfig({ game: { enabled: true } });
  ok(on.game.enabled === true && on.game.mode === 'always', 'enabled=true → 三态 always');
  ok(on.main.enabled === true && on.main.mode === 'always', 'dependent 子系统打开会拉起主循环');
  const decisionOff = subsystemStartDecision({ subsystems: { game: { enabled: false } } }, 'game');
  ok(decisionOff.ok === false && decisionOff.code === 'SUBSYSTEM_SWITCH_OFF', 'enabled=false：subsystemStartDecision 拒绝启动');
  const decisionOn = subsystemStartDecision({ subsystems: { game: { enabled: true, mode: 'ondemand' } } }, 'game');
  ok(decisionOn.ok === true && decisionOn.mode === 'ondemand', 'game 已登记到三态判定');
}

// ── 3. token 桶（七 → 八） ──────────────────────────────────────────────────
{
  ok(CATEGORY_SCOPES.includes('game'), 'CATEGORY_SCOPES 含 game');
  ok(CATEGORY_SCOPES.length === 8 && SCOPES.length === 9, '八类分项 + total', `${CATEGORY_SCOPES.length}/${SCOPES.length}`);
  ok(CATEGORY_SCOPES.indexOf('game') === CATEGORY_SCOPES.indexOf('paint') + 1, 'game 排在 paint 之后（页面卡片顺序）');
  ok(SCOPE_LABELS.game === '游戏', 'SCOPE_LABELS.game=游戏');
  ok(DEFAULT_LIMITS.game.cny === null && DEFAULT_LIMITS.game.tokens === null, '游戏额度默认不限');
  const usage = normalizeUsage({ game: { cost: 0.5, tokens: 500 } });
  ok(usage.game.cost === 0.5 && usage.total.cost === 0.5, 'game 用量进总额');
  ok(zeroUsage().game.cost === 0, '空用量里 game=0');

  const dir = tmpDir('token');
  const legacy = { day: '2026-12-01', at: 1, qq: { cost: 1, tokens: 100 }, other: { cost: 2, tokens: 200 }, total: { cost: 99, tokens: 9999 } };
  fs.writeFileSync(path.join(dir, 'token-usage-daily.json'), J(legacy), 'utf8');
  const read = readDailyUsage(dir, '2026-12-01');
  ok(read.game.cost === 0 && read.game.tokens === 0, '旧快照缺 game 按 0（不凭空补）');
  ok(read.total.cost === 3 && read.total.tokens === 300, '旧快照 total 仍按分项重算');
  writeDailyUsage(dir, { game: { cost: 2, tokens: 2000 } }, { day: '2026-12-02' });
  const fresh = JSON.parse(fs.readFileSync(path.join(dir, 'token-usage-daily.json'), 'utf8'));
  ok(Boolean(fresh.game) && fresh.game.cost === 2, '新快照写进 game 分项');
  ok(fresh.total.cost === 2 && Object.keys(fresh).includes('other'), '新快照写全八类 + total');
}

// ── 4. tool-scope ──────────────────────────────────────────────────────────
{
  ok(PROFILES.includes('game'), 'PROFILES 加 game');
  ok(TOOL_GENERATION === 17, 'TOOL_GENERATION 16→17', String(TOOL_GENERATION));
  ok(HOME_TOOL_NAMES.includes(`${'mcp__genzai__'}home_game`), 'HOME_TOOL_NAMES 加 home_game');
  ok(GAME_TOOL_PREFIX === 'mcp__game__' && GAME_TOOL_NAMES.length === 10, 'GAME_TOOL_NAMES 10 个、前缀 mcp__game__');
  ok(GAME_TOOL_NAMES.every((name) => name.startsWith(GAME_TOOL_PREFIX)), 'game 工具全用 mcp__game__ 前缀');
  ok(J(gameToolNames()) === J(GAME_TOOL_NAMES), 'mcp-game-server 的工具名与 tool-scope 名单一致');

  ok(GAME_TOOL_NAMES.every((name) => gameAllowedToolFor(name)), 'gameAllowedToolFor 放行 10 个 game_*');
  ok(GAME_ALLOWED_HOME_TOOL_NAMES.every((name) => gameAllowedToolFor(name)), 'gameAllowedToolFor 放行受限 home_*');
  ok(gameAllowedToolFor('mcp__genzai__qq_read') === false, 'game 面拒绝 qq_*');
  ok(gameAllowedToolFor('mcp__genzai__home_game') === false, 'game 面拒绝 home_game（主循环控制面）');
  ok(gameAllowedToolFor('read') === false && gameAllowedToolFor('pwsh') === false, 'game 面没有本地工具');
  ok(gameAllowedToolFor('cua_run_code') === false, 'game 面没有 CUA');

  ok(allowedToolFor('main', 'mcp__genzai__home_game') === true, '主循环可调 home_game');
  for (const profile of ['qq', 'wechat', 'bili', 'paint', 'work', 'work-safe', 'work-danger', 'dev']) {
    ok(allowedToolFor(profile, 'mcp__genzai__home_game') === false, `${profile}: 看不到/调不到 home_game`);
  }
  ok(!GAME_TOOL_NAMES.some((name) => allowedToolFor('main', name)), '主循环看不到 game_*（走 home_game）');
  ok(PROFILES.filter((p) => p !== 'game').every((p) => !GAME_TOOL_NAMES.some((name) => allowedToolFor(p, name))), 'game_* 只给 game profile');
  ok(!hiddenToolsFor('game').some((name) => gameAllowedToolFor(name)), 'game 隐藏名单与白名单不矛盾');
  ok(mcpToolInScope('game', 'mcp__genzai__home_skill') === true && mcpToolInScope('game', 'mcp__genzai__home_game') === false,
    'mcpToolInScope 认 game 白名单');
  ok(mcpToolInScope('', 'mcp__game__game_status') === true, '空 scope 不过滤（测试/兼容）');
}

// ── 5. 提示词 ──────────────────────────────────────────────────────────────
{
  ok(PLATFORMS.includes('game'), 'PLATFORMS 加 game');
  ok(REGISTRY_VERSION === 42, 'REGISTRY_VERSION 41→42', String(REGISTRY_VERSION));
  const gameSegs = PROMPT_SEGMENTS.filter((item) => item.scope === 'game');
  ok(gameSegs.length === 12, '游戏面 12 段', String(gameSegs.length));
  const ids = gameSegs.map((item) => item.id).sort();
  ok(J(ids) === J(['game-boundary', 'game-events', 'game-framework', 'game-head', 'game-memory', 'game-mode',
    'game-now', 'game-recap', 'game-status', 'game-time', 'game-token', 'game-tools']), '12 个段 id 齐全（身份/边界/三档/看-说-动/不代打/事件/复盘/记忆/失败如实）', ids.join(','));
  ok(gameSegs.every((item) => TYPE_SPECS[item.id]), '12 段都有类型登记');
  ok(gameSegs.find((item) => item.id === 'game-boundary')?.safety === true, 'game-boundary 是安全段（永不省）');
  ok(gameSegs.every((item) => typeof item.factoryBody === 'string' && item.factoryBody.trim().length > 0), '12 段都有出厂正文');
  ok(/不代打/.test(gameSegs.find((item) => item.id === 'game-boundary').factoryBody), '边界段写清不代打');
  ok(/模拟键鼠/.test(gameSegs.find((item) => item.id === 'game-boundary').factoryBody), '边界段写清不模拟键鼠');
  ok(['teammate', 'advisor', 'spectator'].every((mode) => /队友|参谋|观赏/.test(gameSegs.find((item) => item.id === 'game-mode').description + gameSegs.find((item) => item.id === 'game-framework').factoryBody)),
    '三档身份写进提示词');

  const layout = DEFAULT_LAYOUTS.game;
  ok(Array.isArray(layout) && layout.length === 20, '默认布局 20 段', String(layout?.length));
  ok(layout.every((id) => PROMPT_SEGMENTS.some((item) => item.id === id)), '布局 id 全部有定义');
  ok(['game-head', 'game-mode', 'game-framework', 'game-tools', 'game-boundary', 'game-recap', 'game-memory', 'game-events', 'game-now']
    .every((id) => layout.includes(id)), '布局含身份/档位/框架/工具/边界/复盘/记忆/事件/现在');
  ok(layout[0] === 'self-who' && layout.at(-1) === 'spine-address-book', '布局从身份开始、地址簿收尾');

  const scenarioIds = SCENARIOS.filter((item) => item.platform === 'game').map((item) => item.id);
  ok(scenarioIds.length === 4 && scenarioIds.includes('game:boot') && scenarioIds.includes('game:event'), '游戏 4 个场景', scenarioIds.join(','));
  ok(defaultScenarioFor('game')?.id === 'game:boot', '游戏默认场景 = 进游戏');
  ok(SCENARIO_GROUPS.some((group) => group.platform === 'game'), '场景分组含游戏');
  ok(J(PLATFORM_STAGES.game) === J(['bootstrap', 'event', 'tick', 'continue']), '游戏阶段 bootstrap/event/tick/continue');
  const plan = planFor({ characterDir: '', platform: 'game', stage: 'bootstrap' });
  ok(plan.ok === true && plan.ids.includes('game-framework') && plan.ids.includes('game-boundary'), 'planFor(game, bootstrap) 收到框架与边界');
  ok(plan.ids.includes('backend-capabilities'), '游戏面也带后端能力硬闸索引');
  ok(DAILY_PROMPT_SURFACES.includes('game'), '按日手册面含 game');

  // registry 42 迁移：41 的 store 读出来补 game 布局，既有覆盖/自定义不动。
  const dir = tmpDir('prompt');
  const store41 = {
    version: 4,
    registryVersion: 41,
    layout: { qq: ['qq-head', 'qq-framework'] },
    segments: { 'qq-head': { title: '我的 QQ 头', body: '【QQ】我自己的版本', updatedAt: '2026-12-20T00:00:00.000Z' } },
    defaults: {},
  };
  fs.writeFileSync(path.join(dir, 'prompt-modules.json'), J(store41), 'utf8');
  const migrated = readPromptModules(dir);
  ok(migrated.registryVersion === 42, '旧 store（41）读成 registry 42');
  ok(migrated.layout.game?.length === 20, '旧 store 自动补 game 默认布局', String(migrated.layout.game?.length));
  ok(J(migrated.layout.qq) === J(['qq-head', 'qq-framework']), '其它面布局不被改动');
  ok(String(migrated.segments['qq-head']?.body || '').includes('我自己的版本'), '既有覆盖保留');
  const dry = migratePromptModules(dir, { dryRun: true });
  ok(dry.ok === true && dry.to === 42, 'migratePromptModules dry-run 到 42');
}

// ── 6. 两个 preset ─────────────────────────────────────────────────────────
{
  const dir = path.join(ROOT, 'dsh', 'agent-presets');
  for (const name of ['genzai-game-mc', 'genzai-game-mindustry']) {
    const base = path.join(dir, name);
    ok(fs.existsSync(path.join(base, 'preset.yml')), `${name}: preset.yml 存在`);
    ok(fs.existsSync(path.join(base, 'agent.cordis.yml')), `${name}: agent.cordis.yml 存在`);
    ok(fs.existsSync(path.join(PLUGIN, 'presets', `${name}.patch.yml`)), `${name}: bundle patch 已生成`);
    ok(PRESETS.includes(name), `${name}: 进 build-agent-preset-patches 的 PRESETS`);

    const rows = loadPresetYaml(fs.readFileSync(path.join(base, 'agent.cordis.yml'), 'utf8'));
    const ids = rows.map((row) => row.id);
    ok(ids.includes('persona') && ids.includes('genzai-tool-restrict'), `${name}: persona + 守卫行都在`);
    const guard = rows.find((row) => row.id === 'genzai-tool-restrict');
    ok(guard?.config?.profile === 'game', `${name}: 守卫 profile=game`);
    const mcp = rows.filter((row) => row.name === '@deepseek-ai/dsh-mcp-client');
    const gameRow = mcp.find((row) => row.config?.serverName === 'game');
    const genzaiRow = mcp.find((row) => row.config?.serverName === 'genzai');
    ok(Boolean(gameRow) && Boolean(genzaiRow), `${name}: 同时挂 mcp-game 与 mcp-genzai`);
    ok(gameRow?.config?.env?.GENZAI_GAME === (name === 'genzai-game-mc' ? 'mc' : 'mindustry'), `${name}: GENZAI_GAME 指定游戏`);
    ok(gameRow?.config?.env?.GENZAI_TOOL_SCOPE === 'game' && genzaiRow?.config?.env?.GENZAI_TOOL_SCOPE === 'game', `${name}: 两个 MCP 都是 scope=game`);
    ok(fs.readFileSync(path.join(base, 'agent.cordis.yml'), 'utf8').includes("'mcp-game-server.js'"), `${name}: mcp-game 指向 src/mcp-game-server.js`);
    ok(!rows.some((row) => /numen/i.test(String(row.config?.serverName ?? ''))), `${name}: 不直接挂 Numen（由 game server 代理）`);
  // 允许 GENZAI_NUMEN_BRAIN_TOKEN 这类“环境变量引用”；禁止的是 token: <明文值>。
  ok(!fs.readFileSync(path.join(base, 'agent.cordis.yml'), 'utf8').match(/token\s*:\s*['"]?[A-Za-z0-9_-]{16,}/i),
    `${name}: 源文件里不写 token 明文`);
    const meta = loadPresetYaml(fs.readFileSync(path.join(base, 'preset.yml'), 'utf8'));
    ok(String(meta.name || '').includes('游戏') && Number(meta.order) >= 27, `${name}: 显示名含「游戏」、order 在画画之后`);
  }
  const patchCheck = buildPatches({ check: true, log: () => {} });
  const stale = patchCheck.filter((item) => item.changed);
  ok(stale.length === 0, 'patch 产物与源一致（--check 无差异）', stale.map((item) => path.basename(item.file)).join(','));

  const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'package.json'), 'utf8'));
  const patches = pkg?.dsh?.bundle?.patch ?? [];
  ok(patches.includes('./presets/genzai-game-mc.patch.yml') && patches.includes('./presets/genzai-game-mindustry.patch.yml'),
    'package.json bundle.patch 追加两个游戏 patch');
  ok(patches.length >= 11, 'bundle patch 列表条数合理', String(patches.length));
}

// ── 7. src/mcp-game-server.js ──────────────────────────────────────────────
{
  ok(J(GAME_KINDS) === J(['mc', 'mindustry']), 'GAME_KINDS = mc/mindustry');
  ok(GAME_TOOL_SHORT_NAMES.length === 10, '10 个工具短名');
  ok(J(GAME_MODES) === J(['teammate', 'advisor', 'spectator']), '三档 identity 枚举');
  ok(GAME_ACTION_TYPES.length >= 6 && !GAME_ACTION_TYPES.includes('control-owner'), '动作白名单里没有“操作主人”类');

  ok(resolveGameKind({}).ok === false && resolveGameKind({}).code === 'GAME_NOT_CONFIGURED', '没有 GENZAI_GAME 时如实报未配置');
  ok(resolveGameKind({ GENZAI_GAME: 'lol' }).code === 'GAME_UNKNOWN', '未知游戏报 GAME_UNKNOWN');
  ok(resolveGameKind({ GENZAI_GAME: 'MC' }).game === 'mc', 'GENZAI_GAME 大小写不敏感');

  // 真实环境（未接 S7）：每个动作都如实 GAME_NOT_IMPLEMENTED，不假成功。
  for (const action of ['status', 'brief', 'state', 'events', 'say', 'look', 'action', 'mode', 'recap', 'call']) {
    const out = dispatchGameAction({ action, args: {}, game: 'mc', fake: false });
    ok(out.ok === false && out.code === 'GAME_NOT_IMPLEMENTED', `${action}: 未接真实路由时回 GAME_NOT_IMPLEMENTED`);
  }

  // 假服务：看-说-动-复盘全通；越界动作被拒；观赏档不能动。
  const fake = fakeGameClient({ game: 'mc' });
  const status = dispatchGameAction({ action: 'status', game: 'mc', fake: true, client: fake });
  ok(status.ok === true && status.fake === true && status.connected === true, '假服务 status 连着');
  const brief = dispatchGameAction({ action: 'brief', game: 'mc', fake: true, client: fake });
  ok(brief.ok === true && Boolean(brief.objective), '假服务 brief 有目标');
  const stateOut = dispatchGameAction({ action: 'state', game: 'mc', fake: true, client: fake, args: { section: 'resources' } });
  ok(stateOut.ok === true && Boolean(stateOut.resources), '假服务 state 按 section 取');
  const badSection = dispatchGameAction({ action: 'state', game: 'mc', fake: true, client: fake, args: { section: 'nope' } });
  ok(badSection.ok === false && badSection.code === 'GAME_SECTION', '假服务 state 未知 section 拒绝');
  const said = dispatchGameAction({ action: 'say', game: 'mc', fake: true, client: fake, args: { text: '我在这儿' } });
  ok(said.ok === true && fake.state.said.length === 1, '假服务 say 记下来');
  const emptySay = dispatchGameAction({ action: 'say', game: 'mc', fake: true, client: fake, args: { text: '  ' } });
  ok(emptySay.ok === false && emptySay.code === 'GAME_SAY_EMPTY', '假服务空话被拒');
  const look = dispatchGameAction({ action: 'look', game: 'mc', fake: true, client: fake });
  ok(look.ok === true && look.available === false && Boolean(look.reason), '假服务 look 如实说没有画面');
  const moved = dispatchGameAction({ action: 'action', game: 'mc', fake: true, client: fake, args: { type: 'follow' } });
  ok(moved.ok === true && moved.accepted === true, '假服务合法动作被接受');
  const rejected = dispatchGameAction({ action: 'action', game: 'mc', fake: true, client: fake, args: { type: 'take-over-owner' } });
  ok(rejected.ok === false && rejected.code === 'GAME_ACTION_REJECTED', '假服务白名单外动作拒绝');
  dispatchGameAction({ action: 'mode', game: 'mc', fake: true, client: fake, args: { mode: 'spectator' } });
  const spectatorMove = dispatchGameAction({ action: 'action', game: 'mc', fake: true, client: fake, args: { type: 'follow' } });
  ok(spectatorMove.ok === false && spectatorMove.code === 'GAME_MODE_SPECTATOR', '观赏档不能动手');
  const recapped = dispatchGameAction({ action: 'recap', game: 'mc', fake: true, client: fake, args: { save: true } });
  ok(recapped.ok === true && recapped.saved === true && fake.state.recaps.length === 1, '假服务复盘可落盘');
  const badMode = dispatchGameAction({ action: 'mode', game: 'mc', fake: true, client: fake, args: { mode: 'boss' } });
  ok(badMode.ok === false && badMode.code === 'GAME_MODE', '未知档位拒绝');
  const callOut = dispatchGameAction({ action: 'call', game: 'mc', fake: true, client: fake, args: { tool: 'Lua' } });
  ok(callOut.ok === false && callOut.code === 'GAME_CALL_UNSUPPORTED', '假服务原始工具调用拒绝');

  // 真实进程入口：createGameServer 不连接也能建出来（10 个工具已注册）。
  const built = createGameServer({ game: 'mindustry', fake: true });
  ok(built.game === 'mindustry' && built.fake === true, 'createGameServer 按 game/fake 建');
  const source = fs.readFileSync(path.join(ROOT, 'src', 'mcp-game-server.js'), 'utf8');
  const registered = [...source.matchAll(/server\.tool\(\s*'([^']+)'/g)].map((m) => m[1]);
  ok(registered.length === 10 && J(registered) === J(GAME_TOOL_SHORT_NAMES), '源里真实注册 10 个 game_* 工具', registered.join(','));
  ok(!/robotjs|nut-js|iohook|sendInputEvent/.test(source), '游戏 server 不引入键鼠模拟库');
}

// ── 8. game-runtime ────────────────────────────────────────────────────────
{
  ok(J(GAME_DEFAULT_PORTS) === J({ mc: 8765, mindustry: 17800 }), '探活端口 8765/17800');
  ok(gameSessionId('c1', 'mc') === 'genzai-game-c1-mc', '会话 id genzai-game-<角色>-<gameId>');
  ok(gameSessionId('c1', 'lol') === '', '未知 gameId 不给会话 id');
  ok(gameSessionId('带 空格/角色', 'mc') === 'genzai-game-default-mc' || gameSessionId('带 空格', 'mc').includes('genzai-game-'), '角色 id 清洗后仍可用');

  const probed = await probeGamePorts({ ports: { mc: 1111, mindustry: 2222 }, connect: async ({ port }) => port === 1111 });
  ok(probed.mc.listening === true && probed.mindustry.listening === false, 'probeGamePorts 用注入的连接器（不真连网）');

  const detected = await detectGames({ config: { subsystems: { game: { enabled: true } } }, probe: async () => ({
    mc: { port: 8765, listening: true, error: '' }, mindustry: { port: 17800, listening: false, error: 'closed' },
  }) });
  ok(detected.ok === true && detected.games.mc.detected === true && detected.games.mindustry.detected === false, 'detectGames 只读探活结果');
  ok(detected.games.mindustry.reason.includes('端口') || detected.games.mindustry.reason.includes('没在'), '未监听给可读原因');
  const fakeDetected = await detectGames({ config: {}, env: { GENZAI_GAME_FAKE: '1' } });
  ok(fakeDetected.fake === true && fakeDetected.games.mc.listening === true, 'GENZAI_GAME_FAKE=1 时假探活（不连网）');

  const sessions = [];
  const fakeSessions = {
    async ensureSession(opts) { sessions.push(['ensure', opts.sessionId, opts.preset]); return { ok: true, sessionId: opts.sessionId, created: true }; },
    async prompt(id) { sessions.push(['prompt', id]); return { ok: true }; },
    async cancel(id) { sessions.push(['cancel', id]); return { ok: true }; },
    async archive(id) { sessions.push(['archive', id]); return { ok: true }; },
  };
  const chDir = tmpDir('state');
  const workspace = tmpDir('workspace');
  const configOn = { subsystems: { game: { enabled: true, autoStartOnDetect: true, maxSessionMinutes: 180, idleStopMinutes: 10, recapOnClose: true } } };
  const configOff = { subsystems: { game: { enabled: false } } };
  const makeRuntime = (config = configOn, extra = {}) => createGameRuntime({
    getConfig: () => config,
    sessions: fakeSessions,
    character: () => ({ id: 'c1', name: '角色' }),
    characterDir: chDir,
    pluginLog: () => {},
    projectRoot: workspace,
    workspacePath: workspace,
    probe: async () => ({ mc: { port: 8765, listening: true, error: '' }, mindustry: { port: 17800, listening: true, error: '' } }),
    now: extra.now || Date.now,
    ...extra.deps,
  });

  const off = makeRuntime(configOff);
  const denied = await off.startSession('mc');
  ok(denied.ok === false && denied.code === 'GAME_DISABLED', 'enabled=false 一律不启动');
  ok(off.status().enabled === false && off.status().activeGame === '', '关闭时状态如实：没启用、没活跃游戏');
  ok((await off.tick()).action === 'none', '关闭时节拍什么都不做');
  ok((await off.startSession('lol')).code === 'GAME_UNKNOWN', '未知游戏拒绝启动');
  ok((await makeRuntime({ subsystems: { game: { enabled: true, allowedGames: ['mindustry'] } } }).startSession('mc')).code === 'GAME_NOT_ALLOWED',
    'allowedGames 外的游戏拒绝启动');

  const rt = makeRuntime();
  const started = await rt.startSession('mc', { mode: 'teammate' });
  ok(started.ok === true && started.sessionId === 'genzai-game-c1-mc', '起 MC 会话');
  ok(sessions.some((item) => item[0] === 'ensure' && item[2] === 'genzai-game-mc'), '起会话用 presetByGame.mc');
  ok(rt.status().activeGame === 'mc' && rt.status().sessionId === 'genzai-game-c1-mc', 'status 显示活跃游戏与会话');

  const started2 = await rt.startSession('mindustry');
  ok(started2.ok === true && rt.status().activeGame === 'mindustry', '切到 mindustry');
  ok(sessions.some((item) => item[0] === 'archive' && item[1] === 'genzai-game-c1-mc'), '切游戏先归档旧会话（同一时间只活跃一个）');
  ok(sessions.some((item) => item[0] === 'ensure' && item[2] === 'genzai-game-mindustry'), '起 mindustry 用它的 preset');
  const active = rt.status().games.filter((item) => item.startedAt > 0);
  ok(active.length === 1 && active[0].id === 'mindustry', '同一时间只有一个游戏是活跃的', J(active.map((item) => item.id)));

  const stopped = await rt.stop({ reason: 'owner' });
  ok(stopped.ok === true && rt.status().activeGame === '' && rt.status().sessionId === '', 'stop 归零活跃态');
  ok(sessions.filter((item) => item[0] === 'archive').length >= 2, 'stop 会归档会话');
  ok((await rt.stop()).reason === 'not-running', '没在跑时 stop 幂等');

  // 切换：stop 旧的 + start 新的，保留 previousGame
  const switched = await rt.switchTo('mc');
  ok(switched.ok === true && switched.game === 'mc' && rt.status().activeGame === 'mc', 'switchTo 起新游戏');
  ok((await rt.switchTo('mc')).unchanged === true, '切到同一个游戏是幂等的');

  // 空闲/单局上限
  const nowRef = { t: Date.now() };
  const idleRt = makeRuntime(configOn, { now: () => nowRef.t });
  await idleRt.startSession('mc');
  nowRef.t += 11 * 60 * 1000;
  const idleTick = await idleRt.tick();
  ok(idleTick.action === 'stop' && idleTick.reason === 'idle', '空闲超过 idleStopMinutes 自动停');
  nowRef.t += 200 * 60 * 1000;
  await idleRt.startSession('mc');
  nowRef.t += 181 * 60 * 1000;
  const maxTick = await idleRt.tick();
  ok(maxTick.action === 'stop' && maxTick.reason === 'max-session', '单局超过 maxSessionMinutes 自动停');

  // autoStartOnDetect：只有一个游戏被探到就起它（仍受 enabled 约束）
  const autoRt = makeRuntime(configOn, { deps: { probe: async () => ({ mc: { port: 8765, listening: true }, mindustry: { port: 17800, listening: false } }) } });
  const autoTick = await autoRt.tick();
  ok(autoTick.action === 'start' && autoTick.game === 'mc' && autoRt.status().activeGame === 'mc', 'autoStartOnDetect：只有一个游戏在线 → 自动起它');
  const multiRt = makeRuntime(configOn); // probe 两个都在线
  const multiTick = await multiRt.tick();
  ok(multiTick.action === 'none' && multiTick.reason === 'multiple-detected', '两个都在线不自动选（要主人/priority 定）');

  // 复盘：S6 如实未实现
  const recapOut = await rt.recap({ game: 'mc' });
  ok(recapOut.ok === false && recapOut.code === 'GAME_RECAP_NOT_IMPLEMENTED', 'S6 复盘如实未实现（不伪造）');
  const recapRt = makeRuntime(configOn, { deps: { recap: async () => ({ ok: true, saved: true, path: 'x' }) } });
  await recapRt.startSession('mc');
  const stopWithRecap = await recapRt.stop({ reason: 'owner' });
  ok(stopWithRecap.recap?.ok === true && stopWithRecap.recap.saved === true, '注入 recap 后，关会话先复盘');

  // mountGameReconcile：没有运行时给明确返回值
  ok(mountGameReconcile({}).ok === false, 'mountGameReconcile 缺运行时 → 明确失败');
  const mounted = mountGameReconcile({ gameRuntime: rt });
  ok(mounted.ok === true && typeof mounted.reconcile === 'function', 'mountGameReconcile 返回 reconcile');
}

// ── 9. lib/routes/game.js ──────────────────────────────────────────────────
{
  ok(J(GAME_ROUTE_ACTIONS) === J(['detect', 'start', 'stop', 'switch', 'settings', 'recap']), '路由动作清单');

  function capture() {
    const out = { status: 0, body: null };
    return { out, json: (res, status, body) => { out.status = status; out.body = body; } };
  }
  const chDir = tmpDir('route');
  const workspace = tmpDir('route-ws');
  const fakeSessions = {
    async ensureSession(opts) { return { ok: true, sessionId: opts.sessionId, created: true }; },
    async cancel() { return { ok: true }; },
    async archive() { return { ok: true }; },
  };
  const configOn = { subsystems: { game: { enabled: true } } };
  const runtime = createGameRuntime({
    getConfig: () => configOn, sessions: fakeSessions, character: () => ({ id: 'c1', name: '角色' }),
    characterDir: chDir, pluginLog: () => {}, projectRoot: workspace, workspacePath: workspace,
    probe: async () => ({ mc: { port: 8765, listening: true }, mindustry: { port: 17800, listening: false } }),
  });
  const saved = [];
  // handler 的 json 由参数注入（每个用例一份新的捕获器）
  function buildHandler(deps = {}) {
    const cap = capture();
    let currentBody = {};
    const h = createGameHandler({
      json: cap.json,
      readBody: async () => J(currentBody),
      readQqConfig: () => ({ config: deps.config ?? configOn }),
      saveQqConfig: (patchValue) => { saved.push(patchValue); return { ok: true }; },
      gameRuntime: deps.gameRuntime === undefined ? runtime : deps.gameRuntime,
      pluginLog: () => {},
    });
    return { h, cap, send: async (method, body, headers = {}) => {
      currentBody = body ?? {};
      await h({ method, headers }, {}, new URL('http://127.0.0.1/api/game'));
      return cap.out;
    } };
  }

  {
    const { send } = buildHandler();
    const got = await send('GET');
    ok(got.status === 200 && got.body?.ok === true && got.body?.settings?.enabled === true, 'GET 回状态 + 设置');
    ok(got.body?.phone?.entry === false, '手机端不加入口（页面口径）');
    ok(got.body?.status?.available === true, '运行时接了就回 available');
  }
  {
    const { send } = buildHandler({ gameRuntime: null });
    const got = await send('GET');
    ok(got.status === 200 && got.body?.status?.available === false && got.body?.status?.code === 'GAME_NOT_WIRED', '没接运行时如实说 GAME_NOT_WIRED');
  }
  {
    const { send } = buildHandler();
    const got = await send('POST', { action: 'start', game: 'mc' }, { 'x-agent-token': 'role-token' });
    ok(got.status === 403 && got.body?.code === 'GAME_OWNER_ONLY', '角色/渠道令牌不能起会话（403 GAME_OWNER_ONLY）');
    const detect = await send('POST', { action: 'detect' }, { 'x-agent-token': 'role-token' });
    ok(detect.status === 200 && detect.body?.ok === true, '角色令牌可以只读探活');
  }
  {
    const { send } = buildHandler();
    const got = await send('POST', { action: 'start', game: 'mc' });
    ok(got.status === 200 && got.body?.ok === true && got.body?.status?.activeGame === 'mc', '主人可以起 MC 会话');
    const stop = await send('POST', { action: 'stop' });
    ok(stop.status === 200 && stop.body?.status?.activeGame === '', '主人可以停');
    const bad = await send('POST', { action: 'start', game: 'lol' });
    ok(bad.status === 400 && bad.body?.code === 'GAME_UNKNOWN', '未知游戏 400');
    const unknown = await send('POST', { action: 'dance' });
    ok(unknown.status === 400 && unknown.body?.code === 'GAME_ACTION', '未知动作 400');
  }
  {
    const off = buildHandler({ config: { subsystems: { game: { enabled: false } } } });
    const got = await off.send('POST', { action: 'start', game: 'mc' });
    ok(got.status === 403 && got.body?.code === 'GAME_DISABLED', '默认关：页面点击起会话被拒（GAME_DISABLED）');
  }
  {
    const { send } = buildHandler();
    const got = await send('POST', { action: 'settings', settings: { enabled: true, maxSessionMinutes: 5, allowedGames: ['mc', 'lol'] } });
    ok(got.status === 200 && got.body?.ok === true, '设置保存成功');
    ok(saved.length === 1 && saved[0]?.subsystems?.game?.maxSessionMinutes === 15, '设置经 normalize（5 分钟夹到 15）', J(saved.at(-1)));
    ok(J(saved[0]?.subsystems?.game?.allowedGames) === J(['mc']), '设置里非法游戏被过滤', J(saved[0]?.subsystems?.game?.allowedGames));
    const recap = await send('POST', { action: 'recap' });
    ok(recap.status === 501 && recap.body?.code === 'GAME_RECAP_NOT_IMPLEMENTED', '复盘未实现 → 501 + 人话');
  }
  {
    const cap = capture();
    const h = createGameHandler({ json: cap.json, readBody: async () => J({ action: 'start', game: 'mc' }), readQqConfig: null, gameRuntime: null });
    await h({ method: 'POST', headers: {} }, {}, new URL('http://127.0.0.1/api/game'));
    ok(cap.out.status === 503 && cap.out.body?.code === 'GAME_NOT_WIRED', '没接运行时起会话 → 503 GAME_NOT_WIRED');
  }
}

// ── 10. 边界：S6 不碰的公共文件 ─────────────────────────────────────────────
{
  const index = fs.readFileSync(path.join(PLUGIN, 'lib', 'index.js'), 'utf8');
  // P80 接线后：lead 已把 gameApi/createGameApiService 接进 lib/index.js；这里钉住“已接线”。
  ok(/createGameApiService|gameApi/i.test(index), 'lib/index.js 已接 gameApi（lead 接线完成）');
  const defaults = fs.readFileSync(path.join(ROOT, 'src', 'config-defaults.js'), 'utf8');
  ok(!/subsystems\.game|game:/.test(defaults), 'P80-S6 没有改 src/config-defaults.js');
  const example = fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8');
  // P80 接线后：config.example.json 已由生成器带上 subsystems.game / paint.videoEngine；这里钉住“已生成”。
  ok(example.includes('"game"') && example.includes('"videoEngine"'), 'config.example.json 已含 game 与 videoEngine');
  const supervisor = fs.readFileSync(path.join(PLUGIN, 'lib', 'subsystems', 'supervisor.js'), 'utf8');
  // P80 接线后：lead 已把 mountGame 挂进 supervisor.js；这里改为钉住“已接线”，不再是“未改”。
  ok(/mountGame/.test(supervisor), 'supervisor.js 已挂 mountGame（lead 接线完成）');
  ok(fs.existsSync(path.join(PLUGIN, 'lib', 'subsystems', 'supervisor', 'game.js')), 'supervisor/game.js 已准备好（lead 加两行即可）');
}

for (const dir of tmpDirs) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

if (failures) {
  console.error(`\n❌ test-game-core 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-game-core 通过');
