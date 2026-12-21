// P6-R2：启用键真相 + QQ 类型 5 指针（本文件只碰临时角色目录，不读写用户数据）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_LAYOUTS, PROMPT_SEGMENTS, listPromptSegments, saveSegment } from '../src/prompt-modules.js';
import { composePrompt } from '../src/prompt-compose.js';
import { planFor } from '../src/prompt-plan.js';
import { buildMainBootstrapPrompt } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/main-runtime.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p6-switches-'));

try {
  // ── 1. 关掉的段即使被 ids 点名也不再注入（旧旁路已删） ───────────────
  {
    for (const platform of ['main', 'qq', 'bili', 'work']) {
      const ids = [...DEFAULT_LAYOUTS[platform]];
      let checked = 0;
      for (const id of ids) {
        const seg = listPromptSegments(tmp, platform).segments.find((item) => item.id === id);
        if (!seg) continue;
        const saved = saveSegment(tmp, { platform, id, enabled: false });
        if (saved.ok !== true) { ok(false, `${platform} 关闭 ${id}`); continue; }
        const composed = composePrompt({
          characterDir: tmp,
          scope: platform,
          ids: [id],
          providers: { [id]: seg.type === 5 ? {} : 'X' },
          preview: false,
        });
        ok(composed.ok === true && !composed.parts.some((part) => part.id === id),
          `${platform} 关闭 ${id} 后即使 ids 点名也不注入`);
        checked += 1;
        saveSegment(tmp, { platform, id, enabled: true });
      }
      ok(checked > 10, `${platform} 关闭矩阵覆盖 ${checked} 段`);
    }
  }

  // ── 2. 默认布局：compose 的 part 一定来自 plan.ids ─────────────────────
  {
    for (const [platform, stages] of Object.entries({
      main: ['bootstrap', 'tick'], qq: ['wake', 'reminder'], bili: ['wake', 'command'], work: ['execute', 'review', 'plan', 'code', 'danger', 'waiting_approval'],
    })) {
      for (const stage of stages) {
        const plan = planFor({ characterDir: tmp, platform, stage });
        const composed = composePrompt({
          characterDir: tmp,
          scope: platform,
          variant: stage,
          ids: plan.ids,
          preview: true,
        });
        const allowed = new Set(plan.ids);
        const extra = composed.parts.filter((part) => !allowed.has(part.id)).map((part) => part.id);
        ok(composed.ok !== false && extra.length === 0, `${platform}/${stage} 没有 plan 外的段`, extra.join(','));
      }
    }
  }

  // ── 3. QQ 不再用固定指针模式 ──────────────────────────────────────────
  {
    const wake = planFor({ characterDir: tmp, platform: 'qq', stage: 'wake', event: 'qq:reason:bootstrap' });
    ok(wake.ok === true && !wake.ids.includes('qq-rules-pointer'), 'QQ 计划不再有规则指针');
    ok(!wake.ids.includes('anti-ai') && !wake.ids.includes('qq-decision-tree'), 'QQ 退役细项不再单独注入');
    const composed = composePrompt({
      characterDir: tmp,
      scope: 'qq',
      variant: 'wake',
      ids: wake.ids,
      preview: true,
      includeText: true,
      ctx: { preSleepMs: 300000 },
    });
    ok(!composed.text.includes('【规则指针】'), '合成后不再出现【规则指针】');
    ok(composed.text.includes('【我的循环】') && composed.text.includes('【恢复与交接】'), '循环/恢复在 QQ 唤醒');
  }

  // ── 4. QQ 类型 5：只保留 alignment/B站 回读；状态/身份是新段 ───────────
  {
    const composed = composePrompt({
      characterDir: tmp,
      scope: 'qq',
      variant: 'wake',
      preview: true,
      includeText: true,
      providers: {
        'qq-head': '你是「小鲸鱼」在 QQ 里的参与者；主人：主人。',
        'qq-status': '未读 3 条；最近来自 群友：在吗。',
        'qq-alignment': {},
      },
      ctx: { preSleepMs: 300000 },
    });
    const byId = new Map(composed.parts.map((part) => [part.id, part.text]));
    ok(byId.get('qq-head')?.includes('主人：主人'), 'qq-head 用 provider 的身份块');
    ok(byId.get('qq-status')?.includes('未读 3 条'), 'qq-status 用 provider 的状态块');
    ok(!byId.has('qq-materials') && !byId.has('qq-scene'), '资料/场景已退役不注入');
    ok(byId.get('qq-alignment')?.includes('home_prompt(action="read", id="qq-alignment")'), '对齐仍用回读指针');
    ok(!byId.has('qq-snapshot') && !byId.has('qq-memory-card'), '退役快照/记忆摘要不再注入');
    ok(!composed.text.includes('{{text}}'), 'QQ 唤醒不再出现 {{text}}');
  }
  // P55-R6：qq-notes 用 provider 的 notesLine；只进唤醒、不进提醒。
  {
    const composed = composePrompt({
      characterDir: tmp,
      scope: 'qq',
      variant: 'wake',
      preview: true,
      includeText: true,
      providers: { 'qq-notes': { notesLine: 'group:1 有 1 条：a=1' } },
    });
    const notePart = composed.parts.find((part) => part.id === 'qq-notes')?.text ?? '';
    ok(notePart.includes('【本会话技巧】group:1 有 1 条：a=1'), 'qq-notes 用 provider 的 notesLine');
    ok(notePart.includes('home_qq_note(action="append"'), 'qq-notes 带写入规则');
    const reminder = composePrompt({ characterDir: tmp, scope: 'qq', variant: 'reminder', preview: true });
    ok(!reminder.parts.some((part) => part.id === 'qq-notes'), 'qq-notes 只进唤醒、不进提醒');
  }
  // ── 4.5 P55-R9：续接过滤后仍没有 plan 外的段 ───────────────────────────
  {
    for (const [platform, stage] of [['main', 'tick'], ['qq', 'wake'], ['bili', 'wake'], ['paint', 'command']]) {
      const plan = planFor({ characterDir: tmp, platform, stage, turn: 'continue' });
      const composed = composePrompt({
        characterDir: tmp, scope: platform, variant: stage, turn: 'continue',
        ids: plan.ids, preview: true,
      });
      const allowed = new Set(plan.ids);
      const extra = composed.parts.filter((part) => !allowed.has(part.id)).map((part) => part.id);
      ok(plan.ok !== false && composed.ok !== false && extra.length === 0, `${platform} 续接没有 plan 外的段`, extra.join(','));
      ok(plan.ids.includes('spine-continue') || platform === 'work', `${platform} 续接带 spine-continue`);
    }
  }

  // ── 5. 主循环/工作：长值改指针 ─────────────────────────────────────────
  {
    const main = composePrompt({
      characterDir: tmp,
      scope: 'main',
      variant: 'tick',
      preview: true,
      includeText: true,
      ids: ['spine-heartbeat'],
      providers: {
        'spine-heartbeat': { heartbeatText: '【心跳】活跃 1；记忆：有更新（+1）；内心：想看看；这次：定时醒来' },
        'main-time': '【现在】2026-11-19 20:00:00 +08:00',
        'main-token': '【会话令牌】T',
      },
    });
    const status = main.parts.find((part) => part.id === 'spine-heartbeat')?.text ?? '';
    ok(status.includes('【心跳】') && !status.includes('home_prompt(action="read"'),
      '主循环心跳块内联，不再回读');
    ok(status.includes('记忆：有更新（+1）') && status.includes('内心：想看看') && status.includes('这次：定时醒来'),
      '主循环心跳保留记忆/内心/由头一句话');

    const work = composePrompt({
      characterDir: tmp,
      scope: 'work',
      variant: 'plan',
      preview: true,
      includeText: true,
      providers: { 'work-plan': { planBrief: '先备份再改', commandId: 'cmd-1' } },
    });
    const plan = work.parts.find((part) => part.id === 'work-plan')?.text ?? '';
    ok(plan.includes('【计划】先备份再改'), '工作计划保留摘要');
    ok(plan.includes('home_command(action="status", id="cmd-1"'), '工作计划全文用 home_command(status) 读');
  }
  // ── 6. 全部关掉：不能走“合成失败”兜底把正文塞回来 ─────────────────
  {
    for (const id of [...DEFAULT_LAYOUTS.main]) saveSegment(tmp, { platform: 'main', id, enabled: false });
    const prompt = buildMainBootstrapPrompt({
      characterName: '小鲸鱼', owner: '主人', characterDir: tmp, token: 'T', config: {},
    });
    ok(!prompt.includes('【主循环】') && !prompt.includes('【会话令牌】'),
      '主循环全部关闭后不注入兜底正文', prompt.slice(0, 80));
  }
  // ── 7. 事件矩阵：每个事件都只收自己的段 ─────────────────────────────
  {
    const qqScenarios = ['qq:first', 'qq:called', 'qq:timer', 'qq:catchup', 'qq:reminder'];
    for (const scenario of qqScenarios) {
      const plan = planFor({ characterDir: tmp, platform: 'qq', scenario, pointerMode: true });
      const composed = composePrompt({
        characterDir: tmp, scope: 'qq', variant: plan.stage, event: plan.event, ids: plan.ids, preview: true,
      });
      const allowed = new Set(plan.ids);
      const extra = composed.parts.filter((part) => !allowed.has(part.id)).map((part) => part.id);
      ok(plan.ok === true && composed.ok !== false && extra.length === 0, `QQ 场景 ${scenario} 没有 plan 外的段`, extra.join(','));
    }
    const biliEvents = ['bili:skip-slot', 'bili:skip-night', 'bili:dm', 'bili:listen', 'bili:live',
      'bili:dynamic-slot', 'bili:dynamic-catchup', 'bili:attack', 'bili:ta'];
    for (const event of biliEvents) {
      const plan = planFor({ characterDir: tmp, platform: 'bili', stage: 'event', event });
      const composed = composePrompt({
        characterDir: tmp, scope: 'bili', variant: 'event', event, ids: plan.ids, preview: true,
      });
      const allowed = new Set(plan.ids);
      const extra = composed.parts.filter((part) => !allowed.has(part.id)).map((part) => part.id);
      ok(composed.ok !== false && extra.length === 0, `B站 事件 ${event} 没有 plan 外的段`, extra.join(','));
    }
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-prompt-switches 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-prompt-switches 通过');
