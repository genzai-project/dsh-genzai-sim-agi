#!/usr/bin/env node
/** test-p25-memory-prompt.mjs —— P25 提示词段：registry 26、四布局、memory-digest、B站旧卡退役、迁移。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  REGISTRY_VERSION, DEFAULT_LAYOUTS, PROMPT_SEGMENTS, REMOVED_SEGMENT_IDS,
  readPromptModules, listPromptSegments,
} from '../src/prompt-modules.js';
import { composePrompt } from '../src/prompt-compose.js';
import { TYPE_SPECS } from '../src/prompt-types.js';

assert.ok(REGISTRY_VERSION >= 30);
assert.equal(DEFAULT_LAYOUTS.main.length, 19);
assert.equal(DEFAULT_LAYOUTS.qq.length, 28);
assert.equal(DEFAULT_LAYOUTS.bili.length, 42);
assert.equal(DEFAULT_LAYOUTS.work.length, 23);
for (const platform of ['main', 'qq', 'bili']) {
  assert.ok(DEFAULT_LAYOUTS[platform].includes('memory-digest'), `${platform} 缺 memory-digest`);
  assert.ok(!DEFAULT_LAYOUTS[platform].includes('bili-memory-card'), `${platform} 还有旧记忆卡`);
}
assert.ok(!DEFAULT_LAYOUTS.work.includes('memory-digest'), '工作不再注入记忆清单');
assert.equal(PROMPT_SEGMENTS.filter((item) => item.id === 'memory-digest').length, 1);
assert.equal(TYPE_SPECS['memory-digest']?.type, 3);
assert.equal(TYPE_SPECS['bili-memory-card'], undefined);
assert.ok(REMOVED_SEGMENT_IDS.has('bili-memory-card'));

// 默认店：memory-digest 在 qq 布局里，且 provider 能渲染。
{
  const composed = composePrompt({
    characterDir: '',
    scope: 'qq',
    variant: 'wake',
    providers: { 'memory-digest': { memoryDigest: 'HELLO_MEMORY' } },
    ids: ['memory-digest'],
  });
  assert.equal(composed.ok, true);
  assert.match(composed.text, /HELLO_MEMORY/);
  const listed = listPromptSegments('', 'qq');
  assert.equal(listed.ok, true);
  assert.ok(listed.segments.some((item) => item.id === 'memory-digest' && item.enabled));
}

// registry 24 旧店：R10b 起运行时不静默迁移，只返回 upgradeRequired 安全形状。
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p25-prompt-'));
  try {
    fs.writeFileSync(path.join(root, 'prompt-modules.json'), JSON.stringify({
      version: 4, registryVersion: 24, layout: { main: [], qq: [], bili: [], work: [], paint: [] }, segments: {}, defaults: {},
    }, null, 2));
    const store = readPromptModules(root);
    assert.equal(store.upgradeRequired, true, 'registry 24 旧店标记 upgradeRequired');
    assert.equal(store.registryVersion, 24, '不再静默改成 39');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

console.log('✅ test-p25-memory-prompt: 全部通过');
