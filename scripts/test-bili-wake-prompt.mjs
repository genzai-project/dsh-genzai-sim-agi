// P2-R6：B站 唤醒段——只走 bili_cli、不再有 node bili.mjs / 本地日记路径；diary 工具可写两本。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { composePrompt } from '../src/prompt-compose.js';
import { buildBiliEventPrompt, buildBiliCommandPrompt, buildBiliResumePrompt } from '../plugins/dsh-genzai-sim-agi/lib/scheduler.js';
import { renderRecentMemorySections } from '../src/memory-digest.js';
import { appendShortMemory } from '../src/memory-write-service.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const diaryScript = path.join(root, 'plugins', 'dsh-genzai-sim-agi', 'tools', 'commands', 'diary.mjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-bili-prompt-'));

// P52-R4：B站 短续接的最近记忆只含 bili + bili-dm；QQ/控制台内容不跨 scope。
const tNow = Date.now();
for (const [i, item] of [
  { key: 'bili', kind: 'bili', text: '在 B站 看了《测试片A》· 深看' },
  { key: 'bili-dm', kind: 'bili', text: 'B站私信：你好' },
  { key: 'private:10001', kind: 'private', text: '主人的私聊不该进B站' },
  { key: 'console', kind: 'console', text: '控制台不该进B站' },
].entries()) {
  appendShortMemory(tmp, { ...item, at: new Date(tNow - (10 - i) * 60_000).toISOString() }, { now: tNow - (10 - i) * 60_000 });
}
const biliRecent = renderRecentMemorySections(tmp, { mode: 'bili', limitChars: 500 });

try {
  // ── 1. 唤醒预览：只用 bili_cli，不出现 shell / 本地路径 ─────────────────
  {
    const preview = composePrompt({ characterDir: tmp, scope: 'bili', variant: 'wake', preview: true });
    ok(preview.ok === true && preview.text.length > 1000, `B站 唤醒预览有内容（${preview.text.length}）`);
    ok(!preview.text.includes('node bili.mjs'), '不出现 node bili.mjs');
    ok(!preview.text.includes('whale-diary.md') && !preview.text.includes('whale-diary-private.md'), '不再让模型读本地日记文件');
    ok(preview.text.includes('bili_cli(command="deps")'), 'deps 走 bili_cli');
    ok(preview.text.includes('feed 选题'), 'feed 选题在');
    ok(preview.text.includes('diary show') && preview.text.includes('diary show --private'), '两本日记读取在');
    ok(preview.text.includes('diary write --book public / private'), '两本日记写入在');
    ok(preview.text.includes('comment --oid'), '评论走 comment');
    ok(preview.text.includes('attack add'), '攻击待审走 attack');
    const schedulerSrc = fs.readFileSync(path.join(root, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'scheduler.js'), 'utf8');
    ok(schedulerSrc.includes('bili_cli(command="notify"'), '推送文案改为 bili_cli');
    ok(schedulerSrc.includes("'bili-token': principalToken ?"), 'B站 唤醒必须带会话令牌段');
    ok(schedulerSrc.includes("'bili-language-mode': biliLanguageProvider"), 'B站 唤醒带语言模式（模式 + 对象）');
    ok(schedulerSrc.includes('biliWakeText(st, TOOL_CMD, orchestrator, principalToken)'), 'B站 令牌必须传进唤醒提示');
    // P52-F1：唤醒/事件/命令三条都带身份变量，不再渲染（未提供）。
    ok(schedulerSrc.includes('biliIdentityVars({ characterDir: characterDirForPlan'), '命令提示传身份变量');
    ok(schedulerSrc.includes('biliIdentityVars({ characterDir: dir'), '事件提示传身份变量');
    ok(schedulerSrc.includes('biliIdentityVars({ characterDir, config: B })'), '唤醒提示传身份变量');
    const runtimeControl = fs.readFileSync(path.join(root, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'services', 'runtime-control.js'), 'utf8');
    ok(runtimeControl.includes("issuePrincipalToken(character.dir, 'bili')"), 'B站 调度启动必须签发 bili 令牌');
    ok(preview.text.includes('【这次醒来怎么做】'), '步骤段在');
    ok(preview.text.includes('【B站 工具速查】B站 动作只走 bili_cli'), '工具说明段在');
    // P52-R8：完整布局的 bili-tools 里要有“看完写一句”（深看后用 add-long 写一条，scope 自动 bili）。
    ok(preview.text.includes('看完写一句') && preview.text.includes('home_memory_deep(add-long)'),
      'B站 完整布局含“看完写一句”');
    ok(preview.text.includes('分享方式：share.via 默认 dynamic') && !preview.text.includes('【分享方式】'),
    '分享方式内容在（已并入框架），旧段不再内联');
    ok(!preview.text.includes('{{'), '模板变量已替换');
  }

  // ── 2. 命令变体：有主循环命令、没有看视频流程 ─────────────────────────
  {
    const command = composePrompt({ characterDir: tmp, scope: 'bili', variant: 'command', preview: true });
    ok(command.parts.some((part) => part.id === 'bili-command-prompt'), '命令变体含命令段');
    ok(!command.parts.some((part) => part.id === 'bili-workflow'), '命令变体不含看视频流程');
  }

  // ── 2b. P52-R3：已引导（primed）只发短续接；未引导保留完整布局 ──────────
  {
    const data = { dmCount: 1, dmHead: '朋友刚发私信', dmItems: '· 朋友：看这个' };
    const primed = buildBiliEventPrompt('dm', data, { principalToken: 'tok-fixture', characterDir: tmp, primed: true });
    ok(primed.length > 0 && primed.length <= 2000, `已引导事件 ≤2000（实际 ${primed.length}）`);
    ok(primed.includes('【B站 · 续接'), '已引导事件走短续接');
    ok(primed.includes('私信 1 条') && primed.includes('朋友：看这个'), '已引导事件保留正文');
    ok(biliRecent.rounds >= 2 && biliRecent.chars <= 500, `B站最近记忆 2–6 条且 ≤500（${biliRecent.rounds}/${biliRecent.chars}）`);
    ok(primed.includes('【最近记忆】') && primed.includes('测试片A'), '已引导事件带最近记忆（自己看过的）');
    ok(primed.includes('B站私信：你好'), 'B站最近记忆含 bili-dm');
    ok(!primed.includes('主人的私聊不该进B站') && !primed.includes('控制台不该进B站'), 'B站最近记忆不跨 scope');
    ok(!biliRecent.text.includes('主人的私聊') && !biliRecent.text.includes('控制台'), 'B站 recent 块本身不跨 scope');
    const full = buildBiliEventPrompt('dm', data, { principalToken: 'tok-fixture', characterDir: tmp, primed: false });
    ok(full.length > primed.length, `未引导事件仍是完整布局（${full.length} > ${primed.length}）`);
    ok(full.length > 1000, '未引导事件长度够');
    // P52-F1：事件/命令/唤醒都有真实身份，不再（未提供）。
    const fullNamed = buildBiliEventPrompt('dm', data, {
      principalToken: 'tok-fixture', characterDir: tmp, characterName: '小鲸鱼', owner: '主人',
    });
    ok(fullNamed.includes('你是小鲸鱼') && fullNamed.includes('我的主人是主人'), '完整事件带角色名/主人');
    ok(!fullNamed.includes('（未提供）'), '完整事件没有（未提供）');
    // 命令续接按计划不加 recent（避免把事件内容挤掉）。
    const command = buildBiliCommandPrompt({
      id: 'cmd-r4', state: 'planned', risk: 'R1', goal: '发一条评论', plan: '先看再评',
      payload: { content: '评论内容 R4' },
    }, { sessionId: 'sid-bili', token: 'tok-fixture', characterDir: tmp, primed: true });
    ok(command.length <= 2000, `命令续接 ≤2000（实际 ${command.length}）`);
    ok(command.includes('目标：发一条评论') && command.includes('评论内容 R4'), '命令续接保留目标/内容');
    ok(!command.includes('【最近记忆】'), '命令续接不加 recent');
    const commandFull = buildBiliCommandPrompt({
      id: 'cmd-full-0163', state: 'running', risk: 'R1',
      goal: '看 BV1xx411c7mD 并写看点', payload: { bvid: 'BV1xx411c7mD' },
    }, { sessionId: 'sid-bili', token: 'tok-fixture', characterDir: tmp, characterName: '小鲸鱼', owner: '主人' });
    ok(commandFull.length > 2000, `完整命令 >2000（实际 ${commandFull.length}）`);
    ok(commandFull.startsWith('【本次命令 · 最高优先】'), '完整命令领行在最前');
    ok(commandFull.includes('0163') && commandFull.includes('BV1xx411c7mD'), '完整命令含 id/BV');
    ok(commandFull.includes('你是小鲸鱼') && !commandFull.includes('（未提供）'), '完整命令身份正确');
    const wakeResume = buildBiliResumePrompt({
      eventType: 'wake', characterDir: tmp, characterName: '小鲸鱼', owner: '主人',
    });
    ok(wakeResume.includes('你是小鲸鱼') && !wakeResume.includes('（未提供）'), '唤醒续接身份正确');
  }

  // ── 3. diary 工具：写两本 + show --private ────────────────────────────
  {
    const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-bili-diary-'));
    const env = { ...process.env, DSH_HOME: dshHome, SURFCORE_DISABLE_MEMORY_TIMER: '1' };
    const run = (...args) => execFileSync(process.execPath, [diaryScript, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const pub = run('write', '--book', 'public', '--text', '今天看了一个视频');
    ok(pub.includes('已写入公开日记'), '写公开日记');
    const priv = run('write', '--book', 'private', '--text', '其实我有点在意');
    ok(priv.includes('已写入私人日记'), '写私人日记');
    const privateShow = run('show', '--private');
    ok(privateShow.includes('其实我有点在意'), 'show --private 读到私人日记');
    ok(!privateShow.includes('今天看了一个视频'), '私人视图不混公开日记');
    const publicShow = run('show', '--days', '1');
    ok(!publicShow.includes('其实我有点在意'), '公开摘要不泄露私人日记');
    let bad = null;
    try { run('write', '--book', 'nope', '--text', 'x'); } catch (error) { bad = error; }
    ok(bad && bad.status === 2, '非法 --book 拒绝');
    fs.rmSync(dshHome, { recursive: true, force: true });
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-bili-wake-prompt 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-bili-wake-prompt 通过');
