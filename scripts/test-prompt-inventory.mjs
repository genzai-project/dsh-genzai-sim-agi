// P34-R4：提示词注入卡「覆盖全部且有效」契约。
//
// 目的：注入卡（角色卡页 · 提示词注入）必须能列出注册表里的每一段、每段都能编辑/开关/回读；
// 布局只能是注册表的子集，不能出现孤儿 id；address 段必须有地址、开关状态与布局一致。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_LAYOUTS, GROUP_LABELS, PLATFORMS, PROMPT_SEGMENTS, REGISTRY_VERSION,
  listPromptSegments,
} from '../src/prompt-modules.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-prompt-inventory-'));

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const ids = PROMPT_SEGMENTS.map((item) => item.id);
const byId = new Map(PROMPT_SEGMENTS.map((item) => [item.id, item]));

ok(new Set(ids).size === ids.length, '注册表 id 唯一', `${ids.length} 段`);
ok(REGISTRY_VERSION >= 26, `registry ${REGISTRY_VERSION}（>=26）`);

for (const item of PROMPT_SEGMENTS) {
  ok(Boolean(item.title && String(item.title).trim()), `段 ${item.id} 有标题`);
  ok(Boolean(GROUP_LABELS[item.group]), `段 ${item.id} 的分组可读（${item.group}）`);
  ok(['global', ...PLATFORMS].includes(item.scope), `段 ${item.id} scope 合法（${item.scope}）`);
  ok(Number(item.type) >= 1 && Number(item.type) <= 5, `段 ${item.id} 类型 1~5（${item.type}）`);
}

// 布局只能是注册表子集；不能有孤儿 id / 重复 id。
for (const platform of PLATFORMS) {
  const layout = DEFAULT_LAYOUTS[platform] ?? [];
  ok(layout.length > 0, `${platform}: 布局非空`);
  ok(new Set(layout).size === layout.length, `${platform}: 布局无重复 id`);
  const orphan = layout.filter((id) => !byId.has(id));
  ok(orphan.length === 0, `${platform}: 布局没有孤儿段`, orphan.join(', '));
}

// 注入卡数据：列出该板块所有可编辑段（registry 的 global + 本板块），并带开关状态。
const union = new Set();
for (const platform of PLATFORMS) {
  const listed = listPromptSegments(tmp, platform);
  ok(listed.ok === true, `${platform}: listPromptSegments ok`);
  const expected = PROMPT_SEGMENTS.filter((item) => item.scope === 'global' || item.scope === platform);
  const listedIds = listed.segments.map((item) => item.id);
  const missing = expected.filter((item) => !listedIds.includes(item.id)).map((item) => item.id);
  ok(missing.length === 0, `${platform}: 注入卡覆盖全部段（${expected.length}）`, missing.join(', '));
  for (const id of listedIds) union.add(id);
  const layout = DEFAULT_LAYOUTS[platform] ?? [];
  const wrongEnabled = listed.segments
    .filter((item) => byId.has(item.id))
    .filter((item) => item.enabled !== layout.includes(item.id));
  ok(wrongEnabled.length === 0, `${platform}: 开关状态与布局一致`, wrongEnabled.map((item) => item.id).join(', '));
  const addressMissing = listed.segments
    .filter((item) => byId.get(item.id)?.inject === 'address')
    .filter((item) => !String(item.body ?? '').trim());
  ok(addressMissing.length === 0, `${platform}: address 段可回读正文（地址/正文不为空）`,
    addressMissing.map((item) => item.id).join(', '));
}

const missingFromCards = ids.filter((id) => !union.has(id));
ok(missingFromCards.length === 0, '全部注册段都能在某个板块的注入卡里看到', missingFromCards.join(', '));

fs.rmSync(tmp, { recursive: true, force: true });

if (failures) {
  console.error(`\n❌ test-prompt-inventory 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-prompt-inventory 通过');
