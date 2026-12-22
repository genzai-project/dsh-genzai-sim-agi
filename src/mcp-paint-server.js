// 画画 MCP server（stdio）：给角色一个受控的 ComfyUI 入口。
//
// 设计：
// - 只暴露 `paint_status` / `paint_image` / `paint_video` / `paint_music`；不暴露文件系统、命令、QQ。
// - 真正出图/视频/音乐走宿主 DSH 里的独立回环接口（host.json 里的 baseUrl + token）；
//   MCP 子进程没有 DSH 会话 Cookie，所以不直连插件 API。
// - 参考图只接受收件箱/成片目录里的路径；路径校验在宿主 paint-service 里做。
// - 不把提示词/图片正文写日志；错误只回 code/error/hint。
import fs from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

function projectRoot() {
  try {
    const entry = String(process.argv[1] ?? '');
    if (entry) {
      const dir = path.dirname(path.resolve(entry));
      if (path.basename(dir) === 'src') return path.dirname(dir);
    }
  } catch {}
  return process.cwd();
}

function hostFilePath() {
  const explicit = String(process.env.GENZAI_PAINT_HOST || '').trim();
  if (explicit) return explicit;
  const roots = [];
  const dataEnv = String(process.env.GENZAI_DATA || '').trim();
  if (dataEnv) roots.push(dataEnv);
  roots.push(path.join(projectRoot(), 'data'), path.join(projectRoot(), 'state'));
  for (const root of roots) {
    const file = path.join(root, 'paint', 'host.json');
    if (fs.existsSync(file)) return file;
  }
  return path.join(roots[0] || path.join(projectRoot(), 'data'), 'paint', 'host.json');
}

function readHost() {
  const file = hostFilePath();
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch {
    throw Object.assign(new Error('画画接口还没准备好：找不到 host.json，先重启 DSH'), {
      code: 'PAINT_HOST_MISSING', hint: '完全重启 DSH 后会自动生成 data/paint/host.json',
    });
  }
  let data;
  try { data = JSON.parse(raw); } catch {
    throw Object.assign(new Error('画画接口的 host.json 不是合法 JSON'), { code: 'PAINT_HOST_INVALID', hint: '重启 DSH 重新生成' });
  }
  const baseUrl = String(data?.baseUrl ?? '').replace(/\/+$/, '');
  const token = String(data?.token ?? '');
  let url;
  try { url = new URL(baseUrl); } catch { url = null; }
  if (!url || url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '::1'].includes(url.hostname) || !token) {
    throw Object.assign(new Error('画画接口地址/令牌无效'), { code: 'PAINT_HOST_INVALID', hint: '只接受本机回环 + 令牌；重启 DSH 重新生成' });
  }
  return { baseUrl, token, api: String(data?.api || '/dsh-genzai-sim-agi/paint-api').replace(/\/+$/, '') };
}

async function request(method, suffix, body, timeoutMs = 20 * 60 * 1000) {
  const host = readHost();
  const response = await fetch(`${host.baseUrl}${host.api}${suffix}`, {
    method,
    headers: {
      'x-paint-token': host.token,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  let data;
  try { data = await response.json(); } catch {
    throw Object.assign(new Error(`画画接口返回的不是 JSON（HTTP ${response.status}）`), { code: 'PAINT_BAD_RESPONSE' });
  }
  if (!response.ok) {
    throw Object.assign(new Error(String(data?.error || `画画接口 HTTP ${response.status}`)), {
      code: String(data?.code || 'PAINT_HTTP'), hint: String(data?.hint || ''),
    });
  }
  if (data?.ok === false) {
    throw Object.assign(new Error(String(data?.error || '画画失败')), {
      code: String(data?.code || 'PAINT_FAILED'), hint: String(data?.hint || ''),
      retryAfterMs: Number(data?.retryAfterMs) || 0,
    });
  }
  return data;
}

function fail(error) {
  const code = String(error?.code || 'PAINT_FAILED');
  const hint = String(error?.hint || '');
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({ ok: false, code, error: String(error?.message ?? error).slice(0, 800), ...(hint ? { hint } : {}) }, null, 2),
    }],
    isError: true,
  };
}

const server = new McpServer({ name: 'paint', version: '0.2.0-p43' });

const okResult = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });
const imageRatio = z.enum(['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3']);

server.tool(
  'paint_status',
  '只读画画状态：服务/网关/ComfyUI、图片/视频/音乐可用性、工作流、队列/进度、今日用量、最近成片/参考图；detail=true 才回原始全量。',
  {
    detail: z.boolean().optional().describe('true=回原始全量（排障用）'),
  },
  async ({ detail } = {}) => {
    try {
      const data = await request('GET', detail === true ? '/status?view=full' : '/status', undefined, 15_000);
      return okResult(data);
    } catch (error) { return fail(error); }
  },
);

server.tool(
  'paint_image',
  '生成/编辑图片：kind=text2img 文生图、edit 改图、inpaint 局部重绘、outpaint 扩图、remove 元素移除、angle 转角度、upscale 放大。mask 只填收件箱/成片里的黑白 PNG；images 最多 8 张。返回成片路径/尺寸/耗时。',
  {
    kind: z.enum(['text2img', 'image', 'edit', 'inpaint', 'outpaint', 'remove', 'angle', 'upscale']).optional().describe('默认 text2img'),
    prompt: z.string().optional().describe('画面描述/改图要求；文生图必填'),
    negative: z.string().optional().describe('负面词；留空用默认'),
    images: z.array(z.string()).max(8).optional().describe('参考图/原图路径（收件箱或成片目录内）'),
    mask: z.string().optional().describe('重绘/移除用的黑白蒙版（PNG，和原图同尺寸）'),
    model: z.string().optional().describe('工作流/模型名；留空按默认选'),
    mode: z.string().optional().describe('工作流模式（通常留空）'),
    size: z.string().optional().describe('尺寸，如 1024x1024'),
    ratio: imageRatio.optional().describe('比例；和 size 二选一'),
    count: z.number().int().min(1).max(4).optional().describe('生成张数 1–4'),
    seed: z.number().int().optional().describe('随机种子'),
    scale: z.number().min(1).max(4).optional().describe('放大倍数（upscale）'),
    style: z.string().optional().describe('风格预设 id：realistic/watercolor/cyberpunk/pixel/chinese/anime/oil/minimal'),
    outpaint: z.object({ left: z.number().optional(), top: z.number().optional(), right: z.number().optional(), bottom: z.number().optional() }).optional().describe('扩图四方向像素；至少一边 >0'),
    angle: z.object({ horizontal: z.number().optional(), pitch: z.number().optional(), distance: z.number().optional(), mode: z.enum(['scene', 'character']).optional() }).optional().describe('转角度滑杆：水平 0–360、俯仰 -30~60、远近 1–10'),
    autoUpscale: z.boolean().optional().describe('单张成片出完再自动放大一次 2x'),
    params: z.record(z.string(), z.any()).optional().describe('额外参数（少数工作流用）'),
    commandId: z.string().optional().describe('主循环命令 id；用于回写定位/幂等'),
  },
  async (args = {}) => {
    try {
      const body = { ...args };
      if (body.ratio && !body.size) body.size = body.ratio;
      delete body.ratio;
      if (body.kind === 'image') body.kind = 'image';
      const data = await request('POST', '/generate', body);
      return okResult(data);
    } catch (error) { return fail(error); }
  },
);

server.tool(
  'paint_video',
  '生成视频：有 image 就图生视频，没有就先出首帧再动画。engine=auto 时空闲的本地引擎优先（ComfyUI 可达且不忙用 ComfyUI，否则 Tela 就绪就用 Tela）；ComfyUI 480p、2–5 秒；Tela H3 可带生成的声音、1–8 秒（32 对齐尺寸，如 640x384）。单条排队，不自动杀别的进程。返回 .mp4 路径/时长/耗时。',
  {
    engine: z.enum(['auto', 'comfyui', 'tela']).optional().describe('视频引擎：auto（默认，空闲本地引擎优先）/ comfyui / tela'),
    prompt: z.string().optional().describe('画面/运动描述；有首帧时也要写运动'),
    image: z.string().optional().describe('首帧图路径（收件箱或成片目录内）'),
    seconds: z.number().int().min(1).max(8).optional().describe('秒数：ComfyUI 2–5（默认 3）；Tela 1–8（默认 39 帧≈1.625 秒）'),
    size: z.string().optional().describe('尺寸，如 832x480（ComfyUI）/ 640x384（Tela，宽高需 32 对齐）'),
    ratio: imageRatio.optional().describe('比例；和 size 二选一'),
    negative: z.string().optional().describe('负面词'),
    style: z.string().optional().describe('风格预设 id'),
    seed: z.number().int().optional().describe('随机种子'),
    commandId: z.string().optional().describe('主循环命令 id'),
  },
  async (args = {}) => {
    try {
      const body = {
        kind: 'video',
        ...(args.engine ? { engine: args.engine } : {}),
        prompt: args.prompt,
        ...(args.image ? { images: [args.image] } : {}),
        ...(args.seconds ? { seconds: args.seconds } : {}),
        ...(args.size || args.ratio ? { size: args.size || args.ratio } : {}),
        ...(args.negative ? { negative: args.negative } : {}),
        ...(args.style ? { style: args.style } : {}),
        ...(args.seed ? { seed: args.seed } : {}),
        ...(args.commandId ? { commandId: args.commandId } : {}),
      };
      const data = await request('POST', '/generate', body);
      return okResult(data);
    } catch (error) { return fail(error); }
  },
);

server.tool(
  'paint_music',
  '生成音乐：默认纯音乐，也能带歌词（[Verse]/[Chorus] 两段）。30–300 秒（默认 60）、单首排队。返回 .flac 路径/时长/耗时。',
  {
    tags: z.string().optional().describe('风格/标签，如“温柔女声、钢琴、夜空”'),
    style: z.string().optional().describe('tags 的别名；二选一'),
    lyrics: z.string().optional().describe('歌词，必须含 [Verse] 和 [Chorus]；纯音乐留空'),
    instrumental: z.boolean().optional().describe('纯音乐；默认 true'),
    duration: z.number().int().min(30).max(300).optional().describe('时长 30–300 秒，默认 60'),
    bpm: z.number().int().min(30).max(300).optional().describe('速度 BPM，默认 120'),
    language: z.string().optional().describe('歌词语言，如 zh/en；默认 zh'),
    keyscale: z.string().optional().describe('调性，如 E minor'),
    gender: z.string().optional().describe('人声性别 male/female'),
    seed: z.number().int().optional().describe('随机种子'),
    commandId: z.string().optional().describe('主循环命令 id'),
  },
  async (args = {}) => {
    try {
      const body = {
        kind: 'music',
        prompt: String(args.tags || args.style || '').trim(),
        ...(args.lyrics ? { lyrics: args.lyrics } : {}),
        ...(args.instrumental !== undefined ? { instrumental: args.instrumental } : {}),
        ...(args.duration ? { duration: args.duration } : {}),
        ...(args.bpm ? { bpm: args.bpm } : {}),
        ...(args.language ? { language: args.language } : {}),
        ...(args.keyscale ? { keyscale: args.keyscale } : {}),
        ...(args.gender ? { gender: args.gender } : {}),
        ...(args.seed ? { seed: args.seed } : {}),
        ...(args.commandId ? { commandId: args.commandId } : {}),
      };
      const data = await request('POST', '/generate', body);
      return okResult(data);
    } catch (error) { return fail(error); }
  },
);

await server.connect(new StdioServerTransport());
