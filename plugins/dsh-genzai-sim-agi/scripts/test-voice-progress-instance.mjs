// 回归守卫：语音包安装进度必须能跨请求存活。
// 2026-10-28 事故：/api/voice/* 为了"配置热生效"改成每个请求都 createVoicePacks()，
// 而安装进度（activeInstalls）存在实例里 → POST 的实例随请求结束销毁，
// 后续 GET 是新实例 → 前端永远拿不到进度，只显示"开始安装…"。
//
// 2026-11-10：结构拆分后 startConsoleServer 的请求入口从内联 async 回调变成
// `http.createServer(handleRequest)`，旧断言（找 `http.createServer(async (req, res)`）失效。
// 2026-11-11 B5：createServer/listen 又迁到 src/bridge/console-listen.js；startConsoleServer
// 只调用 `listenConsole(...)`。这里钉**真正的不变量**：实例只在一个地方构造、缓存声明在
// 创建 server 之前、语音路由拿的是注入的 getter 而不是自己 new 一个。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../../../src/bridge.js', import.meta.url));
const VOICE_ROUTE = fileURLToPath(new URL('../../../src/bridge/routes/voice.js', import.meta.url));
const LISTEN = fileURLToPath(new URL('../../../src/bridge/console-listen.js', import.meta.url));

const src = fs.readFileSync(SRC, 'utf8');
const voiceRoute = fs.readFileSync(VOICE_ROUTE, 'utf8');
const listenSrc = fs.readFileSync(LISTEN, 'utf8');

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
};

const startIdx = src.indexOf('function startConsoleServer()');
ok(startIdx > 0, '找到 startConsoleServer');

// B5：真正的 server 创建在 listenConsole 模块；bridge 里只调用 listenConsole(...)。
const listenIdx = src.indexOf('listenConsole(', startIdx);
ok(listenIdx > startIdx, 'startConsoleServer 调用 listenConsole(...)');
ok(listenSrc.includes('http.createServer('), 'console-listen 里有 http.createServer');
ok(listenSrc.includes('server.listen('), 'console-listen 里有 server.listen');

const cacheIdx = src.indexOf('let vpCache', startIdx);
ok(cacheIdx > startIdx, '存在 vpCache 缓存');
ok(cacheIdx < listenIdx, 'vpCache 声明在创建 server **之前**（否则每个请求都会被重置）');
ok(src.includes('function getVoicePacksCached()'), '存在 getVoicePacksCached()');

// 只允许一个构造点，而且它必须在 getVoicePacksCached 内部。
const getterIdx = src.indexOf('function getVoicePacksCached()');
ok(getterIdx > startIdx, 'getVoicePacksCached 定义在 startConsoleServer 内部');
const constructions = [...src.matchAll(/createVoicePacks\(/g)]
  .map((m) => m.index)
  .filter((idx) => {
    const lineStart = src.lastIndexOf('\n', idx) + 1;
    return !src.slice(lineStart, idx).includes('import');
  });
ok(constructions.length === 1, '全文件只有一个 createVoicePacks 构造点', `实得 ${constructions.length}`);
ok(constructions.every((idx) => idx > getterIdx), '构造点只在 getVoicePacksCached 内部');

// 缓存 key 必须跟着 config.json 变（mtime/size），否则改配置要重启才生效。
const getterBody = src.slice(getterIdx, getterIdx + 1200);
ok(/mtimeMs|statSync/.test(getterBody), '缓存 key 基于 config.json 的 mtime（保证热生效）');
ok(!/const vp = createVoicePacks\(freshCfg\)/.test(src), '不要在每个请求里直接 createVoicePacks（进度会丢）');

// 语音路由必须用注入的 getter：自己 new 一个同样会丢进度。
ok(voiceRoute.includes('getVoicePacksCached'), '语音路由拿到的是注入的 getVoicePacksCached');
ok(!voiceRoute.includes('createVoicePacks('), '语音路由不得自己构造 voice packs 实例');

if (failures) { console.error(`\n${failures} 项失败`); process.exit(1); }
console.log('\n✅ test-voice-progress-instance 通过');
