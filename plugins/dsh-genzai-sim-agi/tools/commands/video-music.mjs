#!/usr/bin/env node
// 音乐标签/音乐材料：node video.mjs music <BV|--local 文件> [--demucs] [--clap] [--json]
// R9 薄壳：参数/取源/标签/人声分离都在 lib/video/{music,music-cli}.mjs，这里只打印。
import { runMusic, MUSIC_USAGE } from '../lib/video/music-cli.mjs';

const result = await runMusic({
  argv: process.argv.slice(2),
  emit: (line) => console.log(line),
});
for (const error of result.errors || []) console.error(error);
if (result.exitCode === 2) console.error(MUSIC_USAGE);
process.exit(result.exitCode ?? (result.ok ? 0 : 1));
