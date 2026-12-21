// 同机共存守卫：只读检查，不碰真实 ~/.dsh。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkLegacyRuntime, formatLegacyRuntime } from './lib/legacy-runtime-check.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-legacy-guard-'));
try {
  fs.mkdirSync(path.join(dir, 'plugins'), { recursive: true });
  let report = checkLegacyRuntime({ dshHome: dir });
  assert.equal(report.oldPlugin, false);
  assert.equal(report.oldData, 'missing');
  assert.equal(report.ok, true);

  fs.mkdirSync(path.join(dir, 'plugins', 'surfcore'), { recursive: true });
  report = checkLegacyRuntime({ dshHome: dir });
  assert.equal(report.oldPlugin, true);
  assert.equal(report.ok, false);
  assert.ok(report.hints.some((h) => h.includes('旧版 surfcore 插件')));

  fs.rmSync(path.join(dir, 'plugins', 'surfcore'), { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, 'surfcore'), { recursive: true });
  report = checkLegacyRuntime({ dshHome: dir });
  assert.equal(report.oldData, 'real');
  assert.equal(report.ok, false);
  assert.ok(report.hints.some((h) => h.includes('真实目录')));

  report = checkLegacyRuntime({ dshHome: dir, bridgePortBusy: true });
  assert.equal(report.ok, false);
  assert.ok(report.hints.some((h) => h.includes('3100')));

  const text = formatLegacyRuntime(report);
  assert.match(text, /桥接端口/);
  assert.match(text, /提示：/);
  console.log('✓ test-single-instance-guard');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
