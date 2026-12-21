// P38-R2：画画配置归一/工作流选型/输出命名/错误对象（纯逻辑）
import assert from 'node:assert/strict';
import {
  DEFAULT_PAINT_CONFIG, normalizePaintConfig, paintConfigFrom, isLoopbackPaintUrl,
  choosePaintModel, outputFileName, paintError, formatPaintDuration,
} from '../plugins/dsh-genzai-sim-agi/lib/paint.js';

let pass = 0;
function ok(cond, label) { assert.ok(cond, label); pass += 1; }

ok(DEFAULT_PAINT_CONFIG.gatewayUrl === 'http://127.0.0.1:8190', '默认网关 8190');
ok(DEFAULT_PAINT_CONFIG.outputDir.includes('chengping'), '默认成片目录');
ok(DEFAULT_PAINT_CONFIG.inboxDir.includes('zichang'), '默认参考图目录');

ok(isLoopbackPaintUrl('http://127.0.0.1:8190') === true, '回环 127');
ok(isLoopbackPaintUrl('http://localhost:8190') === true, '回环 localhost');
ok(isLoopbackPaintUrl('http://192.168.1.2:8190') === false, '拒绝局域网');
ok(isLoopbackPaintUrl('https://example.com') === false, '拒绝公网');
ok(isLoopbackPaintUrl('not a url') === false, '拒绝坏 URL');

const weird = normalizePaintConfig({
  gatewayUrl: 'http://192.168.1.2:8190',
  comfyUrl: 'ftp://127.0.0.1',
  outputDir: 'C:\\',
  inboxDir: '',
  timeoutMs: 1,
  queueWaitMs: 99999999,
  maxQueue: 99,
  maxReferenceImages: 99,
  maxImageSide: 99999,
  retryMaxSide: 1,
  autoStart: 'yes',
  qqAutoSave: 'no',
  defaultModels: { image: 'x' },
});
ok(weird.gatewayUrl === DEFAULT_PAINT_CONFIG.gatewayUrl, '非法网关回默认');
ok(weird.comfyUrl === DEFAULT_PAINT_CONFIG.comfyUrl, '非法 Comfy 回默认');
ok(weird.outputDir === DEFAULT_PAINT_CONFIG.outputDir, '盘符根回默认');
ok(weird.inboxDir === DEFAULT_PAINT_CONFIG.inboxDir, '空收件箱回默认');
ok(weird.timeoutMs === 60000, '超时下限');
ok(weird.queueWaitMs === 300000, '排队上限');
ok(weird.maxQueue === 10, '队列上限');
ok(weird.maxReferenceImages === 8, '参考图上限');
ok(weird.maxImageSide === 2048, '图片边长上限');
ok(weird.retryMaxSide === 512, '重试边长下限');
ok(weird.autoStart === true, '非布尔 autoStart 回默认');
ok(weird.qqAutoSave === true, '非布尔 qqAutoSave 回默认');
ok(weird.defaultModels.image === 'x' && weird.defaultModels.edit === DEFAULT_PAINT_CONFIG.defaultModels.edit, '模型合并');

const fromFull = paintConfigFrom({ subsystems: { paint: { gatewayUrl: 'http://127.0.0.1:9000', autoStart: false } } });
ok(fromFull.gatewayUrl === 'http://127.0.0.1:9000' && fromFull.autoStart === false, '从整份配置取 paint 块');

const workflows = [
  { id: 'image-moss-image', type: 'image', category: '', available: true, variants: [] },
  { id: 'image-qwen21', type: 'image', category: '', available: true, variants: ['t2i', 'edit'] },
  { id: 'image-esrgan-upscale', type: 'image', category: 'upscale', available: true, variants: [] },
  { id: 'image-seedvr2-upscale', type: 'image', category: 'upscale', available: false, variants: [] },
];
ok(choosePaintModel({ kind: 'image', workflows, config: DEFAULT_PAINT_CONFIG }).model === 'image-moss-image', '文生图首选 MOSS');
ok(choosePaintModel({ kind: 'edit', workflows, config: DEFAULT_PAINT_CONFIG }).model === 'image-qwen21', '改图首选 Qwen');
ok(choosePaintModel({ kind: 'upscale', workflows, config: DEFAULT_PAINT_CONFIG }).model === 'image-esrgan-upscale', '放大首选 ESRGAN');
ok(choosePaintModel({ kind: 'image', requested: 'image-qwen21', workflows, config: DEFAULT_PAINT_CONFIG }).model === 'image-qwen21', '请求的可用就用');
ok(choosePaintModel({ kind: 'image', requested: 'nope', workflows, config: DEFAULT_PAINT_CONFIG }).reason === 'fallback', '请求不可用回退');
ok(choosePaintModel({ kind: 'edit', workflows: [], config: DEFAULT_PAINT_CONFIG }) === null, '没有可用工作流返回 null');
ok(choosePaintModel({ kind: 'upscale', workflows: [{ id: 'x', type: 'image', category: 'upscale', available: false }], config: DEFAULT_PAINT_CONFIG }) === null, '不可用放大不选');

ok(outputFileName({ character: '小明', seq: 7, ext: 'png' }) === '小明_007.png', '输出命名');
ok(outputFileName({ character: '', seq: 1, ext: 'jpg' }) === 'GENZAI_001.jpg', '空角色回退');
ok(outputFileName({ character: 'a/b:c', seq: 1, ext: 'png' }) === 'a b c_001.png', '非法字符清洗');

const err = paintError('PAINT_TEST', '坏了', '重试');
ok(err.code === 'PAINT_TEST' && err.hint === '重试', '错误三件套');
ok(formatPaintDuration(500) === '500ms' && formatPaintDuration(1500) === '1.5s', '耗时可读');

console.log(`✅ test-paint-pure：${pass} 项通过`);
