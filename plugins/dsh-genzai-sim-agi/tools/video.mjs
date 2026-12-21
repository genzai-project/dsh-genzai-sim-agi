#!/usr/bin/env node
// 视频 CLI 总入口：node video.mjs <命令> [参数...]
// 只管分发；具体命令在 commands/video-*.mjs。R3：status / watch / library；
// R7：listen（本地耳朵，只转写）；R9：music（标签/人声分离）、identify（指纹/识曲）；
// R4：ask（只从看过的材料取证据 + 1–2 张关键帧，不生成答案）。
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const map = {
  status: ['commands/video-status.mjs', '环境/模型/数据根状态（只读）：[--json]'],
  watch: ['commands/video-watch.mjs', '看片（本地文件或 BV）：<BV|--local 文件名> [--uniform] [--from 05:00] [--to 08:00] [--at 03:29 | --cell 5] [--hd] [--no-strip] [--asr] [--no-asr] [--asr-provider auto|sensevoice|qwen] [--kind speech|music]（--speakers 请用 listen）'],
  listen: ['commands/video-listen.mjs', '只转写（本地耳朵）：<BV|--local 文件名> [--from 05:00] [--to 08:00] [--provider auto|sensevoice|qwen|cloud] [--kind speech|music] [--speakers|--no-speakers] [--json]'],
  ask: ['commands/video-ask.mjs', '问片（只产证据+关键帧，自己回答）：<BV|--local 文件名> "问题" [--from 00:00] [--to 03:00] [--frames 2] [--json] [--no-cache]'],
  clips: ['commands/video-clips.mjs', '高光片段（本地源）：clips <--local 文件名> [--count 3] [--min 15] [--max 45] [--from] [--to] [--no-cover] [--json]；--list / --remove <id>'],
  music: ['commands/video-music.mjs', '音乐标签/材料（BPM/调性/人声/CLAP/事件 + 简介/字幕/Demucs 歌词）：<BV|--local 文件名> [--materials] [--note "听懂了什么"] [--demucs] [--clap] [--from 05:00] [--to 08:00] [--json]'],
  identify: ['commands/video-identify.mjs', '听歌识曲（只传指纹）：<BV|--local 文件名> [--from 05:00] [--to 08:00] [--json]'],
  library: ['commands/video-library.mjs', '本地片库/合集/搜索：library [list|scan|add-watch|tag|collect|collection|search|remove|stats] [--json]；不带子命令=旧 videos/ 列表'],
};

const [cmd, ...rest] = process.argv.slice(2);
if (!cmd || cmd === 'help' || cmd === '-h' || cmd === '--help') {
  console.log('用法: node video.mjs <命令> [参数...]\n');
  console.log('命令:');
  for (const [name, [, desc]] of Object.entries(map)) console.log(`  ${name.padEnd(10)} ${desc}`);
  console.log('\n说明:');
  console.log('  · 看片输出与 bili.mjs watch-video 同词法（标题/UP/SHEET/SUBS/LINES/STATS）');
  console.log('  · 本地视频只认 <数据根>/videos/（不递归、不跟链接）；同名 .srt/.ass/.vtt 自动读');
  console.log('  · listen 用本地耳朵只转写（默认 auto：说话走 SenseVoice、音乐且边车就绪走 Qwen）');
  console.log('  · music 调本地 librosa/CLAP；--demucs 会分离人声再转写（约 20s/70s）');
  console.log('  · identify 用 fpcalc 指纹查 AcoustID（音频不出网；没有 key 时只出指纹）');
  console.log('  · ask 只从「看过的材料」取证据+关键帧，不生成答案；拿到 LINES/FRAME 后自己回答，材料没有就说没有');
  console.log('  · library 不带子命令仍列 videos/ 文件；scan/add-watch/tag/collect/search/remove/stats 是片库操作（删除只进回收站）');
  console.log('  · clips 只剪本地片（B站 先下载到 videos/）；输出 data/video/clips/，删除只进回收站');
  process.exit(cmd ? 0 : 2);
}
const entry = map[cmd];
if (!entry) {
  console.error(`未知命令: ${cmd}\n跑 "node video.mjs help" 看清单。`);
  process.exit(2);
}
const r = spawnSync(process.execPath, [path.join(here, entry[0]), ...rest], { stdio: 'inherit' });
process.exit(r.status ?? 1);
