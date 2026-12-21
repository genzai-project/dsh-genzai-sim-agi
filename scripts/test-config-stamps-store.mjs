// M-16 / M-3 回归：stamps 下沉到 store + 「显式 null = 删除键」。
//
// store 的 saveXxx 原来只给 /config 路由用 stamps；直接调用者（诊断、扫码登录等）会整份覆盖。
// 现在 save 接受 baseStamp：文件在此期间被改过就返回 conflict 且不写盘。
// clear-token 也依赖 null 删除语义（deepMerge 自己删不掉键）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileStamp } from '../src/config-stamps.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-config-stamps-'));
const root = path.join(temp, 'root');
const dshHome = path.join(temp, 'dsh');
fs.mkdirSync(path.join(root, 'src'), { recursive: true });
fs.mkdirSync(path.join(dshHome, 'surfcore'), { recursive: true });
fs.writeFileSync(path.join(root, 'src', 'bridge.js'), '// fixture\n', 'utf8');
fs.copyFileSync(path.resolve('config.example.json'), path.join(root, 'config.example.json'));
const qqFile = path.join(root, 'config.json');
const unifiedFile = path.join(dshHome, 'surfcore', 'config.json');
const biliFile = path.join(dshHome, 'surfcore', 'bili.config.json');
fs.writeFileSync(qqFile, `${JSON.stringify({ dsh: {}, allow: { private: [], groups: [] } }, null, 2)}\n`, 'utf8');
fs.writeFileSync(unifiedFile, `${JSON.stringify({ version: 1, updates: { channel: 'stable' } }, null, 2)}\n`, 'utf8');
fs.writeFileSync(biliFile, `${JSON.stringify({ owner: { mid: '' } }, null, 2)}\n`, 'utf8');

process.env.SURFCORE_QQBOT_ROOT = root;
process.env.SURFCORE_ROOT = root;
process.env.QQBILI_QQBOT_ROOT = root;
process.env.DSH_HOME = dshHome;

try {
  const { saveQqConfig, saveBiliConfig, saveUnified, readUnified } = await import('../plugins/dsh-genzai-sim-agi/lib/store.js');

  // 1) QQ：旧 stamp → conflict，不写盘；无 stamp → 正常写。
  const qqStamp = fileStamp(qqFile);
  fs.writeFileSync(qqFile, `${JSON.stringify({ dsh: {}, allow: { private: [], groups: [] }, ownerQQ: 123 }, null, 2)}\n`, 'utf8');
  const conflict = saveQqConfig({ role: { maxInjectChars: 1234 } }, { baseStamp: qqStamp });
  assert.equal(conflict.conflict, true, '旧 stamp 必须返回 conflict');
  assert.equal(JSON.parse(fs.readFileSync(qqFile, 'utf8')).role, undefined, 'conflict 时不得写盘');
  assert.equal(typeof conflict.stamp, 'string');
  // 使用最新 stamp 就能保存
  const saved = saveQqConfig({ role: { maxInjectChars: 1234 } }, { baseStamp: fileStamp(qqFile) });
  assert.equal(saved.conflict, undefined);
  assert.equal(JSON.parse(fs.readFileSync(qqFile, 'utf8')).role.maxInjectChars, 1234);
  // 不传 stamp 的旧调用仍可用
  assert.equal(saveQqConfig({ role: { maxInjectChars: 2000 } }).config.role.maxInjectChars, 2000);

  // 2) B站：同样支持 stamps。
  const biliStamp = fileStamp(biliFile);
  fs.writeFileSync(biliFile, `${JSON.stringify({ owner: { mid: '1' } }, null, 2)}\n`, 'utf8');
  assert.equal(saveBiliConfig({ owner: { name: 'x' } }, { baseStamp: biliStamp }).conflict, true);
  assert.equal(saveBiliConfig({ owner: { name: 'x' } }, { baseStamp: fileStamp(biliFile) }).config.owner.name, 'x');

  // 3) unified：stamps + 显式 null 删除（clear-token 的语义）。
  assert.equal(saveUnified({ updates: { githubToken: 'ghp_test_secret' } }).config.updates.githubToken, '********');
  assert.equal(readUnified().config.updates.githubToken, 'ghp_test_secret');
  const unifiedStamp = fileStamp(unifiedFile);
  fs.appendFileSync(unifiedFile, '\n', 'utf8');
  assert.equal(saveUnified({ updates: { channel: 'dev' } }, { baseStamp: unifiedStamp }).conflict, true,
    '文件被外部改过后旧 stamp 必须冲突');
  const cleared = saveUnified({ updates: { githubToken: null } }, { baseStamp: fileStamp(unifiedFile) });
  assert.equal(cleared.conflict, undefined);
  assert.equal('githubToken' in (readUnified().config.updates ?? {}), false, '显式 null 必须真的删掉键');
  assert.equal(JSON.parse(fs.readFileSync(unifiedFile, 'utf8')).updates.githubToken, undefined);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}

console.log('config-stamps-store tests OK');
