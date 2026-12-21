// P18-R4：所有系统共用一份硬边界的读写/回落/空值/上限，以及 6 个 preset 不再带【硬边界】。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPromptModulesHandler } from '../../plugins/dsh-genzai-sim-agi/lib/routes/prompt-modules.js';
import { readHardBoundaryText, HARD_CONTEXT_NAME, HARD_CONTEXT_ORDER } from '../../plugins/dsh-genzai-sim-agi/lib/preset-runtime.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-hard-boundary-'));
const dir = path.join(root, 'char');
fs.mkdirSync(dir, { recursive: true });
const hardFile = path.join(root, 'hard-boundary.md');
const defaultFile = path.join(root, 'hard-boundary.default.md');
fs.writeFileSync(defaultFile, '【硬边界｜所有系统共用】\n1. 默认项。\n', 'utf8');

let response = null;
let postBody = null;
const handler = createPromptModulesHandler({
  json: (res, status, data) => { response = { status, data }; },
  readBody: async () => postBody,
  readCurrentCharacter: () => ({ id: 'c1', name: '小鲸鱼', dir }),
  characterPaths: () => ({ dir }),
  readUnified: () => ({ config: {} }),
  characterCardService: { patch: () => ({ ok: true, card: {} }) },
  hardBoundaryFile: hardFile,
});
async function get(query) {
  await handler({ method: 'GET', headers: {} }, { ok: true }, new URL(`http://x/?${query}`));
  return response;
}
async function post(body) {
  postBody = body;
  await handler({ method: 'POST', headers: {} }, { ok: true }, new URL('http://x/'));
  return response;
}

try {
  fs.writeFileSync(path.join(dir, 'character-card.json'), JSON.stringify({ version: 1, characterId: 'c1', name: '小鲸鱼', values: {}, customFields: {}, removedFields: [] }), 'utf8');
  fs.writeFileSync(path.join(dir, 'prompt-modules.json'), JSON.stringify({ version: 4, registryVersion: 30, layout: { main: ['main-time'] }, segments: {}, defaults: {} }), 'utf8');

  // ── 1. preset-runtime 的回落/空值/上限 ─────────────────────────────────
  ok(readHardBoundaryText({ dataFile: hardFile, defaultFile }) === '【硬边界｜所有系统共用】\n1. 默认项。', '数据文件缺失回落默认');
  fs.writeFileSync(hardFile, '', 'utf8');
  ok(readHardBoundaryText({ dataFile: hardFile, defaultFile }) === '', '数据文件存在但为空 = 主人清空，不回退');
  fs.writeFileSync(hardFile, '自定义硬边界', 'utf8');
  ok(readHardBoundaryText({ dataFile: hardFile, defaultFile }) === '自定义硬边界', '数据文件优先');
  ok(HARD_CONTEXT_NAME === 'genzai:hard-boundary' && HARD_CONTEXT_ORDER === 190, '共享硬边界 context 名称/顺序');

  // ── 2. 路由：默认/保存/空/恢复/上限 ────────────────────────────────────
  fs.rmSync(hardFile, { force: true });
  const initial = await get('platform=main');
  ok(initial.status === 200 && initial.data.hardBoundary?.source === 'default', 'GET 默认硬边界');
  ok(initial.data.hardBoundary?.defaultBody?.includes('硬边界'), 'GET 返回默认正文');

  const saved = await post({ platform: 'main', action: 'hard-boundary-save', body: '【硬边界】\n测试自定义。' });
  ok(saved.status === 200 && saved.data.hardBoundary?.source === 'custom', '保存自定义硬边界');
  ok(fs.readFileSync(hardFile, 'utf8').includes('测试自定义'), '落盘文件内容');

  const customGet = await get('platform=main');
  ok(customGet.data.hardBoundary?.body?.includes('测试自定义'), 'GET 读到自定义');

  const empty = await post({ platform: 'main', action: 'hard-boundary-save', body: '   ' });
  ok(empty.status === 200 && empty.data.hardBoundary?.source === 'empty' && empty.data.hardBoundary.chars === 0, '允许清空并标 empty');
  ok(fs.existsSync(`${hardFile}.bak`), '再次保存前留 .bak');

  const reset = await post({ platform: 'main', action: 'hard-boundary-reset' });
  ok(reset.status === 200 && reset.data.hardBoundary?.source === 'default', '恢复默认');
  ok(!fs.existsSync(hardFile), '恢复默认删掉数据文件');

  const tooLarge = await post({ platform: 'main', action: 'hard-boundary-save', body: 'x'.repeat(4001) });
  ok(tooLarge.status === 400 && tooLarge.data.code === 'HARD_BOUNDARY_TOO_LARGE', '超 4000 字拒绝');

  // ── 3. 6 个 preset 只留身份，不再带【硬边界】 ─────────────────────────
  const presetDir = path.resolve('dsh', 'agent-presets');
  for (const name of ['qq-chat-v2', 'genzai-main', 'genzai-bili', 'genzai-work', 'genzai-work-safe', 'genzai-work-danger']) {
    const text = fs.readFileSync(path.join(presetDir, name, 'agent.cordis.yml'), 'utf8');
    ok(text.includes('【身份】'), `${name} 保留身份`);
    ok(!text.includes('【硬边界】'), `${name} 不再有硬边界小节`);
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-p18-shared-boundary 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p18-shared-boundary 通过');
