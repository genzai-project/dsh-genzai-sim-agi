// R30：B站 专用 bili_cli——命令/参数边界、实际 help、preset 不再挂 fs/pwsh。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  BILI_CLI_COMMANDS, normalizeBiliCliArgs, runBiliCli,
} from '../src/bili-cli.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

try {
  ok(BILI_CLI_COMMANDS.includes('video') && BILI_CLI_COMMANDS.includes('share-dynamic'), '命令白名单含看视频/分享');
  ok(normalizeBiliCliArgs(['--dry', 'BV1xx']).ok === true, '普通参数通过');
  ok(normalizeBiliCliArgs('x').ok === false, '非数组参数拒绝');
  ok(normalizeBiliCliArgs(['a\nb']).ok === false, '换行参数拒绝');
  ok(normalizeBiliCliArgs(['x'.repeat(501)]).ok === false, '超长参数拒绝');
  ok(normalizeBiliCliArgs(Array.from({ length: 31 }, () => 'a')).ok === false, '参数过多拒绝');
  const bad = await runBiliCli('rm-rf', []);
  ok(bad.ok === false && bad.code === 'BILI_CLI_COMMAND', '未知命令拒绝');

  const help = await runBiliCli('help', [], { timeoutMs: 15000 });
  ok(help.ok === true && help.exitCode === 0 && String(help.stdout).includes('bili.mjs'), 'bili_cli help 可执行', JSON.stringify(help).slice(0, 300));
  // P47-R5：help 要能教新默认（分镜）与本地视频入口；命令白名单不新增命令。
  ok(String(help.stdout).includes('watch-video') && String(help.stdout).includes('--uniform'), 'help 提到 --uniform 旧路');
  ok(String(help.stdout).includes('--local') && String(help.stdout).includes('--list-local'), 'help 提到本地视频入口');
  ok(BILI_CLI_COMMANDS.includes('watch-video') && BILI_CLI_COMMANDS.includes('debrief'), '看视频仍是两条命令');
  ok(!BILI_CLI_COMMANDS.includes('local-video'), '没有新增本地视频命令');
  // P53-R3：新增 video_cli 不动 bili_cli 的命令清单（45 条）。
  ok(BILI_CLI_COMMANDS.length === 45, `bili_cli 命令清单不变（${BILI_CLI_COMMANDS.length} 条）`);
  ok(!BILI_CLI_COMMANDS.includes('video_cli') && !BILI_CLI_COMMANDS.includes('status'), 'video_cli 的命令不混进 bili_cli');

  const yml = fs.readFileSync(new URL('../dsh/agent-presets/genzai-bili/agent.cordis.yml', import.meta.url), 'utf8');
  ok(!/dsh-tool-fs|dsh-tool-pwsh/.test(yml), 'B站 preset 不再挂 fs/pwsh');
  ok(yml.includes('bili_cli'), 'B站 preset 指向 bili_cli');
  const mcp = fs.readFileSync(new URL('../src/mcp-snowluma-safe.js', import.meta.url), 'utf8');
  ok(mcp.includes("'bili_cli'") && mcp.includes('runBiliCli'), 'MCP 注册 bili_cli');
} finally {
  // no temp files
}

if (failures) {
  console.error(`\n❌ test-bili-cli 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-bili-cli 通过');
