// R32：四子系统独立 model/effort——解析、归一化、会话 selectModel。
import assert from 'node:assert/strict';
import { parseModelSpec, subsystemModel, resolveSubsystemModel } from '../src/subsystems/model-config.js';
import { normalizeSubsystemsConfig, DEFAULT_SUBSYSTEMS_CONFIG } from '../src/subsystems/config.js';
import { createSubsystemSessionManager } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/sessions.js';

assert.deepEqual(parseModelSpec('deepseek/deepseek-flash'), { provider: 'deepseek', model: 'deepseek-flash' });
assert.deepEqual(parseModelSpec('deepseek-flash', 'foo'), { provider: 'foo', model: 'deepseek-flash' });
assert.deepEqual(parseModelSpec('', 'foo'), { provider: 'foo', model: '' });
assert.deepEqual(parseModelSpec({ provider: 'p', model: 'm' }), { provider: 'p', model: 'm' });

const cfg = {
  dsh: { provider: 'deepseek-official' },
  subsystems: {
    main: { model: 'deepseek/deepseek-flash', effort: 'high' },
    qq: { model: 'deepseek-flash', effort: 'low' },
    bili: { model: 'p/m', effort: 'max' },
    work: { model: '', effort: '' },
  },
};
assert.deepEqual(subsystemModel(cfg, 'main'), { provider: 'deepseek', model: 'deepseek-flash', effort: 'high', configured: true });
assert.deepEqual(subsystemModel(cfg, 'qq'), { provider: 'deepseek-official', model: 'deepseek-flash', effort: 'low', configured: true });
assert.equal(subsystemModel(cfg, 'bili').provider, 'p');
assert.equal(subsystemModel(cfg, 'work').configured, false);

// P14：只给强度/什么都不给时，resolve 必须补出可用的 provider/model
assert.deepEqual(resolveSubsystemModel(cfg, 'main'), {
  provider: 'deepseek', model: 'deepseek-flash', effort: 'high', configured: true, source: 'config',
});
const workResolved = resolveSubsystemModel(cfg, 'work');
assert.deepEqual(workResolved, {
  provider: 'deepseek-official', model: 'deepseek-flash', effort: '', configured: false, source: 'default',
}, '工作空模型回落到 dsh 默认');
const withDsh = resolveSubsystemModel({ dsh: { provider: 'acct', model: 'acct/flash-2' }, subsystems: { main: { effort: 'high' } } }, 'main');
assert.deepEqual(withDsh, { provider: 'acct', model: 'flash-2', effort: 'high', configured: false, source: 'default' },
  'dsh.model 带 provider 时按原样解析');
const fallback = resolveSubsystemModel({ dsh: { model: 'abc' } }, 'qq');
assert.deepEqual(fallback, { provider: 'deepseek-official', model: 'abc', effort: '', configured: false, source: 'default' },
  'dsh.model 只有模型名时用 dsh.provider 兜底');

assert.equal(DEFAULT_SUBSYSTEMS_CONFIG.main.model, '');
assert.equal(DEFAULT_SUBSYSTEMS_CONFIG.work.effort, '');
const normalized = normalizeSubsystemsConfig({ main: { effort: 'nope' }, qq: { model: ' p/m ', effort: 'max' } });
assert.equal(normalized.main.effort, '');
assert.equal(normalized.qq.model, 'p/m');
assert.equal(normalized.qq.effort, 'max');

let seen = null;
const manager = createSubsystemSessionManager({
  ctx: {
    get: (name) => (name === 'sessionController' ? {
      inspect: async () => ({ modelSelection: { lastUsed: { provider: 'old', model: 'old' } } }),
      selectModel: async (req) => { seen = req; return { selected: req }; },
    } : null),
  },
  dshHome: 'x',
});
const selected = await manager.selectModel({ sessionId: 's1', provider: 'p', model: 'm', effort: 'high' });
assert.equal(selected.ok, true);
assert.deepEqual(seen, { sessionId: 's1', provider: 'p', model: 'm', reasoningEffort: 'high' }, '显式模型不能被旧 lastUsed 覆盖');
const effortOnly = await manager.selectModel({ sessionId: 's1', effort: 'low' });
assert.equal(effortOnly.ok, true);
assert.deepEqual(seen, { sessionId: 's1', provider: 'old', model: 'old', reasoningEffort: 'low' }, '只给强度时沿用当前模型');

console.log('✅ test-subsystem-models 通过');
