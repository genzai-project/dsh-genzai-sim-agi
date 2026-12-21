// 数据位置服务（P16-R5）：状态 / 可重建清理白名单 / 搬家子进程 / 收尾 / 打开文件夹。
// 全部在临时目录里跑，不碰真实数据。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDataHomeService, CACHE_ITEMS } from '../plugins/dsh-genzai-sim-agi/lib/data-home-service.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}
function write(file, text = 'x') { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-datahome-api-'));
const dataHome = path.join(tmp, 'data');
const programRoot = path.join(tmp, 'program');
const dshHome = path.join(tmp, 'dsh');
write(path.join(programRoot, 'package.json'), '{}');
write(path.join(programRoot, 'src', 'bridge.js'), '// fixture');
write(path.join(programRoot, 'scripts', 'migrate-data-home.mjs'), '// stub\n');
write(path.join(dshHome, 'keep.txt'), '');
write(path.join(dataHome, '.genzai-home.json'), JSON.stringify({ version: 1, dshHome, migratedFrom: path.join(dshHome, 'surfcore') }));
write(path.join(dataHome, 'characters', 'c1', 'card.json'), '{"a":1}');
write(path.join(dataHome, 'memory', 'm1.json'), '{"b":1}');
write(path.join(dataHome, 'state', 'sessions.json'), '{}');
write(path.join(dataHome, 'config.json'), '{}');
write(path.join(dataHome, 'runtime', 'electron', 'a.bin'), 'x'.repeat(100));
write(path.join(dataHome, 'pet', 'app', 'p.bin'), 'y'.repeat(50));
write(path.join(dataHome, 'bili', 'bin', 'ffmpeg.exe'), 'z'.repeat(10));
write(path.join(dataHome, 'model-catalog-cache.json'), '{}');

const spawned = [];
const fakeSpawn = (cmd, args, opts) => {
  const listeners = {};
  const child = {
    stdout: { on: (ev, fn) => { listeners[`out:${ev}`] = fn; } },
    stderr: { on: (ev, fn) => { listeners[`err:${ev}`] = fn; } },
    on: (ev, fn) => { listeners[ev] = fn; },
    unref() {},
    emit(event, payload) { listeners[event]?.(payload); },
  };
  spawned.push({ cmd, args, opts, child });
  return child;
};

const service = createDataHomeService({ dataHome, programRoot, dshHome, spawnImpl: fakeSpawn, now: () => 1700000000000 });

// ── 状态 ─────────────────────────────────────────────
{
  const status = service.status();
  ok(status.ok === true, 'status ok');
  ok(status.layout === 'data', '布局识别 data');
  ok(status.version === 1, '标记版本 1');
  ok(status.root === dataHome, '根路径');
  ok(status.total.files >= 7, '总文件数（含缓存）', String(status.total.files));
  const runtime = status.cache.find((x) => x.id === 'runtime');
  ok(runtime && runtime.bytes >= 100, 'runtime 可重建项有大小时', JSON.stringify(runtime));
  ok(status.cache.length === CACHE_ITEMS.length, '可重建项数量');
  ok(status.bridgeRunning === false, '桥接未运行');
}

// ── 清理：只碰白名单 ─────────────────────────────────
{
  const before = listFiles(dataHome);
  const result = service.cleanCache(['runtime', 'pet-app']);
  ok(result.ok === true, '清理返回 ok');
  ok(result.removed.length === 2, '清理了两项');
  ok(!fs.existsSync(path.join(dataHome, 'runtime')), 'runtime 已删');
  ok(!fs.existsSync(path.join(dataHome, 'pet', 'app')), 'pet/app 已删');
  ok(!fs.existsSync(path.join(dataHome, 'characters', 'c1', 'card.json')) === false, '角色文件仍在');
  ok(!fs.existsSync(path.join(dataHome, 'memory', 'm1.json')) === false, '记忆文件仍在');
  ok(!fs.existsSync(path.join(dataHome, 'state', 'sessions.json')) === false, '运行态仍在');
  ok(!fs.existsSync(path.join(dataHome, 'config.json')) === false, '配置仍在');
  const after = listFiles(dataHome);
  ok(after.length === before.length - 2, '只少了被清理的两个文件');
  const bad = service.cleanCache(['..']);
  ok(bad.ok === true && bad.removed.length === 0, '未知 id 不越界删除');
}

// ── 打开文件夹 ───────────────────────────────────────
{
  const r = service.openFolder();
  if (process.platform === 'win32') {
    ok(r.ok === true, 'openFolder 返回 ok');
    ok(spawned[0]?.cmd === 'explorer.exe', '用 explorer 打开');  } else {
    ok(r.ok === false, '非 Windows 明确失败');
  }
}

// ── 搬家：参数校验 + 子进程 ──────────────────────────
{
  ok(service.relocate('relative/path').code === 'BAD_TARGET', '相对路径拒绝');
  ok(service.relocate(dataHome).code === 'SAME_TARGET', '自己拒绝');
  const started = service.relocate(path.join(tmp, 'new-place'));
  ok(started.ok === true, '合法目标启动任务');
  ok(service.job()?.running === true, 'job 运行中');
  ok(spawned.at(-1).args.includes('--relocate'), '子进程带 --relocate');
  ok(service.relocate(path.join(tmp, 'x')).code === 'JOB_RUNNING', '同一时间只允许一个任务');
  spawned.at(-1).child.emit('close', 0);
  ok(service.job()?.running === false && service.job()?.code === 0, '任务结束后状态更新');
}

// ── 自检：返回 checks 结构 ───────────────────────────
{
  const v = await service.verify();
  ok(typeof v.ok === 'boolean', '自检有 ok');
  ok(Array.isArray(v.checks), '自检有 checks');
  ok(v.checks.some((c) => c.id === 'marker'), '自检覆盖标记');
}

function listFiles(root) {
  const out = [];
  const walk = (dir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (entry.isFile()) out.push(full);
    }
  };
  walk(root);
  return out;
}

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
console.log(`✅ test-data-home-api：${passed} 项通过`);
