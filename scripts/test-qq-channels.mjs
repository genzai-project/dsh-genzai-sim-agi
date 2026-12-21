#!/usr/bin/env node
/**
 * P59-R9：多 QQ 通道纯逻辑 + 宿主服务。
 * 覆盖：mask/账号校验/去重/端口冲突/缺号/缺 token/无 profile/老用户唯一号/快照不含 token/落盘原子。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  QQ_CHANNEL_CODES, maskUin, normalizeUin, qqAccountOf, buildChannelPlan,
  channelOfCharacter, channelOfUin, buildChannelSnapshot,
} from '../src/qq-channels.js';
import { createQqChannelsService } from '../plugins/dsh-genzai-sim-agi/lib/services/qq-channels.js';

let count = 0;
function ok(cond, message) {
  count += 1;
  assert.ok(cond, message);
}
function eq(actual, expected, message) {
  count += 1;
  assert.deepEqual(actual, expected, message);
}

// ── 1. maskUin：永不返回完整 uin ─────────────────────────────────────────────
{
  eq(maskUin('2714529612'), '2714****12', '10 位号前 4 后 2');
  eq(maskUin(2714529612), '2714****12', '数字也接受');
  eq(maskUin('12345'), '12****45', '5 位号前 2 后 2');
  eq(maskUin('1234'), '12****34', '4 位号也不完整暴露');
  eq(maskUin('abc'), '****', '非数字给 ****');
  ok(!maskUin('2714529612').includes('2714529612'), '打码结果不含完整号');
}

// ── 2. normalizeUin：5–12 位、首位非 0、全角可收 ────────────────────────────
{
  eq(normalizeUin('2714529612'), '2714529612', '合法 10 位');
  eq(normalizeUin('12345'), '12345', '合法 5 位');
  eq(normalizeUin('１２３４５６'), '123456', '全角数字转半角');
  eq(normalizeUin('012345'), '', '首位 0 拒绝');
  eq(normalizeUin('1234'), '', '4 位拒绝');
  eq(normalizeUin('1234567890123'), '', '13 位拒绝');
  eq(normalizeUin('12345a'), '', '非数字拒绝');
  eq(normalizeUin(''), '', '空拒绝');
  eq(normalizeUin(123456), '123456', '数字也接受');
}

// ── 3. qqAccountOf：两种 profile 形状 ───────────────────────────────────────
{
  eq(qqAccountOf({ qq: { account: '12345' } }), '12345', '标准 profile');
  eq(qqAccountOf({ account: '12345' }), '12345', '扁平 profile');
  eq(qqAccountOf(null), '', '空 profile');
  eq(qqAccountOf({ qq: {} }), '', '没有 account');
}

const token = (uin, httpPort, wsPort, { httpToken = `h-${uin}`, wsToken = `w-${uin}` } = {}) => ({
  uin: String(uin),
  file: `onebot_${uin}.json`,
  http: { host: '127.0.0.1', port: httpPort, token: httpToken },
  ws: { host: '127.0.0.1', port: wsPort, token: wsToken },
});
const characters = [
  { id: 'char-a', name: 'A' },
  { id: 'char-b', name: 'B' },
];

// ── 4. 空输入：不挂通道、不报错 ─────────────────────────────────────────────
{
  const plan = buildChannelPlan({ characters });
  eq(plan.channels.length, 0, '没有 profile/号 = 0 通道');
  eq(plan.issues.length, 0, '没有 profile/号 = 0 issue');
  eq(plan.primaryUin, '', '没有通道 = 主通道空');

  const emptyAccount = buildChannelPlan({
    characters,
    profiles: { 'char-a': { qq: { account: '' } } },
    tokens: [token('2714529612', 3000, 3001)],
  });
  eq(emptyAccount.channels.length, 1, '有 profile 但 qq.account 空 + 唯一号 = 老用户映射');
  eq(emptyAccount.channels[0].source, 'legacy', '老用户映射 source=legacy');
  eq(emptyAccount.channels[0].characterId, 'char-a', '映射给第一个角色（没有当前角色时）');

  const emptyAccountTwo = buildChannelPlan({
    characters,
    profiles: { 'char-a': { qq: { account: '' } } },
    tokens: [token('2714529612', 3000, 3001), token('3999999999', 3002, 3003)],
  });
  eq(emptyAccountTwo.channels.length, 0, '空账号 + 两个号 = 不猜');
  eq(emptyAccountTwo.issues[0]?.code, QQ_CHANNEL_CODES.NOT_SET, '空账号 + 两个号提示去角色卡填');
}

// ── 5. 正常单通道 ───────────────────────────────────────────────────────────
{
  const plan = buildChannelPlan({
    characters,
    profiles: { 'char-a': { qq: { account: '2714529612' } } },
    tokens: [token('2714529612', 3000, 3001)],
    currentCharacterId: 'char-a',
  });
  eq(plan.channels.length, 1, '一个映射 = 一条通道');
  const ch = plan.channels[0];
  eq(ch.characterId, 'char-a', '通道带角色');
  eq(ch.uin, '2714529612', '内部有 uin');
  eq(ch.uinMasked, '2714****12', '对外打码');
  eq(ch.wsUrl, 'ws://127.0.0.1:3001', 'WS URL');
  eq(ch.httpUrl, 'http://127.0.0.1:3000', 'HTTP URL');
  eq(ch.ports, { http: 3000, ws: 3001 }, '端口');
  eq(ch.source, 'profile', '来源=profile');
  eq(plan.primaryUin, '2714529612', '主通道');
  eq(channelOfCharacter(plan, 'char-a')?.uin, '2714529612', 'channelOfCharacter');
  eq(channelOfCharacter(plan, 'char-b'), null, '没映射的角色无通道');
  eq(channelOfUin(plan, '2714529612')?.characterId, 'char-a', 'channelOfUin');
  eq(channelOfUin(plan, '99999999'), null, '未知 uin 无通道');
}

// ── 6. 非法 QQ 号 ───────────────────────────────────────────────────────────
{
  const plan = buildChannelPlan({
    characters,
    profiles: { 'char-a': { qq: { account: 'abc' } } },
    tokens: [],
  });
  eq(plan.channels.length, 0, '非法号不挂通道');
  eq(plan.issues[0]?.code, QQ_CHANNEL_CODES.ACCOUNT_INVALID, '报 QQ_ACCOUNT_INVALID');
  ok(plan.issues[0]?.hint.includes('角色卡'), '给可操作提示');
}

// ── 7. 同号两角色 ───────────────────────────────────────────────────────────
{
  const plan = buildChannelPlan({
    characters,
    profiles: {
      'char-a': { qq: { account: '2714529612' } },
      'char-b': { qq: { account: '2714529612' } },
    },
    tokens: [token('2714529612', 3000, 3001)],
  });
  eq(plan.channels.length, 0, '同号两角色都不挂');
  eq(plan.issues.length, 1, '只报一条重复');
  eq(plan.issues[0].code, QQ_CHANNEL_CODES.ACCOUNT_DUPLICATE, 'QQ_ACCOUNT_DUPLICATE');
  ok(plan.issues[0].error.includes('A') && plan.issues[0].error.includes('B'), '错误里带两个角色名');
}

// ── 8. SnowLuma 没这个号 / 缺 token ─────────────────────────────────────────
{
  const notFound = buildChannelPlan({
    characters,
    profiles: { 'char-a': { qq: { account: '2714529612' } } },
    tokens: [token('3999999999', 3000, 3001)],
  });
  eq(notFound.channels.length, 0, '没这个号不挂');
  eq(notFound.issues[0].code, QQ_CHANNEL_CODES.NOT_FOUND, 'QQ_CHANNEL_NOT_FOUND');

  const incomplete = buildChannelPlan({
    characters,
    profiles: { 'char-a': { qq: { account: '2714529612' } } },
    tokens: [{ uin: '2714529612', http: { host: '127.0.0.1', port: 3000, token: '' }, ws: { host: '127.0.0.1', port: 3001, token: 'w' } }],
  });
  eq(incomplete.channels.length, 0, '缺 HTTP token 不挂');
  eq(incomplete.issues[0].code, QQ_CHANNEL_CODES.INCOMPLETE, 'QQ_CHANNEL_INCOMPLETE');

  const noWs = buildChannelPlan({
    characters,
    profiles: { 'char-a': { qq: { account: '2714529612' } } },
    tokens: [{ uin: '2714529612', http: { host: '127.0.0.1', port: 3000, token: 'h' }, ws: null }],
  });
  eq(noWs.issues[0].code, QQ_CHANNEL_CODES.INCOMPLETE, '缺 WS 也不完整');
}

// ── 9. 端口冲突（第二号默认还是 3000/3001）─────────────────────────────────
{
  const plan = buildChannelPlan({
    characters,
    profiles: {
      'char-a': { qq: { account: '2714529612' } },
      'char-b': { qq: { account: '3999999999' } },
    },
    tokens: [token('2714529612', 3000, 3001), token('3999999999', 3000, 3001)],
  });
  eq(plan.channels.length, 0, '端口冲突两条都不起');
  ok(plan.issues.some((item) => item.code === QQ_CHANNEL_CODES.PORT_CONFLICT), 'QQ_CHANNEL_PORT_CONFLICT');
  ok(plan.issues.find((item) => item.code === QQ_CHANNEL_CODES.PORT_CONFLICT)?.hint.includes('3002/3003'), '提示改 3002/3003');

  const fixed = buildChannelPlan({
    characters,
    profiles: {
      'char-a': { qq: { account: '2714529612' } },
      'char-b': { qq: { account: '3999999999' } },
    },
    tokens: [token('2714529612', 3000, 3001), token('3999999999', 3002, 3003)],
  });
  eq(fixed.channels.length, 2, '端口不同 = 两条通道');
  eq(fixed.channels[0].characterId, 'char-a', '按 characterId 排序');
  eq(fixed.channels[1].characterId, 'char-b', '第二条在后面');
  eq(fixed.primaryUin, '2714529612', '主通道取排序第一个');
}

// ── 10. 老用户：全都没填 QQ 号，唯一号只在内存里映射 ───────────────────────
{
  const legacy = buildChannelPlan({
    characters,
    profiles: { 'char-a': { qq: { account: '' } }, 'char-b': { qq: { account: '' } } },
    tokens: [token('2714529612', 3000, 3001)],
    currentCharacterId: 'char-b',
  });
  eq(legacy.channels.length, 1, '唯一号映射一条');
  eq(legacy.channels[0].characterId, 'char-b', '映射给当前角色');
  eq(legacy.channels[0].source, 'legacy', 'source=legacy');
  eq(legacy.issues.length, 0, '老用户不报错');

  const two = buildChannelPlan({
    characters,
    profiles: {},
    tokens: [token('2714529612', 3000, 3001), token('3999999999', 3002, 3003)],
  });
  eq(two.channels.length, 0, '两个号但没映射 = 不猜');
  eq(two.issues[0]?.code, QQ_CHANNEL_CODES.NOT_SET, 'QQ_CHANNEL_NOT_SET');
  ok(two.issues[0]?.hint.includes('角色卡'), '提示去角色卡填号');

  const cfgLegacy = buildChannelPlan({
    characters: [],
    tokens: [],
    legacy: { uin: '2714529612', wsUrl: 'ws://127.0.0.1:3001', wsToken: 'w', httpUrl: 'http://127.0.0.1:3000', httpToken: 'h' },
  });
  eq(cfgLegacy.channels.length, 1, '旧 config 兜底一条');
  eq(cfgLegacy.channels[0].source, 'legacy', '兜底 source=legacy');
  eq(cfgLegacy.primaryUin, '2714529612', '旧 config 也定主通道');
}

// ── 11. 快照：不泄露 token/明文 uin/URL ─────────────────────────────────────
{
  const plan = buildChannelPlan({
    characters,
    profiles: { 'char-a': { qq: { account: '2714529612' } } },
    tokens: [token('2714529612', 3000, 3001)],
  });
  const snap = buildChannelSnapshot(plan, {
    onlineByUin: { 2714529612: true },
    errorsByUin: { 2714529612: 'fixture error' },
    now: () => Date.parse('2026-12-09T00:00:00Z'),
  });
  eq(snap.version, 1, '快照版本');
  eq(snap.channels.length, 1, '快照一条通道');
  eq(snap.channels[0].uinMasked, '2714****12', '快照打码');
  eq(snap.channels[0].online, true, '在线状态');
  eq(snap.channels[0].httpPort, 3000, 'HTTP 端口');
  eq(snap.channels[0].wsPort, 3001, 'WS 端口');
  eq(snap.channels[0].lastError, 'fixture error', '最近错误');
  const text = JSON.stringify(snap);
  ok(!text.includes('2714529612'), '快照不含明文 uin');
  ok(!text.includes('h-2714529612') && !text.includes('w-2714529612'), '快照不含 token');
  ok(!text.includes('ws://') && !text.includes('http://'), '快照不含 URL');
  ok(!('uin' in snap.channels[0]), '通道对象没有 uin 字段');
}

// ── 12. 宿主服务：落盘/在线探测/坏文件不炸/资料变更刷新 ────────────────────
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-qq-channels-'));
  if (!tmp.startsWith(os.tmpdir() + path.sep + 'genzai-')) throw new Error(`临时目录越界：${tmp}`);
  try {
    const dataHome = path.join(tmp, 'data');
    const stateDir = path.join(dataHome, 'state');
    const charA = path.join(dataHome, 'characters', 'char-a');
    const charB = path.join(dataHome, 'characters', 'char-b');
    fs.mkdirSync(charA, { recursive: true });
    fs.mkdirSync(charB, { recursive: true });
    fs.writeFileSync(path.join(charA, 'profile.json'), JSON.stringify({ qq: { account: '2714529612' } }));
    fs.writeFileSync(path.join(charB, 'profile.json'), JSON.stringify({ qq: { account: '3999999999' } }));
    const tokens = [token('2714529612', 3000, 3001), token('3999999999', 3002, 3003)];
    const calls = [];
    const service = createQqChannelsService({
      dataHome,
      stateDir,
      listCharacters: () => [
        { id: 'char-a', name: 'A', dir: charA },
        { id: 'char-b', name: 'B', dir: charB },
      ],
      readCurrentCharacter: () => ({ id: 'char-a' }),
      readConfig: () => ({ snowluma: { homeDir: path.join(tmp, 'snow') } }),
      homeDirs: [path.join(tmp, 'snow')],
      readTokens: (home) => { calls.push(['readTokens', home]); return tokens; },
      fetchImpl: async (url) => {
        calls.push(['fetch', url]);
        if (url.includes(':3002')) {
          return { ok: false, status: 401, json: async () => ({ status: 'failed', retcode: 1401, wording: 'token rejected' }) };
        }
        return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { user_id: 2714529612, nickname: 'A' } }) };
      },
      pluginLog: () => {},
    });
    eq(service.file, path.join(stateDir, 'qq-channels.json'), '快照文件位置');

    const first = await service.refresh({ force: true, probe: true });
    eq(first.ok, true, 'refresh 成功');
    eq(first.channels.length, 2, '两条通道');
    eq(first.channels.find((item) => item.characterId === 'char-a')?.online, true, 'A 在线');
    eq(first.channels.find((item) => item.characterId === 'char-b')?.online, false, 'B 探测失败');
    ok(first.channels.find((item) => item.characterId === 'char-b')?.lastError.includes('token rejected'), 'B 带可读错误');
    ok(fs.existsSync(service.file), '快照已落盘');
    const disk = fs.readFileSync(service.file, 'utf8');
    ok(!disk.includes('2714529612'), '落盘不含明文 uin');
    ok(!disk.includes('h-2714529612') && !disk.includes('w-3999999999'), '落盘不含 token');
    ok(!disk.includes('ws://') && !disk.includes('http://'), '落盘不含 URL');
    const parsed = JSON.parse(disk);
    eq(parsed.version, 1, '落盘版本');
    ok(Array.isArray(parsed.issues), '落盘 issues 是数组');

    const again = await service.refresh({ force: false, probe: true });
    eq(again.throttled, true, '5s 内非强制刷新被节流');

    const noProbe = await service.refresh({ force: true, probe: false });
    eq(noProbe.channels.length, 2, '不探测也返回通道');
    ok(noProbe.channels.every((item) => item.online === false), '不探测 online=false');

    const snap = service.snapshot();
    eq(snap.channels.length, 2, 'snapshot 读内存快照');

    // 资料变更：把 B 的号改成和 A 一样 → 下一次刷新报重复且不挂通道。
    fs.writeFileSync(path.join(charB, 'profile.json'), JSON.stringify({ qq: { account: '2714529612' } }));
    const afterChange = await service.onProfilesChanged();
    eq(afterChange.channels.length, 0, '同号后两条都不挂');
    ok(afterChange.issues.some((item) => item.code === QQ_CHANNEL_CODES.ACCOUNT_DUPLICATE), '资料变更后报重复');

    // 坏 profile / 坏快照文件都不炸。
    fs.writeFileSync(path.join(charA, 'profile.json'), '{ bad json');
    fs.writeFileSync(service.file, '{ bad snapshot');
    const recovered = await service.refresh({ force: true, probe: false });
    eq(recovered.ok, true, '坏文件后仍能刷新');
    eq(service.snapshot().version, 1, '坏快照读回空快照');

    // 没有 dataHome/stateDir 时构造要 fail-fast（调用方能明确报装配错误）。
    assert.throws(() => createQqChannelsService({ dataHome: '' }), /缺少 dataHome/, '缺 dataHome 抛错');
    count += 1;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

console.log(`✅ test-qq-channels：${count} 项通过`);
