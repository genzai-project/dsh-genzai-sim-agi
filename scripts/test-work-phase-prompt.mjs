// P14-R3：工作阶段提示带“上一段”摘要（不再像换个人重来）。
import assert from 'node:assert/strict';
import { buildWorkPhasePrompt, workPhaseBrief } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/work-runtime.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✓ ${label}`);
  else { failures += 1; console.error(`✗ ${label} ${extra}`); }
}

const base = {
  id: 'cmd-1', target: 'work', kind: 'task', goal: '把 A 写进 _work', state: 'reviewed',
  level: 3, risk: 'R1', plan: '第一步 clone；第二步 清点', review: { ok: true, reasons: ['范围闭合', '等级合适'] },
};

ok(workPhaseBrief(base, 'review') === '', '审阅阶段没有上一段');
ok(workPhaseBrief(base, 'plan').includes('范围闭合'), '计划阶段带审阅结论');
ok(workPhaseBrief(base, 'code').includes('第一步 clone'), '验证码阶段带计划摘要');
ok(workPhaseBrief({ ...base, plan: '' }, 'execute').includes('计划已批准'), '执行阶段没计划也给一句');

const prompt = buildWorkPhasePrompt({
  command: base,
  phase: 'plan',
  characterName: '小鲸鱼',
  owner: '主人',
  token: 't',
  workDir: 'D:\\x\\_work\\tasks\\T1',
  workspaceRoot: 'D:\\x\\_work',
  allowedRoots: ['_work'],
});
ok(prompt.includes('【上一段｜计划】'), '计划阶段提示带“上一段”块');
ok(prompt.includes('范围闭合'), '“上一段”块里有审阅理由');
ok(prompt.includes('把 A 写进 _work'), '任务目标仍在');
ok(!prompt.includes('【上一段｜审阅】'), '不会把审阅自己的块塞进去');

const reviewPrompt = buildWorkPhasePrompt({ command: base, phase: 'review', characterName: '小鲸鱼', owner: '主人', token: 't' });
ok(!reviewPrompt.includes('【上一段'), '首次审阅不带上一段');

assert.ok(true);
if (failures) {
  console.error(`\n✗ test-work-phase-prompt 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✓ test-work-phase-prompt 通过');
