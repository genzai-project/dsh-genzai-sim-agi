// P45-R3：main 九节脊梁（17 段/5 新段/其它面仍旧布局/registry 29）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PROMPT_SEGMENTS, SPINE_SEGMENTS, SPINE_LAYOUTS, DEFAULT_LAYOUTS, REGISTRY_VERSION,
  listPromptSegments, spineMainLayout, saveSegment, addCustomSegment,
} from '../src/prompt-modules.js';
import { SPINE_TYPE_SPECS } from '../src/prompt-types.js';
import { createSocialV2HomeToolRoutes } from '../src/bridge/routes/social-v2-home-tools.js';
import { buildMainBootstrapPrompt, buildMainTickPrompt, buildMainResumePrompt } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/main-runtime.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

ok(REGISTRY_VERSION >= 42 && PROMPT_SEGMENTS.length === 130, 'registry ≥42 / 正式段 130（P80-S6 加游戏 12 段，registry 41→42）');
ok(SPINE_SEGMENTS.length === 6, '6 个 spine 段（R9 加 spine-continue）');
ok(SPINE_LAYOUTS.main.length === 19, 'main 脊梁 19 段', String(SPINE_LAYOUTS.main.length));
ok(DEFAULT_LAYOUTS.main.length === 19, 'DEFAULT_LAYOUTS.main 切到 19 段');
ok(SPINE_LAYOUTS.main[0] === 'self-who' && SPINE_LAYOUTS.main[1] === 'self-unity', 'main 从身份/一体开始');
ok(SPINE_LAYOUTS.main.at(-1) === 'spine-address-book', 'main 以地址簿收尾');
ok(SPINE_TYPE_SPECS['spine-address-book']?.pointer?.mode === 'book', 'spine-address-book 是 type 2 book');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p45-main-spine-'));
const config = { kernel: { residentMain: true, spinePrompt: true, spinePlatforms: ['main'] } };
try {
  const boot = buildMainBootstrapPrompt({
    characterDir: dir, config, token: 'T', characterId: 'char-x', characterName: '小鲸鱼', owner: '主人',
  });
  ok(boot.includes('【我的循环】'), 'bootstrap 有 spine-loop');
  ok(boot.includes('【恢复与交接】'), 'bootstrap 有 spine-recovery');
  ok(boot.includes('【任务台账】'), 'bootstrap 有 spine-task-ledger');
  ok(boot.includes('【地址簿】'), 'bootstrap 有 spine-address-book');
  ok(boot.includes('【主循环】我是') || boot.includes('【主循环身份】我是'), 'bootstrap 有 main-head');
  ok(!boot.includes('【主循环框架】'), '地址段 main-framework 不内联');
  ok(!boot.includes('【进度】'), '没有旧 main-status 痕迹');

  const tick = buildMainTickPrompt({
    characterDir: dir, config, token: 'T', characterName: '小鲸鱼', owner: '主人', heartbeatText: '【心跳】活跃 1；未读 2',
  });
  ok(tick.includes('【心跳】活跃 1；未读 2'), 'tick 注入 heartbeatText');
ok(!tick.includes('【我的循环】') && !tick.includes('【任务台账】') && tick.includes('【精简开场】'), 'P74-R21：tick 是精简续接：不重发循环/台账，带续接纪律');
  ok(!boot.includes('【心跳】活跃 1'), 'bootstrap 不注入 tick 心跳');

  const resume = buildMainResumePrompt({
    characterDir: dir, config, token: 'T', characterName: '小鲸鱼', owner: '主人',
    heartbeatText: '【心跳】恢复', handoff: { summary: '上一段在做 R3', at: new Date().toISOString(), fromSession: 's-old', by: 'main' },
  });
  ok(resume.includes('上一段在做 R3') && resume.includes('【心跳】恢复'), 'resume 带交接 + 心跳');

  const listed = listPromptSegments(dir, 'main', { layout: SPINE_LAYOUTS.main, extraDefs: SPINE_SEGMENTS });
  ok(listed.ok === true, 'listPromptSegments 带 spine 覆盖可用');
  const byId = new Map(listed.segments.map((item) => [item.id, item]));
  ok(byId.get('spine-loop')?.enabled === true, 'spine-loop 可读');
  ok(byId.get('spine-heartbeat')?.body.includes('{{heartbeatText}}'), 'spine-heartbeat 是模板');
  ok(byId.get('spine-address-book')?.type === 2 && byId.get('spine-address-book')?.pointer?.mode === 'book', '地址簿 type 2 book');
  ok(byId.get('main-pointer')?.enabled !== true, 'main-pointer 不在 main 脊梁布局');

  const oldTick = buildMainTickPrompt({
    characterDir: dir, config: { kernel: { spinePrompt: false } }, token: 'T', characterName: '小鲸鱼', owner: '主人',
  });
ok(!oldTick.includes('【任务台账】') && oldTick.includes('【精简开场】'), 'P74-R21：flag 关时 tick 仍走续接（不重发骨架）');

  const qq = listPromptSegments(dir, 'qq');
  ok(qq.ok === true && qq.segments.some((item) => item.id === 'spine-loop' && item.enabled), 'QQ 默认布局也启用 spine 段（registry 30）');

  // R3-fix：内建退役段的用户覆盖不追加进 main 脊梁；未知自定义段仍追加。
  saveSegment(dir, { platform: 'main', id: 'main-pointer', body: '【思维循环】旧地址簿覆盖，不应进脊梁' });
  addCustomSegment(dir, { platform: 'main', title: '自定义段', body: '【自定义段】只追加未知段', inject: 'inline' });
  const layout2 = spineMainLayout(dir);
  ok(!layout2.includes('main-pointer'), 'main-pointer 覆盖不进脊梁布局');
  const boot2 = buildMainBootstrapPrompt({
    characterDir: dir, config, token: 'T', characterId: 'char-x', characterName: '小鲸鱼', owner: '主人',
  });
  ok(!boot2.includes('【思维循环】'), 'bootstrap 不再出现旧 pointer 正文');
  ok(boot2.includes('【地址簿】'), 'bootstrap 仍有地址簿');
  ok(boot2.includes('【自定义段】'), '未知自定义段仍能追加');
  ok(layout2.length === 20, '19 段 + 1 自定义', String(layout2.length));

  // R3-fix：resume 是短续接，不重发身份/一体/循环/台账。
ok(resume.length < 1800, 'P74-R21：resume <1800 字（含每轮安全边界）', String(resume.length));
  ok(resume.includes('【我是谁】') && !resume.includes('【同一个我】'), 'resume 保留 self-who、不重发 self-unity');
  ok(!resume.includes('【我的循环】') && !resume.includes('【任务台账】'), 'resume 不含循环/台账段');
  ok(resume.includes('【心跳】恢复'), 'resume 带心跳文本');

  // home_prompt(read) 对 main 新段可读（type 2/3 渲染）。
  let body = { action: 'read', id: 'spine-address-book' };
  const deps = new Proxy({
    readBody: async () => body,
    currentCharacterDir: () => dir,
    readCurrentCharacter: () => ({ id: 'char-x', dir }),
    principalFor: () => ({ id: 'main', kind: 'subsystem', key: 'subsystem:main' }),
    getCfg: () => config,
    notePromptRead: () => {},
  }, { get(target, prop) { return prop in target ? target[prop] : () => {}; } });
  const routes = createSocialV2HomeToolRoutes(deps);
  const call = async (fn, url) => {
    let out = null;
    await routes[fn]({ headers: { 'x-agent-token': 't' } }, {}, new URL(url), (data) => { out = data; });
    return out;
  };
  const readBook = await call('prompt', 'http://x/api/socialV2/prompt?key=subsystem:main');
  ok(readBook?.ok === true && String(readBook.body || '').includes('home://character-card'), 'home_prompt(read) 可读 spine-address-book');
  body = { action: 'read', id: 'spine-heartbeat' };
  const readHeartbeat = await call('prompt', 'http://x/api/socialV2/prompt?key=subsystem:main');
  ok(readHeartbeat?.ok === true && String(readHeartbeat.body || '').includes('暂无心跳'), 'home_prompt(read) 渲染 spine-heartbeat 变量');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-main-spine 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-main-spine 通过');
