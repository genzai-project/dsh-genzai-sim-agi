#!/usr/bin/env node
/**
 * P52-R2：主循环续接提示词——继承会话只发短续接（≤1700），不重发完整框架。
 * 运行：node scripts/test-main-resume-prompt.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildMainBootstrapPrompt, buildMainResumePrompt } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/main-runtime.js';
import { appendShortMemory } from '../src/memory-write-service.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-main-resume-'));
const token = `T${'x'.repeat(35)}`;
const base = {
  characterName: '小鲸鱼', owner: '主人', characterId: 'char-test',
  characterDir: tmp, token, config: { timezone: 'Asia/Shanghai' },
};
const commands = [
  { id: 'cmd-1', state: 'running', target: 'bili' },
  { id: 'cmd-2', state: 'planned', target: 'paint' },
  { id: 'cmd-3', state: 'done', target: 'qq' },
];

try {
  const resume = buildMainResumePrompt({
    ...base, commands, revision: 120, previousRevision: 100, mailboxUnread: 3,
    detail: '上一段停在这里；先看交接和台账，有活就继续，没活就 wait',
  });
  ok(resume.length <= 2300 && resume.includes('【主循环边界】'), `P74-R20 续接含硬边界且 ≤2300（实际 ${resume.length}）`);
  ok(resume.includes('主循环面'), '有身份行（主循环面）');
  ok(resume.includes('【现在】') && resume.includes('【会话令牌】'), '有时间与令牌');
  ok(resume.includes('【状态】'), '有状态行');
  ok(resume.includes('活跃命令 2'), `状态含活跃命令数（${resume.match(/【状态】[^\n]*/)?.[0]}）`);
  ok(resume.includes('记忆 +20'), '状态含记忆差');
  ok(resume.includes('信箱 3 封未读'), '状态含信箱未读');
  ok(resume.includes('【续接】') && resume.includes('home_subsystem(wait)'), '有续接出口');
ok(resume.includes('【启动必读 · 做完再 wait】') && resume.includes('第一次 home_subsystem(wait) 会被拒绝'), '有启动必读块（首次 wait 先拒绝）');
  ok(resume.includes('【我是谁】') && !resume.includes('【同一个我】'), '保留 self-who、不重发 self-unity');
  ok(!resume.includes('【我的循环】') && !resume.includes('【任务台账】'), '不重发循环/台账段');

  const bootstrap = buildMainBootstrapPrompt(base);
  ok(bootstrap.length > resume.length, `首启比续接长（${bootstrap.length} > ${resume.length}）`);
  ok(bootstrap.includes('【我是谁】') && bootstrap.includes('【同一个我】'), '首启仍含完整框架');

  const longHandoff = buildMainResumePrompt({
    ...base, commands,
    handoff: { summary: `交接开头${'长'.repeat(3000)}交接结尾`, at: new Date().toISOString(), by: 'main' },
  });
  ok(longHandoff.length <= 2300, `长交接仍 ≤2300（实际 ${longHandoff.length}；含每轮安全边界）`);
  ok(longHandoff.includes('交接开头'), '交接开头保留');
  ok(!longHandoff.includes('交接结尾'), '交接被截断（600 字上限）');

  const many = buildMainResumePrompt({
    ...base,
    commands: Array.from({ length: 100 }, (_, i) => ({ id: `cmd-${i}`, state: 'running' })),
    revision: 999, previousRevision: 0, mailboxUnread: 99,
  });
  ok(many.length <= 2300, `100 条命令仍 ≤2300（实际 ${many.length}）`);
  ok(many.includes('活跃命令 100'), '活跃命令数不被截掉');

  const empty = buildMainResumePrompt({ ...base });
  ok(empty.length <= 2300 && empty.includes('活跃命令 0'), `空命令也有状态行（${empty.length}）`);

  // P52-R4：续接 + 最近记忆合计 ≤2500；块在【续接】之前；不重发框架。
  const tSeed = Date.now() - 5 * 60_000;
  appendShortMemory(tmp, {
    key: 'console', kind: 'console', text: 'R4 控制台最近一句',
    at: new Date(tSeed).toISOString(),
  }, { now: tSeed });
  appendShortMemory(tmp, {
    key: 'bili', kind: 'bili', text: 'R4 B站最近看了什么',
    at: new Date(tSeed + 60_000).toISOString(),
  }, { now: tSeed + 60_000 });
  const withRecent = buildMainResumePrompt({ ...base, commands, revision: 120, previousRevision: 100 });
  ok(withRecent.length <= 2500, `续接 + recent ≤2500（实际 ${withRecent.length}）`);
  ok(withRecent.length > resume.length, 'recent 块确实加进去了');
  ok(withRecent.includes('【最近记忆】'), '续接带最近记忆块');
  ok(withRecent.includes('R4 控制台最近一句') && !withRecent.includes('R4 B站最近看了什么'), 'P74-R3：主循环 recent 默认只内围（console），不自动灌 B站平台记录');
  ok(withRecent.indexOf('【最近记忆】') > withRecent.indexOf('【精简开场】'), 'recent 在精简开场纪律之后（段合成后的尾部）');
  ok(withRecent.includes('【我是谁】') && !withRecent.includes('【同一个我】'), '加 recent 后仍不重发 self-unity/框架');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-main-resume-prompt 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-main-resume-prompt 通过');
