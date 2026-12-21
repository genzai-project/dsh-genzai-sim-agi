#!/usr/bin/env node
// 视频环境/模型/数据根状态（只读）：node video.mjs status [--json]
import { ffmpegInfo } from '../lib/ffmpeg.mjs';
import { listModels, formatBytes } from '../lib/video/models.mjs';
import { videoPaths } from '../lib/video/store.mjs';

const argv = process.argv.slice(2);
const asJson = argv.includes('--json');

const models = listModels();
const ffmpeg = ffmpegInfo();
const paths = (() => {
  try { return videoPaths(); } catch (error) { return { error: String(error?.message ?? error) }; }
})();
const payload = {
  ok: models.ok,
  ffmpeg,
  modelsRoot: models.root,
  pythonHome: models.pythonHome,
  missing: models.missing,
  models: models.models.map((model) => ({
    id: model.id,
    label: model.label,
    ready: model.ready,
    bytes: model.bytes,
    sizeLabel: model.sizeLabel,
    optional: model.optional,
    hint: model.hint,
  })),
  data: paths,
  generatedAt: new Date().toISOString(),
};

if (asJson) {
  console.log(JSON.stringify(payload, null, 2));
} else {
  console.log(`视频模型目录: ${models.root}`);
  console.log(`基础 Python: ${models.pythonHome}`);
  console.log(`ffmpeg: ${ffmpeg.ok ? ffmpeg.path : '没有找到'}`);
  console.log(`模型: ${payload.models.length} 项${models.ok ? '（必需项齐全）' : `（缺 ${models.missing.length} 项）`}`);
  for (const model of payload.models) {
    const tag = model.ready ? '✓' : (model.optional ? '可选未装' : '✗');
    const size = model.bytes > 0 ? ` · ${formatBytes(model.bytes)}` : '';
    console.log(`- ${model.label}: ${tag}${size}`);
    if (!model.ready && model.hint) console.log(`  提示: ${model.hint}`);
  }
  console.log(`分镜缓存: ${paths.activeShots || '(未解析)'}（${paths.mode === 'new' ? '新根' : '旧根'}）`);
  console.log(`本地视频: ${paths.activeVideos || '(未解析)'}`);
  console.log(`观看历史: ${paths.watchHistory || '(未解析)'}`);
}
process.exit(0);
