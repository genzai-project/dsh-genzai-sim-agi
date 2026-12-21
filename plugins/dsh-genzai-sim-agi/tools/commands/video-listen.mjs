#!/usr/bin/env node
// 本地耳朵（只转写，不出图、不写历史）：node video.mjs listen <BV|--local 文件> [参数]
// R7 薄壳：参数/取源/ASR 编排都在 lib/video/{listen,asr,audio}.mjs，这里只打印。
import { runListen, LISTEN_USAGE } from '../lib/video/listen.mjs';

const result = await runListen({
  argv: process.argv.slice(2),
  emit: (line) => console.log(line),
});
for (const error of result.errors || []) console.error(error);
if (result.exitCode === 2) console.error(LISTEN_USAGE);
process.exit(result.exitCode ?? (result.ok ? 0 : 1));
