// P43-R2：画画多媒材纯归一（kind/尺寸/张数/种子/扩图/角度/蒙版）+ 8 个风格
import assert from 'node:assert/strict';
import {
  normalizePaintKind, paintMediaTypeOf, paintKindLabel,
  normalizePaintSize, normalizePaintCount, normalizePaintSeed,
  normalizePaintOutpaint, normalizePaintAngle, validatePaintMask, normalizePaintCommand,
} from '../src/paint-media.js';
import { PAINT_STYLES, paintStyleById, applyPaintStyle } from '../src/paint-styles.js';
import { paintVideoExt, paintAudioExt, normalizeMusicDuration, validateMusicLyrics } from '../src/paint-media.js';

let pass = 0;
function ok(cond, label) { assert.ok(cond, label); pass += 1; }

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const JPEG = Buffer.concat([
  Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x02, 0x00, 0x03,
    0x01, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  ]),
  Buffer.alloc(24),
]);

// kind
ok(normalizePaintKind('text2img') === 'image', 'text2img → image');
ok(normalizePaintKind('IMG2IMG') === 'edit', 'img2img → edit');
ok(normalizePaintKind('inpaint') === 'inpaint', 'inpaint 保留');
ok(normalizePaintKind('outpaint') === 'outpaint', 'outpaint 保留');
ok(normalizePaintKind('remove') === 'remove', 'remove 保留');
ok(normalizePaintKind('angle') === 'angle', 'angle 保留');
ok(normalizePaintKind('video') === 'video', 'video 保留');
ok(normalizePaintKind('music') === 'music', 'music 保留');
ok(normalizePaintKind('3d') === null, '未知 kind → null');
ok(paintMediaTypeOf('inpaint') === 'image', 'inpaint 属图片');
ok(paintMediaTypeOf('video') === 'video', 'video 属视频');
ok(paintMediaTypeOf('music') === 'music', 'music 属音乐');
ok(paintKindLabel('inpaint') === '局部重绘', 'kind 中文名');
ok(paintVideoExt('video/webm') === 'webm', '视频 mime → webm');
ok(paintVideoExt('video/unknown') === 'mp4', '未知视频 mime → mp4');
ok(paintAudioExt('audio/wav') === 'wav' && paintAudioExt('audio/unknown') === 'flac', '音频 mime → 扩展名');
ok(normalizeMusicDuration(10) === 30 && normalizeMusicDuration(120) === 120 && normalizeMusicDuration(999) === 300, '音乐时长 30–300');
{
  const okLyrics = validateMusicLyrics('[Verse]\n一句\n[Chorus]\n两句', { instrumental: false });
  ok(okLyrics.ok === true && /Verse/.test(okLyrics.lyrics), '歌词格式通过');
  const missing = validateMusicLyrics('', { instrumental: false });
  ok(missing.ok === false && missing.code === 'PAINT_LYRICS_REQUIRED', '缺歌词拒绝');
  const format = validateMusicLyrics('随便写写', { instrumental: false });
  ok(format.ok === false && format.code === 'PAINT_LYRICS_FORMAT', '歌词格式拒绝');
  const instrumental = validateMusicLyrics('随便', { instrumental: true });
  ok(instrumental.ok === true && instrumental.lyrics === '', '纯音乐忽略歌词');
}

// size
{
  const a = normalizePaintSize('1024x1024', { maxSide: 1024 });
  ok(a.width === 1024 && a.height === 1024, '1024x1024');
  const b = normalizePaintSize('16:9', { maxSide: 1024 });
  ok(b.width === 1024 && b.height === 576, '16:9 长边 1024');
  const c = normalizePaintSize('9:16', { maxSide: 1024 });
  ok(c.width === 576 && c.height === 1024, '9:16 长边 1024');
  const d = normalizePaintSize('2048x2048', { maxSide: 1024 });
  ok(d.width === 1024 && d.height === 1024, '超长边夹紧');
  const e = normalizePaintSize({ width: 900, height: 600 }, { maxSide: 1024 });
  ok(e.width === 896 && e.height === 608, '对象尺寸按 16 对齐');
  const f = normalizePaintSize('瞎写', { fallbackSide: 768 });
  ok(f.width === 768 && f.height === 768, '非法尺寸回默认');
}

// count / seed
ok(normalizePaintCount(0) === 1 && normalizePaintCount(9) === 4 && normalizePaintCount(2.4) === 2, '张数 1–4');
ok(normalizePaintSeed(-5) === 0 && normalizePaintSeed(123.9) === 124 && normalizePaintSeed(99999999999) === 2147483647, '种子归一');

// outpaint
{
  const out = normalizePaintOutpaint({ right: 256 }, { sourceWidth: 512, sourceHeight: 512 });
  ok(out.ok === true && out.outputWidth === 768 && out.outputHeight === 512, '右扩 256 → 768×512');
  ok(out.params.megapixels === 0.393, '扩图 megapixels');
  const zero = normalizePaintOutpaint({}, { sourceWidth: 512, sourceHeight: 512 });
  ok(zero.ok === false && zero.code === 'PAINT_OUTPAINT_PARAMS', '四边全 0 拒绝');
  const noSrc = normalizePaintOutpaint({ right: 10 }, {});
  ok(noSrc.ok === false && noSrc.code === 'PAINT_OUTPAINT_NO_SOURCE', '缺原图拒绝');
  const big = normalizePaintOutpaint({ left: 2048, top: 2048, right: 2048, bottom: 2048 }, { sourceWidth: 1000, sourceHeight: 1000 });
  ok(big.ok === true && big.megapixels <= 4 && big.clamped === true, '超 4MP 夹紧');
  const tooBig = normalizePaintOutpaint({ right: 10 }, { sourceWidth: 3000, sourceHeight: 3000 });
  ok(tooBig.ok === false && tooBig.code === 'PAINT_OUTPAINT_TOO_LARGE', '原图超 4MP 拒绝');
}

// angle
{
  const a = normalizePaintAngle({ horizontal: 45, pitch: -10, distance: 7.5, mode: 'character' });
  ok(a.horizontal === 45 && a.pitch === -10 && a.distance === 7.5 && a.mode === 'character', '角度正常');
  const b = normalizePaintAngle({ horizontal: 400, pitch: -40, distance: 20 });
  ok(b.horizontal === 360 && b.pitch === -30 && b.distance === 10 && b.clamped === true, '角度超范围夹紧');
  const c = normalizePaintAngle({});
  ok(c.horizontal === 0 && c.pitch === 0 && c.distance === 5 && c.mode === 'scene', '角度默认');
}

// mask
{
  const good = validatePaintMask(PNG, { sourceWidth: 1, sourceHeight: 1 });
  ok(good.ok === true && good.mime === 'image/png', 'PNG 蒙版通过');
  const mismatch = validatePaintMask(PNG, { sourceWidth: 2, sourceHeight: 2 });
  ok(mismatch.ok === false && mismatch.code === 'PAINT_MASK_MISMATCH', '尺寸不一致拒绝');
  const jpeg = validatePaintMask(JPEG, { sourceWidth: 3, sourceHeight: 2 });
  ok(jpeg.ok === false && jpeg.code === 'PAINT_MASK_INVALID', 'JPEG 蒙版拒绝');
  const empty = validatePaintMask(Buffer.alloc(0));
  ok(empty.ok === false && empty.code === 'PAINT_MASK_INVALID', '空蒙版拒绝');
}

// command payload v2（P43-R5）
{
  const plain = normalizePaintCommand({});
  ok(plain.ok === true && plain.kind === 'image' && plain.mediaType === 'image', '命令：空 payload 默认文生图');
  const alias = normalizePaintCommand({ kind: 'text2img' });
  ok(alias.ok === true && alias.kind === 'image', '命令：text2img → image');
  const video = normalizePaintCommand({ kind: 'video' });
  ok(video.ok === true && video.kind === 'video' && video.mediaType === 'video', '命令：视频');
  const mime = normalizePaintCommand({ media: 'video/mp4' });
  ok(mime.ok === true && mime.kind === 'video', '命令：media=video/mp4');
  const audio = normalizePaintCommand({ media: 'audio/flac' });
  ok(audio.ok === true && audio.kind === 'music' && audio.mediaType === 'music', '命令：audio/flac → 音乐');
  const movie = normalizePaintCommand({ kind: 'movie' });
  ok(movie.ok === false && movie.code === 'PAINT_KIND_UNKNOWN', '命令：movie 不是 kind');
  const mediaMovie = normalizePaintCommand({ media: 'movie' });
  ok(mediaMovie.ok === true && mediaMovie.kind === 'video', '命令：media=movie → 视频');
  const inpaint = normalizePaintCommand({ kind: 'inpaint', media: 'image' });
  ok(inpaint.ok === true && inpaint.kind === 'inpaint' && inpaint.mediaType === 'image', '命令：重绘 + 图片');
  const mismatch = normalizePaintCommand({ kind: 'image', media: 'video' });
  ok(mismatch.ok === false && mismatch.code === 'PAINT_KIND_MISMATCH', '命令：media/kind 对不上拒绝');
  const threeD = normalizePaintCommand({ kind: '3d' });
  ok(threeD.ok === false && threeD.code === 'PAINT_MEDIA_UNSUPPORTED', '命令：3D 拒收');
  const threeDMedia = normalizePaintCommand({ media: 'model/3d' });
  ok(threeDMedia.ok === false && threeDMedia.code === 'PAINT_MEDIA_UNSUPPORTED', '命令：media 带 3d 拒收');
  const unknownMedia = normalizePaintCommand({ media: 'hologram' });
  ok(unknownMedia.ok === false && unknownMedia.code === 'PAINT_MEDIA_UNKNOWN', '命令：未知媒体拒绝');
  const unknownKind = normalizePaintCommand({ kind: 'nope' });
  ok(unknownKind.ok === false && unknownKind.code === 'PAINT_KIND_UNKNOWN', '命令：未知 kind 拒绝');
}

// styles
ok(PAINT_STYLES.length === 8, '8 个风格预设');
ok(paintStyleById('watercolor')?.label === '水彩', '按 id 取风格');
ok(paintStyleById('nope') === null, '未知风格 → null');
{
  const applied = applyPaintStyle('watercolor', { prompt: '一只鲸鱼', negative: 'low quality' });
  ok(applied.ok === true && /watercolor/.test(applied.prompt) && /low quality, photo/.test(applied.negative), '风格拼进提示词/负面词');
  const empty = applyPaintStyle('', { prompt: 'x', negative: 'y' });
  ok(empty.ok === true && empty.prompt === 'x' && empty.negative === 'y' && empty.style === '', '空风格不改写');
  const bad = applyPaintStyle('nope', { prompt: 'x' });
  ok(bad.ok === false && bad.code === 'PAINT_STYLE_UNKNOWN', '未知风格给稳定错误');
}

console.log(`✅ test-paint-media：${pass} 项通过`);
