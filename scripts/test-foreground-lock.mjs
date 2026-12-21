#!/usr/bin/env node
// @domain bridge
// P58-R13 + P59-R13：QQ 运行身份闸 / B站 账号主人锁 + 切换运行身份的会话归档编排。
//
// 钉住：
// 1. 非运行身份的 main 令牌派 target=qq 单 → 403 FOREGROUND_ONLY；B站 改为按账号主人
//    （profile.bili.accountControl）判定 → 非主人 403 BILI_ACCOUNT_READONLY；主人同一请求可以派；
//    控制台不走这两个子系统令牌入口，不受限（见注释）。
// 2. 启停同理（QQ=运行身份闸；B站=账号主人）。
// 3. 单角色/没有名册时永远通过（升级后行为不变）。
// 4. set-foreground：停 B站 调度/QQ 会话 → 停桥接 → 归档 sessions/social-v2 → 写 foregroundId →
//    原来在跑才重启。P60-R8：写指针改由 setIdentity 注入（fleet + current 镜像）；
//    这个测试不注入 setIdentity，钉的是“没接身份写入口时退回只写名册”的旧行为。
//
// 不启动 DSH/桥接/QQ/B站；临时目录只用 %TEMP%/genzai-*。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSubsystemRoutes } from '../src/bridge/routes/subsystems.js';
import { principalForKey, issuePrincipalToken } from '../src/subsystems/principal.js';
import { resolveCharacterByToken } from '../src/subsystems/request-character.js';
import { createForegroundSwitch } from '../plugins/dsh-genzai-sim-agi/lib/services/foreground-switch.js';
import { readFleetForeground, resolveForegroundCharacter } from '../src/subsystems/foreground.js';
import { resolveBiliAccountOwner } from '../src/bili-account.js';
import {
  setSchedulerCharacterResolver, currentSchedulerCharacter, biliIdentityVars,
} from '../plugins/dsh-genzai-sim-agi/lib/scheduler.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-foreground-'));
const dirA = path.join(tmp, 'char-a');
const dirB = path.join(tmp, 'char-b');
const stateDir = path.join(tmp, 'state');
const fleetFile = path.join(stateDir, 'fleet.json');

const characters = [
  { id: 'char-a', name: '角色甲', dir: dirA },
  { id: 'char-b', name: '角色乙', dir: dirB },
];

function writeFleet(doc) {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(fleetFile, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
}

function fleetDoc(foregroundId) {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    foregroundId,
    maxConcurrent: 3,
    characters: {
      'char-a': { enabled: true, heartbeatMs: 300000, lastTickAt: 0, lastError: '', cost: { cny: 0, tokens: 0 } },
      'char-b': { enabled: true, heartbeatMs: 300000, lastTickAt: 0, lastError: '', cost: { cny: 0, tokens: 0 } },
    },
  };
}

function readProfileRaw(character) {
  try { return JSON.parse(fs.readFileSync(path.join(character.dir, 'profile.json'), 'utf8')); } catch { return null; }
}

function writeBiliOwner(id) {
  const dir = id === 'char-a' ? dirA : dirB;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'profile.json'), `${JSON.stringify({ version: 1, bili: { accountControl: true } })}\n`);
}

function clearBiliOwner(id) {
  const dir = id === 'char-a' ? dirA : dirB;
  fs.writeFileSync(path.join(dir, 'profile.json'), `${JSON.stringify({ version: 1, bili: { accountControl: false } })}\n`);
}

function biliOwnerGateInfo() {
  const info = resolveBiliAccountOwner({ characters, readProfile: readProfileRaw });
  if (info.conflict) return { conflict: true, ownerId: '', ownerName: '', owners: info.owners };
  const owner = info.owner || null;
  return { conflict: false, ownerId: String(owner?.id ?? ''), ownerName: String(owner?.name ?? ''), owners: info.owners || [] };
}

function makeRoutes() {
  const tokenA = issuePrincipalToken(dirA, 'main');
  const tokenB = issuePrincipalToken(dirB, 'main');
  const currentB = characters[1];
  const cfg = {
    ownerQQ: '10001',
    subsystems: {
      main: { enabled: true, mode: 'always' },
      qq: { enabled: true, mode: 'always' },
      bili: { enabled: true, mode: 'always' },
      work: { enabled: false },
      paint: { enabled: false },
    },
  };
  const principalForDir = (key, token, characterDir) => principalForKey(key, token, {
    characterDir: characterDir || dirB,
    qqTokenOk: () => false,
  });
  const resolveByToken = (token) => resolveCharacterByToken(token, { characters });
  const routes = createSubsystemRoutes({
    readBody: async (req) => req.body ?? '',
    readCurrentCharacter: () => currentB,
    currentCharacterDir: () => dirB,
    principalFor: principalForDir,
    resolveRequestCharacter: resolveByToken,
    resolveBiliOwner: biliOwnerGateInfo,
    getCfg: () => cfg,
    stateDir,
    characterNameOf: (id) => characters.find((item) => item.id === id)?.name || '',
    log: () => {},
  });
  return { routes, tokenA, tokenB };
}

function recorder() {
  const responses = [];
  const sendJson = (body, status = 200) => responses.push({ body, status });
  return { responses, sendJson, last: () => responses.at(-1) };
}

const POST = (body, token) => ({
  method: 'POST',
  headers: token ? { 'x-agent-token': token } : {},
  body: JSON.stringify(body),
});
const urlOf = () => ({ searchParams: new URLSearchParams() });

try {
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  const { routes, tokenA, tokenB } = makeRoutes();
  const call = async (handler, req) => {
    const r = recorder();
    await handler(req, {}, urlOf(), r.sendJson);
    return r.last();
  };
  const createCommand = (token, target, extra = {}) => POST({
    key: 'subsystem:main',
    action: 'create',
    command: { target, goal: `派一单 ${target}`, risk: 'R1', ...extra },
  }, token);
  const subsystemAction = (token, action, target) => POST({
    key: 'subsystem:main', action, target,
  }, token);

  // ── 1. 运行身份闸：非运行身份派 QQ 单被拒；B站 按账号主人（R13） ──────
  writeFleet(fleetDoc('char-a'));
  writeBiliOwner('char-a');
  {
    const qqDenied = await call(routes.command, createCommand(tokenB, 'qq', { payload: { key: 'private:10001' } }));
    ok(qqDenied.status === 403 && qqDenied.body.code === 'FOREGROUND_ONLY', '非运行身份 B 派 QQ 单被拒（FOREGROUND_ONLY）', JSON.stringify(qqDenied));
    // P60-R10：用户可见文案改成 P59 之后的真实情况（QQ 按通道、运行身份只做兼容闸）；断言跟着文案收紧，不放宽。
    ok(/QQ 按通道派单/.test(String(qqDenied.body.error || '')) && /角色甲/.test(String(qqDenied.body.error || '')), 'QQ 人话带通道与运行身份名', qqDenied.body.error);
    ok(/通道/.test(String(qqDenied.body.hint || '')) && /控制台不受限/.test(String(qqDenied.body.hint || '')), 'QQ 拒绝带可操作 hint', qqDenied.body.hint);

    const biliDenied = await call(routes.command, createCommand(tokenB, 'bili'));
    ok(biliDenied.status === 403 && biliDenied.body.code === 'BILI_ACCOUNT_READONLY', '非主人 B 派 B站 单被拒（BILI_ACCOUNT_READONLY）');
    ok(/B站 账号归「角色甲」管/.test(String(biliDenied.body.error || '')), 'B站 人话带账号主人名', biliDenied.body.error);

    const qqAllowed = await call(routes.command, createCommand(tokenA, 'qq', { payload: { key: 'private:10001' } }));
    ok(qqAllowed.status === 200 && qqAllowed.body.ok === true, '前台 A 派 QQ 单通过', JSON.stringify(qqAllowed.body).slice(0, 200));
    const biliAllowed = await call(routes.command, createCommand(tokenA, 'bili'));
    ok(biliAllowed.status === 200 && biliAllowed.body.ok === true, '账号主人 A 派 B站 单通过');

    // 其它 target 不受影响（只拦这两类）。
    const workAllowed = await call(routes.command, createCommand(tokenB, 'work'));
    ok(workAllowed.status === 200 && workAllowed.body.ok === true, '非前台 B 派工作单不受影响');
  }

  // ── 2. 启停：QQ 走运行身份兼容闸、B站 归账号主人 ─────────────────────
  {
    const startDenied = await call(routes.subsystem, subsystemAction(tokenB, 'start', 'qq'));
    ok(startDenied.status === 403 && startDenied.body.code === 'FOREGROUND_ONLY', '非前台 B 启 QQ 被拒', JSON.stringify(startDenied));
    const stopDenied = await call(routes.subsystem, subsystemAction(tokenB, 'stop', 'bili'));
    ok(stopDenied.status === 403 && stopDenied.body.code === 'BILI_ACCOUNT_READONLY', '非主人 B 停 B站 被拒');
    const startAllowed = await call(routes.subsystem, subsystemAction(tokenA, 'start', 'qq'));
    ok(startAllowed.status === 200 && startAllowed.body.ok === true, '前台 A 启 QQ 通过', JSON.stringify(startAllowed.body).slice(0, 200));
    const stopAllowed = await call(routes.subsystem, subsystemAction(tokenA, 'stop', 'bili'));
    ok(stopAllowed.status === 200 && stopAllowed.body.ok === true, '账号主人 A 停 B站 通过');
    // 启停其它子系统不拦。
    const mainStart = await call(routes.subsystem, subsystemAction(tokenB, 'start', 'main'));
    ok(mainStart.status === 200 && mainStart.body.ok === true, '非前台 B 启主循环不受影响');
  }

  // ── 3. 单角色/没有名册：永远通过 ─────────────────────────────────────
  {
    fs.rmSync(fleetFile, { force: true });
    clearBiliOwner('char-a');
    clearBiliOwner('char-b');
    const qq = await call(routes.command, createCommand(tokenB, 'qq', { payload: { key: 'private:10001' } }));
    ok(qq.status === 200 && qq.body.ok === true, '没有名册（单角色/升级前）派 QQ 通过');
    const start = await call(routes.subsystem, subsystemAction(tokenB, 'start', 'qq'));
    ok(start.status === 200 && start.body.ok === true, '没有名册启 QQ 通过');

    // 只有当前角色、foreground=自己时也永远通过。
    writeFleet({
      version: 1, foregroundId: 'char-b', maxConcurrent: 3,
      characters: { 'char-b': { enabled: true, heartbeatMs: 300000, lastTickAt: 0, lastError: '', cost: { cny: 0, tokens: 0, day: '' } } },
    });
    const single = await call(routes.command, createCommand(tokenB, 'qq', { payload: { key: 'private:10001' } }));
    ok(single.status === 200 && single.body.ok === true, '单角色（前台=自己）派 QQ 通过');
  }

  // ── 4. set-foreground 编排：停 → 归档 → 写指针 → 原来在跑才重启 ───────
  {
    const calls = [];
    const fakeFleet = {
      _foregroundId: 'char-a',
      snapshot() { return { foregroundId: this._foregroundId, maxConcurrent: 3, characters: [] }; },
      setForeground(id) {
        calls.push(`set:${id}`);
        this._foregroundId = id;
        return { ok: true, snapshot: this.snapshot() };
      },
    };
    const bridge = createForegroundSwitch({
      fleet: fakeFleet,
      bridgeStatus: async () => ({ running: true }),
      stopBridge: async () => { calls.push('stop-bridge'); return { ok: true }; },
      startBridge: async () => { calls.push('start-bridge'); return { ok: true }; },
      stopAllBridgeSessions: async () => { calls.push('stop-sessions'); },
      archiveBridgeRuntimeState: () => { calls.push('archive'); return { dir: 'backups/x', moved: ['sessions.json', 'social-v2.json'] }; },
      getSchedulerStatus: () => ({ running: true }),
      startSchedulerNow: () => { calls.push('start-bili'); return { running: true }; },
      setScheduler: (value) => { if (value === null) calls.push('clear-scheduler'); },
      setSchedulerStatus: (value) => { if (value?.running === false) calls.push('bili-off'); },
      currentDshUrl: () => 'http://127.0.0.1:7209',
      pluginLog: () => {},
    });
    const applied = await bridge.apply('char-b');
    ok(applied.ok === true && applied.foregroundId === 'char-b', '切前台成功并写 foregroundId=char-b', JSON.stringify(applied).slice(0, 300));
    ok(applied.archived?.moved?.join(',') === 'sessions.json,social-v2.json', '归档 sessions.json + social-v2.json');
    ok(applied.bridgeRestarted === true && applied.schedulerRestarted === true, '原来在跑 → 桥接与 B站 都重启');
    // 顺序：B站/QQ 会话 → 停桥接 → 归档 → 写指针 → 重启。
    const idx = (name) => calls.indexOf(name);
    ok(idx('bili-off') >= 0 && idx('stop-sessions') >= 0 && idx('stop-bridge') >= 0 && idx('archive') >= 0 && idx('set:char-b') >= 0 && idx('start-bridge') >= 0 && idx('start-bili') >= 0,
      '编排动作齐全', JSON.stringify(calls));
    ok(idx('bili-off') < idx('stop-bridge') && idx('stop-sessions') < idx('stop-bridge'), '先停 B站 调度/QQ 会话，再停桥接', JSON.stringify(calls));
    ok(idx('stop-bridge') < idx('archive') && idx('archive') < idx('set:char-b'), '先停+归档，再写 foregroundId', JSON.stringify(calls));
    ok(idx('set:char-b') < idx('start-bridge') && idx('set:char-b') < idx('start-bili'), '写完指针才重启', JSON.stringify(calls));
    ok(!calls.some((item) => item.startsWith('switch-character')), '没接身份写入口时不碰 current.json（旧行为）');

    // 已在目标前台 → 不重复停/重启。
    calls.length = 0;
    const again = await bridge.apply('char-b');
    ok(again.ok === true && again.already === true, '已在目标前台 → already，不重复停/重启');
    ok(calls.length === 0, 'already 时没有任何停/重启/归档动作', JSON.stringify(calls));

    // 原来没在跑 → 只归档+写指针，不重启。
    calls.length = 0;
    const idleFleet = {
      _foregroundId: 'char-a',
      snapshot() { return { foregroundId: this._foregroundId, maxConcurrent: 3, characters: [] }; },
      setForeground(id) {
        if (id !== 'char-b') return { ok: false, code: 'FLEET_FOREGROUND', error: '前台角色必须已启用', hint: '先启用这个角色，再切前台' };
        calls.push(`set:${id}`);
        this._foregroundId = id;
        return { ok: true, snapshot: this.snapshot() };
      },
    };
    const idle = createForegroundSwitch({
      fleet: idleFleet,
      bridgeStatus: async () => ({ running: false }),
      stopBridge: async () => { calls.push('stop-bridge'); return { ok: true }; },
      startBridge: async () => { calls.push('start-bridge'); return { ok: true }; },
      stopAllBridgeSessions: async () => { calls.push('stop-sessions'); },
      archiveBridgeRuntimeState: () => { calls.push('archive'); return { dir: 'backups/y', moved: ['sessions.json'] }; },
      getSchedulerStatus: () => ({ running: false }),
      pluginLog: () => {},
    });
    const idleApplied = await idle.apply('char-b');
    ok(idleApplied.ok === true && idleApplied.bridgeRestarted === false && idleApplied.schedulerRestarted === false, '原来没在跑 → 不重启');
    ok(!calls.includes('stop-bridge') && !calls.includes('start-bridge') && calls.includes('archive'), '没在跑时只归档+写指针', JSON.stringify(calls));

    // 错误的前台 id：名册服务会拒；这里确认错误透传，不写指针。
    const before = idleFleet._foregroundId;
    const rejected = await idle.apply('char-missing');
    ok(rejected.ok === false, '未启用/不存在的前台 id 被拒', JSON.stringify(rejected));
    ok(idleFleet._foregroundId === before, '拒绝时前台指针没有变');
  }
  // ── 5. 前台角色解析 + B站 调度器解析钩子（A 方案的地基） ────────────────
  {
    writeFleet(fleetDoc('char-a'));
    ok(readFleetForeground(fleetFile) === 'char-a', 'readFleetForeground 读 foregroundId');
    ok(readFleetForeground(path.join(tmp, 'nope.json')) === '', 'fleet.json 缺失 → 空（回退当前角色）');
    const resolved = resolveForegroundCharacter({
      current: characters[1],
      foregroundId: 'char-a',
      characters,
      characterPaths: (id) => ({ dir: characters.find((item) => item.id === id)?.dir }),
    });
    ok(resolved?.id === 'char-a' && resolved?.dir === dirA, '前台角色解析到 A（QQ/B站 运行身份）', JSON.stringify(resolved));
    ok(resolved?.name === '角色甲', '前台角色带名字');
    const same = resolveForegroundCharacter({ current: characters[1], foregroundId: 'char-b', characters });
    ok(same === characters[1] || same?.id === 'char-b', '前台=当前角色 → 返回当前角色（零差异）');
    const unknown = resolveForegroundCharacter({ current: characters[1], foregroundId: 'char-x', characters });
    ok(unknown?.id === 'char-b', '未知前台 → 回退当前角色');
    const missing = resolveForegroundCharacter({ current: characters[1], foregroundId: 'char-a', characters: [] });
    ok(missing?.id === 'char-b', '找不到角色目录 → 回退当前角色');

    // B站 调度器内部所有 readCurrentCharacter() 都走这个注入；单角色时等价 current。
    setSchedulerCharacterResolver(() => characters[0]);
    ok(currentSchedulerCharacter()?.id === 'char-a', '调度器解析钩子：前台 A');
    const identityA = biliIdentityVars({ config: { admin: { displayName: '主人' } } });
    ok(identityA.characterName === '角色甲', 'B站 身份变量按前台角色渲染', JSON.stringify(identityA));
    setSchedulerCharacterResolver(() => characters[1]);
    ok(currentSchedulerCharacter()?.id === 'char-b', '调度器解析钩子：切到 B');
    setSchedulerCharacterResolver(null);
  }
} finally {
  console.log(`将删除临时目录：${tmp}`);
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-foreground-lock 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-foreground-lock 通过');
