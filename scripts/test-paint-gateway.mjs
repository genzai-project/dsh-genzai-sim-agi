// P38-R2：无界工作台网关客户端（健康/工作流/文生图/改图/放大/下载/错误映射）
import assert from 'node:assert/strict';
import http from 'node:http';
import { createPaintGateway, mapPaintGatewayError, normalizeWorkflow } from '../plugins/dsh-genzai-sim-agi/lib/paint-gateway.js';

let pass = 0;
function ok(cond, label) { assert.ok(cond, label); pass += 1; }

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
let lastEditBody = '';
let lastUpscaleBody = '';
let lastGenerateBody = null;
let lastFreeBody = null;

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    const send = (status, data, type = 'application/json') => {
      res.writeHead(status, { 'content-type': type });
      res.end(type === 'application/json' ? JSON.stringify(data) : data);
    };
    if (req.url === '/health') {
      send(200, { status: 'ok', comfy: { url: 'http://127.0.0.1:8188', reachable: true }, workflows: { count: 2 }, setup: { phase: 'ready' } });
      return;
    }
    if (req.url === '/api/workflows') {
      send(200, {
        workflows: [
          { id: 'image-moss-image', name: 'moss', type: 'image', available: true, variants: [], description: '快' },
          { id: 'image-qwen21', name: 'qwen', type: 'image', available: true, variants: { t2i: {}, edit: {} }, availability: { available: true, problems: [] } },
          { id: 'image-esrgan-upscale', name: 'esrgan', type: 'image', category: 'upscale', hidden: true, available: false },
        ],
      });
      return;
    }
    if (req.url === '/api/setup/status') {
      send(200, {
        ok: true,
        status: {
          phase: 'ready',
          workflows: [
            { id: 'image-moss-image', available: false, problems: [{ message: '缺少模型 moss.safetensors' }] },
            { id: 'image-qwen21', available: true, problems: [] },
            { id: 'image-esrgan-upscale', available: false, problems: [{ message: '缺少模型 esrgan.pth' }] },
          ],
        },
      });
      return;
    }
    if (req.url === '/free') {
      lastFreeBody = JSON.parse(body || '{}');
      send(200, { ok: true });
      return;
    }
    if (req.url === '/v1/images/generations') {
      lastGenerateBody = JSON.parse(body || '{}');
      if (lastGenerateBody.model === 'oom') {
        send(500, { error: 'CUDA out of memory', code: 'comfy_error' });
        return;
      }
      send(200, { created: 1, seed: 7, data: [{ url: 'http://127.0.0.1/files/a.png' }] });
      return;
    }
    if (req.url === '/v1/images/edits') {
      lastEditBody = body;
      send(200, { created: 1, data: [{ url: 'http://127.0.0.1/files/a.png' }] });
      return;
    }
    if (req.url === '/v1/images/upscale') {
      lastUpscaleBody = body;
      send(200, { created: 1, data: [{ url: 'http://127.0.0.1/files/a.png' }] });
      return;
    }
    if (req.url === '/files/a.png') {
      send(200, PNG, 'image/png');
      return;
    }
    send(404, { error: 'not found' });
  });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;
const gateway = createPaintGateway();

try {
  const health = await gateway.health(base);
  ok(health.ok === true && health.comfy.ok === true && health.workflows.count === 2, '健康检查');

  const workflows = await gateway.workflows(base);
  ok(workflows.length === 3, '工作流条数');
  ok(workflows.find((w) => w.id === 'image-qwen21')?.variants.join(',') === 't2i,edit', 'variants 归一');
  ok(workflows.find((w) => w.id === 'image-esrgan-upscale')?.available === false, 'availability 归一');
  ok(workflows.find((w) => w.id === 'image-moss-image')?.available === false, 'setup 扫描缺模型 → 不可用');
  ok(workflows.find((w) => w.id === 'image-qwen21')?.available === true, 'setup 扫描可用 → 可用');
  ok(normalizeWorkflow({ id: 'x', type: 'image', availability: { available: true } })?.available === true, 'normalizeWorkflow');
  ok(normalizeWorkflow({ id: 'x', problems: [{ message: '缺少模型 x' }] })?.problems[0] === '缺少模型 x', '问题对象转可读文本');

  const image = await gateway.generate(base, { model: 'image-moss-image', prompt: '一只猫', size: '512x512', count: 2, seed: 3 });
  ok(image.files.length === 1 && image.files[0].url.endsWith('/files/a.png'), '文生图返回 url');
  ok(lastGenerateBody.model === 'image-moss-image' && lastGenerateBody.n === 2 && lastGenerateBody.response_format === 'url', '文生图请求字段');

  const downloaded = await gateway.download(`${base}/files/a.png`);
  ok(downloaded.buffer.length === PNG.length && downloaded.mime === 'image/png', '下载成片');

  const edited = await gateway.edit(base, {
    model: 'image-qwen21', prompt: '改成赛博朋克', mode: 'edit', size: '1024x1024',
    images: [{ buffer: PNG, mime: 'image/png', filename: 'ref.png' }],
  });
  ok(edited.files.length === 1 && lastEditBody.includes('name="image0"'), '改图 multipart 带 image0');
  ok(lastEditBody.includes('name="mode"') && lastEditBody.includes('edit'), '改图带 mode');

  const up = await gateway.upscale(base, { model: 'image-esrgan-upscale', image: { buffer: PNG, mime: 'image/png' } });
  ok(up.files.length === 1 && lastUpscaleBody.includes('name="image0"'), '放大 multipart 带 image0');

  let oom = null;
  try { await gateway.generate(base, { model: 'oom', prompt: 'x' }); } catch (error) { oom = error; }
  ok(oom?.code === 'PAINT_OOM', 'HTTP 500 OOM 映射');
  const freed = await gateway.free(base, { timeoutMs: 3000 });
  ok(freed.ok === true && lastFreeBody?.unload_models === true && lastFreeBody?.free_memory === true, 'OOM /free 带 unload_models/free_memory');
  const freeDown = await gateway.free('http://127.0.0.1:1', { timeoutMs: 1000 });
  ok(freeDown.ok === false, '/free 连不上不抛（ok:false）');
  ok(mapPaintGatewayError(new Error('timed out')).code === 'PAINT_TIMEOUT', '超时映射');
  ok(mapPaintGatewayError(new Error('fetch failed')).code === 'PAINT_GATEWAY_DOWN', '连不上映射');
  ok(mapPaintGatewayError(new Error("Node 'PathchSageAttentionKJ' not found")).code === 'PAINT_MISSING_NODE', '缺节点映射');
  ok(mapPaintGatewayError(new Error('缺少模型 moss.safetensors')).code === 'PAINT_MISSING_MODEL', '缺模型映射');
} finally {
  await new Promise((resolve) => server.close(resolve));
}

console.log(`✅ test-paint-gateway：${pass} 项通过`);
