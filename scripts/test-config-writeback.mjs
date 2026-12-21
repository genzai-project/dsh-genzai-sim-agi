// M-1 回归：DSH 端口兜底写回 config.json 必须走原子写 + 备份，不能直接覆盖。
//
// 为什么值得一条测试：config.json 里有 DPAPI 密文；直接 fs.writeFileSync 覆盖时，
// 进程中断/杀软占用会留下半截文件（含密文丢失 = 所有 token 读不出来）。这条路径只在
// “DSH 端口漂移 + 直接 npm start”时触发，平时没人走到。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const OLD = 'http://127.0.0.1:1';
const FOUND = 'http://127.0.0.1:3099';

const h = await bridgeHarness({
  config: { dsh: { authToken: 'fixture-only', baseUrl: OLD } },
  globals: {
    // DPAPI 编码由 test-config-secrets-io 覆盖；这里桩掉，避免测试真起 PowerShell。
    encodeConfigSecrets: (value) => value,
    probeDshBaseUrl: async () => false,
    discoverDshBaseUrl: async () => FOUND,
  },
});
try {
  const configFile = path.join(h.temp, 'config.json');
  const written = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  assert.equal(written.dsh.baseUrl, FOUND, '端口兜底必须写回自己找到的地址');
  assert.equal(written.dsh.authToken, 'fixture-only', '其它字段/密钥不能丢');
  assert.equal(written.consoleToken, 'fixture-console-token', 'consoleToken 不能丢');
  assert.deepEqual(written.allow, { private: ['123'], groups: ['456'] }, '白名单不能丢');

  const backupDir = path.join(h.temp, 'state', 'dsh-port-backups');
  const backups = fs.readdirSync(backupDir).filter((name) => name.startsWith('config.'));
  assert.equal(backups.length, 1, '写回前必须留一份原始文件备份');
  const backup = JSON.parse(fs.readFileSync(path.join(backupDir, backups[0]), 'utf8'));
  assert.equal(backup.dsh.baseUrl, OLD, '备份必须是写入前的原始内容');
  assert.equal(backup.dsh.authToken, 'fixture-only');

  const leftovers = fs.readdirSync(h.temp).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, [], '原子写不得留下临时文件');
} finally {
  await h.close();
}

console.log('config-writeback tests OK');
