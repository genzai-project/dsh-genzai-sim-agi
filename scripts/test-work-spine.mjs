#!/usr/bin/env node
/**
 * P45-R7：工作脊梁（mapping §4.4 九节 22 段）。
 * 当前角色旧布局 21；脊梁 22 = 19 个旧内建 + 3 个 spine 段（不把 project-map/work-writeback 硬补回来）。
 * 断言：6/12 码、备份、验证、回滚、失败/gate、边界、单任务不丢；work-runtime overlay；home_prompt 同布局。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_LAYOUTS, SPINE_LAYOUTS, SPINE_SEGMENTS, listPromptSegments, spineWorkLayout,
} from '../src/prompt-modules.js';
import { buildWorkBootstrapPrompt } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/work-runtime.js';
import { createSocialV2HomeToolRoutes } from '../src/bridge/routes/social-v2-home-tools.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

// 当前角色旧工作布局：21 段（出厂 21，含 project-map/work-writeback）。
const CURRENT_WORK_21 = [
  'self-who', 'self-unity', 'work-time', 'work-head', 'work-token', 'work-boundary', 'work-checklist',
  'project-map', 'work-framework', 'work-tools', 'work-task', 'work-plan', 'work-dirs',
  'work-code', 'work-outside-code', 'work-writeback', 'work-now',
  'work-now-review', 'work-now-plan', 'work-now-code', 'work-now-waiting',
];
const SPINE_WORK_22 = [
  'self-who', 'self-unity', 'work-head',
  'spine-loop', 'spine-recovery', 'work-framework',
  'work-tools', 'work-boundary', 'work-checklist',
  'work-time', 'work-token', 'work-task', 'work-plan', 'work-dirs', 'work-code', 'work-outside-code',
  'work-now', 'work-now-review', 'work-now-plan', 'work-now-code', 'work-now-waiting',
  'spine-address-book',
];
const SPINE_CFG = { kernel: { spinePrompt: true, spinePlatforms: ['main', 'qq', 'bili', 'paint', 'work'] } };

function writeStore(dir, layoutWork, segments = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'prompt-modules.json'), JSON.stringify({
    version: 4, registryVersion: 29, updatedAt: '2026-12-01T00:00:00.000Z',
    layout: { work: layoutWork }, segments, defaults: {},
  }, null, 2));
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p45-work-spine-'));
const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p45-work-empty-'));
try {
  writeStore(root, CURRENT_WORK_21);
  ok(DEFAULT_LAYOUTS.work.length === 23, 'DEFAULT_LAYOUTS.work 切到 23 段脊梁', String(DEFAULT_LAYOUTS.work.length));
  ok(SPINE_LAYOUTS.work.length === 23, 'SPINE_LAYOUTS.work 23 段（mapping §4.4 + backend）', String(SPINE_LAYOUTS.work.length));
  const layout = spineWorkLayout(root);
  ok(layout.length === 22, '当前角色工作脊梁 22 段（mapping §4.4；旧 21 未硬补退役段）', String(layout.length));
  ok(JSON.stringify(layout) === JSON.stringify(SPINE_WORK_22), '九节顺序逐位一致');
  ok(layout.at(-1) === 'spine-address-book', '地址簿收尾');
  for (const id of ['spine-loop', 'spine-recovery', 'spine-address-book']) ok(layout.includes(id), `脊梁含 ${id}`);
  ok(!layout.includes('work-writeback'), 'work-writeback 退役不进脊梁');
  ok(!layout.includes('project-map'), 'project-map 不再占工作布局');
  for (const id of ['work-framework', 'work-tools', 'work-boundary', 'work-checklist', 'work-task', 'work-plan',
    'work-code', 'work-outside-code', 'work-now-waiting']) {
    ok(layout.includes(id), `布局含 ${id}`);
  }

  // 1) 6/12 码、备份、验证、回滚、失败/gate、边界、单任务不丢
  const listed = listPromptSegments(root, 'work', { layout, extraDefs: SPINE_SEGMENTS });
  const byId = new Map(listed.segments.map((item) => [item.id, item]));
  const framework = byId.get('work-framework').body;
  for (const text of ['生命周期', '6 位计划码', '12 位危险码', '单任务', '写前备份', '写后验证', '回滚', '不发 QQ']) {
    ok(framework.includes(text), `framework 含 ${text}`);
  }
  const checklist = byId.get('work-checklist').body;
  for (const text of ['12 位工作区外码', '写前备份', '写后验证', '失败按回滚', '与主循环/命令表', '不把 failed 写 done', '不发 QQ']) {
    ok(checklist.includes(text), `checklist 含 ${text}`);
  }
  ok(byId.get('work-boundary').body.includes('config.json') && byId.get('work-boundary').body.includes('失败不伪装成功'), 'boundary 有配置/失败边界');
  ok(byId.get('work-tools').body.includes('home_work_fs') && byId.get('work-tools').body.includes('6 位计划码'), 'tools 有工作区外/6 位码');

  // 2) work-runtime overlay：各阶段走脊梁；spine 关时仍旧布局
  const base = {
    id: 'cmd-work-1', taskCode: 'T1', level: 3, risk: 'R1', goal: '改一个文件',
    plan: '先备份再改', files: ['a.txt'], commands: [{ risk: 'R1', shell: 'node x' }],
    verify: ['看输出'], rollback: '还原备份', state: 'main_approved',
  };
  const exec = buildWorkBootstrapPrompt({
    command: base, phase: 'execute', characterName: '小测', owner: '主人', characterDir: root,
    token: 'tok-work', config: SPINE_CFG, workDir: 'D:/_work/T1', allowedRoots: ['_work'],
  });
  ok(exec.includes('【我的循环】') && exec.includes('【地址簿】'), '执行阶段走脊梁');
  ok(exec.includes('【任务】cmd-work-1') && exec.includes('【计划】先备份再改'), '任务/计划仍在');
  const code = buildWorkBootstrapPrompt({
    command: { ...base, state: 'planned' }, phase: 'code', characterDir: root, token: 't', config: SPINE_CFG, code: '123456',
  });
  ok(code.includes('【验证码】123456') && !code.includes('【工作区外码】'), 'code 只出现 6 位码');
  const danger = buildWorkBootstrapPrompt({
    command: { ...base, level: 2, state: 'main_approved' }, phase: 'danger', characterDir: root, token: 't', config: SPINE_CFG,
  });
  ok(danger.includes('【工作区外码】') && danger.includes('私聊') && !/\b\d{12}\b/.test(danger), 'danger 只提示等主人私聊码');
  const oldExec = buildWorkBootstrapPrompt({
    command: base, phase: 'execute', characterDir: root, token: 't',
    config: { kernel: { spinePrompt: true, spinePlatforms: ['main', 'qq', 'bili', 'paint'] } },
  });
  ok(!oldExec.includes('【我的循环】') && !oldExec.includes('【怎么回写】'), '旧 store 只读：spine 关时不再静默升级九节布局');

  // 3) 空布局返回空；未知自定义追加
  writeStore(emptyDir, []);
  ok(spineWorkLayout(emptyDir).length === 0, '空布局返回空');
  writeStore(root, [...CURRENT_WORK_21, 'custom-p45-work'], {
    'custom-p45-work': {
      title: '自定义工作段', scope: 'global', body: '【自定义工作段】追加', guide: '', inject: 'inline',
      createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
    },
  });
  ok(spineWorkLayout(root).at(-1) === 'custom-p45-work', '未知自定义段追加末尾');

  // 4) home_prompt(list/read) 对 work 用同一份脊梁
  writeStore(root, CURRENT_WORK_21);
  let body = { action: 'read', id: 'spine-address-book' };
  const deps = new Proxy({
    readBody: async () => body,
    currentCharacterDir: () => root,
    readCurrentCharacter: () => ({ id: 'char-x', dir: root }),
    principalFor: (_key, token) => (token === 'work' ? { id: 'work', kind: 'subsystem', key: 'subsystem:work' } : null),
    getCfg: () => SPINE_CFG,
    notePromptRead: () => {},
  }, { get(target, prop) { return prop in target ? target[prop] : () => {}; } });
  const routes = createSocialV2HomeToolRoutes(deps);
  const call = async (url) => {
    let out = null;
    await routes.prompt({ headers: { 'x-agent-token': 'work' } }, {}, new URL(url), (data) => { out = data; });
    return out;
  };
  const readSpine = await call('http://x/api/socialV2/prompt?key=subsystem:work');
  ok(readSpine?.ok === true && String(readSpine.body || '').includes('home://character-card'), 'work home_prompt(read) 读到 spine-address-book');
  body = { action: 'read', id: 'work-writeback' };
  ok((await call('http://x/api/socialV2/prompt?key=subsystem:work'))?.ok === false, '退役的 work-writeback 不可读');
  body = { action: 'list' };
  const listIndex = await call('http://x/api/socialV2/prompt?key=subsystem:work');
  const indexed = new Set((listIndex?.index ?? []).map((item) => item.id));
  ok(indexed.has('work-framework') && indexed.has('work-tools') && indexed.has('spine-address-book'), 'home_prompt(list) 用同一份脊梁索引');
  ok(DEFAULT_LAYOUTS.paint.length === 17 && DEFAULT_LAYOUTS.bili.length === 42 && DEFAULT_LAYOUTS.qq.length === 28, 'paint/B站/QQ 默认布局为 registry 30 + backend + P55-R8 QQ 7→4');

  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'plugins/dsh-genzai-sim-agi/lib/subsystems/work-runtime.js'), 'utf8');
  ok(src.includes('spineWorkLayout(characterDir)'), 'work-runtime 只走 spineWorkLayout');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(emptyDir, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-work-spine 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-work-spine 通过');
