// P49-R5：B站 调度器模型/强度/预设以 bridge.json（readQqConfig）的 subsystems.bili 为准。
// 三组场景：① bridge 有值 → 原样传给 startScheduler；② readUnified 没有 subsystems → 不影响；
// ③ bridge 没有 subsystems.bili → 传空（不抛），旧 bili.agentPreset 只做迁移兜底。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRuntimeControl } from '../plugins/dsh-genzai-sim-agi/lib/services/runtime-control.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-bili-model-'));
const cred = path.join(tmp, 'bili.cred');
fs.writeFileSync(cred, 'x', 'utf8');

function make({ bridge = {}, unified = {} } = {}) {
  const calls = [];
  const service = createRuntimeControl({
    ctx: { marker: 'ctx' },
    readUnified: () => ({ config: unified }),
    readQqConfig: () => ({ config: bridge }),
    readCurrentCharacter: () => ({ id: 'char-a' }),
    DSH_HOME: tmp,
    PROJECT_ROOT: tmp,
    BILI_CRED: cred,
    BILI_MJS: 'bili.mjs',
    BILI_WORKSPACE_TITLE: 'B站',
    biliWorkspacePath: (home) => path.join(home, 'bili-ws'),
    startScheduler: (ctx, opts) => {
      calls.push(['startScheduler', ctx, opts]);
      return { stop() {}, retire: async () => {} };
    },
    tokenBudget: {},
    orchestrator: {},
    pluginLog: (line) => calls.push(['log', line]),
    fs, path,
  });
  return { service, calls };
}
function startOpts(calls) {
  const start = calls.find((c) => c[0] === 'startScheduler');
  return start ? start[2] : null;
}

try {
  // ① bridge 有完整 bili 配置；readUnified 另有冲突的 subsystems（旧读法）——必须 bridge 优先。
  {
    const { service, calls } = make({
      bridge: {
        subsystems: {
          bili: { model: 'genzai-bili/deepseek-flash', effort: 'low', preset: 'genzai-bili' },
        },
      },
      unified: {
        platforms: { start: { bili: true } },
        subsystems: { bili: { model: 'deepseek-official/deepseek-pro', effort: 'max' } },
        dsh: { provider: 'deepseek-official', model: 'deepseek-flash' },
      },
    });
    const status = service.startSchedulerNow({ manual: true });
    assert.equal(status.running, true, 'bridge 有配置时调度器启动');
    const opts = startOpts(calls);
    assert.ok(opts, 'startScheduler 被调用');
    assert.equal(opts.provider, 'deepseek-official', '旧 genzai-bili 路由名读取时归一为 deepseek-official（P76-FIX-S1）');
    assert.equal(opts.model, 'deepseek-flash', 'model 来自 bridge');
    assert.equal(opts.effort, 'low', 'effort 来自 bridge');
    assert.equal(opts.agentPreset, 'genzai-bili', 'preset 来自 bridge');
  }

  // ② data/config.json（readUnified）没有 subsystems 段——不影响 bridge 的 B站 模型。
  {
    const { service, calls } = make({
      bridge: {
        subsystems: {
          bili: { model: 'genzai-bili/deepseek-flash', effort: 'low' },
        },
      },
      unified: { platforms: { start: { bili: true } }, dsh: { provider: 'deepseek-official' } },
    });
    const status = service.startSchedulerNow({ manual: true });
    assert.equal(status.running, true);
    const opts = startOpts(calls);
    assert.equal(opts.provider, 'deepseek-official', '旧路由名归一为统一 deepseek-official');
    assert.equal(opts.model, 'deepseek-flash');
    assert.equal(opts.effort, 'low');
    assert.equal(opts.agentPreset, 'genzai-bili', 'bridge 没 preset 时回默认 genzai-bili');
  }

  // ③ bridge 没有 subsystems.bili：model/provider/effort 传空，不抛；旧 agentPreset 迁移兜底。
  {
    const { service, calls } = make({
      bridge: { subsystems: {} },
      unified: { platforms: { start: { bili: true } }, bili: { agentPreset: 'legacy-bili-preset' } },
    });
    const status = service.startSchedulerNow({ manual: true });
    assert.equal(status.running, true, 'bridge 缺 bili 配置也要能启动（不抛）');
    const opts = startOpts(calls);
    assert.equal(opts.model, '', '缺省 model 传空');
    assert.equal(opts.provider, '', '缺省 provider 传空（交给宿主默认）');
    assert.equal(opts.effort, '', '缺省 effort 传空');
    assert.equal(opts.agentPreset, 'legacy-bili-preset', '旧 bili.agentPreset 迁移兜底');
  }

  // ④ bridge preset 优先于旧 agentPreset（迁移只在 bridge 缺 preset 时生效）。
  {
    const { service, calls } = make({
      bridge: { subsystems: { bili: { preset: 'bridge-preset' } } },
      unified: { platforms: { start: { bili: true } }, bili: { agentPreset: 'legacy' } },
    });
    service.startSchedulerNow({ manual: true });
    assert.equal(startOpts(calls).agentPreset, 'bridge-preset', 'bridge preset 优先');
  }

  // ⑤ 旧宿主/单测没注入 readQqConfig：退回 readUnified，不抛。
  {
    const calls = [];
    const service = createRuntimeControl({
      ctx: {}, readUnified: () => ({
        config: { platforms: { start: { bili: true } }, subsystems: { bili: { model: 'genzai-bili/deepseek-flash', effort: 'low' } } },
      }),
      readCurrentCharacter: () => ({ id: 'char-a' }),
      DSH_HOME: tmp, PROJECT_ROOT: tmp, BILI_CRED: cred, BILI_MJS: 'bili.mjs',
      BILI_WORKSPACE_TITLE: 'B站', biliWorkspacePath: (home) => path.join(home, 'bili-ws'),
      startScheduler: (ctx, opts) => { calls.push(['startScheduler', ctx, opts]); return { stop() {} }; },
      tokenBudget: {}, orchestrator: {}, pluginLog: () => {}, fs, path,
    });
    service.startSchedulerNow({ manual: true });
    const opts = startOpts(calls);
    assert.equal(opts.provider, 'deepseek-official', '旧路由名归一为统一 deepseek-official');
    assert.equal(opts.model, 'deepseek-flash');
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('✅ test-subsystem-bili-model: 5 组场景通过');
