// @domain release
// 启动器（.bat/.cmd）的 node 解析回归。
//
// 2026-11-10 事故：本机没有 "node" 在 PATH，start.bat 每次拿到 exit 1 就
// `timeout 5` 后重来 —— 表现为"每 5 秒刷一次 bridge exited"，永远起不来。
// 修法不是让用户装 Node，而是先解析出一台真 node：scripts\resolve-node.cmd
// 会依次看 DSH_NODE、DSH 运行时缓存、DSH Desktop 安装目录、系统 Node、PATH。
//
// 这里钉住四件事：
//   1) .cmd 必须纯 ASCII + CRLF + 无 BOM（cmd 按 ANSI 解码批处理）；
//   2) 成功时把 NODE_EXE 交回调用方，且指向真实存在的 node.exe；
//   3) 一个 node 都找不到时必须 exit /b 1 并打印指引（绝不返回 0）；
//   4) start.bat / start-with-dsh-port.bat 真的走了这条路，且有失败上限。
//
// P79-S11（2026-12-21 用户反馈补的一条）：DSH 装在自定义/绿色目录、DSH_NODE 没设、
// PATH 里也没有 node 时，DSH_DIR / DSH_INSTALL_DIR 必须能命中，而且 DSH_INSTALL_DIR
// 可能指向包目录（<root>\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh），
// 要向上遍历回安装根。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RESOLVER = path.join(ROOT, 'scripts', 'resolve-node.cmd');

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

/**
 * 用真实 .cmd 包装器跑（而不是把 `call ... & echo ...` 塞进 spawnSync 参数）：
 * node 在 Windows 上会给 argv 加引号，`&` 与 `!` 会被拆坏，测的就不是启动器行为了。
 * 包装器本身也顺便验证了 start.bat 的用法：call → 看 errorlevel → 读 NODE_EXE。
 */
function runWrapper(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-bat-'));
  const file = path.join(dir, 'run.cmd');
  fs.writeFileSync(file, `@echo off\r\nchcp 65001 >nul\r\n${body}\r\n`, 'latin1');
  try {
    return spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/v:off', '/c', file], {
      encoding: 'utf8', cwd: ROOT, timeout: 30000, windowsHide: true,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function readField(stdout, name) {
  const line = String(stdout).split(/\r?\n/).find((l) => l.startsWith(`${name}=`)) ?? '';
  return line.slice(name.length + 1).trim();
}

// 1) 编码契约
{
  const buf = fs.readFileSync(RESOLVER);
  ok([...buf].every((b) => b <= 0x7f), 'resolve-node.cmd 纯 ASCII（cmd 按 ANSI 解码批处理）');
  const text = buf.toString('latin1');
  ok(!/(?<!\r)\n/.test(text), 'resolve-node.cmd 使用 CRLF');
  ok(!(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf), 'resolve-node.cmd 没有 UTF-8 BOM');
}

// 2) 成功路径：NODE_EXE 必须被交回调用方，并且真的存在
{
  const r = runWrapper([
    `call "${RESOLVER}"`,
    'echo EXITCODE=%errorlevel%',
    'echo RESOLVED=%NODE_EXE%',
  ].join('\r\n'));
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  const exitCode = readField(r.stdout, 'EXITCODE');
  const resolved = readField(r.stdout, 'RESOLVED');
  ok(exitCode === '0', '解析成功时 errorlevel 为 0', out.trim());
  ok(Boolean(resolved), 'NODE_EXE 被交回调用方', out.trim());
  ok(resolved && fs.existsSync(resolved), `解析出的 node 存在：${resolved}`);
  ok(/^node(\.exe)?$/i.test(path.basename(resolved || '')), `解析出的文件是 node：${resolved}`);
}

// 3) 失败路径：一个候选都不存在时必须 errorlevel=1 且有指引
{
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-no-node-'));
  try {
    const r = runWrapper([
      `set "USERPROFILE=${empty}"`,
      `set "DSH_HOME=${empty}"`,
      'set "DSH_NODE="',
      // P79：DSH_DIR/DSH_INSTALL_DIR 等可能来自真实环境（本机就设了），必须清掉；
      // 注册表里本机可能真有 DeepSeek Harness 卸载项，也要关掉自动发现，否则这个
      // 「一个候选都没有」的用例在装过 DSH 的机器上会误过。
      'set "DSH_DIR="',
      'set "DSH_INSTALL_DIR="',
      'set "DSH_DESKTOP_DIR="',
      'set "DSH_ROOT="',
      'set "DSH_APP_PATH="',
      'set "DSH_PATHS_NO_REGISTRY=1"',
      `set "ProgramFiles=${empty}"`,
      `set "ProgramFiles(x86)=${empty}"`,
      `set "LOCALAPPDATA=${empty}"`,
      'set "PATH="',
      `call "${RESOLVER}"`,
      'echo EXITCODE=%errorlevel%',
    ].join('\r\n'));
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
    ok(readField(r.stdout, 'EXITCODE') === '1', '找不到 node 时 errorlevel 为 1（调用方据此退出，不再循环）', out.trim());
    ok(/Node\.js was not found/.test(out), '找不到 node 时有可读的英文指引', out.trim());
    ok(/start\.bat/.test(out), '指引里告诉用户下一步（重新跑 start.bat）', out.trim());
    ok(/DSH_DIR/.test(out) && /--dsh-dir/.test(out), '指引里给了自定义/绿色 DSH 的两个出口（DSH_DIR / --dsh-dir）', out.trim());
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }
}

// 3.5) 自定义/绿色 DSH 安装根（P79-S11）
//      (a) DSH_DIR = 安装根（绿色版显式出口）；
//      (b) 只有 DSH_INSTALL_DIR，而且它指向包目录 → 必须向上遍历回安装根。
//      两个用例都清空 PATH 与其它候选，证明既不靠 PATH 也不靠旧候选表。
{
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-dsh-dir-'));
  try {
    const customRoot = path.join(base, 'Deepseek');
    const bundledNode = path.join(customRoot, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node.exe');
    fs.mkdirSync(path.dirname(bundledNode), { recursive: true });
    fs.writeFileSync(bundledNode, '');
    const packageDir = path.join(customRoot, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh');
    fs.mkdirSync(packageDir, { recursive: true });
    const isolation = [
      `set "USERPROFILE=${base}"`,
      `set "DSH_HOME=${base}"`,
      'set "DSH_NODE="',
      'set "DSH_PATHS_NO_REGISTRY=1"',
      `set "ProgramFiles=${base}"`,
      `set "ProgramFiles(x86)=${base}"`,
      `set "LOCALAPPDATA=${base}"`,
      'set "PATH="',
    ];

    const byDshDir = runWrapper([
      ...isolation,
      `set "DSH_DIR=${customRoot}"`,
      `call "${RESOLVER}"`,
      'echo EXITCODE=%errorlevel%',
      'echo RESOLVED=%NODE_EXE%',
    ].join('\r\n'));
    const outA = `${byDshDir.stdout ?? ''}${byDshDir.stderr ?? ''}`;
    ok(readField(byDshDir.stdout, 'EXITCODE') === '0', 'DSH_DIR 指向自定义安装根时能解析 node（PATH 为空）', outA.trim());
    ok(readField(byDshDir.stdout, 'RESOLVED') === bundledNode, 'DSH_DIR 用例解析到安装根下的 node.exe', readField(byDshDir.stdout, 'RESOLVED'));

    const byPackageDir = runWrapper([
      ...isolation,
      `set "DSH_INSTALL_DIR=${packageDir}"`,
      `call "${RESOLVER}"`,
      'echo EXITCODE=%errorlevel%',
      'echo RESOLVED=%NODE_EXE%',
    ].join('\r\n'));
    const outB = `${byPackageDir.stdout ?? ''}${byPackageDir.stderr ?? ''}`;
    ok(readField(byPackageDir.stdout, 'EXITCODE') === '0', 'DSH_INSTALL_DIR 指向包目录时向上遍历回安装根（PATH 为空）', outB.trim());
    ok(readField(byPackageDir.stdout, 'RESOLVED') === bundledNode, 'DSH_INSTALL_DIR=包目录 时也解析到安装根下的 node.exe', readField(byPackageDir.stdout, 'RESOLVED'));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

// 4) 启动器接线（P62-R2 去重后）
//    2026-12-10 起：真正的启动循环（解析 node → 失败上限 → 退出码语义）只在
//    start.bat；start-with-dsh-port.bat 只是一行参数包装，不再复制一份循环。
//    所以这里对 start.bat 逐条钉住，对包装器只钉「只转参数、不复制循环」。
{
  const name = 'start.bat';
  const text = fs.readFileSync(path.join(ROOT, name), 'latin1');
  ok(/call\s+"%~dp0scripts\\resolve-node\.cmd"/.test(text), `${name} 先解析 node.exe`);
  ok(/"%NODE_EXE%"\s+src\\bridge\.js/.test(text), `${name} 用解析出的 node 启动桥接`);
  ok(!/(^|\r\n)node\s+src\\bridge\.js/.test(text), `${name} 没有裸 "node src\\bridge.js"`);
  ok(/if errorlevel 1 exit \/b 1/.test(text), `${name} 解析失败即退出`);
  ok(text.includes('GEQ 5'), `${name} 有连续失败上限`);
  ok(/if "%code%"=="0"/.test(text), `${name} 正常退出时不再重启`);
  ok(/if "%code%"=="2"/.test(text), `${name} 保留"已有实例"的 exit /b 2 语义`);
  ok(/--with-dsh-port/.test(text) && /sync-dsh-port\.mjs/.test(text), `${name} 解析 --with-dsh-port 时先同步 DSH 端口`);

  const wrapperName = 'start-with-dsh-port.bat';
  const wrapper = fs.readFileSync(path.join(ROOT, wrapperName), 'latin1');
  ok(/call\s+"%~dp0start\.bat"\s+--with-dsh-port/.test(wrapper), `${wrapperName} 只转参数调用 start.bat`);
  ok(!/src\\bridge\.js/.test(wrapper) && !/GEQ 5/.test(wrapper), `${wrapperName} 不再复制启动循环/失败计数`);
}

// 5) 安装器入口（P33-R2）：和启动器一样先解析 node.exe。
//    2026-11-27 诊断 R-2：install.bat/check.bat 只认 PATH 的 node，只装 DSH 的机器
//    双击就报"没有找到 Node.js"，主安装路径断裂。修法是复用 resolve-node.cmd。
for (const [name, script] of [['install.bat', 'install.mjs'], ['check.bat', 'doctor.mjs']]) {
  const file = path.join(ROOT, 'dist', 'installer', name);
  if (!fs.existsSync(file)) {
    ok(true, `dist/installer/${name} 不存在，跳过（安装器未构建）`);
    continue;
  }
  const text = fs.readFileSync(file, 'latin1');
  // 注释里会提到 "where node" / "node doctor.mjs"（解释为什么改），检查只看可执行行。
  const body = text.split(/\r?\n/).filter((line) => !/^\s*rem\b/i.test(line)).join('\n');
  ok(/call\s+"%~dp0\.\.\\\.\.\\scripts\\resolve-node\.cmd"/.test(body), `${name} 先解析 node.exe（含 DSH 自带运行时）`);
  ok(new RegExp(`"%NODE_EXE%"\\s+${script.replace(/\./g, '\\.')}`).test(body), `${name} 用解析出的 node 跑 ${script}`);
  ok(!/(^|\r\n)\s*node\s+/.test(body), `${name} 没有裸 "node ..."`);
  ok(!/\bwhere node\b/.test(body), `${name} 没有只认 PATH 的 where node`);
  ok(/if errorlevel 1/.test(body), `${name} 解析失败即退出（不拿着空 NODE_EXE 往下跑）`);
  ok(/exit \/b 1/.test(body), `${name} 解析失败返回 1`);
  ok(/set CODE=%errorlevel%/.test(body), `${name} 把 node 的退出码交回调用方`);
  ok(/pause/.test(body), `${name} 失败时停住让用户看清提示`);
}

if (failures) {
  console.error(`\n${failures} 项失败`);
  process.exit(1);
}
console.log('\n✅ 启动器 node 解析回归通过');
