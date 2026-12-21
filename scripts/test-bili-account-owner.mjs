// P59-R13：B站 账号唯一操控权。
//
// 覆盖：
// 1. bili_cli 写命令分类表（强制写 / 子命令写 / 不算写 / 只读 / 未知保守=写）；
// 2. 归属纯逻辑（唯一 / 冲突 / 没设 / 主人未启用 / 幽灵角色）；
// 3. 桥接 `/api/socialV2/bili-authorize` 路由（缺令牌 401 / 无效 401 / 非主人 403 / 主人 200 /
//    冲突 409 / 主人未启用 403 / 没人设回退 200 + 去角色卡提示 / 不回传令牌）；
// 4. MCP 写前 helper（没令牌不请求 / 403 原样 / 成功 / 网络错误可读）；
// 5. 宿主 bili-owner 服务（名册 + profile + 启用状态 + 幽灵目录）；
// 6. 源码/构建产物契约（MCP 带 token、console-server 放行 bili-authorize、B站 页归属行）。
//
// 不发真 B站 请求、不 spawn bili.mjs、不打印令牌；角色目录都在 os.tmpdir() 的 genzai-* 夹具里。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readPromptSource } from './lib/prompt-source.mjs';
import {
  BILI_CLI_COMMANDS,
  BILI_CLI_WRITE_COMMANDS,
  BILI_CLI_WRITE_SUBCOMMANDS,
  biliCliEnv,
  isBiliWriteCommand,
} from '../src/bili-cli.js';
import {
  BILI_ACCOUNT_ERRORS,
  authorizeBiliWrite,
  biliOwnerDecision,
  biliOwnerWriteDecision,
  resolveBiliAccountOwner,
} from '../src/bili-account.js';
import { createBiliAuthorizeRoutes } from '../src/bridge/routes/bili-authorize.js';
import { createBiliOwnerService } from '../plugins/dsh-genzai-sim-agi/lib/services/bili-owner.js';

let pass = 0;
let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) { pass += 1; console.log(`✅ ${label}`); }
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-bili-owner-'));
if (!tmpRoot.toLowerCase().startsWith(os.tmpdir().toLowerCase())) throw new Error('临时目录越界');
const dirA = path.join(tmpRoot, 'characters', 'char-a');
const dirB = path.join(tmpRoot, 'characters', 'char-b');
fs.mkdirSync(dirA, { recursive: true });
fs.mkdirSync(dirB, { recursive: true });

function writeProfile(dir, accountControl) {
  fs.writeFileSync(path.join(dir, 'profile.json'), `${JSON.stringify({ version: 1, bili: { accountControl } })}\n`);
}
function writeManifest(dir, id, name) {
  fs.writeFileSync(path.join(dir, 'character.json'), `${JSON.stringify({ id, name })}\n`);
}
writeManifest(dirA, 'char-a', '角色甲');
writeManifest(dirB, 'char-b', '角色乙');
writeProfile(dirA, true);
writeProfile(dirB, false);

const characters = [
  { id: 'char-a', name: '角色甲', dir: dirA, enabled: true },
  { id: 'char-b', name: '角色乙', dir: dirB, enabled: true },
];
const readProfile = (character) => {
  try { return JSON.parse(fs.readFileSync(path.join(character.dir, 'profile.json'), 'utf8')); } catch { return null; }
};
const enabledMap = { 'char-a': true, 'char-b': true };
const isEnabled = (id) => enabledMap[String(id)] === true;

try {
  // ── 1. 写命令分类表 ─────────────────────────────────────────────────────
  const forced = ['comment', 'comment-del', 'dynamic', 'dynamic-image', 'dynamic-edit', 'dm', 'share-dynamic', 'daily', 'fav'];
  for (const cmd of forced) ok(isBiliWriteCommand(cmd, []) === true, `强制写：${cmd}`);
  ok(BILI_CLI_WRITE_COMMANDS.length === forced.length, `强制写清单 ${forced.length} 条`);
  ok(forced.every((cmd) => BILI_CLI_WRITE_COMMANDS.includes(cmd)), '强制写清单与判定一致');
  ok(BILI_CLI_COMMANDS.includes('video') && BILI_CLI_COMMANDS.includes('gamefeed'), '命令白名单仍含看视频/gamefeed');

  ok(isBiliWriteCommand('danmaku', ['send', '--msg', 'x']) === true, 'danmaku send 算写');
  ok(isBiliWriteCommand('danmaku', ['--json', 'send']) === true, 'danmaku --json send 仍算写（看第一个非 flag）');
  ok(isBiliWriteCommand('danmaku', ['pre']) === false, 'danmaku pre 不算写');
  ok(isBiliWriteCommand('danmaku', ['history']) === false, 'danmaku history 不算写');
  ok(isBiliWriteCommand('danmaku', []) === false, 'danmaku 无子命令不算写');
  ok(isBiliWriteCommand('fish-guard', ['like', '--bvid', 'BV1']) === true, 'fish-guard like 算写');
  ok(isBiliWriteCommand('fish-guard', ['status']) === false, 'fish-guard status 不算写');
  ok(isBiliWriteCommand('fish-guard', ['plan']) === false, 'fish-guard plan 不算写');
  ok(isBiliWriteCommand('fish-guard', []) === false, 'fish-guard 无子命令不算写');
  ok(isBiliWriteCommand('attack', ['approve', '#1']) === true, 'attack approve 算写');
  ok(isBiliWriteCommand('attack', ['add']) === false, 'attack add 不算写');
  ok(isBiliWriteCommand('attack', ['list']) === false, 'attack list 不算写');
  ok(isBiliWriteCommand('attack', ['reject', '#1']) === false, 'attack reject 不算写');

  for (const cmd of ['quota', 'reply-draft', 'diary', 'night', 'score', 'cache', 'notify', 'gamefeed']) {
    ok(isBiliWriteCommand(cmd, ['set', 'add', 'log']) === false, `${cmd} 不算 B站 写（本地/只读）`);
  }
  for (const cmd of ['quota', 'reply-draft']) ok(BILI_CLI_COMMANDS.includes(cmd), `${cmd} 仍在命令白名单`);
  for (const cmd of ['session', 'thread', 'check-comment', 'check-dynamic', 'check-mention', 'recon', 'video',
    'subtitles', 'watch-video', 'debrief', 'feed', 'prefs', 'watch-history', 'likes', 'selftest', 'deps',
    'search', 'covers', 'whois', 'watch', 'comment-await', 'dm-await', 'await', 'help']) {
    ok(isBiliWriteCommand(cmd, []) === false, `只读：${cmd}`);
  }
  ok(isBiliWriteCommand('rm-rf', []) === true, '未知命令保守按写（宁可多要一次令牌）');
  ok(isBiliWriteCommand('', []) === false, '空命令不算写');
  ok(Object.keys(BILI_CLI_WRITE_SUBCOMMANDS).sort().join(',') === 'attack,danmaku,fish-guard', '子命令写清单固定三条');
  const baseEnv = { PATH: 'x', KEEP: '1' };
  ok(biliCliEnv('', baseEnv) === baseEnv, '不传 characterId → env 原样（不注入）');
  const injected = biliCliEnv('char-b', baseEnv);
  ok(injected?.GENZAI_CHARACTER_ID === 'char-b' && injected?.KEEP === '1' && injected?.PATH === 'x', 'characterId 注入 GENZAI_CHARACTER_ID 且不覆盖其它 env');
  ok(baseEnv.GENZAI_CHARACTER_ID === undefined, '不修改调用方 env 对象');
  ok(biliCliEnv('Bad/../x', baseEnv) === null, '非法 characterId → null（不 spawn）');
  ok(biliCliEnv('char b', baseEnv) === null, '带空格 characterId → null');
  ok(biliCliEnv('a'.repeat(41), baseEnv) === null, '超长 characterId → null');

  // ── 2. 归属纯逻辑 ───────────────────────────────────────────────────────
  const ownerA = resolveBiliAccountOwner({ characters, readProfile });
  ok(ownerA.owner?.id === 'char-a' && ownerA.conflict === false, '唯一主人：A');
  ok(ownerA.owners.length === 1, '归属扫描只回一个 owner');

  writeProfile(dirB, true);
  const conflict = resolveBiliAccountOwner({ characters, readProfile });
  ok(conflict.conflict === true && conflict.owner === null && conflict.owners.length === 2, '两个角色都勾 → 冲突（不挑一个）');
  writeProfile(dirB, false);

  const none = resolveBiliAccountOwner({ characters, readProfile: () => ({ bili: { accountControl: false } }) });
  ok(none.owner === null && none.conflict === false && none.owners.length === 0, '没人勾 → 无主人');
  const broken = resolveBiliAccountOwner({ characters, readProfile: () => { throw new Error('bad'); } });
  ok(broken.owner === null && broken.conflict === false, 'profile 读取抛错按没有资料处理');

  const runOwner = biliOwnerDecision({ ownerInfo: ownerA, current: { id: 'char-b', name: '角色乙' }, isEnabled });
  ok(runOwner.ok === true && runOwner.source === 'owner' && runOwner.character.id === 'char-a', '主人启用 → 按 A 启动');
  const runDisabled = biliOwnerDecision({
    ownerInfo: ownerA, current: { id: 'char-b', name: '角色乙' }, isEnabled: () => false,
  });
  ok(runDisabled.ok === false && runDisabled.code === BILI_ACCOUNT_ERRORS.OWNER_DISABLED, '主人未启用 → 停（不换人）');
  ok(String(runDisabled.error).includes('角色甲') && String(runDisabled.hint).includes('不会自动换人'), '未启用错误带名字 + 不换人提示');
  const runFallback = biliOwnerDecision({
    ownerInfo: { owner: null, owners: [], conflict: false },
    current: { id: 'char-b', name: '角色乙' }, isEnabled,
  });
  ok(runFallback.ok === true && runFallback.source === 'fallback' && runFallback.character.id === 'char-b', '没人勾 → 回退当前角色');
  ok(String(runFallback.hint).includes('去角色卡'), '回退回执带「去角色卡设置归属」');
  const runNoCurrent = biliOwnerDecision({ ownerInfo: { owner: null, owners: [], conflict: false }, current: null, isEnabled });
  ok(runNoCurrent.ok === false && runNoCurrent.code === BILI_ACCOUNT_ERRORS.OWNER_UNSET, '没主人也没当前角色 → 明确失败');
  const runConflict = biliOwnerDecision({
    ownerInfo: conflict, current: { id: 'char-b', name: '角色乙' }, isEnabled,
  });
  ok(runConflict.ok === false && runConflict.code === BILI_ACCOUNT_ERRORS.OWNER_CONFLICT && String(runConflict.error).includes('角色甲'), '冲突 → 停并点名');
  const ghost = biliOwnerDecision({
    ownerInfo: { owner: { id: 'char-x', name: '已删角色', dir: dirA, ghost: true }, owners: [{ id: 'char-x', name: '已删角色' }], conflict: false },
    current: { id: 'char-b', name: '角色乙' }, isEnabled,
  });
  ok(ghost.ok === false && ghost.code === BILI_ACCOUNT_ERRORS.OWNER_MISSING, '主人不存在（幽灵）→ 停（不换人）');

  // ── 3. 写判定 ───────────────────────────────────────────────────────────
  const allowA = biliOwnerWriteDecision({ ownerInfo: ownerA, callerId: 'char-a', current: { id: 'char-a' }, isEnabled });
  ok(allowA.ok === true && allowA.status === 200 && allowA.body.owner === true, '主人写：放行');
  const denyB = biliOwnerWriteDecision({ ownerInfo: ownerA, callerId: 'char-b', current: { id: 'char-b' }, isEnabled });
  ok(denyB.ok === false && denyB.status === 403 && denyB.body.code === BILI_ACCOUNT_ERRORS.READONLY, '非主人写：403 BILI_ACCOUNT_READONLY');
  ok(String(denyB.body.error).includes('角色甲') && String(denyB.body.hint).includes('看视频'), '非主人错误带主人名字 + 可看视频提示');
  ok(denyB.body.owner?.id === 'char-a', '非主人回执带 owner id');
  const fallbackWrite = biliOwnerWriteDecision({
    ownerInfo: { owner: null, owners: [], conflict: false }, callerId: 'char-b', current: { id: 'char-b' }, isEnabled,
  });
  ok(fallbackWrite.ok === true && fallbackWrite.body.fallback === true, '没人勾：回退当前角色可写');
  ok(String(fallbackWrite.body.hint).includes('去角色卡'), '回退写回执带设置归属提示');
  const fallbackOther = biliOwnerWriteDecision({
    ownerInfo: { owner: null, owners: [], conflict: false }, callerId: 'char-a', current: { id: 'char-b', name: '角色乙' }, isEnabled,
  });
  ok(fallbackOther.ok === false && fallbackOther.status === 403 && fallbackOther.body.code === BILI_ACCOUNT_ERRORS.READONLY, '没人勾但不是当前角色：写拒绝（不静默换人）');
  const disabledWrite = biliOwnerWriteDecision({
    ownerInfo: ownerA, callerId: 'char-a', current: { id: 'char-a' }, isEnabled: () => false,
  });
  ok(disabledWrite.ok === false && disabledWrite.body.code === BILI_ACCOUNT_ERRORS.OWNER_DISABLED, '主人未启用：写也拒绝');
  const conflictWrite = biliOwnerWriteDecision({ ownerInfo: conflict, callerId: 'char-a', current: { id: 'char-a' }, isEnabled });
  ok(conflictWrite.ok === false && conflictWrite.status === 409 && conflictWrite.body.code === BILI_ACCOUNT_ERRORS.OWNER_CONFLICT, '冲突：写拒绝 409');
  ok(conflictWrite.body.owners?.length === 2, '冲突回执带两个占用者');

  // ── 4. 桥接路由 ─────────────────────────────────────────────────────────
  const routeCharacters = [...characters];
  writeProfile(dirA, true);
  writeProfile(dirB, false);
  const tokens = { 'token-a': 'char-a', 'token-b': 'char-b' };
  const routes = createBiliAuthorizeRoutes({
    readBody: async (req) => req.body ?? '',
    listCharacters: () => routeCharacters,
    resolveCharacterByToken: (token) => {
      const id = tokens[token];
      const hit = routeCharacters.find((item) => item.id === id);
      return hit ? { id: hit.id, dir: hit.dir, subsystemId: 'bili' } : null;
    },
    readProfile,
    readCurrentCharacter: () => ({ id: 'char-a', name: '角色甲', dir: dirA }),
    isCharacterEnabled: isEnabled,
    log: () => {},
  });
  const responses = [];
  const sendJson = (body, status = 200) => responses.push({ body, status });
  const post = (body, token) => ({
    method: 'POST',
    headers: token ? { 'x-agent-token': token } : {},
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const last = () => responses.at(-1);

  await routes.authorize(post({ command: 'comment', args: [] }, 'token-a'), {}, {}, sendJson);
  ok(last().status === 200 && last().body.ok === true && last().body.owner === true, '主人令牌写命令 → 200 owner:true');
  ok(last().body.character?.id === 'char-a' && last().body.command === 'comment', '路由回执带 owner 角色 + command');
  ok(!JSON.stringify(last().body).includes('token-a'), '路由回执不回传令牌');

  await routes.authorize(post({ command: 'comment' }, 'token-b'), {}, {}, sendJson);
  ok(last().status === 403 && last().body.code === BILI_ACCOUNT_ERRORS.READONLY, '非主人令牌 → 403 BILI_ACCOUNT_READONLY');
  ok(String(last().body.error).includes('角色甲'), '403 error 带账号主人名字');
  ok(String(last().body.hint).includes('B站 账号'), '403 hint 说明账号归属');
  ok(!JSON.stringify(last().body).includes('token-b'), '403 不回传令牌');

  await routes.authorize(post({ command: 'comment' }), {}, {}, sendJson);
  ok(last().status === 401 && last().body.code === BILI_ACCOUNT_ERRORS.TOKEN_REQUIRED, '缺令牌 → 401 BILI_TOKEN_REQUIRED');
  await routes.authorize(post({ command: 'comment' }, 'nope'), {}, {}, sendJson);
  ok(last().status === 401 && last().body.code === BILI_ACCOUNT_ERRORS.TOKEN_INVALID, '无效令牌 → 401 BILI_TOKEN_INVALID');
  await routes.authorize({ method: 'GET', headers: { 'x-agent-token': 'token-a' }, body: null }, {}, { searchParams: new URLSearchParams() }, sendJson);
  ok(last().status === 400 && last().body.code === 'BILI_OWNER_QUERY', 'GET 不带 ownerOnly → 400（只读摘要入口）');
  await routes.authorize({ method: 'GET', headers: {}, body: null }, {}, { searchParams: new URLSearchParams({ ownerOnly: '1' }) }, sendJson);
  ok(last().status === 200 && last().body.owner?.id === 'char-a' && last().body.owner?.name === '角色甲', 'GET ?ownerOnly=1 回主人 id/name');
  ok(last().body.fallback === false && last().body.character?.id === 'char-a', 'GET ownerOnly 回 fallback=false + character');
  ok(!JSON.stringify(last().body).includes('token-a'), 'GET ownerOnly 不回传令牌');
  await routes.authorize(post({ args: [] }, 'token-a'), {}, {}, sendJson);
  ok(last().status === 400 && last().body.code === 'BILI_COMMAND', '缺 command → 400');
  await routes.authorize(post('{bad json', 'token-a'), {}, {}, sendJson);
  ok(last().status === 400 && last().body.code === 'BILI_BODY', '坏 JSON → 400');

  // 没人勾：回退当前角色可写 + 去角色卡提示；不是当前角色则拒绝。
  writeProfile(dirA, false);
  writeProfile(dirB, false);
  await routes.authorize(post({ command: 'dynamic' }, 'token-a'), {}, {}, sendJson);
  ok(last().status === 200 && last().body.fallback === true, '没人勾归属 → 回退当前角色可写（200 fallback）');
  ok(String(last().body.hint || '').includes('去角色卡'), '回退回执带「去角色卡设置归属」');
  await routes.authorize(post({ command: 'dynamic' }, 'token-b'), {}, {}, sendJson);
  ok(last().status === 403 && last().body.code === BILI_ACCOUNT_ERRORS.READONLY, '没人勾但 B 不是当前角色 → 403（不静默换人）');
  await routes.authorize({ method: 'GET', headers: {}, body: null }, {}, { searchParams: new URLSearchParams({ ownerOnly: '1' }) }, sendJson);
  ok(last().status === 200 && last().body.owner === null && last().body.fallback === true && last().body.character?.id === 'char-a', 'GET ownerOnly 没人勾 → owner:null + fallback + 当前角色');

  // 冲突：两个都勾。
  writeProfile(dirA, true);
  writeProfile(dirB, true);
  await routes.authorize(post({ command: 'comment' }, 'token-a'), {}, {}, sendJson);
  ok(last().status === 409 && last().body.code === BILI_ACCOUNT_ERRORS.OWNER_CONFLICT, '两个都勾 → 409 冲突');
  await routes.authorize({ method: 'GET', headers: {}, body: null }, {}, { searchParams: new URLSearchParams({ ownerOnly: '1' }) }, sendJson);
  ok(last().status === 200 && last().body.owner === null && last().body.code === BILI_ACCOUNT_ERRORS.OWNER_CONFLICT, 'GET ownerOnly 冲突 → owner:null + 可读 code');

  // 主人未启用。
  writeProfile(dirA, true);
  writeProfile(dirB, false);
  const routesDisabled = createBiliAuthorizeRoutes({
    readBody: async (req) => req.body ?? '',
    listCharacters: () => routeCharacters,
    resolveCharacterByToken: (token) => (tokens[token] ? { id: tokens[token], dir: tokens[token] === 'char-a' ? dirA : dirB } : null),
    readProfile,
    readCurrentCharacter: () => ({ id: 'char-a', name: '角色甲', dir: dirA }),
    isCharacterEnabled: () => false,
    log: () => {},
  });
  const responses2 = [];
  const sendJson2 = (body, status = 200) => responses2.push({ body, status });
  await routesDisabled.authorize(post({ command: 'comment' }, 'token-a'), {}, {}, sendJson2);
  ok(responses2.at(-1).status === 403 && responses2.at(-1).body.code === BILI_ACCOUNT_ERRORS.OWNER_DISABLED, '主人未启用 → 403 BILI_OWNER_DISABLED（不换人）');
  await routesDisabled.authorize({ method: 'GET', headers: {}, body: null }, {}, { searchParams: new URLSearchParams({ ownerOnly: '1' }) }, sendJson2);
  ok(responses2.at(-1).status === 200 && responses2.at(-1).body.owner === null && responses2.at(-1).body.code === BILI_ACCOUNT_ERRORS.OWNER_DISABLED, 'GET ownerOnly 主人未启用 → owner:null + 可读 code');
  writeProfile(dirA, true);
  writeProfile(dirB, false);

  // ── 5. MCP 写前 helper ─────────────────────────────────────────────────
  const calls = [];
  const requestOk = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, owner: true, hint: '' };
  };
  const noToken = await authorizeBiliWrite({ token: '', command: 'comment', request: requestOk });
  ok(noToken.ok === false && noToken.body.code === BILI_ACCOUNT_ERRORS.TOKEN_REQUIRED, '没令牌 → BILI_TOKEN_REQUIRED');
  ok(String(noToken.body.error).includes('会话令牌'), '没令牌 error 说明要带会话令牌');
  ok(calls.length === 0, '没令牌不调桥接（也就不 spawn）');
  const authOk = await authorizeBiliWrite({ token: 'abc', command: 'comment', args: ['--go'], request: requestOk });
  ok(authOk.ok === true && calls.length === 1, '有令牌 → 调桥接授权');
  ok(calls[0].url === '/api/socialV2/bili-authorize', '授权路径正确');
  ok(calls[0].init.headers['x-agent-token'] === 'abc', '授权头带 x-agent-token');
  ok(JSON.parse(calls[0].init.body).command === 'comment' && Array.isArray(JSON.parse(calls[0].init.body).args), '授权体带 command/args');
  const denied = await authorizeBiliWrite({
    token: 'abc', command: 'dm',
    request: async () => { throw Object.assign(new Error('B站 账号归「角色甲」管'), { code: BILI_ACCOUNT_ERRORS.READONLY, hint: '让角色甲自己发' }); },
  });
  ok(denied.ok === false && denied.body.code === BILI_ACCOUNT_ERRORS.READONLY, '桥接 403 原样回（code 保留）');
  ok(String(denied.body.error).includes('角色甲') && String(denied.body.hint).includes('角色甲'), '403 原样回名字/hint');
  ok(!JSON.stringify(denied.body).includes('abc'), '403 回执不含令牌');
  const netFail = await authorizeBiliWrite({ token: 'abc', command: 'comment', request: async () => { throw new Error('fetch failed'); } });
  ok(netFail.ok === false && netFail.body.code === 'BILI_AUTHORIZE_UNAVAILABLE', '桥接不可达 → 可读错误（不 spawn）');

  // ── 6. 宿主 bili-owner 服务 ─────────────────────────────────────────────
  writeProfile(dirA, true);
  writeProfile(dirB, false);
  const service = createBiliOwnerService({
    charactersRoot: path.join(tmpRoot, 'characters'),
    listCharacters: () => [
      { id: 'char-a', name: '角色甲', dir: dirA },
      { id: 'char-b', name: '角色乙', dir: dirB },
    ],
    fleetSnapshot: () => ({ characters: [
      { id: 'char-a', name: '角色甲', enabled: true },
      { id: 'char-b', name: '角色乙', enabled: true },
    ] }),
    readCurrentCharacter: () => ({ id: 'char-b', name: '角色乙', dir: dirB }),
    log: () => {},
  });
  const svcRun = service.resolve();
  ok(svcRun.ok === true && svcRun.source === 'owner' && svcRun.character.id === 'char-a', '宿主服务：按 A 跑');
  const svcSummary = service.summary({ running: true, characterId: 'char-a' });
  ok(svcSummary.ok === true && svcSummary.owner?.name === '角色甲' && svcSummary.schedulerRunning === true, '页面摘要带主人名字 + 运行态');
  writeProfile(dirA, false);
  const svcFallback = service.resolve();
  ok(svcFallback.ok === true && svcFallback.source === 'fallback' && svcFallback.character.id === 'char-b', '宿主服务：没人勾回退前台角色');
  writeProfile(dirA, true);
  const disabledService = createBiliOwnerService({
    charactersRoot: path.join(tmpRoot, 'characters'),
    listCharacters: () => [
      { id: 'char-a', name: '角色甲', dir: dirA },
      { id: 'char-b', name: '角色乙', dir: dirB },
    ],
    fleetSnapshot: () => ({ characters: [
      { id: 'char-a', name: '角色甲', enabled: false },
      { id: 'char-b', name: '角色乙', enabled: true },
    ] }),
    readCurrentCharacter: () => ({ id: 'char-b', name: '角色乙', dir: dirB }),
    log: () => {},
  });
  const svcDisabled = disabledService.resolve();
  ok(svcDisabled.ok === false && svcDisabled.code === BILI_ACCOUNT_ERRORS.OWNER_DISABLED, '宿主服务：主人未启用 → 停');
  // 幽灵：目录在、名册没有。
  const ghostService = createBiliOwnerService({
    charactersRoot: path.join(tmpRoot, 'characters'),
    listCharacters: () => [{ id: 'char-b', name: '角色乙', dir: dirB }],
    fleetSnapshot: () => ({ characters: [{ id: 'char-b', name: '角色乙', enabled: true }] }),
    readCurrentCharacter: () => ({ id: 'char-b', name: '角色乙', dir: dirB }),
    log: () => {},
  });
  const ghostRun = ghostService.resolve();
  ok(ghostRun.ok === false && ghostRun.code === BILI_ACCOUNT_ERRORS.OWNER_MISSING, '宿主服务：幽灵主人（目录在名册无）→ 停');

  // ── 7. 源码 / 构建产物契约 ─────────────────────────────────────────────
  const read = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
  const mcp = read('src/mcp-snowluma-safe.js');
  ok(mcp.includes('isBiliWriteCommand') && mcp.includes('authorizeBiliWrite'), 'MCP bili_cli 接了写分类与授权 helper');
  ok(/token:\s*z\.string\(\)\.optional\(\)/.test(mcp), 'MCP bili_cli schema 增可选 token');
  ok(mcp.includes('BILI_CLI_COMMANDS.includes(cmd) && isBiliWriteCommand'), 'MCP 只对已知写命令走授权（未知命令仍由 bili-cli 报错）');
  const accountSrc = read('src/bili-account.js');
  ok(accountSrc.includes('/api/socialV2/bili-authorize') && accountSrc.includes("'BILI_TOKEN_REQUIRED'"), '授权 helper 指向桥接路由且给 BILI_TOKEN_REQUIRED');
  const serverSrc = read('src/bridge/console-server.js');
  ok(serverSrc.includes('bili-authorize'), 'console-server 放行子系统令牌到 bili-authorize');
  const assemblySrc = read('src/bridge/route-assembly.js');
  ok(assemblySrc.includes('/api/socialV2/bili-authorize') && assemblySrc.includes('biliAuthorizeRoutes.authorize'), '路由表挂了 bili-authorize');
  const subsystemsSrc = read('src/bridge/routes/subsystems.js');
  ok(subsystemsSrc.includes('resolveBiliOwner') && subsystemsSrc.includes('BILI_ACCOUNT_READONLY'), 'home_command 闸门按账号主人 + 只读错误码');
  const schedulerSrc = read('plugins/dsh-genzai-sim-agi/lib/scheduler.js');
  ok(schedulerSrc.includes('BILI_ACCOUNT_READONLY') && schedulerSrc.includes('bili_cli 的 token'), 'B站 面提示词补了写令牌/归属');
  const promptSrc = readPromptSource();
  ok(promptSrc.includes('BILI_ACCOUNT_READONLY'), 'B站 工具速查补了写令牌/归属');
  const routeSrc = read('plugins/dsh-genzai-sim-agi/lib/routes/overview.js');
  ok(routeSrc.includes('biliOwner'), '概览页返回 biliOwner 摘要');
  const biliUi = read('plugins/dsh-genzai-sim-agi/src-ui/10-bili.js');
  ok(biliUi.includes('BiliOwnerRow') && biliUi.includes('账号归') && biliUi.includes('去角色卡设置'), 'B站 页有「账号归谁」+「去角色卡设置」');
  ok(biliUi.includes('overview?.biliOwner'), 'B站 页读 overview.biliOwner');
  const clientArtifact = read('plugins/dsh-genzai-sim-agi/lib/client.js');
  ok(clientArtifact.includes('bili-owner-row') && clientArtifact.includes('去角色卡设置'), '构建产物含归属行（先跑 build-client）');

  // 工具面不放宽：main profile 仍看不到 bili_cli（源码契约）。
  const toolScope = read('src/tool-scope.js');
  ok(/bili_cli/.test(toolScope), 'tool-scope 仍登记 bili_cli');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-bili-account-owner 失败 ${failures} 项（通过 ${pass}）`);
  process.exit(1);
}
console.log(`\n✅ test-bili-account-owner 通过（${pass} 项）`);
