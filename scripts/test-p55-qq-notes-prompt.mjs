#!/usr/bin/env node
/**
 * P55-R6：QQ 提示词段 `qq-notes`（本会话技巧）。
 *
 * 钉住：
 *  · 段存在：类型 3 模板、scope qq、variants ['wake']、无 events、出厂正文约 167 字；
 *  · 位置：qq-status 之后、qq-time 之前；SPINE_LAYOUTS.qq 与 LEGACY 旧布局都加；归第九节；
 *  · 只给 QQ：主循环/B站/工作/画画 的布局与计划里都没有它；
 *  · provider（buildWakePromptV2）：群聊有内容给 key/N 条/词=意思；私聊用「对象口癖」；
 *    空状态也给一行；别的 key 的词不会串进来；提醒阶段不注入；读坏/没角色不阻塞唤醒；
 *  · 预算：一行 ≤320 字，超 3 条给 +N；正文可预览（{{notesLine}} 有样例）。
 * 运行：node scripts/test-p55-qq-notes-prompt.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PROMPT_SEGMENTS, SPINE_LAYOUTS, SPINE_SECTION_IDS, DEFAULT_LAYOUTS,
  findSegmentDef, spineSectionOf, listPromptSegments,
  readPromptModules, promptModulesPath, saveSegment,
} from '../src/prompt-modules.js';
import { TYPE_SPECS } from '../src/prompt-types.js';
import { composePrompt } from '../src/prompt-compose.js';
import { planFor } from '../src/prompt-plan.js';
import { appendNote, writeNote } from '../src/qq-notes.js';
import { createWakeService } from '../src/bridge/wake.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p55-qq-notes-prompt-'));

function makeWake({ characterDir = tmp } = {}) {
  const st = {
    unread: [{ seq: 1, text: '你好', at: 1 }],
    recentMessages: [{ seq: 1, text: '你好', sender: '主人', isSelf: false, time: 1 }],
    lastReadThroughSeq: 0,
    lastUnreadSeq: 1,
    agentToken: 'TOKEN_ABC',
    wakeConfig: {},
  };
  const deps = {
    getCfg: () => ({
      socialV2: { context: { wakeMessageLimit: 2, wakeRecentLimit: 0 }, wake: { preSleepWaitMs: 1000 } },
      characterHome: { pointerMode: true },
      subsystems: { qq: { maxWakeChars: 12000 } },
    }),
    getCurrentMode: () => 'reserved2',
    getSelfNickname: () => '小鲸鱼',
    getSelfDisplayName: () => '小鲸鱼',
    getSelfUserId: () => '10001',
    getStickerEntries: () => [],
    getState: () => ({ sessions: {} }),
    setLastWakePromptMeta: (v) => { st.lastMeta = v; },
    v2ToolEnabled: () => true,
    compactModelMessage: (m) => ({ seq: m.seq, text: m.text }),
    getSocialV2State: () => st,
    groupProfile: () => ({ name: '测试群', memberCount: 42 }),
    readRoleState: () => ({ role: '小鲸鱼', mode: 'active' }),
    roleHintForMode: () => '',
    currentRoleHintV2: () => '【角色指针】测试指针',
    personaSceneFromKey: () => 'qq-group',
    composePersonaLayers: () => '',
    readCurrentCharacter: () => (characterDir ? { id: 'c1', dir: characterDir, name: '小鲸鱼' } : null),
    adminPromptLine: () => '',
    memoryCardPromptBlock: () => '',
    buildStickerContext: () => '',
    buildStickerStrategyHint: () => '',
    stickerMatchFor: () => '',
    characterHomeInnerBlock: () => '',
    characterHomeMemoryBlock: () => '',
    characterHomeSkillsBlock: () => '',
    formatMemoryV2: () => '',
    formatParticipationV2: () => '',
    formatInitialPromptV2: () => '',
    closurePromptLineV2: () => '',
    fishGuardPromptLineFor: () => '',
    voiceStatusLine: () => '',
    buildSelfIdentityBlock: () => '',
    buildProvenanceBlock: () => '',
    selfIdentityPath: () => '',
    biliMemory: {},
    tokenGuardCfg: () => ({ enabled: true, maxOutboundPerTurn: 8 }),
    tokenGuardWakeBlock: () => null,
    isConversationBusyV2: () => false,
    looksLikeUnfinished: () => false,
    suggestQuietMsV2: () => 0,
    saveSocialV2State: () => {},
    deliverPrompt: async () => ({ ok: true }),
    getSlangEntries: () => [],
    buildSlangContext: () => '',
    alignmentBriefBlock: () => '',
    log: () => {},
    logThrottled: () => {},
  };
  return { wake: createWakeService(deps), st };
}

try {
  // ── 1) 段定义 ────────────────────────────────────────────────────────────
  const def = findSegmentDef('qq-notes', 'qq');
  ok(Boolean(def), 'qq-notes 段存在');
  ok(def?.scope === 'qq', 'scope = qq');
  ok(def?.type === 3 && def?.typeLabel === '模板', '类型 3 模板');
  ok(Array.isArray(def?.variants) && def.variants.join(',') === 'wake', "variants = ['wake']");
  ok(def?.events == null, '无 events（不随唤醒原因变化）');
  ok(def?.kind === 'dynamic', 'kind = dynamic（provider 注入）');
  const body = String(def?.factoryBody || '');
  ok(body.length >= 150 && body.length <= 200, `出厂正文约 167 字（实际 ${body.length}）`);
  ok(body.startsWith('【本会话技巧】{{notesLine}}'), '正文以【本会话技巧】+ {{notesLine}} 开头');
  for (const text of ['home_qq_note(action="append"', '待确认', '只读写自己这个 key']) {
    ok(body.includes(text), `正文含「${text}」`);
  }
  ok(TYPE_SPECS['qq-notes']?.type === 3 && TYPE_SPECS['qq-notes']?.primaryVar === 'notesLine', '类型表登记 template(notesLine)');

  // ── 2) 位置与九节 ────────────────────────────────────────────────────────
  const layout = SPINE_LAYOUTS.qq;
  const iStatus = layout.indexOf('qq-status');
  const iNotes = layout.indexOf('qq-notes');
  const iTime = layout.indexOf('qq-time');
  ok(iNotes > iStatus && iNotes > 0, 'QQ 脊梁：qq-notes 在 qq-status 之后');
  ok(iNotes < iTime, 'QQ 脊梁：qq-notes 在 qq-time 之前');
  ok(DEFAULT_LAYOUTS.qq === SPINE_LAYOUTS.qq, 'DEFAULT_LAYOUTS.qq 就是脊梁布局');
  ok(layout.length === 28, `QQ 默认布局 28 段（实际 ${layout.length}）`);
  ok(spineSectionOf('qq-notes') === 8, '归第九节「这一轮」');
  ok(SPINE_SECTION_IDS[8].includes('qq-notes'), 'SPINE_SECTION_IDS[8] 含 qq-notes');


  // ── 3) 只给 QQ ───────────────────────────────────────────────────────────
  for (const platform of ['main', 'bili', 'work', 'paint']) {
    ok(!DEFAULT_LAYOUTS[platform].includes('qq-notes'), `${platform} 布局不含 qq-notes`);
    ok(findSegmentDef('qq-notes', platform) === null, `${platform} 取不到 qq-notes 段`);
  }
  const segSource = PROMPT_SEGMENTS.filter((item) => item.id === 'qq-notes');
  ok(segSource.length === 1 && segSource[0].scope === 'qq', '注册表里只有这一条、scope=qq');
  ok(!planFor({ characterDir: tmp, platform: 'main', stage: 'tick' }).ids.includes('qq-notes'), '主循环计划不含 qq-notes');
  ok(!planFor({ characterDir: tmp, platform: 'bili', stage: 'wake' }).ids.includes('qq-notes'), 'B站 计划不含 qq-notes');
  ok(planFor({ characterDir: tmp, platform: 'qq', stage: 'wake' }).ids.includes('qq-notes'), 'QQ 唤醒计划含 qq-notes');
  const preview = composePrompt({ characterDir: tmp, scope: 'qq', variant: 'wake', preview: true, includeText: true });
  const previewPart = preview.parts.find((part) => part.id === 'qq-notes');
  ok(Boolean(previewPart), '预览能合成 qq-notes');
  ok(String(previewPart?.text || '').includes('yyds=永远的神'), '预览用样例 notesLine（词=意思）');
  ok(!preview.text.includes('{{notesLine}}'), '预览不残留 {{notesLine}} 占位');

  // ── 4) provider：群聊有内容 ──────────────────────────────────────────────
  appendNote(tmp, 'group:123', { term: 'yyds', meaning: '永远的神', confirmed: true, now: new Date('2026-12-06T10:00:00+08:00') });
  appendNote(tmp, 'group:123', { term: '草', meaning: '感叹', section: 'habit', now: new Date('2026-12-06T10:01:00+08:00') });
  {
    const { wake, st } = makeWake();
    const prompt = wake.buildWakePromptV2('group:123', 'question');
    ok(prompt.includes('【本会话技巧】'), '群聊唤醒注入【本会话技巧】');
    ok(prompt.includes('group:123 有 2 条'), '群聊有内容给「key 有 N 条」');
    ok(prompt.includes('yyds=永远的神'), '已确认词给「词=意思」');
    ok(prompt.includes('草=待确认'), '待确认词给「词=待确认」');
    ok(Number(st.lastMeta?.notes) > 0, 'telemetry 记录 notes 段字数');
  }

  // ── 5) provider：空状态 / 私聊措辞 / 别的 key 隔离 ───────────────────────
  {
    const { wake } = makeWake();
    const emptyGroup = wake.buildWakePromptV2('group:456', 'question');
    ok(emptyGroup.includes('【本会话技巧】') && emptyGroup.includes('这个会话还没有技巧记录。'), '群聊空状态也给一行');
    ok(!emptyGroup.includes('group:123 有'), '空状态不串别的群的词');
  }
  appendNote(tmp, 'private:90001', { term: '宝宝', meaning: '称呼', section: 'habit', now: new Date('2026-12-06T10:02:00+08:00') });
  {
    const { wake } = makeWake();
    const priv = wake.buildWakePromptV2('private:90001', 'private');
    ok(priv.includes('对象口癖：private:90001 有 1 条'), '私聊用「对象口癖」措辞');
    const emptyPriv = wake.buildWakePromptV2('private:90002', 'private');
    ok(emptyPriv.includes('这个对象还没有口癖记录。'), '私聊空状态用「对象」措辞');
    ok(!emptyPriv.includes('这个会话还没有技巧记录。'), '私聊不混用群聊措辞');
  }
  {
    const { wake } = makeWake();
    const other = wake.buildWakePromptV2('group:456', 'question');
    ok(!other.includes('yyds') && !other.includes('宝宝'), '别的 key 的词不会串进本会话');
  }

  // ── 6) 提醒阶段 / 没角色 / 超 3 条 / 预算 ────────────────────────────────
  {
    const { wake } = makeWake();
    const reminder = wake.buildWakeReminderPromptV2('group:123');
    ok(!reminder.includes('【本会话技巧】'), '提醒阶段不注入 qq-notes');
  }
  {
    const noChar = makeWake({ characterDir: '' });
    const prompt = noChar.wake.buildWakePromptV2('group:123', 'question');
    ok(!prompt.includes('【本会话技巧】'), '没有当前角色时不注入（provider=null）');
  }
  {
    // 5 条：只展示前 3 条，超出给 +N。
    const dir5 = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p55-qq-notes-many-'));
    try {
      for (const [index, term] of ['a', 'b', 'c', 'd', 'e'].entries()) {
        appendNote(dir5, 'group:9', { term, meaning: `意${index}`, confirmed: true, now: new Date('2026-12-06T10:00:00+08:00') });
      }
      const many = makeWake({ characterDir: dir5 }).wake.buildWakePromptV2('group:9', 'question');
      ok(many.includes('有 5 条') && many.includes('（+2）'), '超过 3 条给 +N');
      ok(!many.includes('d=意3') && !many.includes('e=意4'), '只展示前 3 条');
      const line = many.split('\n').find((row) => row.startsWith('【本会话技巧】')) || '';
      ok(line.length <= 340, `provider 行有长度上限（实际 ${line.length}）`);
    } finally {
      fs.rmSync(dir5, { recursive: true, force: true });
    }
  }
  {
    // 词义写在正文里：3 条超长意思也要被截到 320 左右。
    const dirLong = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p55-qq-notes-long-'));
    try {
      writeNote(dirLong, 'group:8', [
        '# group:8', 'updatedAt: 2026-12-06T10:00:00+08:00', '', '## 词义',
        `- 长1｜${'字'.repeat(200)}｜已确认｜2026-12-06`,
        `- 长2｜${'字'.repeat(200)}｜已确认｜2026-12-06`,
        `- 长3｜${'字'.repeat(200)}｜已确认｜2026-12-06`,
      ].join('\n'));
      const long = makeWake({ characterDir: dirLong }).wake.buildWakePromptV2('group:8', 'question');
      const line = long.split('\n').find((row) => row.startsWith('【本会话技巧】')) || '';
      ok(line.length <= 330, `notesLine 截到 320 字（实际 ${line.length}）`);
      ok(/…$/.test(line), '截断有省略号，不硬切半句');
    } finally {
      fs.rmSync(dirLong, { recursive: true, force: true });
    }
  }
  {
    // 坏文件不阻塞唤醒：仍然有正文，只是这一行回空状态。
    const dirBad = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p55-qq-notes-bad-'));
    try {
      fs.mkdirSync(path.join(dirBad, 'qq-notes'), { recursive: true });
      fs.writeFileSync(path.join(dirBad, 'qq-notes', 'group-7.md'), '# group:7\n## 黑话\n- x', 'utf8');
      const bad = makeWake({ characterDir: dirBad }).wake.buildWakePromptV2('group:7', 'question');
      ok(bad.includes('【本会话技巧】') && bad.includes('这个会话还没有技巧记录。'), '坏文件回空状态，不抛错');
    } finally {
      fs.rmSync(dirBad, { recursive: true, force: true });
    }
  }

  // ── 7) 段在列表里可用（提示词页能看/能关）──────────────────────────────
  {
    const listed = listPromptSegments(tmp, 'qq');
    const item = listed.segments.find((seg) => seg.id === 'qq-notes');
    ok(Boolean(item) && item.enabled === true, '列表里 qq-notes 默认启用（临时角色默认布局）');
    ok(item?.type === 3 && item?.typeLabel === '模板' && item?.canRead === true, '列表能看正文（类型 3 可读）');
    ok(String(item?.body || '').includes('{{notesLine}}'), '列表正文含模板变量');
    ok(item?.description.includes('home_qq_note(read)'), '列表说明正文按需 home_qq_note(read)');
  }
  // ── 8) 当前角色 registry 30 的旧布局（没有 qq-notes）：能看见、能手动打开 ──
  {
    const dirOld = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p55-qq-notes-old-'));
    try {
      // 造一个 registry 30 的旧布局：默认布局去掉 qq-notes。
      const store = readPromptModules(dirOld);
      const next = { ...store, layout: { ...store.layout, qq: store.layout.qq.filter((id) => id !== 'qq-notes') } };
      fs.writeFileSync(promptModulesPath(dirOld), `${JSON.stringify(next, null, 2)}\n`, 'utf8');
      const before = listPromptSegments(dirOld, 'qq').segments.find((seg) => seg.id === 'qq-notes');
      ok(Boolean(before) && before.enabled === false, '旧 store：qq-notes 出现在列表但默认未启用');
      ok(before?.type === 3 && String(before?.body || '').includes('{{notesLine}}'), '旧 store：正文仍可预览');
      const saved = saveSegment(dirOld, { platform: 'qq', id: 'qq-notes', enabled: true });
      ok(saved.ok === true, '旧 store：提示词页能手动启用 qq-notes');
      const after = listPromptSegments(dirOld, 'qq');
      ok(after.segments.find((seg) => seg.id === 'qq-notes')?.enabled === true, '旧 store：启用后列表标记 enabled');
      ok(after.layout.includes('qq-notes'), '旧 store：启用后进 QQ 布局');
    } finally {
      fs.rmSync(dirOld, { recursive: true, force: true });
    }
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-p55-qq-notes-prompt 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p55-qq-notes-prompt 通过');
