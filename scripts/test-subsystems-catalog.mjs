// P38-R1：子系统目录是唯一来源；config/registry/apply/commands/route 都从它派生。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEPENDENT_IDS, DISPATCHER_IDS, SUBSYSTEM_CATALOG, SUBSYSTEM_IDS, SUBSYSTEM_LABELS,
  WRITEBACK_IDS, isSubsystemId, subsystemDef,
} from '../src/subsystems/catalog.js';
import {
  DEFAULT_SUBSYSTEMS_CONFIG, normalizeSubsystemsConfig, SUBSYSTEM_IDS as CONFIG_IDS,
} from '../src/subsystems/config.js';
import {
  SUBSYSTEM_DEFS, parseSubsystemKey, sessionKeyFor, subsystemWorkspacePath,
} from '../src/subsystems/registry.js';
import { planSubsystemApply } from '../src/subsystems/apply.js';
import { COMMAND_TARGETS, COMMAND_TRANSITIONS } from '../src/subsystems/commands.js';
import { patchDesired, readDesired } from '../src/subsystems/state.js';
import { SUBSYSTEM_ROUTE_IDS } from '../src/dsh-provider-routes.js';

let pass = 0;
function ok(cond, label) {
  assert.ok(cond, label);
  pass += 1;
}

// 1) 目录本身
ok(SUBSYSTEM_IDS.join(',') === 'main,qq,wechat,bili,work,paint,game', 'catalog 顺序 main/qq/wechat/bili/work/paint/game（P80-S6 加第七面）');
ok(Object.keys(SUBSYSTEM_LABELS).join(',') === SUBSYSTEM_IDS.join(','), 'labels 与 ids 同源');
ok(DEPENDENT_IDS.join(',') === 'qq,wechat,bili,work,paint,game', '依赖主循环的子系统');
ok(DISPATCHER_IDS.join(',') === 'main,qq,wechat,bili,work', '能派命令的子系统（画画不派单）');
ok(WRITEBACK_IDS.join(',') === 'qq,wechat,bili,work,paint', '能回写 running 的子系统（游戏不写回写：它自己说，不交工单）');
ok(subsystemDef('bili')?.label === 'B站' && subsystemDef('nope') === null, 'subsystemDef 查表');
ok(isSubsystemId('work') === true && isSubsystemId('nope') === false, 'isSubsystemId');

// 2) 派生表与旧入口
ok(CONFIG_IDS.join(',') === SUBSYSTEM_IDS.join(','), 'config 的 SUBSYSTEM_IDS 来自 catalog');
ok(SUBSYSTEM_ROUTE_IDS.join(',') === SUBSYSTEM_IDS.join(','), '分系统路由 id 来自 catalog');
ok(SUBSYSTEM_DEFS.main.workspaceDirName === 'main-agents', 'registry 保留主循环工作区');
ok(SUBSYSTEM_DEFS.work.persistent === false, 'registry 保留工作任务型标记');
ok(SUBSYSTEM_DEFS.paint.workspaceDirName === 'paint-agents', 'registry 画画工作区');
// P54-R2：`commands` 是命令运维块（回收阈值），不是第六个子系统，不参与目录覆盖断言。
ok(Object.keys(DEFAULT_SUBSYSTEMS_CONFIG).filter((key) => key !== 'version' && key !== 'commands').join(',')
  === SUBSYSTEM_IDS.join(','), '默认配置覆盖全部子系统');
ok(DEFAULT_SUBSYSTEMS_CONFIG.commands?.reclaim?.enabled === true
  && DEFAULT_SUBSYSTEMS_CONFIG.commands.reclaim.workMs === 0,
  'commands.reclaim 运维默认值存在（work 默认 0=关）');
for (const id of SUBSYSTEM_IDS) {
  const def = SUBSYSTEM_DEFS[id];
  // 主循环的 preset 是固定身份，不在 subsystems.main 里给默认值；其余系统可配。
  if (DEFAULT_SUBSYSTEMS_CONFIG[id].preset) {
    ok(DEFAULT_SUBSYSTEMS_CONFIG[id].preset === def.preset, `${id} 默认 preset 与目录一致`);
  }
  if (DEFAULT_SUBSYSTEMS_CONFIG[id].workspaceTitle) {
    ok(DEFAULT_SUBSYSTEMS_CONFIG[id].workspaceTitle === def.workspaceTitle, `${id} 工作区标题与目录一致`);
  }
}

// 3) 注册 key 解析
ok(sessionKeyFor('main') === 'subsystem:main', '主循环 key');
ok(sessionKeyFor('work', 't1') === 'subsystem:work:t1', '工作 key 带 task');
ok(sessionKeyFor('bili') === 'bili', 'B站 key');
ok(sessionKeyFor('paint') === 'subsystem:paint', '画画 key');
// P80-S6：游戏 key = subsystem:game[:<gameId>]，只认 mc / mindustry。
ok(sessionKeyFor('game') === 'subsystem:game', '游戏 key（不带 gameId）');
ok(sessionKeyFor('game', 'mc') === 'subsystem:game:mc', '游戏 key 带 mc');
ok(sessionKeyFor('game', 'mindustry') === 'subsystem:game:mindustry', '游戏 key 带 mindustry');
ok(sessionKeyFor('game', 'lol') === 'subsystem:game', '未知 gameId 回落不带后缀');
ok(parseSubsystemKey('subsystem:main')?.id === 'main', '解析 subsystem:main');
ok(parseSubsystemKey('subsystem:bili')?.id === 'bili', '解析 subsystem:bili');
ok(parseSubsystemKey('bili')?.id === 'bili', '解析旧 bili key');
ok(parseSubsystemKey('subsystem:work:t1')?.taskId === 't1', '解析 work task');
ok(parseSubsystemKey('subsystem:paint')?.id === 'paint', '解析 subsystem:paint');
ok(parseSubsystemKey('subsystem:game:mc')?.gameId === 'mc', '解析 subsystem:game:mc');
ok(parseSubsystemKey('subsystem:game:mindustry')?.id === 'game', '解析 subsystem:game:mindustry');
ok(parseSubsystemKey('subsystem:game:lol') === null, '未知 gameId 后缀不接受');
  ok(parseSubsystemKey('paint')?.id === 'paint', '解析兼容短 key paint');
ok(parseSubsystemKey('group:123')?.kind === 'qq', '解析 QQ 群');
ok(parseSubsystemKey('subsystem:qq') === null, 'subsystem:qq 仍不接受（QQ 走群/私聊 key）');
ok(parseSubsystemKey('subsystem:main:foo') === null, '非 work 不接受 task 后缀');
ok(parseSubsystemKey('subsystem:nope') === null, '未知子系统 key 返回 null');
ok(subsystemWorkspacePath('C:/proj', 'main').includes('main-agents'), '工作区路径来自目录');

// 4) 开关合并：依赖列表来自 catalog
{
  const current = { main: true, qq: true, bili: false, work: false };
  const r = planSubsystemApply({ current, target: { main: false } });
  ok(r.ok === false && r.code === 'MAIN_REQUIRED', 'QQ 开着时不能单独关主循环');
  ok(r.others.join(',') === 'qq', '被谁挡住');
  const auto = planSubsystemApply({ current: { main: false, qq: false, bili: false, work: false }, target: { bili: true } });
  ok(auto.ok === true && auto.autoEnabled.join(',') === 'main', '开 B站 自动补主循环');
}

// 5) 命令目标/回写来自 catalog
ok(COMMAND_TARGETS.join(',') === SUBSYSTEM_IDS.join(','), '命令 target 来自 catalog');
  ok(COMMAND_TRANSITIONS.running.done.includes('qq')
    && COMMAND_TRANSITIONS.running.done.includes('wechat')
    && COMMAND_TRANSITIONS.running.done.includes('bili')
  && COMMAND_TRANSITIONS.running.done.includes('work')
  && COMMAND_TRANSITIONS.running.done.includes('paint')
  && !COMMAND_TRANSITIONS.running.done.includes('main'), 'running 回写名单来自 WRITEBACK_IDS');

// 6) 默认值归一仍保持“依赖开着必须开主循环”
ok(normalizeSubsystemsConfig({ bili: { enabled: true } }).main.enabled === true, 'B站 开 → 主循环开');
ok(normalizeSubsystemsConfig({ main: { enabled: false } }).main.enabled === false, '没有依赖时可关主循环');

// 7) desired 写入口接受目录里的 id，拒绝未知 id
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-catalog-'));
  const chDir = path.join(tmp, 'character');
  fs.mkdirSync(chDir, { recursive: true });
  try {
    patchDesired(chDir, 'main', { desired: true, by: 'main' });
    ok(readDesired(chDir).targets.main.desired === true, 'desired 接受 main');
    let threw = false;
    try { patchDesired(chDir, 'nope', { desired: true }); } catch { threw = true; }
    ok(threw === true, 'desired 拒绝未知 id');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// 8) 目录冻结，防止运行时被改
ok(Object.isFrozen(SUBSYSTEM_CATALOG) && Object.isFrozen(SUBSYSTEM_IDS), '目录与 id 冻结');

console.log(`✅ test-subsystems-catalog：${pass} 项通过`);
