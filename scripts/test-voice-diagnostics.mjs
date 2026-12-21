// 回归：语音失败分类 + 换路策略 + 自检接线
// 2026-10-30：用户分不清「火山挂了 / 本地服务没起 / 音色映射错 / 限流」，全被转述成“TTS 没起来”。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { classifyVoiceError, pickFallbackRoute } from '../src/voice-diagnostics.js';
import { readBridgeSource } from './lib/bridge-src.mjs';

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
};

// 1) 分类：每种真实错误都要落到正确的 code/stage，并带可执行 hint
const cases = [
  ['语音发送频率超限（每分钟最多 2 条），请稍后再试', 'voice.rate-limited', 'send'],
  ['TTS 服务返回 503：角色「age12-cloud」没有配 [voice.characters] 映射', 'voice.config-mapping', 'config'],
  ['TTS 服务没起来（voxd 是否在运行？）：fetch failed', 'voice.service-down', 'service'],
  ['云端合成失败 401: {"code":45000001,"message":"invalid access key"}', 'voice.upstream-auth', 'upstream'],
  ['云端合成失败（网络？）: <urlopen error timed out>', 'voice.upstream-network', 'upstream'],
  ['TTS 服务返回 503：没有引擎能满足这个请求：cloud 不可用', 'voice.engine-failed', 'engine'],
  ['稀奇古怪的错误', 'voice.unknown', 'unknown'],
];
for (const [msg, code, stage] of cases) {
  const r = classifyVoiceError(msg);
  ok(r.code === code && r.stage === stage, `分类：${code}`, `${r.code}/${r.stage}`);
  ok(typeof r.hint === 'string' && r.hint.length > 4, `分类：${code} 有 hint`);
}

// 2) 换路：可重试的才换，且只换到另一条不同地址
{
  const ep = { local: 'http://127.0.0.1:8765', cloud: 'http://127.0.0.1:8767' };
  ok(pickFallbackRoute('cloud', ep, 'voice.upstream-network') === 'local', '云端网络失败 → 换本地');
  ok(pickFallbackRoute('local', ep, 'voice.service-down') === 'cloud', '本地服务没起 → 换云端');
  ok(pickFallbackRoute('cloud', ep, 'voice.rate-limited') === '', '限流不换路');
  ok(pickFallbackRoute('cloud', ep, 'voice.config-mapping') === '', '映射错误不换路');
  ok(pickFallbackRoute('cloud', { local: 'http://127.0.0.1:8767', cloud: 'http://127.0.0.1:8767' }, 'voice.upstream-network') === '', '同一地址不换路');
  ok(pickFallbackRoute('cloud', { cloud: 'http://127.0.0.1:8767' }, 'voice.upstream-network') === '', '没有另一条路就不换');
}

// 3) 接线：桥接/插件/前端三处都要有
{
  const bridge = readBridgeSource() + '\n' + fs.readFileSync(path.resolve('src/bridge/route-assembly.js'), 'utf8');
  const voiceRoutes = fs.readFileSync(path.resolve('src/bridge/routes/voice.js'), 'utf8');
  // P69-S1（D4 BE-15）：语音失败分类/换路已随发送链路拆到 src/bridge/send-chain.js
  // （`../voice-diagnostics.js`），bridge.js 里那份未用导入已删；锚点改到真实接线处。
  ok(/from '\.\.\/voice-diagnostics\.js'/.test(bridge), '桥接（含 send-chain/console-boot）使用 voice-diagnostics');
  ok(/logVoiceError\(/.test(bridge), '桥接记录语音失败');
  ok(bridge.includes("err.code = 'voice.rate-limited'"), '限流错误带 code');
  ok((bridge + voiceRoutes).includes('/api/voice/tts-check'), '桥接提供语音自检端点');
  ok(/pickFallbackRoute\(/.test(bridge), '桥接调用换路策略');

  const host = fs.readFileSync(path.resolve('plugins/dsh-genzai-sim-agi/lib/routes/voice-pet.js'), 'utf8');
  ok(/voice\/tts-check/.test(host), '插件代理自检接口');

  const client = fs.readFileSync(path.resolve('plugins/dsh-genzai-sim-agi/lib/client.js'), 'utf8');
    // P76-FIX S3：发声页只留新架构——旧自检卡片/旧分阶段渲染/旧 /voice/tts-check 调用随旧兼容面板删除；
    // 宿主/桥接的内部自检接口仍保留给 QQ/微信发送语音链路（见本文件上方断言）。
    ok(!client.includes('语音自检') && !/api\("\/voice\/tts-check"/.test(client), 'P76-FIX S3：旧发声页自检卡片与 /voice/tts-check 调用已随旧兼容面板退役');
    ok(client.includes('function VoiceVolcConfigForm(') && client.includes('/voice/providers/cloud.volcengine.tts/config'), '发声页前端只保留新架构（火山备选走新主人配置接口）');
    ok(!client.includes('stageRow'), '前端旧分阶段自检渲染已删除');
}

if (failures) { console.error(`\n${failures} 项失败`); process.exit(1); }
console.log('\n✅ test-voice-diagnostics 通过');
