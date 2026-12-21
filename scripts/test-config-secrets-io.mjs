// D3 接线回归：临时 QQBOT_ROOT/DSH_HOME 下，store 读明文、保存加密、再读回明文。
// 真实 DPAPI 只在 Windows 跑；非 Windows 跳过。绝不碰真实 config.json。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (process.platform !== 'win32') {
  console.log('SKIP test-config-secrets-io：非 Windows（DPAPI 不可用）');
  process.exit(0);
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'config-secrets-io-'));
const root = path.join(temp, 'root');
const dshHome = path.join(temp, 'dsh');
fs.mkdirSync(root, { recursive: true });
fs.mkdirSync(dshHome, { recursive: true });
fs.mkdirSync(path.join(root, 'src'), { recursive: true });
fs.writeFileSync(path.join(root, 'src', 'bridge.js'), '// fixture\n', 'utf8');
fs.copyFileSync(path.resolve('config.example.json'), path.join(root, 'config.example.json'));
fs.writeFileSync(path.join(root, 'config.json'), `${JSON.stringify({
  dsh: { authToken: 'io-dsh-token' },
  snowluma: { accessToken: 'io-snow-token' },
  consoleToken: 'io-console-token',
  allow: { private: ['1'], groups: [] },
}, null, 2)}\n`, 'utf8');

process.env.SURFCORE_QQBOT_ROOT = root;
process.env.SURFCORE_ROOT = root;
process.env.QQBILI_QQBOT_ROOT = root;
process.env.DSH_HOME = dshHome;

try {
  const { readQqConfig, saveQqConfig } = await import('../plugins/dsh-genzai-sim-agi/lib/store.js');
  const first = readQqConfig().config;
  assert.equal(first.dsh.authToken, 'io-dsh-token');
  assert.equal(first.snowluma.accessToken, 'io-snow-token');
  assert.equal(first.consoleToken, 'io-console-token');

  saveQqConfig(first);
  const raw = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
  for (const [label, value] of [['dsh.authToken', raw.dsh?.authToken], ['snowluma.accessToken', raw.snowluma?.accessToken], ['consoleToken', raw.consoleToken]]) {
    assert.equal(String(value).startsWith('dpapi:v1:'), true, `${label} 应加密落盘`);
  }
  const second = readQqConfig().config;
  assert.equal(second.dsh.authToken, 'io-dsh-token');
  assert.equal(second.snowluma.accessToken, 'io-snow-token');
  assert.equal(second.consoleToken, 'io-console-token');
  console.log('✅ config-secrets-io：读明文 → 保存加密 → 再读回明文');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
