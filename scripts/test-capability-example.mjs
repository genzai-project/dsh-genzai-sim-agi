#!/usr/bin/env node
// @domain work
// @fast
/**
 * P76-S2 内置示例适配器（local.example.echo）的离线契约测试（被它的 manifest.tests.offline 引用）：
 *  - manifest v1 校验通过；
 *  - 只从 src/capabilities/adapters/ 受信任目录发现（fixture 不进生产发现）；
 *  - 健康永远 unavailable(EXAMPLE_ONLY)：示例不是可用模型，list 不把它列为可用候选，路由不会选它；
 *  - 只做只读健康钩子，没有 execute/网络/文件调用。
 * 运行：node scripts/test-capability-example.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateManifest, createRegistry, evaluateHealth, priceHealth, routeCapability, defaultBudget } from '../src/capabilities/index.js';
import { discoverBuiltinAdapters, collectHooks } from '../plugins/dsh-genzai-sim-agi/lib/capabilities/loader.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.join(ROOT, 'src', 'capabilities', 'adapters', 'local.example.echo');
let failures = 0; let passed = 0;
function ok(cond, label, extra = '') { if (cond) passed += 1; else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); } }

try {
  const manifest = JSON.parse(fs.readFileSync(path.join(DIR, 'manifest.json'), 'utf8'));
  const check = validateManifest(manifest, { adapterId: 'local.example.echo' });
  ok(check.ok === true, '示例 manifest 通过 v1 校验', JSON.stringify(check.errors || []));
  ok(manifest.tests.offline.includes('scripts/test-capability-example.mjs') && fs.existsSync(path.join(ROOT, 'scripts/test-capability-example.mjs')), 'manifest.tests.offline 指向真实存在的本测试');
  ok(manifest.cost.billable === false && manifest.cost.unit === 'request' && manifest.origin === 'local', '示例声明：本地、免费（0 元）');
  ok(manifest.secrets.length === 0 && manifest.access.network === 'none' && manifest.access.externalSend === false, '示例声明：无密钥、无网络、不自动发送');

  const found = await discoverBuiltinAdapters({ repoRoot: ROOT });
  const ids = found.adapters.map((a) => a.manifest.id);
  ok(ids.includes('local.example.echo') && ids.includes('local.dsh.qwen4'), '生产发现：从 src/capabilities/adapters/ 找到内置示例与 S3 Qwen4 文字适配器');
  ok(found.rejected.length === 0, '生产发现：内置目录全部合规（无被拒项）', JSON.stringify(found.rejected));
  ok(!ids.some((id) => /fake|fixture/.test(id)), '生产发现不含任何测试夹具适配器（fake/fixture）');
  const example = found.adapters.find((a) => a.manifest.id === 'local.example.echo');
  ok(example && example.source === 'builtin' && typeof example.hooks.health === 'function' && typeof example.hooks.execute !== 'function', '示例只导出 health 钩子（无 execute，不会发起调用）');
  const hooks = collectHooks({ hookWrapper: {}, hooks: example.hooks });
  ok(typeof hooks.health === 'function' && Object.keys(hooks).length === 1, 'collectHooks 只收集到 health');
  const reg = createRegistry({ adapters: found.adapters, rejected: found.rejected });
  // P76-S4：接入本机听音 5 个本地适配器（audiocpp asr/sep/track、moss 分人、hearttranscriptor 音乐）后，生产发现 = 示例 + Qwen4 + 5 个听音 = 7。
  // P76-S5：发声接入后新增 local.audiocpp.tts（本地 VoxCPM2 说话）+ cloud.minimax.tts + cloud.volcengine.tts（云端一主一备，付费默认不可调用）。
  // P76-S6：画画接入后新增 local.comfyui.paint（本机 ComfyUI 图片+视频，免费）+ dsh.video.minimax（DSH MiniMax H3 按秒付费，默认不启用）；MuzeAI 生图价格未知未注册。
  // P80：新增 local.tela.h3（本机 Tela H3 出片，免费）+ local.mirli.tts（Mirli 发声/她自己的声音）+ local.comfyui.song（ComfyUI/ACE-Step 唱歌）。
  const expectedIds = ['local.example.echo', 'local.dsh.qwen4', 'local.dsh.ollama', 'local.audiocpp.asr', 'local.audiocpp.sep', 'local.audiocpp.track', 'local.moss.diarize', 'local.hearttranscriptor.music', 'local.video.pipeline', 'local.audiocpp.tts', 'local.audiocpp.song', 'cloud.minimax.tts', 'cloud.volcengine.tts', 'local.comfyui.paint', 'dsh.video.minimax',
    'local.tela.h3', 'local.mirli.tts', 'local.comfyui.song'];
  ok(reg.all().length === expectedIds.length && expectedIds.every((id) => ids.includes(id)) && reg.invalid().length === 0, `注册表：生产发现=${expectedIds.length} 个合规适配器（示例 + Qwen4 + P76-S4 听音 5 个 + 观影 1 个 + P76-S5 发声 4 个（含 D1 本地歌曲）+ P76-S6 画画 2 个 + P80 Tela/Mirli/唱歌 3 个）`);
  ok(reg.get('local.dsh.qwen4')?.manifest.kind === 'model' && reg.get('local.dsh.qwen4')?.manifest.capabilities.some((c) => c.id === 'text'), 'Qwen4 适配器声明 text 能力');
  const health = await evaluateHealth({ manifest: reg.get('local.example.echo').manifest, hooks: reg.get('local.example.echo').hooks, probes: { runCheck: async () => ({ ok: false }) } });
  ok(health.state === 'unavailable' && health.reasons.some((r) => r.code === 'EXAMPLE_ONLY'), '示例健康恒为 unavailable(EXAMPLE_ONLY)：不是可用模型');
  reg.setHealth('local.example.echo', priceHealth(reg.get('local.example.echo').manifest, health));
  const routed = routeCapability({ capability: 'speak', params: { text: 'hi' }, origin: 'owner', registry: reg, budget: defaultBudget(''), now: Date.now() });
  // P76-S5：speak 现在有真实的本地/云端适配器（此夹具里尚未刷新健康 → unconfigured），更不会退回不可用的示例。
  ok(routed.ok === false && ['CAPABILITY_UNAVAILABLE', 'CAPABILITY_NOT_CONFIGURED'].includes(routed.error.code), '路由不会选中示例（unavailable 示例不被选；其他真实适配器未就绪时按 NOT_CONFIGURED/UNAVAILABLE 拒绝，非可用）', JSON.stringify(routed.error || {}));
  const explicit = routeCapability({ capability: 'speak', params: { text: 'hi' }, origin: 'owner', registry: reg, budget: defaultBudget(''), now: Date.now(), adapter: 'local.example.echo' });
  ok(explicit.ok === false && explicit.error.code === 'CAPABILITY_UNAVAILABLE', '显式指定示例 → 也按可解释健康原因拒绝（UNAVAILABLE），不调用任何东西');
  // 目录只允许直接子目录里带 manifest.json 的受信任包
  const adaptersRoot = path.join(ROOT, 'src', 'capabilities', 'adapters');
  const entries = fs.readdirSync(adaptersRoot, { withFileTypes: true });
  ok(entries.every((e) => e.isDirectory() && fs.existsSync(path.join(adaptersRoot, e.name, 'manifest.json'))), 'adapters 目录只有带 manifest.json 的直接子目录');
} catch (error) {
  failures += 1;
  console.error('❌ 未捕获异常：', error?.stack || error);
}
console.log(failures ? `\n❌ test-capability-example：${passed} passed, ${failures} failed` : `\n✅ test-capability-example 通过：${passed} 项断言`);
process.exit(failures ? 1 : 0);
