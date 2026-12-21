#!/usr/bin/env node
// @domain voice-pet
/**
 * P66-R2：桌宠宿主运行时（lib/pet-runtime.js）回归 —— 不装 Electron、不碰真实 data/。
 *
 * 用「假 electron」= node 脚本 + 注入 spawnImpl，钉住：
 *   · 状态（installed/electronOk/running/pid）
 *   · start 的参数（--host-file / --data-dir）与 pid 文件
 *   · stop 真能停掉进程、退出后 running=false
 *   · ensureAutoStart 遵守 autoStart 开关
 *   · 缺 pet-app / 缺 Electron 的可读错误
 *   · settings 读写 / reset-position
 *
 * 运行：node scripts/test-pet-runtime.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createPetRuntime } from '../plugins/dsh-genzai-sim-agi/lib/pet-runtime.js';
import { writePetSettings, readPetSettings } from '../plugins/dsh-genzai-sim-agi/lib/pet-config.js';

let failures = 0;
const ok = (cond, label) => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}`); }
};

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-pet-runtime-'));
if (!tmpDir.startsWith(os.tmpdir())) throw new Error(`临时目录越界：${tmpDir}`);
const stateDir = path.join(tmpDir, 'data');
const pluginRoot = path.join(tmpDir, 'plugin');
const appDir = path.join(pluginRoot, 'pet-app');
const electronExe = path.join(tmpDir, 'electron.exe');
const flagFile = path.join(tmpDir, 'spawned.json');
const fakeScript = path.join(tmpDir, 'fake-electron.cjs');

let runtime = null;
let spawnedPid = 0;

try {
  fs.mkdirSync(appDir, { recursive: true });
  fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({ name: 'pet-app-test', main: 'src/main.js' }));
  fs.writeFileSync(electronExe, '');
  fs.writeFileSync(fakeScript, [
    "const fs = require('fs');",
    "const out = process.env.GENZAI_PET_TEST_FLAG;",
    "if (out) fs.writeFileSync(out, JSON.stringify({ pid: process.pid, args: process.argv.slice(2), cwd: process.cwd() }));",
    'setInterval(() => {}, 1000);',
  ].join('\n'));

  // 假 electron：忽略传进来的可执行文件，改用 node 跑假脚本（参数原样透传）；记录实际收到的路径。
  let spawnedFile = '';
  const spawnImpl = (file, args, options) => {
    spawnedFile = file;
    return spawn(process.execPath, [fakeScript, ...args], {
      ...options,
      env: { ...options.env, GENZAI_PET_TEST_FLAG: flagFile },
    });
  };

  writePetSettings(stateDir, { electronPath: electronExe, autoStart: true, enabled: true });

  runtime = createPetRuntime({ stateDir, pluginRoot, pluginLog: () => {}, spawnImpl });

  const initial = runtime.status();
  ok(initial.installed === true, 'status：pet-app 存在 → installed=true');
  ok(initial.electronOk === true, 'status：electronPath 存在 → electronOk=true');
  ok(initial.running === false, 'status：未启动 → running=false');
  ok(initial.appDir === appDir, 'status：appDir 指向插件 pet-app');

  const started = await runtime.ensureAutoStart();
  ok(started.ok === true && started.running === true, 'ensureAutoStart：autoStart=true → 拉起');
  spawnedPid = Number(started.pid) || 0;

  // 等假 electron 写出参数（最多 3 秒）。
  for (let i = 0; i < 30 && !fs.existsSync(flagFile); i += 1) await new Promise((r) => setTimeout(r, 100));
  const spawned = JSON.parse(fs.readFileSync(flagFile, 'utf8'));
  ok(spawned.args.includes(`--host-file=${path.join(stateDir, 'pet', 'host.json')}`), '启动参数带 --host-file');
  ok(spawned.args.includes(`--data-dir=${path.join(stateDir, 'pet')}`), '启动参数带 --data-dir');
  ok(spawned.args.includes(`--user-data-dir=${path.join(stateDir, 'pet', 'profile')}`), '启动参数带 --user-data-dir（profile 落数据区）');
  ok(spawned.args.includes('--no-sandbox'), '默认只对桌宠进程关沙箱（本机实测必须）');
  ok(spawned.cwd === appDir, '启动 cwd = pet-app');
  ok(runtime.status().running === true, '启动后 status.running=true');
  ok(Number(fs.readFileSync(path.join(stateDir, 'pet', 'pet.pid'), 'utf8')) === spawned.pid, 'pid 文件 = 子进程 pid');
  ok(fs.existsSync(path.join(stateDir, 'pet', 'logs', 'pet.log')), 'stdout/stderr 落到 logs/pet.log');

  const stopped = await runtime.stop();
  ok(stopped.ok === true && stopped.running === false, 'stop：进程已停');
  ok(runtime.status().running === false, 'stop 后 status.running=false');
  ok(!fs.existsSync(path.join(stateDir, 'pet', 'pet.pid')), 'stop 后 pid 文件清理');

  // autoStart 关掉后不再自动拉起。
  runtime.configure({ autoStart: false });
  ok(readPetSettings(stateDir).autoStart === false, 'configure 写回 autoStart=false');
  const skipped = await runtime.ensureAutoStart();
  ok(skipped.ok === true && skipped.skipped === 'autoStart-off', 'ensureAutoStart：autoStart=false → 跳过');

  // 位置重置：只清 position，其它字段保留。
  fs.writeFileSync(path.join(stateDir, 'pet', 'state.json'), JSON.stringify({ position: { x: 10, y: 20 }, startedAt: 123 }));
  const reset = runtime.resetPosition();
  const state = JSON.parse(fs.readFileSync(path.join(stateDir, 'pet', 'state.json'), 'utf8'));
  ok(reset.ok === true && !('position' in state) && state.startedAt === 123, 'reset-position 只清位置');

  // 缺 pet-app / 缺 Electron：给可读错误码，不抛。
  runtime.configure({ electronPath: electronExe, autoStart: false });
  const noApp = createPetRuntime({ stateDir, pluginRoot: path.join(tmpDir, 'missing-plugin'), pluginLog: () => {}, spawnImpl });
  const noAppStart = await noApp.start();
  ok(noAppStart.ok === false && noAppStart.code === 'PET_APP_MISSING', '缺 pet-app → PET_APP_MISSING');

  runtime.configure({ electronPath: path.join(tmpDir, 'nope.exe') });
  const noElectron = await runtime.start();
  ok(noElectron.ok === false && noElectron.code === 'PET_ELECTRON_MISSING', '缺 Electron → PET_ELECTRON_MISSING');

  // 关闭开关时连 start 都拒绝。
  runtime.configure({ electronPath: electronExe, enabled: false });
  const disabled = await runtime.start();
  ok(disabled.ok === false && disabled.code === 'PET_DISABLED', 'enabled=false → PET_DISABLED');

  // R4-fix：配置里的路径失效（旧第三方迁移留下的 .dsh 路径）时，回退到数据区 runtime。
  const fallbackExe = path.join(stateDir, 'runtime', 'electron-v45.0.0', 'electron.exe');
  fs.mkdirSync(path.dirname(fallbackExe), { recursive: true });
  fs.writeFileSync(fallbackExe, '');
  writePetSettings(stateDir, { electronPath: path.join(tmpDir, 'missing-electron.exe'), enabled: true, autoStart: false });
  const fallbackStatus = runtime.status();
  ok(fallbackStatus.electronOk === true, 'R4-fix：配置路径不存在 → electronOk=true（回退数据区）');
  ok(fallbackStatus.electronPath === fallbackExe, 'R4-fix：electronPath 用回退路径');
  spawnedFile = '';
  const fallbackStart = await runtime.start();
  ok(fallbackStart.ok === true && spawnedFile === fallbackExe, 'R4-fix：start 用回退路径');
  await runtime.stop();

  // P67-S2：restart 竞态回归——旧 child 的 exit 迟到时，不能清掉新 child，也不能多拉起。
  // 用 proxy 把真实进程的 exit 事件延迟 1800ms（超过 stop 的 1500ms 等待），复现真机竞态。
  {
    const restartStateDir = path.join(tmpDir, 'restart-state');
    const restartPluginRoot = path.join(tmpDir, 'restart-plugin');
    const restartAppDir = path.join(restartPluginRoot, 'pet-app');
    fs.mkdirSync(restartAppDir, { recursive: true });
    fs.writeFileSync(path.join(restartAppDir, 'package.json'), JSON.stringify({ name: 'pet-app-test', main: 'src/main.js' }));
    writePetSettings(restartStateDir, { electronPath: electronExe, autoStart: false, enabled: true });

    let spawnCount = 0;
    let restartPid = 0;
    const delayedSpawn = (file, args, options) => {
      spawnCount += 1;
      const real = spawn(process.execPath, [fakeScript, ...args], {
        ...options,
        env: { ...options.env, GENZAI_PET_TEST_FLAG: path.join(tmpDir, `restart-flag-${spawnCount}.json`) },
      });
      restartPid = real.pid;
      const proxy = {
        pid: real.pid,
        kill: (...a) => real.kill(...a),
        on: (event, cb) => {
          if (event === 'exit') {
            // 真实进程已死，但 exit 事件 1800ms 后才交给 runtime（模拟 Electron 迟到事件）。
            real.on('exit', (code, signal) => setTimeout(() => cb(code, signal), 1800));
          } else {
            real.on(event, cb);
          }
        },
      };
      return proxy;
    };

    const restartRuntime = createPetRuntime({
      stateDir: restartStateDir, pluginRoot: restartPluginRoot, pluginLog: () => {}, spawnImpl: delayedSpawn,
    });
    try {
      const first = await restartRuntime.start();
      ok(first.ok === true && first.running === true, 'restart 回归：首次 start 成功');
      const firstPid = first.pid;
      const restarted = await restartRuntime.restart();
      ok(restarted.ok === true && restarted.running === true && restarted.pid !== firstPid,
        `restart 回归：restart 返回新 pid（${firstPid} → ${restarted.pid}）`);
      const secondPid = restarted.pid;
      // 旧 exit 在 stop 等待 1500ms 之后（约 1800ms）才到；若被当崩溃，2 秒后会多拉起第三个。
      await new Promise((resolve) => setTimeout(resolve, 4500));
      ok(spawnCount === 2, `restart 回归：旧 exit 迟到不再多拉起（spawn=${spawnCount}）`);
      const after = restartRuntime.status();
      ok(after.running === true && after.pid === secondPid,
        `restart 回归：新 child 仍被正确跟踪（pid=${after.pid}）`);
      ok(Number(fs.readFileSync(path.join(restartStateDir, 'pet', 'pet.pid'), 'utf8')) === secondPid,
        'restart 回归：pid 文件指向新 child');
      const stoppedAgain = await restartRuntime.stop();
      ok(stoppedAgain.ok === true && stoppedAgain.running === false, 'restart 回归：最后能正常 stop');
    } finally {
      try { await restartRuntime.dispose?.(); } catch {}
      if (restartPid) { try { process.kill(restartPid); } catch {} }
    }
  }

  console.log(failures === 0 ? '\n✅ pet-runtime 通过' : `\n❌ ${failures} 项失败`);
} finally {
  try { await runtime?.dispose?.(); } catch {}
  if (spawnedPid) { try { process.kill(spawnedPid); } catch {} }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}
process.exit(failures === 0 ? 0 : 1);
