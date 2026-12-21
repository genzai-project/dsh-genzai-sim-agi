// NF-6/NF-11 回归：更新面的过渡期收紧。
//
// 1) 远端 version.json 的 version 会拼进下载文件名 → 必须与组件 id 一样过字符集白名单；
//    非法值必须在**发起网络之前**被拒绝（下载路径写穿是 High 同源问题）。
// 2) 更新链切割前，新装环境默认不启动自动检查；手动检查仍可用（enabled 保持 true）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readDefaults } from '../plugins/dsh-genzai-sim-agi/lib/store.js';
import {
  downloadReleaseAsset,
  isValidComponentId,
  isValidVersionSegment,
} from '../plugins/dsh-genzai-sim-agi/lib/updates.js';

// 1) 默认值（NF-11）
const defaults = readDefaults();
assert.equal(defaults?.unified?.updates?.checkOnStart, false,
  '更新链切割前，新装环境默认必须关闭启动自动更新（NF-11）');
assert.equal(defaults?.unified?.updates?.enabled, true,
  '总开关仍为 true：手动检查/更新要可用');

// 2) 版本号白名单（NF-6）
for (const version of ['1.0.0', 'v1.0.0', '1.0.0-dev.2', '2026.11.12', 'a_b.c-1', 'x'.repeat(60)]) {
  assert.equal(isValidVersionSegment(version), true, `合法 version 应通过：${version}`);
}
for (const version of ['../x', '..\\x', 'a/b', '..', '.', '', 'x'.repeat(61), 'a b', '组件']) {
  assert.equal(isValidVersionSegment(version), false, `危险 version 必须拒绝：${JSON.stringify(version)}`);
}
// 首尾空白会被 trim 掉（拼文件名用的是 trim 后的值），不是穿越风险。
assert.equal(isValidVersionSegment(' 1.0.0 '), true, '首尾空白应被 trim 后接受');
assert.equal(isValidVersionSegment(undefined), false, '缺版本号必须拒绝（不能回落成 latest）');
assert.equal(isValidComponentId('dsh-genzai-sim-agi'), true);
assert.equal(isValidComponentId('../x'), false);

// 3) 下载入口：非法 version/id 必须在任何网络访问之前返回错误。
{
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-update-defaults-'));
  try {
    const report = { latestVersion: '../escape', asset: { url: 'https://example.invalid/x.zip', size: 10 } };
    const bad = await downloadReleaseAsset({ id: 'demo' }, report, { stateDir });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 'download.bad-version');
    assert.match(bad.error, /版本号非法/);
    assert.equal(fs.existsSync(path.join(stateDir, 'downloads')), false,
      '版本号非法时不得创建下载目录/发起下载');

    const badId = await downloadReleaseAsset({ id: '../x' },
      { latestVersion: '1.0.0', asset: { url: 'https://example.invalid/x.zip', size: 10 } }, { stateDir });
    assert.equal(badId.ok, false);
    assert.equal(badId.code, 'download.bad-component');
    assert.equal(fs.existsSync(path.join(stateDir, 'downloads')), false,
      '组件 id 非法时不得创建下载目录/发起下载');
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
}

console.log('update security defaults tests OK');
