// P38-R3：画画子系统宿主运行时（建会话/投 prompt/回写/停）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSubsystemSupervisor } from '../lib/subsystems/supervisor.js';
import { createCommand, dispatchCommand, updateCommand, readCommands } from '../../../src/subsystems/commands.js';
import { readSubsystemState, patchSubsystemState } from '../../../src/subsystems/state.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

function makeCtx() {
  const calls = [];
  const sessionController = {
    inspect: async (id) => { calls.push(['inspect', id]); throw new Error('session not found'); },
    create: async (params) => { calls.push(['create', params]); },
    prompt: async (params) => { calls.push(['prompt', params]); return { ok: true }; },
    cancel: async (params) => { calls.push(['cancel', params]); },
  };
  const workspaceController = {
    create: async ({ path: dir }) => { calls.push(['workspace', dir]); return { created: true, workspace: { workspaceId: 'ws-paint' } }; },
    rename: async (params) => { calls.push(['rename', params]); },
    archiveSession: async (params) => { calls.push(['archive', params]); },
  };
  return {
    calls,
    sessionController,
    get: (name) => (name === 'sessionController' ? sessionController : name === 'workspaceController' ? workspaceController : null),
  };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-paint-runtime-'));
try {
  const chDir = path.join(tmp, 'character');
  fs.mkdirSync(chDir, { recursive: true });
  let config = {
    admin: { displayName: '主人' },
    subsystems: {
      main: { enabled: true },
      qq: { enabled: false },
      bili: { enabled: false },
      work: { enabled: false },
      paint: { enabled: true, model: '', effort: '' },
    },
  };
  const ctx = makeCtx();
  const supervisor = createSubsystemSupervisor({
    ctx,
    dshHome: tmp,
    readQqConfig: () => ({ config }),
    readCurrentCharacter: () => ({ id: 'c1', name: '小测', dir: chDir }),
    characterPaths: () => ({ dir: chDir }),
    pluginLog: () => {},
    bridgeStatus: async () => ({ running: true }),
    startBridge: async () => ({ ok: true }),
    getSchedulerStatus: () => ({ running: false }),
    currentDshUrl: () => 'http://127.0.0.1:1',
  });

  const created = createCommand(chDir, { target: 'paint', goal: '画一只猫', payload: { kind: 'image', prompt: '猫' } }, { by: 'main', characterId: 'c1' });
  ok(created.ok === true, '创建画画命令');
  ok(dispatchCommand(chDir, created.command.id, { by: 'main' }).ok === true, '派发画画命令');

  const status = await supervisor.reconcile();
  ok(status.paint.running === true, '画画会话在跑');
  const paintPrompt = ctx.calls
    .filter(([kind]) => kind === 'prompt')
    .map(([, params]) => params)
    .find((params) => params.sessionId === 'genzai-paint-c1-g3');
  const text = String(paintPrompt?.content?.[0]?.text ?? '');
  ok(Boolean(paintPrompt), '画画有 prompt');
  ok(text.includes('【GENZAI · 画画子系统】') && text.includes('画一只猫'), '画画 prompt 带身份/目标');
  ok(text.includes('key="subsystem:paint"'), '画画 prompt 显式带子系统 key');
  const running = readCommands(chDir).items.find((item) => item.id === created.command.id);
  ok(running?.state === 'running', '命令已置 running');
  ok(readSubsystemState(chDir, 'c1').sessions.paint === 'genzai-paint-c1-g3', '会话 id 落 state');
  ok(fs.existsSync(path.join(chDir, 'subsystems', 'principals.json')), '画画令牌落盘');

  const promptCount = ctx.calls.filter(([kind]) => kind === 'prompt').length;
  await supervisor.reconcile();
  ok(ctx.calls.filter(([kind]) => kind === 'prompt').length === promptCount, '已在跑时不重复投 prompt');

  const done = updateCommand(chDir, created.command.id, {
    state: 'done', result: { ok: true, summary: '画好了', artifacts: ['C:\\tmp\\cat.png'] },
  }, { by: 'paint' });
  ok(done.ok === true, '画画回写 done');
  const after = await supervisor.reconcile();
  ok(after.paint.running === false, '命令完成后画画停');

  // P43-R5：视频/音乐不再拒单；播放器按 kind 投任务
  {
    // P52 起同一会话的后续单走 ≤1700 字「短续接」，**有意不重发**工具表/框架；
    // 这里验的是首轮（bootstrap）必须带 paint_video/paint_music，所以先把 primed 标记清掉。
    patchSubsystemState(chDir, 'c1', (state) => { state.paintPrimedSession = ''; return state; });
    const video = createCommand(chDir, {
      target: 'paint', goal: '做个视频', payload: { kind: 'video', prompt: '鲸鱼抬头', seconds: 3, size: '832x480' },
    }, { by: 'main', characterId: 'c1' });
    dispatchCommand(chDir, video.command.id, { by: 'main' });
    await supervisor.reconcile();
    const videoPrompt = ctx.calls.filter(([kind]) => kind === 'prompt').map(([, params]) => params).at(-1);
    const videoText = String(videoPrompt?.content?.[0]?.text ?? '');
    ok(videoText.includes('视频') && videoText.includes('鲸鱼抬头'), '视频命令投画画 prompt');
    ok(videoText.includes('paint_video'), '视频 prompt 带 paint_video 工具');
    ok(videoText.includes('seconds=3') && videoText.includes('size=832x480'), '视频参数进 prompt');
    const videoRow = readCommands(chDir).items.find((item) => item.id === video.command.id);
    ok(videoRow?.state === 'running', '视频命令置 running');
    updateCommand(chDir, video.command.id, {
      state: 'done', result: { ok: true, summary: '视频好了', artifacts: ['C:\\tmp\\cat.mp4'] },
    }, { by: 'paint' });
    await supervisor.reconcile();
  }
  {
    patchSubsystemState(chDir, 'c1', (state) => { state.paintPrimedSession = ''; return state; });
    const music = createCommand(chDir, {
      target: 'paint', goal: '做音乐',
      payload: { kind: 'music', prompt: 'piano', duration: 60, instrumental: false, lyrics: '[Verse]\na\n[Chorus]\nb' },
    }, { by: 'main', characterId: 'c1' });
    dispatchCommand(chDir, music.command.id, { by: 'main' });
    await supervisor.reconcile();
    const musicPrompt = ctx.calls.filter(([kind]) => kind === 'prompt').map(([, params]) => params).at(-1);
    const musicText = String(musicPrompt?.content?.[0]?.text ?? '');
    ok(musicText.includes('音乐') && musicText.includes('piano'), '音乐命令投画画 prompt');
    ok(musicText.includes('paint_music') && musicText.includes('[Chorus]'), '音乐 prompt 带工具与歌词');
    ok(musicText.includes('duration=60s') && musicText.includes('instrumental=false'), '音乐参数进 prompt');
    const musicRow = readCommands(chDir).items.find((item) => item.id === music.command.id);
    ok(musicRow?.state === 'running', '音乐命令置 running');
    updateCommand(chDir, music.command.id, {
      state: 'done', result: { ok: true, summary: '音乐好了', artifacts: ['C:\\tmp\\cat.flac'] },
    }, { by: 'paint' });
    await supervisor.reconcile();
  }

  // 3D：仍拒收，不投画画模型
  {
    const threeD = createCommand(chDir, { target: 'paint', goal: '做个 3D', payload: { kind: '3d' } }, { by: 'main', characterId: 'c1' });
    dispatchCommand(chDir, threeD.command.id, { by: 'main' });
    const before = ctx.calls.filter(([kind]) => kind === 'prompt').length;
    await supervisor.reconcile();
    const row = readCommands(chDir).items.find((item) => item.id === threeD.command.id);
    const last = row?.transitions?.[row.transitions.length - 1];
    ok(row?.state === 'cancelled' && /3D/.test(String(last?.note || '')), '3D 任务被 supervisor 拒单');
    ok(ctx.calls.filter(([kind]) => kind === 'prompt').length === before, '拒单不投画画模型');
  }

  // 开关关：取消会话；再开+新命令能重新接
  config = { ...config, subsystems: { ...config.subsystems, paint: { ...config.subsystems.paint, enabled: false } } };
  await supervisor.reconcile();
  ok(ctx.calls.some(([kind, params]) => kind === 'cancel' && params.sessionId === 'genzai-paint-c1-g3'), '关开关取消画画会话');
  const off = await supervisor.status();
  ok(off.paint.enabled === false && off.paint.running === false, '状态显示画画关闭');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-subsystem-paint-runtime 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-subsystem-paint-runtime 通过');
