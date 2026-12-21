// P5R-R8：提示词规范/术语/全量收口门禁。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PROMPT_SEGMENTS, DEFAULT_LAYOUTS, REGISTRY_VERSION } from '../src/prompt-modules.js';

const root = path.resolve('.');
const spec = fs.readFileSync(path.join(root, 'docs/PROMPT-SPEC.md'), 'utf8');
for (const text of [
  'GENZAI 提示词规范', '三层提示词', '段', '变量', '事件', '自定义段',
  '迁移', '术语表', '新增一个变量模块', '验证命令', '不做',
]) {
  assert.ok(spec.includes(text), `规范缺章节：${text}`);
}
assert.ok(spec.includes(`registry ${REGISTRY_VERSION}`), '规范要写当前 registry');
assert.ok(REGISTRY_VERSION >= 30, `registryVersion 应为 30，实际 ${REGISTRY_VERSION}`);

const byId = new Map();
for (const seg of PROMPT_SEGMENTS) {
  assert.ok(seg.id, '段必须有 id');
  assert.ok(!byId.has(seg.id), `段 id 重复：${seg.id}`);
  byId.set(seg.id, seg);
}
for (const [platform, ids] of Object.entries(DEFAULT_LAYOUTS)) {
  assert.ok(Array.isArray(ids) && ids.length > 0, `${platform} 布局不能为空`);
  assert.equal(new Set(ids).size, ids.length, `${platform} 布局不能有重复 id`);
  for (const id of ids) assert.ok(byId.has(id), `${platform} 布局引用了不存在的段：${id}`);
}
for (const seg of PROMPT_SEGMENTS) {
  if (Array.isArray(seg.events)) {
    assert.ok(seg.events.length > 0, `${seg.id} 的 events 不能是空数组`);
  }
}
for (const id of ['main-expression', 'qq-wake-tail', 'bili-command-content', 'work-now-review']) {
  assert.ok(byId.has(id), `缺少收口段：${id}`);
}
assert.ok(!DEFAULT_LAYOUTS.work.includes('token-usage'), 'work 布局不再内联 token-usage');
assert.ok(DEFAULT_LAYOUTS.work.includes('work-framework'), 'work 布局缺 work-framework');
assert.ok(!DEFAULT_LAYOUTS.bili.includes('token-usage'), 'B站 布局不再内联 token-usage');
for (const id of ['bili-framework', 'bili-steps', 'bili-status', 'bili-boundary', 'bili-materials']) {
  assert.ok(DEFAULT_LAYOUTS.bili.includes(id), `B站 布局缺 ${id}`);
}
for (const id of ['qq-framework', 'qq-tools', 'qq-wake-steps', 'qq-expression', 'qq-boundary']) {
  assert.ok(DEFAULT_LAYOUTS.qq.includes(id), `QQ 布局缺 ${id}`);
}
for (const id of ['token-usage', 'identity', 'safety', 'qq-rules-pointer', 'anti-ai']) {
  assert.ok(!DEFAULT_LAYOUTS.qq.includes(id), `QQ 布局不应再有 ${id}`);
  assert.ok(!byId.has(id), `注册表不应再有 ${id}`);
}
assert.ok(!DEFAULT_LAYOUTS.qq.includes('qq-reminder'), 'qq-reminder 已退役，不进默认布局');
assert.ok(DEFAULT_LAYOUTS.qq.includes('spine-loop') && DEFAULT_LAYOUTS.qq.includes('spine-address-book'),
  'QQ 默认布局是九节脊梁');
assert.ok(DEFAULT_LAYOUTS.main.includes('main-tools'), '主循环布局缺 main-tools');
assert.ok(!DEFAULT_LAYOUTS.main.includes('token-usage'), '主循环不再单独放 token-usage');
const uiFiles = fs.readdirSync(path.join(root, 'plugins/dsh-genzai-sim-agi/src-ui')).filter((f) => f.endsWith('.js'));
for (const file of uiFiles) {
  const text = fs.readFileSync(path.join(root, 'plugins/dsh-genzai-sim-agi/src-ui', file), 'utf8');
  assert.equal(text.includes('概览'), false, `${file} 仍有旧术语「概览」`);
  assert.equal(text.includes('目的'), false, `${file} 仍有旧术语「目的」`);
}
const mcp = fs.readFileSync(path.join(root, 'src/mcp-snowluma-safe.js'), 'utf8');
assert.ok(mcp.includes("'home_token'"), 'MCP 缺 home_token');
assert.ok(mcp.includes('/api/socialV2/token-usage'), 'home_token 未接 token-usage 路由');

console.log('✅ test-prompt-spec 通过');
