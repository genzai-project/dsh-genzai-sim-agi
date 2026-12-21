/**
 * @file src/music-tool.js
 * @role P54-R14 角色工具 `home_music` 的宿主侧小客户端（读 host.json / 调音乐工具接口）。
 * @exports musicToolHostPath, readMusicToolHost, requestMusicTool
 * @note 纯 IO 小模块：不记 source 正文/token；deep 首次会等 Qwen 加载约 43 秒，所以超时给足。
 */
import fs from 'node:fs';
import path from 'node:path';
import { dataPaths } from './data-home.js';

export function musicToolHostPath(home = '') {
  const base = String(home || '').trim() || dataPaths().home;
  return path.join(String(base || ''), 'music', 'host.json');
}

export function readMusicToolHost(home = '') {
  const file = musicToolHostPath(home);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    throw Object.assign(new Error('音乐工具接口还没准备好：找不到 host.json'), {
      code: 'MUSIC_TOOL_NOT_READY',
      hint: '完全重启 DSH 后会自动生成 data/music/host.json',
    });
  }
  let data;
  try { data = JSON.parse(raw); } catch {
    throw Object.assign(new Error('音乐工具 host.json 不是合法 JSON'), { code: 'MUSIC_TOOL_HOST_INVALID', hint: '重启 DSH 重新生成' });
  }
  const baseUrl = String(data?.baseUrl ?? '').replace(/\/+$/, '');
  const token = String(data?.token ?? '');
  const api = String(data?.api ?? '');
  let parsed;
  try { parsed = new URL(baseUrl); } catch { parsed = null; }
  if (!parsed || parsed.protocol !== 'http:' || !/^127\.0\.0\.1$|^localhost$/i.test(parsed.hostname) || !token || !api) {
    throw Object.assign(new Error('音乐工具接口地址不合法'), { code: 'MUSIC_TOOL_HOST_INVALID', hint: '重启 DSH 重新生成 data/music/host.json' });
  }
  return { baseUrl, token, api };
}

function errorWith(code, message, hint = '') {
  const error = new Error(message);
  error.code = code;
  if (hint) error.hint = hint;
  return error;
}

/**
 * 发一个音乐工具请求。
 * @param {object} opts
 * @param {string} opts.action status|deep|speak|stop
 * @param {object} [opts.body]
 * @param {number} [opts.timeoutMs]
 */
export async function requestMusicTool({ host, action, body = null, timeoutMs = 20000, fetchImpl = globalThis.fetch } = {}) {
  if (!host?.baseUrl || !host?.token || !host?.api) {
    throw errorWith('MUSIC_TOOL_NOT_READY', '音乐工具服务还没就绪', '重启 DSH 后会自动写 host.json');
  }
  if (typeof fetchImpl !== 'function') throw errorWith('MUSIC_TOOL_FETCH', '本进程没有 fetch');
  const method = action === 'status' ? 'GET' : 'POST';
  const url = `${String(host.baseUrl).replace(/\/+$/, '')}${host.api}/${action === 'status' ? 'status' : action}`;
  const res = await fetchImpl(url, {
    method,
    headers: {
      ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      'x-music-token': host.token,
    },
    ...(method === 'POST' ? { body: JSON.stringify(body || {}) } : {}),
    signal: AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || 20000)),
  });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (!res.ok) {
    throw errorWith(data?.code || `HTTP_${res.status}`, String(data?.error || `音乐工具接口返回 ${res.status}`), String(data?.hint || ''));
  }
  if (!data || typeof data !== 'object') throw errorWith('MUSIC_TOOL_BAD_JSON', '音乐工具接口没有返回 JSON');
  if (data.ok === false) {
    throw errorWith(String(data.code || 'MUSIC_TOOL_FAILED'), String(data.error || '音乐工具调用失败'), String(data.hint || ''));
  }
  return data;
}

/** status 摘要 → 模型可读的一行（不返回 token/路径）。 */
export function formatMusicStatus(data = {}) {
  const deep = data.deepListen || {};
  const clap = data.clap || {};
  const tts = data.tts || {};
  const lib = data.library || {};
  const note = data.latestNote;
  const hear = data.hear?.local || null;
  const hearLine = hear
    ? `听音新栈：转写 ${hear.summary?.transcribe || '未知'}（${hear.defaultModel || '无本地默认'}）· 音轨 ${hear.summary?.track || '未知'} · 分离 ${hear.summary?.separate || '未知'} · 分人 ${hear.summary?.diarize || '未知'} · 音乐 ${hear.summary?.music || '未知'}；云端未配置/未核价不自动调用`
    : '';
  return [
    ...(hearLine ? [hearLine] : []),
    `深度听懂：${deep.enabled ? (deep.running ? `运行中（${deep.model || 'Qwen2-Audio'}，显存 ${deep.vramMiB || 0}MiB）` : (deep.installed ? '已装未跑（调用时按需加载）' : '未安装')) : '开关关'}`,
    `CLAP：${clap.ready ? `就绪（${clap.kind || 'clap'}，${clap.sizeLabel || '已装'}）` : '未下载'}`,
    `TTS：${tts.enabled ? '已开（调用时才请求 8765）' : '开关关'}`,
    `曲库：${lib.songs || 0} 首 / 笔记 ${lib.notes || 0} 条 / 已标签 ${lib.tagged || 0}`,
    note ? `最近笔记：${note.title || note.sourceId}（sourceId ${note.sourceId || '—'}）` : '最近笔记：无',
  ].join('；');
}

/** deep 结果 → 多行摘要（描述/分段有上限，避免把长文塞回模型）。 */
export function formatMusicDeep(data = {}, fallbackSource = '') {
  const emotion = data.emotion || null;
  const list = (value) => (Array.isArray(value) ? value.map((item) => item?.label ?? item).filter(Boolean).join(' / ') : '');
  const source = data.source?.title || fallbackSource || data.source?.id || '—';
  return [
    `听懂了（${Number(data.ms) || 0}ms，显存 ${Number(data.vramMiB) || 0}MiB${data.engine ? `，引擎 ${data.engine}${data.model ? ` / ${data.model}` : ''}` : ''}${data.fallbackEngine ? `；新栈不可用已回退 ${data.fallbackEngine}` : ''}）`,
    `源：${source}`,
    data.music?.lyrics ? `歌词：${String(data.music.lyrics).slice(0, 500)}` : '',
    data.music?.tags?.length ? `标签：${data.music.tags.slice(0, 12).join(' / ')}` : '',
    data.engine ? '' : `情绪：${emotion?.label || '—'}`,
    data.engine ? '' : `乐器：${list(data.instruments) || '—'}`,
    data.engine ? '' : `流派：${list(data.genre) || '—'}`,
    data.engine ? '' : `场景：${list(data.scene) || '—'}`,
    data.description ? `描述：${String(data.description).slice(0, 500)}` : '',
    Array.isArray(data.segments) && data.segments.length
      ? `分段：${data.segments.slice(0, 3).map((seg) => String(seg?.text ?? seg)).join(' | ').slice(0, 300)}`
      : '',
  ].filter(Boolean).join('\n');
}

export function formatMusicSpeak(data = {}) {
  return `念好了（${Math.round((Number(data.durationMs) || 0) / 100) / 10}s${data.cached ? '，缓存' : ''}；`
    + `${data.chars || 0} 字${data.truncated ? '，已截断' : ''}）：${data.url || data.path || ''}`;
}

export function formatMusicStop(data = {}) {
  return `已释放 Qwen2-Audio：${data.stopped ? '进程已停' : '本来就没跑'}${data.released ? '；voice 租约已释放' : ''}`;
}

/** 错误 → 文本：带 code/hint；OOM 明确「已退回 CLAP」。 */
export function formatMusicError(error) {
  const code = error?.code ? `（${error.code}）` : '';
  const oomHint = error?.code === 'QWEN_AUDIO_OOM' ? '已退回 CLAP（10 分钟内不重试）' : '';
  return `音乐调用失败${code}：${error?.message ?? error}`
    + `${error?.hint ? `；${error.hint}` : ''}${oomHint ? `；${oomHint}` : ''}`;
}
