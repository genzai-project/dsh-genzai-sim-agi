// H-5 回归：合体层（~/.dsh/surfcore/config.json）的秘密字段脱敏/还原/加密。
//
// 为什么重要：GET /config 原来把 unified 原样返回，GitHub token 会明文回显给任何能调
// 控制台的客户端；保存时又不编码。这条测试用临时 QQBOT_ROOT + DSH_HOME，绝不碰真实配置。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SECRET = 'ghp_test_secret_do_not_leak';
const SEARCH_KEY = 'io-search-key';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'unified-secrets-'));
const root = path.join(temp, 'root');
const dshHome = path.join(temp, 'dsh');
fs.mkdirSync(path.join(root, 'src'), { recursive: true });
fs.writeFileSync(path.join(root, 'src', 'bridge.js'), '// fixture\n', 'utf8');
fs.copyFileSync(path.resolve('config.example.json'), path.join(root, 'config.example.json'));
fs.writeFileSync(path.join(root, 'config.json'), `${JSON.stringify({}, null, 2)}\n`, 'utf8');

const unifiedDir = path.join(dshHome, 'surfcore');
fs.mkdirSync(unifiedDir, { recursive: true });
const unifiedFile = path.join(unifiedDir, 'config.json');
fs.writeFileSync(unifiedFile, `${JSON.stringify({
  version: 1,
  updates: { githubToken: SECRET, channel: 'stable', checkOnStart: true },
  dsh: { authToken: 'io-dsh-token' },
  webSearch: { apiKey: SEARCH_KEY },
}, null, 2)}\n`, 'utf8');

process.env.SURFCORE_QQBOT_ROOT = root;
process.env.SURFCORE_ROOT = root;
process.env.QQBILI_QQBOT_ROOT = root;
process.env.DSH_HOME = dshHome;

try {
  const { readAll, readUnified, saveUnified, MASK } = await import('../plugins/dsh-genzai-sim-agi/lib/store.js');

  // 1) 读给 UI：秘密字段必须是 MASK，整份结果不得含明文。
  const all = readAll();
  assert.equal(all.unified.updates.githubToken, MASK, 'unified.updates.githubToken 必须打码');
  assert.equal(all.unified.dsh.authToken, MASK, 'unified 的 dsh.authToken 也必须打码');
  assert.equal(all.unified.webSearch.apiKey, MASK, 'unified 的 webSearch.apiKey 也必须打码');
  assert.equal(all.unified.updates.channel, 'stable', '非敏感键不能被误打码');
  assert.equal(JSON.stringify(readAll()).includes(SECRET), false, 'GET 结果不得含 GitHub token 明文');
  assert.equal(JSON.stringify(readAll()).includes(SEARCH_KEY), false, 'GET 结果不得含搜索密钥明文');

  // 2) 模拟前端保存：GET 回来的对象里是 MASK，改一个非密钥键后 POST 回来。
  const ui = readAll().unified;
  ui.updates.checkOnStart = false;
  const saved = saveUnified(ui);
  assert.equal(saved.config.updates.githubToken, MASK, '保存响应也不能回显 token');
  assert.equal(JSON.stringify(saved).includes(SECRET), false);

  // 3) 写盘（真实 DPAPI 只在 Windows 跑）。
  if (process.platform !== 'win32') {
    console.log('（非 Windows，跳过 DPAPI 写盘断言）');
  } else {
    const raw = JSON.parse(fs.readFileSync(unifiedFile, 'utf8'));
    assert.equal(raw.updates.githubToken, SECRET, 'MASK 必须还原成旧值（不能写成 ********）');
    assert.equal(raw.updates.checkOnStart, false, '非密钥键必须正常保存');
    assert.equal(String(raw.dsh?.authToken).startsWith('dpapi:v1:'), true, 'unified 的 dsh.authToken 必须加密落盘');
    assert.equal(raw.webSearch?.apiKey, SEARCH_KEY, '非 DPAPI 字段保持原样（本轮不扩大）');
    // updates 服务直接读 readUnified（不经过 UI 脱敏），必须还能拿到真实 token。
    assert.equal(readUnified().config.updates.githubToken, SECRET, 'updates 服务要能用到真实 token');
    console.log('✅ unified 脱敏/还原/加密（含 DPAPI 写盘）');
  }
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}

console.log('unified-secrets tests OK');
