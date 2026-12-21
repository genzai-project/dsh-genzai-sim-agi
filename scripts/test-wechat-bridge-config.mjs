// @domain config-security,bridge
// 微信桥接配置回归（P73-S8 真机暴露）：桥接 loadConfig 必须把顶层 wechat 块带进运行时 cfg，
// 否则真实桥接下白名单/管理员读成空默认、helper.pythonPath 退回系统 python（缺 venv 依赖）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pickBridgeWechatConfig } from '../src/bridge/config-io.js';

let checks = 0;
const ok = (cond, message) => { checks += 1; assert.ok(cond, message); };

const wx = { helper: { pythonPath: 'fake-venv\\Scripts\\python.exe', autoStart: true }, admin: ['wxid_owner'], allow: { private: ['wxid_owner'], groups: ['123@chatroom'] } };
ok(pickBridgeWechatConfig({ wechat: wx }) === wx, '合法 wechat 块原样带入（同一个对象）');
ok(pickBridgeWechatConfig({}) === undefined, '缺 wechat → undefined');
ok(pickBridgeWechatConfig(null) === undefined, 'file 为 null → undefined');
ok(pickBridgeWechatConfig([]) === undefined, 'file 为数组 → undefined');
ok(pickBridgeWechatConfig({ wechat: [] }) === undefined, 'wechat 为数组 → undefined');
ok(pickBridgeWechatConfig({ wechat: 'x' }) === undefined, 'wechat 为非对象 → undefined');
ok(pickBridgeWechatConfig({ wechat: { helper: { pythonPath: 'p' } } }).helper.pythonPath === 'p', 'helper.pythonPath 不被改写');

// loadConfig 的接线本身很容易再漏（这次的 bug），用源码断言钉住调用点。
const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(here, '..', 'src', 'bridge', 'config-io.js'), 'utf8');
ok(source.includes('cfg.wechat = pickBridgeWechatConfig(file);'), 'loadConfig 把 wechat 带入 bridge cfg');
const fnStart = source.indexOf('function loadConfig()');
const fnEnd = source.indexOf('return cfg;', fnStart);
ok(fnStart > 0 && fnEnd > fnStart, '找到 loadConfig 主体');
const body = source.slice(fnStart, fnEnd);
ok(body.includes('cfg.wechat = pickBridgeWechatConfig(file);'), '赋值位于 loadConfig 函数体内');
ok(body.includes('cfg.subsystems ='), '既有 subsystems 原样带入未被破坏');
ok(!/cfg\.wechat\s*=\s*\{\s*\}/.test(body), '没有把 wechat 覆盖成空对象/默认');

console.log(`✅ test-wechat-bridge-config 通过（${checks} 项断言）`);
