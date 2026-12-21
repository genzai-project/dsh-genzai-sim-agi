#!/usr/bin/env node
/** test-p26-prompt-isolation.mjs —— P26：registry 26、工作无记忆清单、删 QQ↔B站 经历段、迁移保留自定义。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_LAYOUTS, PROMPT_SEGMENTS, REGISTRY_VERSION, findSegmentDef,
  readPromptModules, promptModulesPath,
} from './prompt-modules-v38.mjs';
import { TYPE_SPECS } from './prompt-types-v38.mjs';

let failures = 0;
function check(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); } catch (error) { failures += 1; console.error(`  ✗ ${name}\n    ${error.message}`); }
}

console.log('test-p26-prompt-isolation');

check('registry 30', () => {
  assert.ok(REGISTRY_VERSION >= 30);
});

check('工作布局不再有记忆清单', () => {
  assert.equal(DEFAULT_LAYOUTS.work.includes('memory-digest'), false);
  assert.equal(DEFAULT_LAYOUTS.main.includes('memory-digest'), true);
  assert.equal(DEFAULT_LAYOUTS.qq.includes('memory-digest'), true);
  assert.equal(DEFAULT_LAYOUTS.bili.includes('memory-digest'), true);
});

check('QQ/B站 不再互通经历', () => {
  assert.equal(DEFAULT_LAYOUTS.qq.includes('qq-bili-memory'), false);
  assert.equal(DEFAULT_LAYOUTS.bili.includes('bili-qq-memory'), false);
  assert.equal(findSegmentDef('qq-bili-memory', 'qq'), null);
  assert.equal(findSegmentDef('bili-qq-memory', 'bili'), null);
  assert.equal(PROMPT_SEGMENTS.some((item) => item.id === 'qq-bili-memory' || item.id === 'bili-qq-memory'), false);
  assert.equal(TYPE_SPECS['qq-bili-memory'], undefined);
  assert.equal(TYPE_SPECS['bili-qq-memory'], undefined);
});

check('B站资料地址不再提 QQ 近况', () => {
  const def = findSegmentDef('bili-materials', 'bili');
  assert.ok(def);
  assert.doesNotMatch(def.factoryBody || '', /bili-qq-memory|QQ近况/);
});

check('布局数量：19/28/42/23/17', () => {
  assert.equal(DEFAULT_LAYOUTS.main.length, 19);
  assert.equal(DEFAULT_LAYOUTS.qq.length, 28);
  assert.equal(DEFAULT_LAYOUTS.bili.length, 42);
  assert.equal(DEFAULT_LAYOUTS.work.length, 23);
  assert.equal(DEFAULT_LAYOUTS.paint.length, 17);
});

check('v25 旧店迁移：删退役段、工作去清单、自定义保留', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p26-prompt-'));
  try {
    fs.writeFileSync(promptModulesPath(dir), JSON.stringify({
      version: 4,
      registryVersion: 25,
      layout: {
        main: ['main-time', 'memory-digest'],
        qq: ['qq-time', 'memory-digest', 'qq-bili-memory', 'custom-keep'],
        bili: ['bili-time', 'memory-digest', 'bili-qq-memory'],
        work: ['work-time', 'memory-digest', 'work-task'],
      },
      segments: {
        'qq-bili-memory': { body: 'old' },
        'bili-qq-memory': { body: 'old' },
        'custom-keep': { title: '自定义', body: '保留我' },
      },
      defaults: { 'qq-bili-memory': { body: 'old' }, 'bili-qq-memory': { body: 'old' } },
    }, null, 2));
    const store = readPromptModules(dir);
    assert.ok(store.registryVersion >= 30);
    assert.equal(store.layout.work.includes('memory-digest'), false);
    assert.equal(store.layout.qq.includes('qq-bili-memory'), false);
    assert.equal(store.layout.bili.includes('bili-qq-memory'), false);
    assert.equal(store.layout.qq.includes('custom-keep'), true, '自定义段应保留');
    assert.equal(store.segments['custom-keep']?.body, '保留我');
    assert.equal(store.segments['qq-bili-memory'], undefined);
    assert.equal(store.segments['bili-qq-memory'], undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

if (failures) {
  console.error(`\n❌ test-p26-prompt-isolation 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p26-prompt-isolation 通过');
