#!/usr/bin/env node
/**
 * P55-R7：后端能力索引段 `backend-capabilities`。
 *
 * 钉住：
 *  · 段存在、类型 1 全文、scope global、≤500 字；
 *  · 7 条固定内容（同类账号 / 唤醒限频 / token / 发信 / 群规 / 补历史 / 记忆隔离）；
 *  · 五面布局都在各面 boundary 之后，且归九节第 6 节「我不能做什么」；
 *  · 只写真实存在的 code（FISH_GUARD_SEND_BLOCK / TOKEN_GUARD_SEND_LIMIT / SEND_RATE_LIMIT /
 *    MEMORY_ACCESS_*）；唤醒限频、白名单、补历史明确写“没有 code / 看状态行/日志”，不编 code；
 *  · home_prompt(read, id="backend-capabilities") 可读；预览/规划默认五面都收。
 * 运行：node scripts/test-backend-capabilities.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PROMPT_SEGMENTS, SPINE_LAYOUTS, SPINE_SECTION_IDS, DEFAULT_LAYOUTS,
  findSegmentDef, listPromptSegments, spineSectionOf,
} from '../src/prompt-modules.js';
import { planFor } from '../src/prompt-plan.js';
import { PROMPT_TYPE, TYPE_SPECS } from '../src/prompt-types.js';
import { createSocialV2HomeToolRoutes } from '../src/bridge/routes/social-v2-home-tools.js';

const ID = 'backend-capabilities';
const def = PROMPT_SEGMENTS.find((item) => item.id === ID);
const body = String(def?.factoryBody ?? '');

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

// ── 1) 段定义 ────────────────────────────────────────────────────────────────
ok(Boolean(def), '注册表有 backend-capabilities');
ok(def?.scope === 'global', 'scope global（五面共用）', String(def?.scope));
ok(def?.type === PROMPT_TYPE.FULL, '类型 1 全文', String(def?.type));
ok(def?.group === 'boundary', '归 boundary 组（我不能做什么节）', String(def?.group));
ok(def?.safety === true, '标 safety（硬边界）');
ok(String(def?.description || '').includes('后端硬闸'), '有 description 说明用途');
ok(body.length > 300 && body.length <= 500, `正文 ≤500 字（实际 ${body.length}）`);
ok(body.startsWith('【后端能力索引】'), '正文以【后端能力索引】开头');
ok(!body.includes('鱼群'), '不再用「鱼群」旧叫法');

// ── 2) 7 条内容 ─────────────────────────────────────────────────────────────
const items = body.split('\n').filter((line) => /^\d\)/.test(line));
ok(items.length === 7, '正好 7 条', String(items.length));
for (const [number, label] of [
  [1, '同类账号'], [2, '唤醒限频'], [3, 'Token 限额'],
  [4, '发信闸门'], [5, '群规'], [6, '补历史'], [7, '记忆隔离'],
]) {
  ok(items[number - 1]?.includes(label), `第 ${number} 条是${label}`, String(items[number - 1]).slice(0, 40));
}
for (const line of items) {
  ok(line.length > 20 && /停|看|等|不|找|清|走/.test(line), `每条都写「我该怎么做」：${line.slice(0, 26)}…`);
}

// ── 3) 错误码对齐：只写真实 code，不编 ─────────────────────────────────────
const KNOWN = ['FISH_GUARD_SEND_BLOCK', 'TOKEN_GUARD_SEND_LIMIT', 'SEND_RATE_LIMIT', 'MEMORY_ACCESS_'];
const tokens = [...body.matchAll(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g)].map((match) => match[0]);
const unknown = tokens.filter((token) => !KNOWN.some((known) => token === known || token.startsWith(known)));
ok(unknown.length === 0, '没有编造的 error code', unknown.join(', '));
ok(items[0].includes('FISH_GUARD_SEND_BLOCK'), '同类账号写 FISH_GUARD_SEND_BLOCK');
ok(items[2].includes('TOKEN_GUARD_SEND_LIMIT'), 'Token 限额写 TOKEN_GUARD_SEND_LIMIT');
ok(items[3].includes('SEND_RATE_LIMIT'), '发信闸门写 SEND_RATE_LIMIT');
ok(items[6].includes('MEMORY_ACCESS_'), '记忆隔离写 MEMORY_ACCESS_*');
ok(/没有公开 code/.test(items[1]), '唤醒限频：没有公开 code，看状态行/日志');
ok(/没有公开 code/.test(items[4]), '群规：没有公开 code，看会话状态行');
ok(/没有 code/.test(items[5]), '补历史：没有 code，看日志');
ok(tokens.includes('MEMORY_ACCESS') || body.includes('MEMORY_ACCESS_*'), 'MEMORY_ACCESS_* 以星号写法出现');
ok(!/WAKE_|WHITELIST_|BACKLOG_|GROUP_RULE|HISTORY_GUARD/.test(body), '没有编造唤醒/白名单/补历史 code');

// ── 4) 五面布局：紧随各面 boundary ─────────────────────────────────────────
for (const [platform, boundary] of [
  ['main', 'main-boundary'], ['qq', 'qq-boundary'], ['bili', 'bili-boundary'],
  ['work', 'work-boundary'], ['paint', 'paint-boundary'],
]) {
  const layout = SPINE_LAYOUTS[platform];
  ok(layout.includes(ID), `${platform} 布局含 backend-capabilities`);
  ok(layout.indexOf(ID) === layout.indexOf(boundary) + 1, `${platform} 紧跟 ${boundary}（不是隔几段）`,
    `boundary@${layout.indexOf(boundary)} backend@${layout.indexOf(ID)}`);
  ok(DEFAULT_LAYOUTS[platform].filter((id) => id === ID).length === 1, `${platform} 默认布局只出现一次`);
  ok(Boolean(findSegmentDef(ID, platform)), `${platform} findSegmentDef 可解析（global）`);
  ok(spineSectionOf(ID) === 6, `归九节第 6 节「我不能做什么」（${platform}）`);
}
ok(SPINE_SECTION_IDS[6].includes(ID), 'SPINE_SECTION_IDS 第 6 节登记');
ok(SPINE_SECTION_IDS[6].indexOf(ID) > SPINE_SECTION_IDS[6].indexOf('paint-boundary'), '第 6 节登记在 boundary 之后');

// ── 5) 类型登记 / 预览 / home_prompt(read) ─────────────────────────────────
ok(TYPE_SPECS[ID]?.type === PROMPT_TYPE.FULL, 'prompt-types 登记类型 1');
const missingTypes = PROMPT_SEGMENTS.filter((item) => !TYPE_SPECS[item.id]).map((item) => item.id);
ok(missingTypes.length === 0, '每个注册段都有类型', missingTypes.join(', '));

for (const [platform, stage] of [
  ['main', 'bootstrap'], ['qq', 'wake'], ['bili', 'wake'], ['work', 'execute'], ['paint', 'command'],
]) {
  const plan = planFor({ characterDir: '', platform, stage });
  ok(plan.ok === true && plan.ids.includes(ID), `${platform}/${stage} 默认注入 backend-capabilities`);
}

{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-backend-capabilities-'));
  try {
    const listed = listPromptSegments(tmp, 'main');
    const item = listed.segments.find((entry) => entry.id === ID);
    ok(Boolean(item) && item.enabled === true, '提示词段清单默认启用（可预览/开关）');
    ok(String(item?.body || '').includes('【后端能力索引】'), '清单可回读正文');

    let seen = null;
    const deps = new Proxy({
      readBody: async () => ({ action: 'read', id: ID }),
      currentCharacterDir: () => tmp,
      readCurrentCharacter: () => ({ id: 'char-x', dir: tmp }),
      principalFor: () => ({ id: 'main', kind: 'subsystem', key: 'subsystem:main' }),
      getCfg: () => ({}),
      notePromptRead: () => {},
    }, { get(target, prop) { return prop in target ? target[prop] : () => {}; } });
    const routes = createSocialV2HomeToolRoutes(deps);
    await routes.prompt({ headers: { 'x-agent-token': 't' } }, {}, new URL('http://x/api/socialV2/prompt?key=subsystem:main'), (data) => { seen = data; });
    ok(seen?.ok === true && String(seen.body || '').includes('【后端能力索引】'), 'home_prompt(read, id=backend-capabilities) 可读');
    ok(String(seen?.body || '').includes('FISH_GUARD_SEND_BLOCK'), '读到的正文含真实 code');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (failures) {
  console.error(`\n❌ test-backend-capabilities 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-backend-capabilities 通过');
