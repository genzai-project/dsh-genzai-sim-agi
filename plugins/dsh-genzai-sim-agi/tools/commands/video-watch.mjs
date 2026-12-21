#!/usr/bin/env node
// 通用看片：与 bili.mjs watch-video 同词法；本地片 --local，B站 给 BV。
// R3 薄壳：参数/取源/pipeline 都在 lib/video/*，这里只打印。
import { runWatchCli, WATCH_USAGE } from '../lib/video/watch-cli.mjs';

const result = await runWatchCli({
  argv: process.argv.slice(2),
  emit: (line) => console.log(line),
  usage: WATCH_USAGE.replace('node bili-watch.mjs', 'node video.mjs watch'),
});
for (const error of result.errors || []) console.error(error);
process.exit(result.exitCode ?? (result.ok ? 0 : 1));
