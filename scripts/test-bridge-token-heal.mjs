#!/usr/bin/env node
/** 第四十三刀：token 自愈（端点跟随/写回/重连/节流）。 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { createTokenHealService } from '../src/bridge/token-heal.js';

function make(overrides = {}) {
  const logs = [];
  const writes = [];
  const bot = {
    accessToken: 'old-ws', url: 'old-url',
    close: () => logs.push('close'), connect: () => logs.push('connect'),
  };
  const cfg = {
    snowluma: {
      accessToken: 'old-http', wsUrl: 'old-url', httpUrl: 'http://old',
      followDiscoveredEndpoint: true,
    },
  };
  const deps = {
    getCfg: () => cfg,
    getBot: () => bot,
    persistSnowLumaEndpoint: (file, value) => {
      writes.push(['endpoint', file, value]);
      return { updated: true, changed: { accessToken: true, wsUrl: true } };
    },
    persistToken: (file, token) => {
      writes.push(['token', file, token]);
      return { updated: true };
    },
    discoverSnowLumaConnection: async () => ({
      ok: true, token: 'new-http', wsToken: 'new-ws', wsUrl: 'new-url',
      baseUrl: 'http://new', source: 'test', self: { user_id: '42' },
    }),
    path,
    ROOT: 'C:/repo',
    log: (...a) => logs.push(a.join(' ')),
    ...overrides,
  };
  const svc = createTokenHealService(deps);
  return { svc, bot, cfg, logs, writes };
}

// apply：跟随时更新 ws/http + 写回 + 重连
{
  const m = make();
  const changed = await m.svc.applyHealedTokens({
    token: 'new-http', wsToken: 'new-ws', wsUrl: 'new-url', baseUrl: 'http://new', source: 'test',
  });
  assert.equal(changed, true);
  assert.equal(m.bot.accessToken, 'new-ws');
  assert.equal(m.bot.url, 'new-url');
  assert.equal(m.cfg.snowluma.accessToken, 'new-http');
  assert.equal(m.cfg.snowluma.wsUrl, 'new-url');
  assert.deepEqual(m.logs.filter((x) => x === 'close' || x === 'connect'), ['close', 'connect']);
  const endpoint = m.writes.find((w) => w[0] === 'endpoint');
  assert.equal(endpoint[2].wsUrl, 'new-url');
  assert.equal(endpoint[2].httpUrl, 'http://new');
  // M-9：日志只记来源/URL，不记 token 片段（前 4 个字符同样是凭据）。
  assert.equal(m.logs.some((x) => x.includes('new-http') || x.includes('new-ws') || x.includes('old-http')), false,
    'token 片段不得进日志');
}

// 关闭端点跟随：只自愈 token，不写/不改 wsUrl
{
  const m = make();
  m.cfg.snowluma.followDiscoveredEndpoint = false;
  m.bot.accessToken = 'new-ws';
  m.bot.url = 'old-url';
  const changed = await m.svc.applyHealedTokens({
    token: 'new-http', wsToken: 'new-ws', wsUrl: 'new-url', baseUrl: 'http://new', source: 'test',
  });
  assert.equal(changed, false);
  assert.equal(m.bot.url, 'old-url');
  assert.equal(m.cfg.snowluma.wsUrl, 'old-url');
  const endpoint = m.writes.find((w) => w[0] === 'endpoint');
  assert.equal('wsUrl' in endpoint[2], false);
  assert.equal(m.logs.some((x) => x.includes('忽略发现到的端点')), true);
}

// sync：只写 token
{
  const m = make();
  await m.svc.syncTokenToFile();
  assert.equal(m.writes[0][0], 'token');
  assert.equal(m.writes[0][2], 'old-http');
}

// heal：成功一次，10 秒内重复调用被节流
{
  let discovered = 0;
  const m = make({
    discoverSnowLumaConnection: async () => {
      discovered += 1;
      return { ok: true, token: 'new-http', wsToken: 'new-ws', wsUrl: 'new-url', baseUrl: 'http://new', source: 'test', self: { user_id: '42' } };
    },
  });
  await m.svc.healTokenIfStale('first');
  await m.svc.healTokenIfStale('second');
  assert.equal(discovered, 1);
  assert.equal(m.logs.some((x) => x.includes('自愈完成')), true);
}

// heal：发现失败不 apply
{
  const m = make({ discoverSnowLumaConnection: async () => ({ ok: false, error: 'offline' }) });
  await m.svc.healTokenIfStale('test');
  assert.equal(m.writes.length, 0);
  assert.equal(m.logs.some((x) => x.includes('自愈失败')), true);
}

console.log('✓ test-bridge-token-heal');
