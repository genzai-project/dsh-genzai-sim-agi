// E0：插件读 config.json 的 consoleToken 必须先解密，再发给桥接。
//
// 回归背景（D3 漏网）：config 迁移成 `dpapi:v1:` 后，插件仍把原始密文当
// x-console-token 发出去，而桥接拿“解密后的真令牌”比较 → 所有 callBridge 401。
// 这里用临时 SURFCORE_ROOT/DSH_HOME 验证：明文原样、密文解不开时回退
// state/console-token、短/非法格式也回退、没有回退文件时返回空串。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'console-token-root-'));
const tempDsh = fs.mkdtempSync(path.join(os.tmpdir(), 'console-token-dsh-'));
const configFile = path.join(tempRoot, 'config.json');
const stateToken = 'state-console-token-1234567890';

fs.mkdirSync(path.join(tempRoot, 'src'), { recursive: true });
fs.mkdirSync(path.join(tempRoot, 'state'), { recursive: true });
fs.mkdirSync(tempDsh, { recursive: true });
fs.writeFileSync(path.join(tempRoot, 'src', 'bridge.js'), '// fixture bridge placeholder\n', 'utf8');
fs.writeFileSync(path.join(tempRoot, 'state', 'console-token'), stateToken, 'utf8');
// 必须在 import 之前存在 config.json + src/bridge.js，否则 paths.js 会把 QQBOT_ROOT
// 解析到真实仓库（那会读真实配置）。
fs.writeFileSync(configFile, JSON.stringify({ consoleToken: 'plain-console-token-123456' }, null, 2), 'utf8');

process.env.SURFCORE_ROOT = tempRoot;
process.env.SURFCORE_QQBOT_ROOT = tempRoot;
process.env.QQBILI_QQBOT_ROOT = tempRoot;
process.env.DSH_HOME = tempDsh;
process.env.SURFCORE_SKIP_AUTOSTART = '1';

try {
  const { consoleToken } = await import('../plugins/dsh-genzai-sim-agi/lib/bridge.js');
  const { invalidateConfigCache } = await import('../src/config-cache.js');

  function writeConfig(value) {
    fs.writeFileSync(configFile, JSON.stringify({ consoleToken: value }, null, 2), 'utf8');
    // 测试里显式失效，避免依赖文件时间戳精度。
    invalidateConfigCache(configFile);
  }

  writeConfig('plain-console-token-123456');
  assert.equal(consoleToken(), 'plain-console-token-123456', '明文 token 应原样返回');

  // 解不开的 DPAPI 信封：必须回退到 state/console-token，而不是把密文发出去。
  // 用空 payload（`dpapi:v1:`）让 unprotectString 在 spawn 之前就抛 DPAPI_EMPTY_INPUT：
  // 既覆盖回退分支，又不让 gate 依赖 PowerShell / 在输出里留下原生错误噪声。
  writeConfig('dpapi:v1:');
  assert.equal(consoleToken(), stateToken, '解不开的密文必须回退 state/console-token');

  // 与桥接相同口径：长度不足 16 或含非法字符都视为未配置。
  writeConfig('short');
  assert.equal(consoleToken(), stateToken, '非法长度的 token 应回退');

  writeConfig('bad token with spaces');
  assert.equal(consoleToken(), stateToken, '非法字符的 token 应回退');

  // 空值同样回退。
  writeConfig('');
  assert.equal(consoleToken(), stateToken, '空 token 应回退');

  // 没有回退文件时返回空串（调用方不会带 x-console-token，桥接会拒绝而不是误用密文）。
  fs.rmSync(path.join(tempRoot, 'state', 'console-token'), { force: true });
  writeConfig('');
  assert.equal(consoleToken(), '', '没有回退文件时应返回空串');

  console.log('✅ plugin consoleToken：解密/格式校验/回退口径 通过');
} finally {
  try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(tempDsh, { recursive: true, force: true }); } catch {}
}
