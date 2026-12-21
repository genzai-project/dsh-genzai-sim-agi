#!/usr/bin/env node
/**
 * P52-F1：B站 命令完整送达。
 * 覆盖：完整提示 >2000（不再被 slice(0,2000) 砍掉 0163/BV）、已 primed 的 0163 走 ≤2000 短续接、
 *       两路都有领行/身份/回写、身份不再是（未提供）、停滞 running 命令自动重派一次（防重入）、
 *       B站 ensureSession 不误建空壳。
 * 运行：node scripts/test-bili-command-wake.mjs
 * 说明：全用夹具/mock，不发 QQ、不起 B站 子进程、不写 data/。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildBiliCommandWakeText, biliCommandLead, biliIdentityVars,
  pickStaleBiliRunningCommands, recentDoneAskIds, startScheduler,
  COMMAND_PROMPT_MAX, BILI_STALE_COMMAND_MS,
} from '../plugins/dsh-genzai-sim-agi/lib/scheduler.js';
import { REGISTRY_VERSION } from '../src/prompt-modules.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const command0163 = {
  id: 'cmd-20261205-0163',
  taskCode: 'BILI-0163',
  target: 'bili',
  kind: 'task',
  state: 'running',
  risk: 'R1',
  goal: '看 BV1ab411T7i8 这条视频，记下 BV/UP/时长/分类/看点；看完写一句，别公开评论。',
  plan: '先 debrief，再写短时，最后回写',
  constraints: '不公开评论',
  payload: { bvid: 'BV1ab411T7i8' },
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-bili-command-wake-'));
try {
  // ── 1. 完整命令：>2000、领行最前、含 0163/BV/身份、旧 ask 提醒 ─────────────
  {
    const full = buildBiliCommandWakeText(command0163, {
      sessionId: 'bili-whale-fixture',
      token: 'bili-token-fixture',
      characterDir: '__no_such_dir__',
      primed: false,
      toolLineText: '［工具］B站 操作只走 bili_cli',
      doneAskIds: ['cmd-20261205-0162'],
      characterName: '小鲸鱼',
      owner: '主人',
    });
    ok(full.length > 2000, `完整命令提示 >2000（实际 ${full.length}）`);
    ok(full.length <= COMMAND_PROMPT_MAX, `完整命令提示 ≤${COMMAND_PROMPT_MAX}（实际 ${full.length}）`);
    ok(full.startsWith('【本次命令 · 最高优先】'), '领行在整条提示最前');
    ok(full.startsWith(`【本次命令 · 最高优先】id=${command0163.id}`), '领行第一个字段就是 id');
    ok(full.includes('0163') && full.includes('BV1ab411T7i8'), '完整提示含 0163 / BV');
    ok(full.includes('目标：看 BV1ab411T7i8 这条视频'), '领行带目标前 200 字');
    ok(full.includes('cmd-20261205-0162') && full.includes('不要再查'), '领行提醒旧 ask 已 done 不要再查');
    ok(full.includes('你是小鲸鱼') && full.includes('我的主人是主人'), '完整提示有角色名/主人');
    ok(!full.includes('（未提供）'), '完整提示没有（未提供）');
    ok(full.includes('【本次命令 · 最高优先】') && !full.includes('【主循环命令 · 最高优先】\n【现在】'), '命令正文/领行优先于其他框架');
    const tail = buildBiliCommandWakeText(command0163, {
      sessionId: 'bili-whale-fixture', token: 'bili-token-fixture',
      characterDir: '__no_such_dir__', primed: false, toolLineText: '［工具］唯一尾部标记',
    });
    ok(tail.trimEnd().endsWith('［工具］唯一尾部标记'), '完整提示保留末尾工具行（没有被 2000 截断）');
  }

  // ── 1b. 已 primed 的普通命令：短续接 ≤2000，但领行/0163/BV/回写/身份都在 ─────
  {
    const short = buildBiliCommandWakeText(command0163, {
      sessionId: 'bili-whale-fixture',
      token: 'bili-token-fixture',
      characterDir: '__no_such_dir__',
      primed: true,
      doneAskIds: ['cmd-20261205-0162'],
      characterName: '小鲸鱼',
      owner: '主人',
    });
    ok(short.length > 0 && short.length <= 2000, `已 primed 命令走短续接 ≤2000（实际 ${short.length}）`);
    ok(short.startsWith('【本次命令 · 最高优先】'), '短续接领行在最前');
    ok(short.startsWith(`【本次命令 · 最高优先】id=${command0163.id}`), '短续接领行第一个字段是 id');
    ok(short.includes('0163') && short.includes('BV1ab411T7i8'), '短续接含 0163 / BV');
    ok(short.includes('【回写】') && short.includes('home_command(action="update"'), '短续接保留回写');
    ok(short.includes('你是小鲸鱼') && short.includes('我的主人是主人'), '短续接有角色名/主人');
    ok(short.includes('cmd-20261205-0162') && short.includes('不要再查'), '短续接保留旧 ask done 提醒');
    ok(!short.includes('（未提供）'), '短续接没有（未提供）');
    ok(!short.includes('【B站 工具速查】'), '短续接不重发完整布局');
  }

  // ── 2. 没有任何身份注入时也不出（未提供）─────────────────────────────────
  {
    const bare = buildBiliCommandWakeText(command0163, {
      sessionId: 'bili-whale-fixture', characterDir: '__no_such_dir__', primed: false,
    });
    ok(!bare.includes('（未提供）'), '无显式身份时也不渲染（未提供）');
    const vars = biliIdentityVars({ characterDir: '__no_such_dir__', config: {} });
    ok(vars.characterName && vars.owner, '身份变量有空兜底');
    ok(!vars.characterName.includes('未提供') && !vars.owner.includes('未提供'), '身份兜底不是（未提供）');
    const lead = biliCommandLead(command0163, { doneAskIds: ['cmd-20261205-0162'] });
    ok(lead.startsWith('【本次命令 · 最高优先】id=cmd-20261205-0163'), 'biliCommandLead 纯函数可独立用');
    ok(lead.indexOf('0162') < lead.indexOf('现在只做这张'), '旧 ask 提醒在领行里');
  }

  // ── 3. 停滞命令选择：running + 没心跳 + updatedAt >5 分钟 ─────────────────
  {
    const now = Date.parse('2026-12-05T03:00:00.000Z');
    const items = [
      { id: 'stale', target: 'bili', state: 'running', lastHeartbeatAt: '', updatedAt: '2026-12-05T02:50:00.000Z' },
      { id: 'fresh', target: 'bili', state: 'running', lastHeartbeatAt: '', updatedAt: '2026-12-05T02:58:00.000Z' },
      { id: 'heartbeat', target: 'bili', state: 'running', lastHeartbeatAt: '2026-12-05T02:55:00.000Z', updatedAt: '2026-12-05T02:40:00.000Z' },
      { id: 'planned', target: 'bili', state: 'planned', lastHeartbeatAt: '', updatedAt: '2026-12-05T02:40:00.000Z' },
      { id: 'qq', target: 'qq', state: 'running', lastHeartbeatAt: '', updatedAt: '2026-12-05T02:40:00.000Z' },
      { id: 'no-date', target: 'bili', state: 'running', lastHeartbeatAt: '', updatedAt: '' },
    ];
    const picked = pickStaleBiliRunningCommands(items, { now });
    ok(picked.length === 1 && picked[0].id === 'stale', `只挑停滞 B站 命令（${picked.map((x) => x.id).join(',')}）`);
    ok(picked[0].id === 'stale' && now - Date.parse(picked[0].updatedAt) > BILI_STALE_COMMAND_MS, '停滞判定超过 5 分钟');
    ok(pickStaleBiliRunningCommands(items, { now, staleMs: 60_000 }).some((x) => x.id === 'fresh'), '阈值可调（测夹具用）');
    ok(pickStaleBiliRunningCommands([], { now }).length === 0, '空命令表返回空');
  }

  // ── 4. 旧 ask 已 done：只取 bili / ask / done，倒序、排除当前单 ───────────
  {
    const ids = recentDoneAskIds([
      { id: 'a1', target: 'bili', kind: 'ask', state: 'done', updatedAt: '2026-12-05T02:00:00Z' },
      { id: 'a2', target: 'bili', kind: 'ask', state: 'done', updatedAt: '2026-12-05T02:10:00Z' },
      { id: 'task', target: 'bili', kind: 'task', state: 'done', updatedAt: '2026-12-05T02:20:00Z' },
      { id: 'open', target: 'bili', kind: 'ask', state: 'planned', updatedAt: '2026-12-05T02:30:00Z' },
      { id: 'cur', target: 'bili', kind: 'ask', state: 'done', updatedAt: '2026-12-05T02:40:00Z' },
    ], 'cur');
    ok(ids.length === 2 && ids[0] === 'a2' && ids[1] === 'a1', `旧 ask 倒序排除当前（${ids.join(',')}）`);
  }

  // ── 5. ensureSession mock：inspect 抖动时不建空壳；下次复用原会话 ─────────
  {
    const prompts = [];
    const archived = [];
    const createCalls = [];
    const logs = [];
    const workspace = path.join(tmp, 'bili-agents');
    let inspectOk = false;
    let createCount = 0;
    const commands = [
      { ...command0163, updatedAt: new Date(Date.now() - 10 * 60_000).toISOString(), lastHeartbeatAt: '' },
      { id: 'cmd-20261205-0162', target: 'bili', kind: 'ask', state: 'done', updatedAt: new Date(Date.now() - 60 * 60_000).toISOString() },
    ];
    const ctx = {
      sessionController: {
        async inspect(sessionId) {
          if (!inspectOk) throw new Error('session/not-ready（夹具）');
          return { sessionId, cwd: workspace, events: [{ type: 'turn' }] };
        },
        async create(params) {
          createCount += 1;
          createCalls.push(params.sessionId);
          return { sessionId: 'session-shell-fixture' };
        },
        async prompt(args) {
          prompts.push(String(args?.content?.[0]?.text ?? ''));
          return { ok: true };
        },
        async rename() {},
      },
      workspaceController: {
        async archiveSession({ sessionId }) { archived.push(sessionId); },
      },
    };
    const scheduler = startScheduler(ctx, {
      dshHome: tmp,
      biliMjs: path.join(tmp, 'bili.mjs'),
      cwd: workspace,
      workspacePath: workspace,
      sessionId: 'bili-whale-fixture',
      principalToken: 'bili-token-fixture',
      log: (message) => logs.push(String(message)),
      resolveCharacterDir: () => tmp,
      currentCharacter: () => ({ id: 'char-fixture', dir: tmp }),
      sessionExists: (id) => id === 'bili-whale-fixture',
      listBiliCommands: () => commands,
    });
    try {
      const shell = await scheduler.ensureSession();
      ok(shell.ok === false && shell.code === 'BILI_SESSION_SHELL', 'inspect 抖动 + create 返回别的 id → 判空壳');
      ok(shell.sessionId === 'bili-whale-fixture' && shell.orphanSessionId === 'session-shell-fixture', '保留原 sessionId，记录空壳 id');
      ok(archived.includes('session-shell-fixture'), '误建空壳被归档（不删数据）');
      ok(createCalls[0] === 'bili-whale-fixture' && createCount === 1, 'create 用的是原 id，没有换新 id');
      ok(prompts.length === 0, '空壳路径不投提示');
      ok(logs.some((line) => line.includes('不新建') || line.includes('空壳')), '空壳路径有日志');

      inspectOk = true;
      const reused = await scheduler.ensureSession();
      ok(reused.ok === true && reused.sessionId === 'bili-whale-fixture', 'inspect 恢复后复用原会话');
      ok(reused.created === false, '复用不是 created');
      ok(createCount === 1, '恢复后不再 create');
      ok(reused.contextSeen === true, 'inspect 有上下文 → contextSeen=true');

      // 把临时角色记成“已引导”：0163 走短续接（≤2000），但命令/身份/回写不丢。
      fs.mkdirSync(path.join(tmp, 'subsystems'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'subsystems', 'state.json'), JSON.stringify({
        biliPrimedSession: 'bili-whale-fixture',
        biliPrimedPromptVersion: REGISTRY_VERSION,
      }));
      // P74-S7 R20/R23：按日账本已有今天手册 → 本轮按同日短续接验证（旧 primed 标记不再是唯一判据）。
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
      fs.writeFileSync(path.join(tmp, 'subsystems', 'prompt-injection.json'), JSON.stringify({ version: 1, days: { bili: { day: today, hash: 'h', sessionId: 'bili-whale-fixture', deliveredAt: new Date().toISOString() } } }));

      const first = await scheduler.retryStaleBiliCommands('test');
      ok(first.ok === true && first.sent.length === 1 && first.sent[0] === command0163.id, `停滞 running 命令自动重派一次（${first.sent.join(',')}）`);
      ok(prompts.length === 1, '重派只投一条提示');
      const text = prompts[0];
      ok(text.startsWith('【本次命令 · 最高优先】'), '重派提示领行在最前');
      ok(text.includes('0163') && text.includes('BV1ab411T7i8'), '重派提示含 0163/BV');
      ok(text.includes('【回写】') && text.includes('home_command(action="update"'), '重派短提示保留回写');
      ok(text.includes('【身份】') && text.includes('我的主人是'), '重派短提示保留身份');
      ok(text.includes('不要再查') && text.includes('cmd-20261205-0162'), '重派提示提醒旧 ask 已 done');
      ok(!text.includes('（未提供）'), '重派提示没有（未提供）');
      ok(text.length > 0 && text.length <= 2000, `已 primed 时 0163 走短续接 ≤2000（实际 ${text.length}）`);
      ok(!text.includes('【B站 工具速查】'), '短续接不重发完整布局');

      const second = await scheduler.retryStaleBiliCommands('test-again');
      ok(second.skipped === true && prompts.length === 1, '重派防重入：只一次');
    } finally {
      scheduler.stop();
    }
  }
  // ── 6. ensureSession mock：inspect 抖动后 create 复活同一个 id → 算 revived，不算新建 ──
  {
    const logs = [];
    const workspace = path.join(tmp, 'bili-agents-2');
    let inspectCalls = 0;
    let createCount = 0;
    const ctx = {
      sessionController: {
        async inspect(sessionId) {
          inspectCalls += 1;
          // 前 5 次（withRetry）失败；create 之后再看，上下文是空的（空壳复活）。
          if (inspectCalls <= 5) throw new Error('session/not-ready（夹具）');
          return { sessionId, cwd: workspace, events: [] };
        },
        async create(params) {
          createCount += 1;
          return { sessionId: params.sessionId };
        },
        async prompt() { return { ok: true }; },
        async rename() {},
      },
      workspaceController: {},
    };
    const scheduler = startScheduler(ctx, {
      dshHome: tmp,
      biliMjs: path.join(tmp, 'bili.mjs'),
      cwd: workspace,
      workspacePath: workspace,
      sessionId: 'bili-whale-revive',
      log: (message) => logs.push(String(message)),
      resolveCharacterDir: () => path.join(tmp, 'char-fixture-2'),
      currentCharacter: () => ({ id: 'char-fixture-2', dir: path.join(tmp, 'char-fixture-2') }),
      sessionExists: (id) => id === 'bili-whale-revive',
      listBiliCommands: () => [],
    });
    try {
      const revived = await scheduler.ensureSession();
      ok(revived.ok === true && revived.sessionId === 'bili-whale-revive', 'create 复活原 id 后仍用原会话');
      ok(revived.created === false && revived.revived === true && revived.inherited === true, '复活记 revived/inherited，不当新会话');
      ok(revived.contextSeen === false, '复活后上下文为空 → contextSeen=false');
      ok(createCount === 1, '复活只 create 一次');
      ok(logs.some((line) => line.includes('按首启补发')), '上下文为空才按首启补发');
      ok(!logs.some((line) => line.includes('空壳会话')), '复活路径不误报空壳');
    } finally {
      scheduler.stop();
    }
  }
  // ── 7. DSH 0.2.2 没有 sessionController.inspect：已有会话直接复用，绝不 create 空壳 ──
  {
    const logs = [];
    const prompts = [];
    const creates = [];
    const archived = [];
    const workspace = path.join(tmp, 'bili-agents-3');
    const charDir = path.join(tmp, 'char-fixture-3');
    fs.mkdirSync(charDir, { recursive: true });
    const ctx = {
      sessionController: {
        async create(params) {
          creates.push(params);
          throw new Error('没有 inspect 时不应 create');
        },
        async prompt(args) {
          prompts.push(String(args?.content?.[0]?.text ?? ''));
          return { ok: true };
        },
        async rename() {},
      },
      workspaceController: {
        async archiveSession({ sessionId }) { archived.push(sessionId); },
      },
    };
    const scheduler = startScheduler(ctx, {
      dshHome: tmp,
      biliMjs: path.join(tmp, 'bili.mjs'),
      cwd: workspace,
      workspacePath: workspace,
      sessionId: 'bili-whale-noinspect',
      log: (message) => logs.push(String(message)),
      resolveCharacterDir: () => charDir,
      currentCharacter: () => ({ id: 'char-fixture-3', dir: charDir }),
      sessionExists: (id) => id === 'bili-whale-noinspect',
      listBiliCommands: () => [{ ...command0163, updatedAt: new Date(Date.now() - 10 * 60_000).toISOString(), lastHeartbeatAt: '' }],
    });
    try {
      const reused = await scheduler.ensureSession();
      ok(reused.ok === true && reused.sessionId === 'bili-whale-noinspect', '没有 inspect 时复用已有会话');
      ok(reused.inherited === true && reused.created === false, '按 inherited 复用，不当新建');
      ok(creates.length === 0, '没有 inspect 时不 create');
      ok(archived.length === 0, '没有 inspect 时不归档空壳');
      ok(logs.some((line) => line.includes('没有 sessionController.inspect')), '日志指出 DSH 没有 inspect');

      const retried = await scheduler.retryStaleBiliCommands('no-inspect');
      ok(retried.ok === true && retried.sent.includes(command0163.id), '没有 inspect 也能重派停滞 0163');
      ok(prompts.length === 1 && prompts[0].includes(command0163.id) && prompts[0].includes('BV1ab411T7i8'), '重派提示含 0163/BV');
    } finally {
      scheduler.stop();
    }
  }

  // ── 8. P65-R18-fix42：叫醒 prompt 卡住时超时复位，不会永久 BILI_COMMAND_BUSY ──
  {
    const logs = [];
    const workspace = path.join(tmp, 'bili-agents-timeout');
    const ctx = {
      sessionController: {
        async inspect(sessionId) { return { sessionId, cwd: workspace, events: [] }; },
        async prompt(args, signal) {
          return new Promise((resolve, reject) => {
            if (signal?.aborted) { reject(new Error('aborted')); return; }
            signal?.addEventListener('abort', () => reject(new Error('aborted')));
          });
        },
        async rename() {},
      },
      workspaceController: {},
    };
    const scheduler = startScheduler(ctx, {
      dshHome: tmp,
      biliMjs: path.join(tmp, 'bili.mjs'),
      cwd: workspace,
      workspacePath: workspace,
      sessionId: 'bili-whale-timeout',
      wakeTimeoutMs: 80,
      log: (message) => logs.push(String(message)),
      resolveCharacterDir: () => path.join(tmp, 'char-timeout'),
      currentCharacter: () => ({ id: 'char-timeout', dir: path.join(tmp, 'char-timeout') }),
      sessionExists: (id) => id === 'bili-whale-timeout',
      listBiliCommands: () => [],
    });
    try {
      const first = await scheduler.wakeForCommand({ id: 'cmd-timeout-1', goal: 'x' });
      ok(first.code === 'BILI_COMMAND_TIMEOUT', `叫醒超时返回 TIMEOUT（${first.code}）`);
      const second = await scheduler.wakeForCommand({ id: 'cmd-timeout-2', goal: 'y' });
      ok(second.code !== 'BILI_COMMAND_BUSY', '超时后标志复位：第二次不是 BUSY');
      ok(logs.some((line) => line.includes('超时')), '超时有日志');
    } finally {
      scheduler.stop();
    }
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-bili-command-wake 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-bili-command-wake 通过');
