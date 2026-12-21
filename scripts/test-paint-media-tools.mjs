// P43-R6：缩略图/首帧/波形命令 + ffmpeg 探测（纯函数 + 注入 runner）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  paintThumbArgs, parsePaintMediaProbe, makePaintThumb, probePaintMedia, paintThumbExt,
} from '../src/paint-media-tools.js';

let pass = 0;
function ok(cond, label) { assert.ok(cond, label); pass += 1; }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-paint-thumbs-'));
const src = path.join(tmp, 'src.png');
fs.writeFileSync(src, Buffer.from('fake'));

try {
  ok(paintThumbExt() === 'jpg', '缩略图扩展名 jpg');

  // 1) 命令拼装
  {
    const imageArgs = paintThumbArgs({ source: src, output: path.join(tmp, 'a.jpg'), mediaType: 'image', size: 320 });
    ok(imageArgs.includes('-i') && imageArgs.includes(src) && imageArgs.includes(path.join(tmp, 'a.jpg')), '图片命令带源/目标');
    ok(imageArgs.some((arg) => String(arg).includes('scale=320:-2')), '图片按宽度缩放');
    const videoArgs = paintThumbArgs({ source: src, output: path.join(tmp, 'v.jpg'), mediaType: 'video', size: 240 });
    ok(videoArgs.includes('-ss') && videoArgs.includes('0.3'), '视频先 seek 首帧');
    const musicArgs = paintThumbArgs({ source: src, output: path.join(tmp, 'm.jpg'), mediaType: 'music', size: 360 });
    ok(musicArgs.some((arg) => String(arg).includes('showwavespic=s=360x135')), '音乐画波形');
    ok(paintThumbArgs({ size: 99999 }).some((arg) => String(arg).includes('scale=1024')), '缩略图宽度封顶 1024');
  }

  // 2) ffmpeg -i 文本解析
  {
    const text = '  Duration: 00:00:02.04, start: 0.000000, bitrate: 1614 kb/s\n'
      + '    Stream #0:0: Video: h264, yuv420p, 832x480, 24 fps, 24 tbr';
    const parsed = parsePaintMediaProbe(text);
    ok(parsed.durationSec === 2.04 && parsed.width === 832 && parsed.height === 480 && parsed.fps === 24, '解析时长/宽高/fps');
    const empty = parsePaintMediaProbe('nothing');
    ok(empty.durationSec === 0 && empty.width === 0 && empty.fps === 0, '解析不到回 0');
    const probe = probePaintMedia({ source: src, ffmpeg: 'ffmpeg-fake', run: () => text });
    ok(probe.durationSec === 2.04, 'probePaintMedia 走注入 runner');
    ok(probePaintMedia({ source: src, ffmpeg: '' }) === null, '没有 ffmpeg 不探测');
  }

  // 3) 生成：成功/缺 ffmpeg/失败/空文件
  {
    const output = path.join(tmp, 'ok.jpg');
    const made = makePaintThumb({
      source: src, output, mediaType: 'image', ffmpeg: 'ffmpeg-fake',
      run: (_bin, _args) => { fs.writeFileSync(output, Buffer.from('jpg')); return ''; },
    });
    ok(made.ok === true && fs.existsSync(output), '缩略图生成成功');
    const missing = makePaintThumb({ source: src, output: path.join(tmp, 'no.jpg'), ffmpeg: '' });
    ok(missing.ok === false && missing.code === 'PAINT_FFMPEG_MISSING', '缺 ffmpeg 给可读错误');
    const failed = makePaintThumb({
      source: src, output: path.join(tmp, 'bad.jpg'), ffmpeg: 'ffmpeg-fake',
      run: () => { const error = new Error('decode error'); throw error; },
    });
    ok(failed.ok === false && failed.code === 'PAINT_THUMB_FAILED', 'ffmpeg 失败不抛');
    const empty = makePaintThumb({
      source: src, output: path.join(tmp, 'empty.jpg'), ffmpeg: 'ffmpeg-fake', run: () => '',
    });
    ok(empty.ok === false && empty.code === 'PAINT_THUMB_EMPTY', '没产物给 PAINT_THUMB_EMPTY');
    const args = makePaintThumb({ source: '', output: '' });
    ok(args.ok === false && args.code === 'PAINT_THUMB_ARGS', '缺参给 PAINT_THUMB_ARGS');
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`✅ test-paint-media-tools：${pass} 项通过`);
