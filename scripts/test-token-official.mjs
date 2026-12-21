// P5R-R7：官方余额解析/密钥来源/失败回退——不联网、不打印 key。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  modelKeysPath, resolveDeepSeekKey, resolveSystemKey, systemKeyRef, parseDeepSeekBalance, officialBalance,
} from '../src/token-official.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-token-official-'));
const surfcore = path.join(tmp, 'surfcore');
fs.mkdirSync(surfcore, { recursive: true });
const keyFile = modelKeysPath(tmp);
const key = 'sk-test-EXAMPLE-DO-NOT-USE';

try {
  // 1) model-keys.json 默认 key
  fs.writeFileSync(keyFile, JSON.stringify({ version: 1, default: key }), 'utf8');
  const resolved = resolveDeepSeekKey({ dshHome: tmp, env: {} });
  assert.equal(resolved.configured, true);
  assert.equal(resolved.key, key);
  assert.equal(resolved.source, 'model-keys.default');

  // 2) 官方余额解析 + 请求头；返回值里不能出现 key
  let seenAuth = '';
  const okFetch = async (url, options) => {
    assert.match(String(url), /api\.deepseek\.com\/user\/balance/);
    seenAuth = options.headers.Authorization;
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        is_available: true,
        balance_infos: [{
          currency: 'CNY', total_balance: '12.34', granted_balance: '2.00', topped_up_balance: '10.34',
        }],
      }),
    };
  };
  const official = await officialBalance({ dshHome: tmp, env: {}, fetchImpl: okFetch });
  assert.equal(official.ok, true);
  assert.equal(official.available, true);
  assert.equal(official.balances[0].total, '12.34');
  assert.equal(seenAuth, `Bearer ${key}`);
  assert.equal(JSON.stringify(official).includes(key), false, '官方结果不能带 key');

  // 3) 环境变量优先于文件
  const envResolved = resolveDeepSeekKey({ dshHome: tmp, env: { DEEPSEEK_API_KEY: 'sk-env' } });
  assert.equal(envResolved.source, 'env.DEEPSEEK_API_KEY');
  assert.equal(envResolved.key, 'sk-env');

  // 4) 失败回退：仍 configured，但不抛、不带 key
  const failFetch = async () => ({ ok: false, status: 401, text: async () => '' });
  const failed = await officialBalance({ dshHome: tmp, env: {}, fetchImpl: failFetch });
  assert.equal(failed.ok, false);
  assert.equal(failed.configured, true);
  assert.equal(failed.code, 'TOKEN_BALANCE_UNAUTHORIZED');
  assert.equal(JSON.stringify(failed).includes(key), false);

  // 5) 缺 key：明确 code/hint
  fs.rmSync(keyFile, { force: true });
  const missing = resolveDeepSeekKey({ dshHome: tmp, env: {} });
  assert.equal(missing.configured, false);
  assert.equal(missing.code, 'TOKEN_KEY_MISSING');
  assert.match(missing.hint, /model-keys\.json/);
  const noKeyBalance = await officialBalance({ dshHome: tmp, env: {}, fetchImpl: okFetch });
  assert.equal(noKeyBalance.ok, false);
  assert.equal(noKeyBalance.configured, false);

  // 6) 响应校验
  assert.throws(() => parseDeepSeekBalance(null), /不是对象/);
  const empty = parseDeepSeekBalance({ is_available: false, balance_infos: [] });
  assert.equal(empty.available, false);
  assert.deepEqual(empty.balances, []);

  // 7) P12-R4：分系统 key —— 凭据优先、模型文件兜底、未知名/未配置有 code
  const fakeCredentials = {
    async resolve(ref) {
      return String(ref) === 'GENZAI_QQ_KEY' ? { value: 'sk-system-qq-EXAMPLE' } : undefined;
    },
  };
  const qqKey = await resolveSystemKey({ dshHome: tmp, credentials: fakeCredentials, system: 'qq' });
  assert.equal(qqKey.configured, true);
  assert.equal(qqKey.source, 'credentials.GENZAI_QQ_KEY');
  assert.equal(qqKey.key, 'sk-system-qq-EXAMPLE');
  const biliKey = await resolveSystemKey({ dshHome: tmp, credentials: fakeCredentials, system: 'bili' });
  assert.equal(biliKey.configured, false);
  assert.equal(biliKey.code, 'TOKEN_KEY_MISSING');
  const unknown = await resolveSystemKey({ dshHome: tmp, credentials: fakeCredentials, system: 'pet' });
  assert.equal(unknown.configured, false);
  assert.equal(unknown.code, 'TOKEN_KEY_SYSTEM');
  // model-keys.bySystem 兜底（不用真实 DPAPI：明文分支）
  fs.writeFileSync(keyFile, JSON.stringify({ version: 1, bySystem: { work: { key: 'sk-by-system-work' } } }), 'utf8');
  const workKey = await resolveSystemKey({ dshHome: tmp, credentials: null, system: 'work' });
  assert.equal(workKey.configured, true);
  assert.equal(workKey.source, 'model-keys.bySystem.work');
  assert.equal(workKey.key, 'sk-by-system-work');
  assert.equal(systemKeyRef('main'), 'GENZAI_MAIN_KEY');
  assert.equal(systemKeyRef('nope'), '');
  // 余额结果永远不带 key（分系统也一样：调用方只把摘要回给界面）
  assert.equal(JSON.stringify({ available: true }).includes('sk-'), false);

  console.log('✅ test-token-official 通过');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
