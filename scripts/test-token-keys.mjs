// P76-FIX-S1：分系统 key 服务（不联网、不碰真实 config.json、不写真实 DSH profile）。
//
// 钉住：
// 1. 没有凭据服务时明确「不支持」，不会假装成功；
// 2. set / clear / test 的状态正确，**响应里永远没有密钥值**；
// 3. 旧 GENZAI_*_KEY 只保留只读查询/测试/清理；不再把调用切到分系统密钥路由（setMode 退役、不改配置）；
// 4. 不再写/删 DSH profile 的 genzai-* 路由（applyRoutes 退役、不调外部写入器）；
// 5. routeModelFor 统一返回 deepseek-official/<Flash|Pro>；旧配置里的 genzai-<系统>/<模型> 只读识别为 legacy-route；
// 6. 读旧路由块只读识别（残留 genzai-* 提供方视为历史已写入；裸 id 块不算）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTokenKeysService, normalizeKeyInput, modelIdOf, routeModelFor } from '../plugins/dsh-genzai-sim-agi/lib/token-keys.js';
import { createTokenKeysHandler } from '../plugins/dsh-genzai-sim-agi/lib/routes/token-keys.js';
import { dataHomeForDshHome } from '../src/data-home.js';

const key = 'sk-test-P12-R4-EXAMPLE-DO-NOT-USE';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-token-keys-'));
const resolvedDataHome = dataHomeForDshHome(tmp).home;
if (!path.resolve(resolvedDataHome).startsWith(`${path.resolve(tmp)}${path.sep}`)) throw new Error(`token-keys 测试的数据目录跑出临时目录：${resolvedDataHome}`);
const surfcore = path.join(tmp, 'surfcore');
fs.mkdirSync(surfcore, { recursive: true });
fs.mkdirSync(path.join(tmp, 'profiles', 'demo'), { recursive: true });

function makeCredentials() {
  const store = new Map();
  return {
    store,
    async set(ref, value) { store.set(String(ref), value); },
    async unset(ref) { store.delete(String(ref)); },
    async resolve(ref) { const v = store.get(String(ref)); return v ? { value: v } : undefined; },
    async describe(ref) { const v = store.get(String(ref)); return { configured: Boolean(v), source: v ? 'test-store' : '', writable: true }; },
  };
}

let config = { subsystems: { main: { model: '' }, qq: { model: '' }, bili: { model: 'genzai-bili/x' }, work: { model: 'my-model' } } };
const readConfig = () => JSON.parse(JSON.stringify(config));
let writeCalls = 0;
const writeConfig = () => { writeCalls += 1; };
let applyCalls = 0;
const runApplyRoutes = async () => { applyCalls += 1; return { ok: true, action: 'apply', changed: true, profile: 'demo', file: path.join(tmp, 'profiles', 'demo', 'cordis.patch.yml'), backup: 'x.bak', needsRestart: true }; };

const creds = makeCredentials();
const service = createTokenKeysService({
  dshHome: tmp, getCredentials: () => creds, runApplyRoutes, readConfig, writeConfig,
  fetchBalance: async (k) => {
    assert.equal(k, key, '余额查询要用对应系统的 key');
    return { available: true, balances: [{ currency: 'CNY', total: '12.34', granted: '2.00', toppedUp: '10.34' }] };
  },
  log: () => {},
});

try {
  // 0) 纯函数：统一 provider
  assert.equal(normalizeKeyInput('').ok, false);
  assert.equal(normalizeKeyInput('sk has space').ok, false);
  assert.equal(normalizeKeyInput(key).ok, true);
  assert.equal(modelIdOf('genzai-qq/deepseek-flash'), 'deepseek-flash', '仍能从旧写法里取模型 id（只读兼容）');
  assert.equal(modelIdOf('deepseek-official/deepseek-v4-pro'), 'deepseek-v4-pro');
  assert.equal(modelIdOf(''), 'deepseek-flash');
  assert.equal(routeModelFor('qq', 'my-model'), 'deepseek-official/deepseek-flash', '未知模型回退 Flash，provider 统一 deepseek-official');
  assert.equal(routeModelFor('qq', 'deepseek-v4-pro'), 'deepseek-official/deepseek-v4-pro', '子系统仍可独立选 Pro');
  assert.equal(routeModelFor('main', 'genzai-main/deepseek-v4-pro'), 'deepseek-official/deepseek-v4-pro', '旧写法里的 Pro 也归一为统一 provider');
  assert.equal(routeModelFor('nope', 'deepseek-flash'), '', '未知子系统空串');

  // 1) 初始状态：都未配置；没有路由块
  const before = await service.status();
  assert.equal(before.ok, true);
  assert.equal(before.supported, true);
  assert.equal(before.systems.qq.configured, false);
  assert.equal(before.systems.qq.mode, 'default');
  assert.equal(before.systems.qq.routeModel, 'deepseek-official/deepseek-flash', '状态里给的统一目标为 deepseek-official');
  assert.equal(before.systems.bili.routeModel, 'deepseek-official/deepseek-flash', '旧 bili 模型名只读识别，统一目标仍为 deepseek-official');
  assert.equal(before.routes.applied, false);
  assert.equal(JSON.stringify(before).includes(key), false, '状态里不能有密钥');

  // 2) 保存 key：只回 configured，不回值（旧凭据只留作清理/测试）
  const saved = await service.setKey('qq', key);
  assert.equal(saved.configured, true);
  assert.equal(JSON.stringify(saved).includes(key), false, '保存结果不能回显密钥');
  assert.equal(creds.store.get('GENZAI_QQ_KEY'), key);

  // 3) 测试余额：摘要可以回，key 不行
  const tested = await service.testKey('qq');
  assert.equal(tested.ok, true);
  assert.equal(tested.available, true);
  assert.equal(tested.total, '12.34');
  assert.equal(JSON.stringify(tested).includes(key), false, '测试结果不能回显密钥');

  // 4) 切换调用路由的开关已退役：开/关都拒绝，且不改配置
  for (const on of [true, false]) {
    let error = null;
    try { await service.setMode('qq', on); } catch (e) { error = e; }
    assert.ok(error, `setMode(qq, ${on}) 必须拒绝`);
    assert.equal(error.code, 'TOKEN_ROUTE_RETIRED', '退役错误码');
    assert.ok(String(error.hint).includes('deepseek-official'), '拒绝说明统一提供方与额度账本口径');
    assert.ok(String(error.hint).includes('账本'), '说明花费按子系统账本分开记');
  }
  assert.equal(writeCalls, 0, 'setMode 退役后绝不写子系统模型配置');
  assert.equal(config.subsystems.qq.model, '', '配置保持原样');

  // 5) 写入路由也已退役：不调外部写入器、不产生 apply 记录
  let applyError = null;
  try { await service.applyRoutes(); } catch (e) { applyError = e; }
  assert.ok(applyError && applyError.code === 'TOKEN_ROUTES_RETIRED', 'applyRoutes → TOKEN_ROUTES_RETIRED');
  assert.equal(applyCalls, 0, '不再执行 setup-dsh-routes 写入器');
  assert.equal((await service.status()).routes.applied, false);

  // 6) 只读识别残留的旧路由块（父人自行清理前，页面只读显示历史状态，不视为新调用路径）
  const patchFile = path.join(tmp, 'profiles', 'demo', 'cordis.patch.yml');
  fs.writeFileSync(patchFile, [
    '# === genzai subsystem routes BEGIN ===', '- id: llm-pi-ai-genzai', '  name: "@deepseek-ai/dsh-llm-pi-ai"', '  config:', '    providers: {}', '# === genzai subsystem routes END ===', '',
  ].join('\n'), 'utf8');
  assert.equal((await service.status()).routes.applied, false, '裸 id 老块不算真实 llm-pi-ai 路由写入');
  const legacyBlock = [
    '# === genzai subsystem routes BEGIN ===', '- id: llm-pi-ai', '  name: "@deepseek-ai/dsh-llm-pi-ai"', '  config:', '    providers:',
    '      genzai-main:', '        apiKeyEnv: GENZAI_MAIN_KEY', '      genzai-qq:', '        apiKeyEnv: GENZAI_QQ_KEY',
    '      genzai-bili:', '        apiKeyEnv: GENZAI_BILI_KEY', '      genzai-work:', '        apiKeyEnv: GENZAI_WORK_KEY',
    '      genzai-paint:', '        apiKeyEnv: GENZAI_PAINT_KEY', '      genzai-wechat:', '        apiKeyEnv: GENZAI_WECHAT_KEY',
    '# === genzai subsystem routes END ===', '',
  ].join('\n');
  fs.writeFileSync(patchFile, legacyBlock, 'utf8');
  const legacyRead = await service.status();
  assert.equal(legacyRead.routes.applied, true, '只读识别旧 profile 里残留的完整旧路由块');
  assert.equal(legacyRead.routes.needsRestart, false, '不是本次进程写的，不提示待重启');
  assert.equal(fs.readFileSync(patchFile, 'utf8'), legacyBlock, '只读识别绝不修改/删除旧路由块');
  // 6b) 识别要严：少一个「当年真的会写」的分系统（paint）就不算完整旧块。
  // 锚点是「有 GENZAI_*_KEY 引用的六个子系统」（P80 新增的 game 没有旧密钥引用，也从来没被写进旧块），
  // 所以这里刻意用一个缺项的块证明没有为了变绿把识别放宽成「有一个就算」。
  const partialBlock = legacyBlock.split('\n')
    .filter((line) => !line.includes('genzai-paint:') && !line.includes('GENZAI_PAINT_KEY'))
    .join('\n');
  fs.writeFileSync(patchFile, partialBlock, 'utf8');
  assert.equal((await service.status()).routes.applied, false, '缺 genzai-paint 的旧块不算完整旧路由块');
  fs.writeFileSync(patchFile, legacyBlock, 'utf8');
  config.subsystems.qq.model = 'genzai-qq/deepseek-flash';
  const legacyMode = await service.status();
  assert.equal(legacyMode.systems.qq.mode, 'legacy-route', '旧配置里的 genzai-qq/... 只读识别为历史路由');
  assert.equal(legacyMode.systems.qq.legacyRoute, true);
  assert.equal(legacyMode.systems.qq.routeModel, 'deepseek-official/deepseek-flash', '页面给统一目标 deepseek-official（供迁移）');
  assert.equal(JSON.stringify(legacyMode).includes(key), false, '状态永远不含密钥值');
  config.subsystems.qq.model = '';
  fs.rmSync(patchFile, { force: true });

  // 7) 清理：直接删旧凭据，不再需要先恢复默认；清完 configured=false
  const cleared = await service.clearKey('qq');
  assert.equal(cleared.configured, false);
  assert.equal(creds.store.has('GENZAI_QQ_KEY'), false);
  assert.equal((await service.status()).systems.qq.configured, false);

  // 8) 不支持凭据服务：明确失败
  const bare = createTokenKeysService({ dshHome: tmp, getCredentials: () => null, readConfig, writeConfig, log: () => {} });
  assert.equal((await bare.status()).supported, false);
  await assert.rejects(() => bare.setKey('qq', key), (e) => e.code === 'TOKEN_KEYS_UNSUPPORTED');
  fs.writeFileSync(path.join(surfcore, 'model-keys.json'), JSON.stringify({ version: 1, bySystem: { qq: { key } } }), 'utf8');
  await assert.rejects(() => bare.clearKey('qq'), (e) => e.code === 'TOKEN_KEY_FILE_FALLBACK');
  fs.rmSync(path.join(surfcore, 'model-keys.json'), { force: true });

  // 9) HTTP 面：GET 状态、未知动作 400、错误不带 key；setMode/apply 退役错误经 route 返回
  const calls = [];
  const handler = createTokenKeysHandler({
    json: (res, code, body) => calls.push({ code, body }),
    readBody: async () => JSON.stringify({ action: 'set', system: 'qq', key }),
    tokenKeys: service,
  });
  await handler({ method: 'GET' }, {});
  assert.equal(calls[0].code, 200);
  assert.equal(JSON.stringify(calls[0].body).includes(key), false, 'GET 状态不能有密钥');
  await handler({ method: 'POST' }, {});
  assert.equal(calls[1].body.ok, true);
  assert.equal(JSON.stringify(calls[1].body).includes(key), false, 'POST 结果不能有密钥');
  const unknown = createTokenKeysHandler({ json: (res, code, body) => calls.push({ code, body }), readBody: async () => JSON.stringify({ action: 'nope' }), tokenKeys: service });
  await unknown({ method: 'POST' }, {});
  assert.equal(calls[2].code, 400);

  console.log('🎉 token keys 测试通过（P76-FIX-S1：统一 deepseek-official，旧密钥路由退役为只读/清理）');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
