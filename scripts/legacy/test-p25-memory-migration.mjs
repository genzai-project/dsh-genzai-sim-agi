#!/usr/bin/env node
/** test-p25-memory-migration.mjs —— 迁移脚本 dry-run/apply/check（临时 data home）。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p25-mig-'));
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p25-mig-work-'));
const chars = path.join(root, 'characters');
const charDir = path.join(chars, 'char-test');
fs.mkdirSync(path.join(charDir, 'memory-v2'), { recursive: true });
fs.writeFileSync(path.join(chars, 'current.json'), JSON.stringify({ id: 'char-test', name: '小测' }));
fs.writeFileSync(path.join(charDir, 'character.json'), JSON.stringify({ id: 'char-test', name: '小测' }));
fs.writeFileSync(path.join(charDir, 'prompt-modules.json'), JSON.stringify({
  version: 4, registryVersion: 24,
  layout: {
    main: ['main-time', 'main-status'],
    qq: ['qq-time', 'qq-status'],
    bili: ['bili-time', 'bili-status', 'bili-memory-card'],
    work: ['work-time', 'work-task'],
  },
  segments: {}, defaults: {},
}, null, 2));
process.env.GENZAI_DATA_HOME = root;
process.env.GENZAI_DSH_HOME = path.join(root, '.dsh');
const memoryWrite = await import('../../src/memory-write-service.js');
const now = Date.now();
const day = 86400000;

try {
  // 一条 20 天前的短时（迁移后 0 分归档）和一条今天的短时（保留）。
  memoryWrite.appendShortMemory(charDir, {
    key: 'private:1', kind: 'private', text: '很久以前的一句', at: new Date(now - 20 * day).toISOString(),
  }, { now: now - 20 * day });
  memoryWrite.appendShortMemory(charDir, {
    key: 'private:1', kind: 'private', text: '今天的一句', at: new Date(now).toISOString(),
  }, { now });
  // 一条 80 天前的长时（0 分归档）。
  memoryWrite.appendLongMemory(charDir, {
    title: '很久以前的长时', review: '旧日记', at: new Date(now - 80 * day).toISOString(),
  }, { now: now - 80 * day });

  const env = { ...process.env, GENZAI_DATA_HOME: root, GENZAI_DSH_HOME: path.join(root, '.dsh'), GENZAI_P25_WORK: work };
  const script = path.join(here, 'migrate-p25-memory.mjs');

  const dry = execFileSync(process.execPath, [script], { cwd: path.join(here, '..'), env, encoding: 'utf8' });
  const dryData = JSON.parse(dry);
  assert.equal(dryData.mode, 'dry-run');
  assert.equal(dryData.characters[0].short.zero, 1);
  assert.equal(dryData.characters[0].long.zero, 1);
  // P36 保底：今天的记忆写入会记 wakeDays，所以 setup 后 clarity 可能已存在；
  // dry-run 的约束是“不写 short/long 条目”，不是“文件绝对不能存在”。
  const dryClarity = fs.existsSync(path.join(charDir, 'memory-v2', 'clarity.json'))
    ? JSON.parse(fs.readFileSync(path.join(charDir, 'memory-v2', 'clarity.json'), 'utf8'))
    : null;
  assert.ok(!dryClarity || ((dryClarity.short && Object.keys(dryClarity.short).length === 0)
    && (dryClarity.long && Object.keys(dryClarity.long).length === 0)), 'dry-run 不应写 clarity 条目');

  const applied = JSON.parse(execFileSync(process.execPath, [script, '--apply'], { cwd: path.join(here, '..'), env, encoding: 'utf8' }));
  assert.equal(applied.ok, true);
  assert.ok(applied.backup && fs.existsSync(applied.backup), 'apply 应留备份');
  const clarity = JSON.parse(fs.readFileSync(path.join(charDir, 'memory-v2', 'clarity.json'), 'utf8'));
  assert.ok(clarity.short && clarity.long, 'clarity 应有短/长');
  assert.equal(Object.keys(clarity.short).length, 1, '只保留未归档的那轮短时');
  assert.equal(Object.keys(clarity.long).length, 0, '旧长时应归档');
  assert.ok(fs.existsSync(path.join(charDir, 'memory-v2', 'p25-migration.json')));
  const prompt = JSON.parse(fs.readFileSync(path.join(charDir, 'prompt-modules.json'), 'utf8'));
  assert.ok(prompt.registryVersion >= 30);
  assert.ok(prompt.layout.qq.includes('memory-digest'));
  assert.ok(!prompt.layout.bili.includes('bili-memory-card'));

  const check = JSON.parse(execFileSync(process.execPath, [script, '--check'], { cwd: path.join(here, '..'), env, encoding: 'utf8' }));
  assert.equal(check.ok, true, JSON.stringify(check));
} finally {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
}

console.log('✅ test-p25-memory-migration: 全部通过');
