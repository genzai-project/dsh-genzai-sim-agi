#!/usr/bin/env node
// 听歌识曲（只传指纹）：node video.mjs identify <BV|--local 文件> [--json]
// R9 薄壳：取源/抽音频/指纹/AcoustID 都在 lib/video/{identify,identify-cli}.mjs。
import { runIdentify, IDENTIFY_USAGE } from '../lib/video/identify-cli.mjs';

const result = await runIdentify({
  argv: process.argv.slice(2),
  emit: (line) => console.log(line),
});
for (const error of result.errors || []) console.error(error);
if (result.exitCode === 2) console.error(IDENTIFY_USAGE);
process.exit(result.exitCode ?? (result.ok ? 0 : 1));
