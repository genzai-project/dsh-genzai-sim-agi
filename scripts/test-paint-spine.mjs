#!/usr/bin/env node
/**
 * P45-R6：画画脊梁（mapping §4.5 九节 15 段）。
 * 当前角色旧布局 14；脊梁 15 是 mapping 的 15（不把 project-map/paint-writeback 硬补回来）。
 * 断言：三媒体/队列/artifacts/失败可读不丢；paint-runtime overlay；home_prompt 同布局；空布局。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_LAYOUTS, SPINE_LAYOUTS, SPINE_SEGMENTS, listPromptSegments, spinePaintLayout,
} from '../src/prompt-modules.js';
import { buildPaintTaskPrompt } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/paint-runtime.js';
import { createSocialV2HomeToolRoutes } from '../src/bridge/routes/social-v2-home-tools.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

// 当前角色旧画布局：14 段（出厂 14，含 project-map/paint-writeback）。
const CURRENT_PAINT_14 = [
  'self-who', 'self-unity', 'paint-time', 'paint-head', 'paint-token', 'paint-boundary',
  'paint-checklist', 'project-map', 'paint-framework', 'paint-tools', 'paint-task', 'paint-inbox',
  'paint-writeback', 'paint-now',
];
const SPINE_PAINT_15 = [
  'self-who', 'self-unity', 'paint-head', 'spine-loop', 'spine-recovery', 'paint-framework',
  'paint-tools', 'paint-boundary', 'paint-checklist', 'paint-time', 'paint-token',
  'paint-task', 'paint-inbox', 'paint-now', 'spine-continue', 'spine-address-book',
];
const SPINE_CFG = { kernel: { spinePrompt: true, spinePlatforms: ['main', 'qq', 'bili', 'paint'] } };

function writeStore(dir, layoutPaint, segments = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'prompt-modules.json'), JSON.stringify({
    version: 4, registryVersion: 29, updatedAt: '2026-12-01T00:00:00.000Z',
    layout: { paint: layoutPaint }, segments, defaults: {},
  }, null, 2));
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p45-paint-spine-'));
const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p45-paint-empty-'));
try {
  writeStore(root, CURRENT_PAINT_14);
  ok(DEFAULT_LAYOUTS.paint.length === 17, 'DEFAULT_LAYOUTS.paint 切到 16 段脊梁', String(DEFAULT_LAYOUTS.paint.length));
  ok(SPINE_LAYOUTS.paint.length === 17, 'SPINE_LAYOUTS.paint 17 段（mapping §4.5 + backend + R9 续接）', String(SPINE_LAYOUTS.paint.length));
  const layout = spinePaintLayout(root);
  ok(layout.length === 16, '当前角色画画脊梁 16 段（mapping §4.5 + R9 续接；backend 待 R10）', String(layout.length));
  ok(JSON.stringify(layout) === JSON.stringify(SPINE_PAINT_15), '九节顺序逐位一致');
  ok(layout.at(-1) === 'spine-address-book', '地址簿收尾');
  for (const id of ['spine-loop', 'spine-recovery', 'spine-address-book']) ok(layout.includes(id), `脊梁含 ${id}`);
  ok(!layout.includes('paint-writeback'), 'paint-writeback 退役不进脊梁');
  ok(!layout.includes('project-map'), 'project-map 不再占画画布局');
  for (const id of ['paint-framework', 'paint-tools', 'paint-boundary', 'paint-checklist', 'paint-task', 'paint-inbox', 'paint-now']) {
    ok(layout.includes(id), `布局含 ${id}`);
  }

  // 1) 正文规则不丢：接单/执行/验收/artifacts/三媒体/队列/失败可读/交付/交接
  const listed = listPromptSegments(root, 'paint', { layout, extraDefs: SPINE_SEGMENTS });
  const byId = new Map(listed.segments.map((item) => [item.id, item]));
  const framework = byId.get('paint-framework').body;
  const tools = byId.get('paint-tools').body;
  const checklist = byId.get('paint-checklist').body;
  for (const text of ['接单', '单队列', '一次只跑一个', '验收', 'result.artifacts', '失败不伪装 done', '失败可读', '交付关系', '上下文/交接']) {
    ok(framework.includes(text), `framework 含 ${text}`);
  }
  ok(framework.includes('图片 paint_image') && framework.includes('视频 paint_video') && framework.includes('音乐 paint_music'), 'framework 三媒体不丢');
  ok(framework.includes('.png/.mp4/.flac') && framework.includes('result.summary+artifacts'), 'framework artifacts 不丢');
  ok(tools.includes('一次只跑一个') && tools.includes('取消') && tools.includes('result.error'), 'tools 队列/取消/失败可读');
  ok(checklist.includes('取消就不继续') && checklist.includes('成片真实存在才算 done'), 'checklist 取消/验收');

  // 2) paint-runtime overlay：命令任务单走脊梁；spine 关时仍旧布局
  const command = {
    id: 'cmd-paint-1', goal: '画一只猫', state: 'planned',
    payload: { kind: 'image', prompt: '猫', count: 1 },
  };
  const spinePrompt = buildPaintTaskPrompt({
    command, characterName: '小测', owner: '主人', token: 'tok-paint', characterDir: root,
    config: { ...SPINE_CFG, subsystems: { paint: { enabled: false, mode: 'ondemand' } } },
  });
  ok(spinePrompt.includes('【我的循环】') && spinePrompt.includes('【地址簿】'), '任务单走脊梁');
  ok(spinePrompt.includes('【任务】') && spinePrompt.includes('画一只猫') && spinePrompt.includes('【现在】'), '任务单保留任务/目标/现在');
  ok(spinePrompt.includes('paint_image') && spinePrompt.includes('paint_video') && spinePrompt.includes('paint_music'), '任务单三媒体入口在');
  ok(!spinePrompt.includes('【怎么回写】'), 'paint-writeback 退役不注入');
  const oldPrompt = buildPaintTaskPrompt({
    command, characterName: '小测', owner: '主人', token: 'tok-paint', characterDir: root,
    config: { kernel: { spinePrompt: true, spinePlatforms: ['main', 'qq', 'bili'] } },
  });
  ok(!oldPrompt.includes('【我的循环】') && !oldPrompt.includes('【怎么回写】'), '旧 store 只读：spine 关时不再静默升级九节布局');

  // 3) 空布局返回空；未知自定义追加
  writeStore(emptyDir, []);
  ok(spinePaintLayout(emptyDir).length === 0, '空布局返回空');
  writeStore(root, [...CURRENT_PAINT_14, 'custom-p45-paint'], {
    'custom-p45-paint': {
      title: '自定义画画段', scope: 'global', body: '【自定义画画段】追加', guide: '', inject: 'inline',
      createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
    },
  });
  const layout2 = spinePaintLayout(root);
  ok(layout2.at(-1) === 'custom-p45-paint', '未知自定义段追加末尾');

  // 4) home_prompt(list/read) 对 paint 用同一份脊梁
  writeStore(root, CURRENT_PAINT_14);
  let body = { action: 'read', id: 'spine-address-book' };
  const deps = new Proxy({
    readBody: async () => body,
    currentCharacterDir: () => root,
    readCurrentCharacter: () => ({ id: 'char-x', dir: root }),
    principalFor: (_key, token) => (token === 'paint' ? { id: 'paint', kind: 'subsystem', key: 'subsystem:paint' } : null),
    getCfg: () => SPINE_CFG,
    notePromptRead: () => {},
  }, { get(target, prop) { return prop in target ? target[prop] : () => {}; } });
  const routes = createSocialV2HomeToolRoutes(deps);
  const call = async (url) => {
    let out = null;
    await routes.prompt({ headers: { 'x-agent-token': 'paint' } }, {}, new URL(url), (data) => { out = data; });
    return out;
  };
  const readSpine = await call('http://x/api/socialV2/prompt?key=subsystem:paint');
  ok(readSpine?.ok === true && String(readSpine.body || '').includes('home://character-card'), 'paint home_prompt(read) 读到 spine-address-book');
  body = { action: 'read', id: 'paint-writeback' };
  const readRetired = await call('http://x/api/socialV2/prompt?key=subsystem:paint');
  ok(readRetired?.ok === false, '退役的 paint-writeback 不可读');
  body = { action: 'list' };
  const listIndex = await call('http://x/api/socialV2/prompt?key=subsystem:paint');
  const indexed = new Set((listIndex?.index ?? []).map((item) => item.id));
  ok(indexed.has('paint-framework') && indexed.has('paint-tools') && indexed.has('spine-address-book'), 'home_prompt(list) 用同一份脊梁索引');
  ok(DEFAULT_LAYOUTS.qq.length === 28 && DEFAULT_LAYOUTS.bili.length === 42, 'QQ/B站 默认布局为 registry 30 + backend + P55-R8 QQ 7→4');

  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'plugins/dsh-genzai-sim-agi/lib/subsystems/paint-runtime.js'), 'utf8');
  ok(src.includes('spinePaintLayout(characterDir)'), 'paint-runtime 只走 spinePaintLayout');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(emptyDir, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-paint-spine 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-paint-spine 通过');
