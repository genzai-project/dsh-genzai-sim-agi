// P53-R3：video_cli 命令白名单/参数边界/真实 help + 工具面接线（main/bili 可见，qq/其它拒绝）。
// 不联网；status/library 只读本地清单。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-video-cli-'));
process.env.GENZAI_DATA_HOME = TMP;
fs.mkdirSync(path.join(TMP, 'videos'), { recursive: true });

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

const { VIDEO_CLI_COMMANDS, VIDEO_CLI_TIMEOUTS, normalizeVideoCliArgs, runVideoCli, resolveVideoShotsRoots } = await import('../src/video-cli.js');
const scope = await import('../src/tool-scope.js');
const musicCli = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/music-cli.mjs');

try {
  // ── 白名单 / 参数 ──
  for (const cmd of ['help', 'status', 'watch', 'listen', 'ask', 'clips', 'music', 'identify', 'library']) {
    ok(VIDEO_CLI_COMMANDS.includes(cmd), `白名单含 ${cmd}`);
  }
  ok(!VIDEO_CLI_COMMANDS.includes('rm-rf'), '命令白名单拒绝未知命令');
  ok(normalizeVideoCliArgs(['--local', 'a.mp4']).ok === true, '普通参数通过');
  ok(normalizeVideoCliArgs('x').ok === false, '非数组拒绝');
  ok(normalizeVideoCliArgs(['a\nb']).ok === false, '换行参数拒绝');
  ok(normalizeVideoCliArgs(['x'.repeat(501)]).ok === false, '超长参数拒绝');
  ok(normalizeVideoCliArgs(Array.from({ length: 31 }, () => 'a')).ok === false, '参数过多拒绝');
  const bad = await runVideoCli('rm-rf', []);
  ok(bad.ok === false && bad.code === 'VIDEO_CLI_COMMAND', '未知命令拒绝');

  // ── 真实 help / 命令接线 ──
  const help = await runVideoCli('help', [], { timeoutMs: 15000 });
  ok(help.ok === true && help.exitCode === 0, 'video_cli help 可执行', JSON.stringify(help).slice(0, 300));
  for (const word of ['status', 'watch', 'library', 'listen', 'music', 'identify', 'ask', 'clips']) {
    ok(String(help.stdout).includes(word), `help 提到 ${word}`);
  }
  ok(!String(help.stdout).includes('VIDEO_NOT_READY'), 'music/identify 不再显示未接入');
  const listen = await runVideoCli('listen', [], { timeoutMs: 15000 });
  ok(listen.ok === false && listen.exitCode === 2 && /ASR_PROVIDER|LISTEN_ARGS|用法/.test(listen.stderr), 'listen 空参数给用法（R7 已接入）');
  const music = await runVideoCli('music', [], { timeoutMs: 15000 });
  ok(music.ok === false && music.exitCode === 2 && /MUSIC_ARGS|用法/.test(music.stderr), 'music 空参数给用法（R9 已接入）');
  ok(/--materials/.test(music.stderr) && /--note/.test(music.stderr), 'music 用法含 --materials/--note（R10）');
  const identify = await runVideoCli('identify', [], { timeoutMs: 15000 });
  ok(identify.ok === false && identify.exitCode === 2 && /IDENTIFY_ARGS|用法/.test(identify.stderr), 'identify 空参数给用法（R9 已接入）');

  // ── R10：music --materials/--note 参数 ──
  ok(musicCli.parseMusicArgs(['BV1', '--materials']).materials === true, 'music --materials 解析');
  ok(musicCli.parseMusicArgs(['BV1', '--materials', '--note', '听懂了钢琴']).note === '听懂了钢琴', 'music --note 解析');
  ok(musicCli.parseMusicArgs(['BV1', '--note', 'x']).code === 'MUSIC_ARGS', '--note 必须配 --materials');
  ok(musicCli.parseMusicArgs(['BV1', '--materials', '--no-demucs']).noDemucs === true, 'music --no-demucs 解析');

  // ── status --json ──
  const status = await runVideoCli('status', ['--json'], { timeoutMs: 30000 });
  ok(status.ok === true && status.exitCode === 0, 'status --json 可执行', status.stderr?.slice(0, 200));
  const payload = JSON.parse(status.stdout);
  ok(typeof payload.ok === 'boolean' && Array.isArray(payload.models) && payload.models.length >= 10, 'status JSON 有模型清单');
  ok(payload.data && typeof payload.data.video === 'string', 'status JSON 有数据根');
  ok(typeof payload.ffmpeg?.ok === 'boolean', 'status JSON 有 ffmpeg 探活');

  // ── library --json ──
  const library = await runVideoCli('library', ['--json'], { timeoutMs: 30000 });
  ok(library.ok === true, 'library --json 可执行', library.stderr?.slice(0, 200));
  const lib = JSON.parse(library.stdout);
  ok(lib.ok === true && typeof lib.root === 'string' && Array.isArray(lib.items), 'library JSON 形状');

  // ── 回图根：旧 shots 根 + 新根 data/video/shots 都认 ──
  const roots = await resolveVideoShotsRoots();
  ok(Array.isArray(roots) && roots.length >= 2, '视频回图根可解析');
  ok(roots.some((root) => /[\\/]video[\\/]shots$/.test(root)), '回图根含 R4 新根 data/video/shots');

  // ── 工具面：main/bili 可见，其余拒绝 ──
  const name = 'mcp__genzai__video_cli';
  ok(scope.VIDEO_TOOL_NAMES.includes(name), 'VIDEO_TOOL_NAMES 登记 video_cli');
ok(scope.TOOL_GENERATION === 17, 'P80-S6：工具代际 17（第七子系统「游戏」新增 home_game + 独立 mcp__game__*）');
  ok(scope.allowedToolFor('main', name) && scope.allowedToolFor('bili', name), 'main/bili 放行 video_cli');
  for (const profile of ['paint', 'work', 'work-safe', 'work-danger', 'dev']) {
    ok(!scope.allowedToolFor(profile, name), `${profile} 拒绝 video_cli`);
  }
  ok(!scope.qqAllowedToolFor(name), 'QQ 拒绝 video_cli');
  ok(scope.DENY_MCP_TOOLS.includes(name), 'QQ DENY_MCP_TOOLS 含 video_cli');

  // ── MCP 注册（静态）：描述 ≤180、watch 回图、输出预算 ──
  const mcp = fs.readFileSync(new URL('../src/mcp-snowluma-safe.js', import.meta.url), 'utf8');
  const match = /server\.tool\(\s*['"]video_cli['"]\s*,\s*'([^']*)'/.exec(mcp);
  ok(Boolean(match) && match[1].length >= 6 && match[1].length <= 180, `video_cli 描述 ${match?.[1]?.length ?? 0} 字（≤180）`);
  ok(mcp.includes('runVideoCli') && mcp.includes('resolveVideoShotsRoots'), 'MCP 接 runVideoCli/回图根');
  ok(mcp.includes("command === 'watch'") && mcp.includes("command === 'ask'") && mcp.includes('collectWatchImages'), 'MCP watch/ask 回图复用 collectWatchImages');
  const videoCli = fs.readFileSync(new URL('../src/video-cli.js', import.meta.url), 'utf8');
  ok(videoCli.includes('VIDEO_CLI_TIMEOUTS') && VIDEO_CLI_TIMEOUTS.max === 420000, 'video_cli 超时上限 420s');
  ok(VIDEO_CLI_TIMEOUTS.watch === 240000 && VIDEO_CLI_TIMEOUTS.listen === 360000, 'watch/listen 默认超时');
  ok(VIDEO_CLI_TIMEOUTS.music === 240000 && VIDEO_CLI_TIMEOUTS.identify === 180000, 'music/identify 默认超时');
  ok(VIDEO_CLI_TIMEOUTS.ask === 180000, 'ask 默认超时 180s');
  ok(VIDEO_CLI_TIMEOUTS.clips === 240000, 'clips 默认超时 240s');
  ok(VIDEO_CLI_TIMEOUTS.default === 60000, '其它命令默认 60s');
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`✅ test-video-cli: ${passed} 项断言通过`);
