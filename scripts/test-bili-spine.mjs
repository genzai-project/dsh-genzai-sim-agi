#!/usr/bin/env node
/**
 * P45-R5：B站 脊梁（mapping §4.3 九节；当前角色 39 段 = 旧 39 − 退役 3 + 新增 3）。
 * 断言：段数/顺序/自定义 bili-materials/不自作主张补 bili-silence/home_prompt 同布局/
 *       scheduler 三条（command/event/wake 源码）共用 overlay/QQ 旧布局不受影响。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_LAYOUTS, SPINE_LAYOUTS, SPINE_SEGMENTS, listPromptSegments, spineBiliLayout, spineQqLayout,
} from '../src/prompt-modules.js';
import { buildBiliCommandPrompt, buildBiliEventPrompt } from '../plugins/dsh-genzai-sim-agi/lib/scheduler.js';
import { createSocialV2HomeToolRoutes } from '../src/bridge/routes/social-v2-home-tools.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

// 当前角色（char-mw0l2w0q）的 B站 旧布局：39 段，出厂 40 少了 bili-silence（主人关掉）。
const CURRENT_BILI_39 = [
  'self-who', 'self-unity', 'bili-time', 'bili-self', 'bili-wake-head', 'bili-token', 'bili-admin',
  'bili-boundary', 'bili-checklist', 'project-map', 'bili-framework', 'bili-tools', 'bili-materials',
  'bili-language-mode', 'bili-alignment', 'bili-orchestrator', 'bili-command-table', 'bili-status',
  'memory-digest', 'bili-takeover', 'bili-selftest', 'bili-silent-mode', 'bili-steps', 'bili-share-via',
  'bili-attack', 'bili-comment-digest', 'bili-diary-push', 'bili-event-skip-slot', 'bili-event-skip-night',
  'bili-event-dm', 'bili-event-listen', 'bili-event-live', 'bili-event-dynamic-slot',
  'bili-event-dynamic-catchup', 'bili-event-attack', 'bili-event-ta', 'bili-command-prompt',
  'bili-command-content', 'bili-command-guide',
];
const BILI_MATERIALS_CUSTOM = '【资料】角色卡 home://character-card｜内心 home://inner-state｜记忆 home://memory/*｜技巧 home://skills/index 书单｜框架/步骤 home_prompt(id=bili-framework/bili-steps)｜工具 home_prompt(id=bili-tools)｜语言模式 home_language_mode｜命令表 home_command(list,target=bili)｜额度 home_token';
const SPINE_CFG = { kernel: { spinePrompt: true, spinePlatforms: ['main', 'qq', 'bili'] } };

function writeStore(dir, layoutBili, segments = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'prompt-modules.json'), JSON.stringify({
    version: 4,
    registryVersion: 29,
    updatedAt: '2026-12-01T00:00:00.000Z',
    layout: { bili: layoutBili },
    segments,
    defaults: {},
  }, null, 2));
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p45-bili-spine-'));
const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p45-bili-empty-'));
try {
  const segments = {
    'bili-materials': { title: '资料按需读', body: BILI_MATERIALS_CUSTOM, guide: '', updatedAt: '2026-12-01T00:00:00.000Z' },
  };
  writeStore(root, CURRENT_BILI_39, segments);

  // 1) 草案全集 41；当前角色过滤后 39（backend-capabilities 要等 R10 迁移进 store）
  ok(SPINE_LAYOUTS.bili.length === 42, 'SPINE_LAYOUTS.bili 42 段草案全集（R9 + spine-continue）', String(SPINE_LAYOUTS.bili.length));
  const layout = spineBiliLayout(root);
  ok(layout.length === 40, '旧 store 只读 overlay 40 段（旧 39 − 退役 3 + 新增 4；用户关 bili-silence 不硬开）', String(layout.length));
  ok(!layout.includes('bili-silence'), '当前角色关掉的 bili-silence 不被硬补进来');
  ok(layout.at(-1) === 'spine-address-book', '地址簿收尾');
  ok(layout[0] === 'self-who' && layout[1] === 'self-unity' && layout[2] === 'project-map', '§1/§2 身份→同一个我→地图');
  for (const id of ['spine-loop', 'spine-recovery', 'spine-address-book']) {
    ok(layout.includes(id), `脊梁含 ${id}`);
  }
  for (const id of ['bili-selftest', 'bili-comment-digest', 'bili-share-via']) {
    ok(!layout.includes(id), `退役段 ${id} 不进布局`);
  }
  for (const id of ['bili-framework', 'bili-steps', 'bili-status', 'bili-boundary', 'bili-materials']) {
    ok(layout.includes(id), `布局含 ${id}`);
  }
  // 九节顺序：节号单调不减，且命令段在运行时事实之后、地址簿之前。
  const order = ['self-who', 'self-unity', 'project-map', 'bili-wake-head', 'bili-language-mode',
    'spine-loop', 'spine-recovery', 'bili-framework', 'bili-steps', 'bili-silent-mode', 'bili-takeover',
    'bili-diary-push', 'bili-tools', 'bili-command-table', 'bili-boundary', 'bili-attack', 'bili-checklist',
    'bili-alignment', 'memory-digest', 'bili-time', 'bili-token', 'bili-self', 'bili-admin', 'bili-orchestrator',
    'bili-status', 'bili-event-skip-slot', 'bili-event-skip-night', 'bili-event-dm', 'bili-event-listen',
    'bili-event-live', 'bili-event-dynamic-slot', 'bili-event-dynamic-catchup', 'bili-event-attack',
    'bili-event-ta', 'bili-command-prompt', 'bili-command-content', 'bili-command-guide', 'spine-continue',
    'bili-materials', 'spine-address-book'];
  ok(JSON.stringify(layout) === JSON.stringify(order), '九节顺序逐位一致');

  // 2) 补进去的逻辑：醒来/窗口/命令优先/失败/收尾/分享合并，各只在一处主写
  const listed = listPromptSegments(root, 'bili', { layout, extraDefs: SPINE_SEGMENTS });
  const byId = new Map(listed.segments.map((item) => [item.id, item]));
  const framework = byId.get('bili-framework').body;
  const steps = byId.get('bili-steps').body;
  const status = byId.get('bili-status').body;
  const boundary = byId.get('bili-boundary').body;
  ok(framework.includes('醒来先做什么'), 'framework 补“醒来先做什么”');
  ok(framework.includes('命令 vs 生物钟/事件') && framework.includes('最高优先'), 'framework 补命令/生物钟冲突优先级');
  ok(framework.includes('失败怎么处理') && framework.includes('不硬刷'), 'framework 补失败/额度/登录怎么处理');
  ok(framework.includes('窗口快关') && framework.includes('收尾与下次唤醒'), 'framework 补窗口/收尾/下次唤醒');
  ok(framework.includes('分享方式：share.via 默认 dynamic'), 'share-via 正文并入 framework');
  ok(steps.includes('selftest') && steps.includes('GENZAI-B站'), 'selftest 正文并入 steps');
  ok(steps.includes('comment-digest') && steps.includes('不逐条刷'), 'comment-digest 正文并入 steps');
  ok(steps.includes('窗口快关') && steps.includes('night plan'), 'steps 补窗口快关/下次唤醒');
  ok(status.includes('失败/额度/登录') && status.includes('【B站 框架】'), 'status 补失败/额度/登录指针');
  ok(boundary.includes('失败不伪装成功') && boundary.includes('窗口快关/额度到顶'), 'boundary 补失败/额度硬边界');
  ok(byId.get('bili-materials').body.includes('home://skills/index'), 'bili-materials 保留自定义 home://skills/index');

  // 3) scheduler 三条共用 overlay：command/event 走脊梁；flag 关时仍旧布局
  const cmd = buildBiliCommandPrompt({ id: 'cmd-spine', goal: '看一个视频' }, {
    sessionId: 'bili-whale', token: 'tok', characterDir: root, config: SPINE_CFG,
  });
  ok(cmd.includes('【我的循环】') && cmd.includes('【恢复与交接】') && cmd.includes('【地址簿】'), '命令提示走脊梁');
  ok(cmd.includes('【主循环命令 · 最高优先】') && cmd.includes('【资料】'), '命令提示保留命令/资料');
  ok(!cmd.includes('【启动测试提示】'), '退役段不注入命令提示');
  const cmdOld = buildBiliCommandPrompt({ id: 'cmd-old', goal: '看一个视频' }, {
    sessionId: 'bili-whale', token: 'tok', characterDir: root,
    config: { kernel: { spinePrompt: true, spinePlatforms: ['main', 'qq'] } },
  });
  ok(cmdOld.includes('【资料】') && !cmdOld.includes('【我的循环】'), '旧 store 只读：spine 关时不再静默升级九节布局');
  const event = buildBiliEventPrompt('dm', { dmCount: 1, dmHead: 'A', dmItems: '- hi' }, {
    characterDir: root, config: SPINE_CFG,
    providers: { 'bili-event-dm': { dmCount: 1, dmHead: 'A', dmItems: '- hi' } },
  });
  ok(event.includes('【我的循环】') && event.includes('【私信】'), '事件提示走脊梁');
  const schedulerSrc = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'plugins/dsh-genzai-sim-agi/lib/scheduler.js'), 'utf8');
  ok(schedulerSrc.includes('biliSpineOverlay(characterDir, config)'), 'wake 用同一份 overlay');
  ok(schedulerSrc.includes('spineBiliLayout(characterDir)'), 'scheduler 只走 spineBiliLayout');

  // 4) 未知自定义段追加末尾；关掉的 bili-diary-push 不硬塞
  const withCustom = [...CURRENT_BILI_39, 'custom-p45-bili'].filter((id) => id !== 'bili-diary-push');
  writeStore(root, withCustom, {
    ...segments,
    'custom-p45-bili': {
      title: '自定义 B站 段', scope: 'global', body: '【自定义B站段】追加', guide: '', inject: 'inline',
      createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
    },
  });
  const layout2 = spineBiliLayout(root);
  ok(!layout2.includes('bili-diary-push'), '主人关掉的 bili-diary-push 不进脊梁');
  ok(layout2.at(-1) === 'custom-p45-bili', '未知自定义段追加末尾');

  // 5) 空布局返回空（主人全关是合法状态）
  writeStore(emptyDir, [], {});
  ok(spineBiliLayout(emptyDir).length === 0, '空布局返回空');

  // 6) home_prompt(list/read) 对 B站 用同一份脊梁；群聊/QQ 旧布局不受影响
  writeStore(root, CURRENT_BILI_39, segments);
  let body = { action: 'read', id: 'spine-address-book' };
  const deps = new Proxy({
    readBody: async () => body,
    currentCharacterDir: () => root,
    readCurrentCharacter: () => ({ id: 'char-x', dir: root }),
    principalFor: (_key, token) => (token === 'bili' ? { id: 'bili', kind: 'subsystem', key: 'bili' } : null),
    getCfg: () => SPINE_CFG,
    notePromptRead: () => {},
  }, { get(target, prop) { return prop in target ? target[prop] : () => {}; } });
  const routes = createSocialV2HomeToolRoutes(deps);
  const call = async (url) => {
    let out = null;
    await routes.prompt({ headers: { 'x-agent-token': 'bili' } }, {}, new URL(url), (data) => { out = data; });
    return out;
  };
  const readSpine = await call('http://x/api/socialV2/prompt?key=bili');
  ok(readSpine?.ok === true && String(readSpine.body || '').includes('home://character-card'), 'B站 home_prompt(read) 读到 spine-address-book');
  body = { action: 'read', id: 'bili-materials' };
  const readMaterials = await call('http://x/api/socialV2/prompt?key=bili');
  ok(readMaterials?.ok === true && String(readMaterials.body || '').includes('home://skills/index'), 'B站 读 bili-materials 用自定义正文');
  body = { action: 'read', id: 'bili-silence' };
  const readSilence = await call('http://x/api/socialV2/prompt?key=bili');
  ok(readSilence?.ok === false && readSilence?.code === 'PROMPT_MODULE_DISABLED', '主人关掉的 bili-silence 仍不可读');
  body = { action: 'read', id: 'bili-selftest' };
  const readRetired = await call('http://x/api/socialV2/prompt?key=bili');
  ok(readRetired?.ok === false, '退役段没有回到布局');
  body = { action: 'list' };
  const listIndex = await call('http://x/api/socialV2/prompt?key=bili');
  const indexed = new Set((listIndex?.index ?? []).map((item) => item.id));
  ok(indexed.has('bili-materials') && indexed.has('spine-address-book'), 'home_prompt(list) 用同一份脊梁索引');
  ok(DEFAULT_LAYOUTS.qq.length === 28 && spineQqLayout(root).length === 28, 'QQ 默认布局 28 段（P55-R8 QQ 7→4 + R9 续接 + qq-notes + backend）');
  ok(!spineQqLayout(root).some((id) => id.startsWith('bili-')), 'QQ 脊梁不混入 B站 段');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(emptyDir, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-bili-spine 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-bili-spine 通过');
