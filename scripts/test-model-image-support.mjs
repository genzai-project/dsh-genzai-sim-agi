#!/usr/bin/env node
/** test-model-image-support.mjs —— P26 后修：provider 别名不掩盖已知多模态模型。 */
import assert from 'node:assert/strict';
import { resolveImageInputSupport, KNOWN_IMAGE_MODEL_IDS } from '../src/model-capabilities.js';

const cases = [
  ['deepseek-official/deepseek-flash 无目录条目 → 支持', resolveImageInputSupport('deepseek-official', 'deepseek-flash', null), true],
  ['默认 provider/deepseek-flash 无目录条目 → 支持（已知多模态）', resolveImageInputSupport('deepseek-official', 'deepseek-flash', null), true],
  ['第三方未知模型 → 不支持', resolveImageInputSupport('bailian', 'qwen-max', null), false],
  ['目录明确 no-image → 不支持（即使模型名已知）', resolveImageInputSupport('deepseek-official', 'deepseek-flash', [{ id: 'text' }]), false],
  ['目录明确 image → 支持', resolveImageInputSupport('deepseek-official', 'deepseek-flash', [{ id: 'text' }, { id: 'image' }]), true],
  ['历史视觉模型 → 支持', resolveImageInputSupport('deepseek-official', 'deepseek-v4-flash-vision-exp', null), true],
  ['大小写/空格归一', resolveImageInputSupport('deepseek-official', ' DeepSeek-Flash ', null), true],
];

let failures = 0;
for (const [name, actual, expected] of cases) {
  try {
    assert.equal(actual, expected);
    console.log(`  ✓ ${name}`);
  } catch {
    failures += 1;
    console.error(`  ✗ ${name}: ${actual} != ${expected}`);
  }
}
assert.ok(KNOWN_IMAGE_MODEL_IDS.has('deepseek-flash'));
if (failures) {
  console.error(`\n❌ test-model-image-support 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-model-image-support 通过');
