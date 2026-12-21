#!/usr/bin/env node
/** 第三十八刀：history 补历史。 */
import assert from 'node:assert/strict';
import { createHistoryService, HISTORY_UNSUPPORTED_RETRY_MS } from '../src/bridge/history.js';

function make(overrides = {}) {
  const st = { bootstrapSent: true, recentMessages: [], unread: [], lastUnreadSeq: 0, lastHistoryMessageTime: 0 };
  const socialV2 = { conversations: new Map([['group:1', st], ['group:2', { bootstrapSent: false }]]) };
  const calls = [];
  const deps = {
    getCfg: () => ({ snowluma: { httpUrl: 'http://127.0.0.1:3000' }, socialV2: { context: { recentLimit: 2, unreadLimit: 2 }, history: { limit: 5 } }, deny: { users: [] }, ownerQQ: '999', fishGuard: {} }),
    getCurrentMode: () => 'reserved2',
    getSocialV2: () => socialV2,
    getSocialV2State: () => st,
    saveSocialV2State: () => calls.push(['save']),
    isSessionAllowedInCurrentMode: () => true,
    segmentsToText: async (_segs, opts) => opts?.includeReply === false ? 'plain' : 'text',
    extractMediaFromSegments: () => [{ kind: 'image' }],
    extractForwardIds: () => ['f1'],
    truncateText: (s) => String(s).slice(0, 200),
    truncateTextTail: (s) => String(s).slice(-200),
    isFishName: () => false,
    ownerMessageLabel: () => '主人',
    selectMissedHistory: (candidates) => candidates,
    summarizeHistoryCatchup: (picked) => ({ total: picked.length, incoming: picked.filter((c) => !c.isSelf).length, self: picked.filter((c) => c.isSelf).length }),
    historyWatermark: () => 0,
    normalizeHistoryConfig: (v) => ({ enabled: true, includePrivate: true, wake: true, maxAgeMinutes: 60, limit: 5, ...v }),
    HISTORY_CATCHUP_THROTTLE_MS: 1000,
    historyFetchErrorAt: new Map(),
    scheduleWakeV2: (key, reason) => calls.push(['wake', key, reason]),
    getSelfUserId: () => '10001',
    fetch: async () => { throw new Error('unused'); },
    AbortSignal: globalThis.AbortSignal,
    log: (...a) => calls.push(['log', ...a]),
    ...overrides,
  };
  return { svc: createHistoryService(deps), deps, st, socialV2, calls };
}

// config / targets
{
  const { svc } = make();
  assert.equal(svc.historyCatchUpConfig().enabled, true);
  const targets = svc.historyCatchUpTargets({ includePrivate: true });
  assert.deepEqual(targets.map((t) => t.key), ['group:1'], 'bootstrap 未完成的会话不补');
}

// candidate + append
{
  const { svc, st } = make();
  const raw = {
    message_id: 'm1', time: 1700000000, user_id: '777', sender: { card: '甲' },
    message: [{ type: 'text', data: { text: '你好' } }],
  };
  const c = await svc.historyCandidateFromRaw(raw);
  assert.equal(c.messageId, 'm1');
  assert.equal(c.sender, '甲');
  assert.equal(c.text, 'text');
  const summary = svc.appendHistoryCatchupV2('group:1', [c], { trigger: 'online', watermark: 0, maxAgeMs: 10 ** 9, fetched: 1 });
  assert.equal(summary.total, 1);
  assert.equal(st.unread.length, 1);
  assert.equal(st.lastUnreadSeq, 1);
  assert.equal(st.lastHistoryCatchup.trigger, 'online');
}

// run：disabled / 二代总开关关闭 / 无 selfId / throttle
{
  const disabled = make({ normalizeHistoryConfig: () => ({ enabled: false }) });
  assert.equal((await disabled.svc.runHistoryCatchUp()).disabled, true);
  const off = make({ getCfg: () => ({ snowluma: {}, socialV2: { enabled: false, context: {}, history: { limit: 5 } }, deny: { users: [] }, ownerQQ: '999', fishGuard: {} }) });
  assert.equal((await off.svc.runHistoryCatchUp()).skipped, 'disabled', '总开关关闭时不补历史');
  const noSelf = make({ getSelfUserId: () => '' });
  assert.equal((await noSelf.svc.runHistoryCatchUp()).skipped, 'no-self-id');
  const m = make();
  const result = await m.svc.runHistoryCatchUp('online', { force: true });
  assert.equal(result.ok, true);
}

// fetch unsupported：404 后缓存，不再请求
{
  const m = make({
    fetch: async () => ({ ok: false, status: 404, json: async () => ({ status: 'failed', retcode: 1404, wording: 'unsupported' }) }),
  });
  assert.equal(await m.svc.fetchOneBotHistory('group', '1', 5), null);
  assert.equal(m.calls.some((c) => c[0] === 'log' && String(c[1]).includes('未实现')), true);
  assert.equal(await m.svc.fetchOneBotHistory('group', '1', 5), null);
}

// P75-R6 / D5-BE-L8：不支持判定不再永久 —— 窗口内零请求，TTL 到期探测一次；恢复后自愈。
{
  assert.equal(HISTORY_UNSUPPORTED_RETRY_MS, 30 * 60 * 1000, '不支持判定的重试窗口为 30 分钟');
  let clock = 1_000_000;
  let fetches = 0;
  let recovered = false;
  const m = make({
    now: () => clock,
    fetch: async () => {
      fetches += 1;
      if (recovered) return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { messages: [{ message_id: 'm1' }, { message_id: 'm2' }] } }) };
      return { ok: false, status: 404, json: async () => ({ status: 'failed', retcode: 1404, wording: 'unsupported' }) };
    },
  });
  assert.equal(await m.svc.fetchOneBotHistory('group', '1', 5), null);
  assert.equal(fetches, 1, '首次 404 记下不支持');
  clock += 60_000;
  assert.equal(await m.svc.fetchOneBotHistory('group', '1', 5), null);
  assert.equal(fetches, 1, '窗口内不再请求');
  clock += HISTORY_UNSUPPORTED_RETRY_MS - 60_000 - 1;
  assert.equal(await m.svc.fetchOneBotHistory('group', '1', 5), null);
  assert.equal(fetches, 1, 'TTL 到期前 1ms 仍不请求');
  clock += 1;
  recovered = true;
  const list = await m.svc.fetchOneBotHistory('group', '1', 5);
  assert.equal(fetches, 2, 'TTL 到期只探测一次');
  assert.deepEqual(list.map((item) => item.message_id), ['m1', 'm2'], '接口恢复后返回历史消息');
  assert.equal((await m.svc.fetchOneBotHistory('group', '1', 5)).length, 2, '恢复后后续调用正常请求');
  assert.equal(fetches, 3, '恢复后不再被旧判定挡住');
}

// 仍不支持：到期探测一次并在途单飞（并发调用不形成探测风暴），失败后重新计 TTL。
{
  const clockState = { now: 2_000_000 };
  let fetches = 0;
  let gate = null;
  const m = make({
    now: () => clockState.now,
    fetch: async () => {
      fetches += 1;
      if (gate) await gate.promise;
      return { ok: false, status: 404, json: async () => ({ status: 'failed', retcode: 1404, wording: 'unsupported' }) };
    },
  });
  assert.equal(await m.svc.fetchOneBotHistory('group', '1', 5), null);
  assert.equal(fetches, 1);
  clockState.now += HISTORY_UNSUPPORTED_RETRY_MS;
  let release;
  gate = { promise: new Promise((resolve) => { release = resolve; }) };
  const first = m.svc.fetchOneBotHistory('group', '1', 5);
  await Promise.resolve();
  const second = await m.svc.fetchOneBotHistory('group', '1', 5);
  const third = await m.svc.fetchOneBotHistory('group', '2', 5);
  assert.equal(second, null, '到期探测在途时同一 action 的其他调用本轮跳过');
  assert.equal(third, null, '其它会话也不重复发探测');
  assert.equal(fetches, 2, '到期窗口只放一个在途探测');
  release();
  gate = null;
  assert.equal(await first, null);
  assert.equal(fetches, 2, '探测仍 404 不追加请求');
  clockState.now += 1;
  assert.equal(await m.svc.fetchOneBotHistory('group', '1', 5), null);
  assert.equal(fetches, 2, '仍不支持后重新计 30 分钟窗口');
  clockState.now += HISTORY_UNSUPPORTED_RETRY_MS;
  assert.equal(await m.svc.fetchOneBotHistory('group', '1', 5), null);
  assert.equal(fetches, 3, '再过一个 TTL 才允许下一次探测');
  const unsupportedLogs = m.calls.filter((c) => c[0] === 'log' && String(c[1]).includes('未实现'));
  assert.equal(unsupportedLogs.length, 3, '每次确认不支持各记一条（含重试窗口提示）');
  assert.ok(unsupportedLogs.every((c) => String(c[1]).includes('分钟后重试一次')), '日志写明会按窗口重试');
}

// 两个历史接口的判定互相独立：群接口不支持不影响私聊接口。
{
  let fetches = 0;
  const m = make({
    fetch: async () => {
      fetches += 1;
      return { ok: false, status: 404, json: async () => ({ status: 'failed', retcode: 1404, wording: 'unsupported' }) };
    },
  });
  assert.equal(await m.svc.fetchOneBotHistory('group', '1', 5), null);
  assert.equal(await m.svc.fetchOneBotHistory('group', '1', 5), null);
  assert.equal(fetches, 1, '群接口 404 后缓存');
  assert.equal(await m.svc.fetchOneBotHistory('private', '2', 5), null);
  assert.equal(fetches, 2, '私聊接口不受群接口判定影响，仍请求一次');
  assert.equal(await m.svc.fetchOneBotHistory('private', '2', 5), null);
  assert.equal(fetches, 2, '私聊接口 404 后也缓存');
}

// 请求异常：5 分钟内只报一次（H-2）——deps 漏注入时这里会抛 ReferenceError。
{
  const m = make({ fetch: async () => { throw new Error('gateway down'); } });
  assert.equal(await m.svc.fetchOneBotHistory('group', '1', 5), null);
  assert.equal(await m.svc.fetchOneBotHistory('group', '1', 5), null);
  const errorLogs = m.calls.filter((c) => c[0] === 'log' && String(c[1]).includes('请求异常'));
  assert.equal(errorLogs.length, 1, '同一 action 的请求异常 5 分钟内只报一次');
}

// 漏注入 historyFetchErrorAt 必须在构造时就失败，而不是运行时静默。
assert.throws(() => make({ historyFetchErrorAt: undefined }), /缺少依赖 historyFetchErrorAt/);

console.log('✓ test-bridge-history');
