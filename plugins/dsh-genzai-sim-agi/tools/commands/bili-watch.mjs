#!/usr/bin/env node
// 让 agent 真"看"视频：薄壳。取源/扫描/分镜/字幕/清单/统计/历史都在 `lib/video/*`。
//
// 用法: node bili-watch.mjs <BV> [--uniform] [3x3] [outDir] [--from 05:00] [--to 08:00]
//                             [--keep-mp4] [--max-mb 200] [--substrip 7] [--no-history]
//                             [--burn index|index+time|none] [--pick mid|sharp]
//                             [--budget N] [--max-cells N] [--no-strip] [--subtitle-file 路径]
//                             [--local 文件名] [--list-local] [--no-subtitle]
//
// 2026-12-05（P53-R3）：从 1,053 行拆成薄壳；行为/输出行/退出码与 legacy 副本逐字一致。
//   取源 → lib/video/adapters/{bili,local}.mjs
//   管线 → lib/video/pipeline.mjs（窗口/扫描/分镜/九宫格/字幕/清单/统计/历史）
//   输出词法 → lib/video/output.mjs（debrief/MCP 依赖，别改名）
import { runWatchCli } from '../lib/video/watch-cli.mjs';

const result = await runWatchCli({
  argv: process.argv.slice(2),
  emit: (line) => console.log(line),
});
for (const error of result.errors || []) console.error(error);
process.exit(result.exitCode ?? (result.ok ? 0 : 1));
