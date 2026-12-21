// @domain voice-pet
// @fast
// P66-S6/R19：桌面新文件观察（默认关、只读一级目录、防抖 2s、同一文件只触发一次、文件名不进日志）。
import assert from 'node:assert/strict';
import {
  createDesktopFileWatcher, normalizeFileWatch, isIgnoredFileName, FILE_WATCH_DEFAULTS,
  FILE_WATCH_SEEN_MAX, FILE_WATCH_SEEN_TTL_MS,
} from '../plugins/dsh-genzai-sim-agi/lib/pet-desktop-file.js';

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
};

// ── 1. 默认关 / 归一 ───────────────────────────────────────────────────────
{
  ok(FILE_WATCH_DEFAULTS.enabled === false, '观察默认关');
  const off = normalizeFileWatch({});
  ok(off.enabled === false && off.debounceMs === 2000 && off.pollMs === 5000, '默认 2s 防抖/5s 轮询');
  const clamped = normalizeFileWatch({ enabled: true, debounceMs: 10, pollMs: 999999, maxEvents: 999 });
  ok(clamped.enabled === true && clamped.debounceMs === 500 && clamped.pollMs === 60000 && clamped.maxEvents === 50, '越界值钳制');
}

// ── 2. 忽略临时/隐藏/Office 锁文件 ─────────────────────────────────────────
{
  for (const name of ['a.tmp', 'b.crdownload', 'c.part', '~$报告.docx', '.hidden', 'd.swp']) {
    ok(isIgnoredFileName(name) === true, `忽略 ${name}`);
  }
  ok(isIgnoredFileName('报告.pdf') === false, '正常文件不忽略');
  ok(isIgnoredFileName('目录/子文件') === false, '只看一级文件名（不在这里判目录）');
}

// ── 3. 基线 / 新增 / 防抖 / 去重 ──────────────────────────────────────────
{
  let clock = 0;
  const files = new Map();
  const readDir = () => [...files.entries()].map(([name, meta]) => ({
    name, isFile: () => !meta.dir,
  }));
  const stat = (file) => {
    const name = file.split(/[\\/]/).pop();
    const meta = files.get(name);
    if (!meta) throw new Error('ENOENT');
    return { size: meta.size, mtimeMs: meta.mtime };
  };
  const watcher = createDesktopFileWatcher({ dir: 'C:/fake-desktop', readDir, statFile: stat, now: () => clock, debounceMs: 2000 });
  files.set('旧文件.txt', { size: 10, mtime: 1000 });
  ok(watcher.scan(0).length === 0, '第一次只记基线，不把已有文件当新文件');
  ok(watcher.scan(100).length === 0, '基线里没有新事件');

  files.set('新文件.pdf', { size: 100, mtime: 2000 });
  ok(watcher.scan(500).length === 0, '新文件出现后先等防抖（500ms 不报）');
  ok(watcher.scan(2500).length === 1, '稳定 2 秒后报一次新文件');
  const event = watcher.drain()[0];
  ok(event && event.kind === 'new' && event.name === '新文件.pdf', '事件带 new/文件名');
  ok(Object.keys(event).sort().join(',') === 'kind,mtime,name,size', '事件字段只有 name/size/mtime/kind');
  ok(watcher.scan(4500).length === 0, '同一文件只触发一次');

  // 修改基线文件：防抖后报 changed；内容再变（新 mtime/size）仍能再报（BE-5 修的就是这里）。
  files.set('旧文件.txt', { size: 20, mtime: 3000 });
  ok(watcher.scan(5000).length === 0, '变化文件也先等防抖');
  ok(watcher.scan(7200).length === 1 && watcher.drain()[0].kind === 'changed', '稳定后报 changed');
  files.set('旧文件.txt', { size: 30, mtime: 4000 });
  ok(watcher.scan(8000).length === 0, '再次变化也先等防抖');
  const again = watcher.scan(11000);
  ok(again.length === 1 && again[0].kind === 'changed' && again[0].size === 30, '内容再变（新 mtime/size）仍能再报 changed');
  ok(watcher.scan(11500).length === 0, '同一内容签名不重复报');
  ok(watcher.snapshot().seen === 2, '去重表按文件计数（新文件 + 变化文件）');
}

// ── 3b. BE-5：去重表有上限，长跑不膨胀 ────────────────────────────────────
{
  let clock = 0;
  const files = new Map();
  const readDir = () => [...files.entries()].map(([name, meta]) => ({ name, isFile: () => !meta.dir }));
  const stat = (file) => {
    const meta = files.get(file.split(/[\\/]/).pop());
    if (!meta) throw new Error('ENOENT');
    return { size: meta.size, mtimeMs: meta.mtime };
  };
  const watcher = createDesktopFileWatcher({ dir: 'C:/fake', readDir, statFile: stat, now: () => clock, debounceMs: 0 });
  watcher.scan(0);
  // 长跑形态：桌面同时只放一两个文件，但文件不断换名字；去重表只认「报过的文件名」，会一直涨。
  for (let index = 0; index < FILE_WATCH_SEEN_MAX + 20; index += 1) {
    clock += 1;
    files.set(`文件-${index}.txt`, { size: index + 1, mtime: index + 1 });
    if (index > 0) files.delete(`文件-${index - 1}.txt`);
    watcher.scan(clock);
  }
  const snap = watcher.snapshot();
  ok(snap.emitted === FILE_WATCH_SEEN_MAX + 20, `每个新文件都报了（${snap.emitted}）`);
  ok(snap.seen <= FILE_WATCH_SEEN_MAX, `去重表封顶 ${FILE_WATCH_SEEN_MAX}（实际 ${snap.seen}）`);
  ok(FILE_WATCH_SEEN_TTL_MS === 24 * 60 * 60 * 1000, '去重表时间窗 24 小时');
  ok(!JSON.stringify(snap).includes('文件-'), '状态卡仍不含文件名');
}

// ── 4. 临时文件 / 目录不触发 ──────────────────────────────────────────────
{
  let clock = 0;
  const files = new Map([['已存在.txt', { size: 1, mtime: 1 }]]);
  const readDir = () => [...files.entries()].map(([name, meta]) => ({ name, isFile: () => !meta.dir }));
  const stat = (file) => {
    const meta = files.get(file.split(/[\\/]/).pop());
    if (!meta) throw new Error('ENOENT');
    return { size: meta.size, mtimeMs: meta.mtime };
  };
  const watcher = createDesktopFileWatcher({ dir: 'C:/fake', readDir, statFile: stat, now: () => clock });
  watcher.scan(0);
  files.set('下载中.crdownload', { size: 5, mtime: 2 });
  files.set('新目录', { size: 0, mtime: 3, dir: true });
  ok(watcher.scan(3000).length === 0, '临时下载文件/目录不触发 peek');
  const snap = watcher.snapshot();
  ok(snap.emitted === 0 && snap.pending === 0, '状态卡只给计数');
  ok(!JSON.stringify(snap).includes('crdownload') && !JSON.stringify(snap).includes('新目录'), '状态卡没有文件名');
}

// ── 5. start/stop（注入计时器，不真等 5 秒）───────────────────────────────
{
  let clock = 0;
  const files = new Map();
  const readDir = () => [...files.entries()].map(([name, meta]) => ({ name, isFile: () => true }));
  const stat = (file) => {
    const meta = files.get(file.split(/[\\/]/).pop());
    if (!meta) throw new Error('ENOENT');
    return { size: meta.size, mtimeMs: meta.mtime };
  };
  let tickFn = null;
  let cleared = 0;
  const watcher = createDesktopFileWatcher({ dir: 'C:/fake', readDir, statFile: stat, now: () => clock });
  const started = watcher.start({
    onEvent: () => {},
    setIntervalImpl: (fn) => { tickFn = fn; return { unref() {} }; },
    clearIntervalImpl: () => { cleared += 1; },
  });
  ok(started.ok === true && watcher.isRunning() === true, 'start 后进入观察');
  clock = 5000;
  assert.equal(typeof tickFn, 'function');
  tickFn();
  watcher.stop(() => { cleared += 1; });
  ok(watcher.isRunning() === false && cleared === 1, 'stop 清掉计时器');
  const noDir = createDesktopFileWatcher({ dir: '', readDir, statFile: stat }).start({ setIntervalImpl: () => ({ unref() {} }) });
  ok(noDir.ok === false && noDir.code === 'PET_FILE_DIR_MISSING', '没有桌面目录时明确不观察');
}

if (failures) {
  console.error(`\n❌ test-pet-desktop-file 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-pet-desktop-file 通过');
