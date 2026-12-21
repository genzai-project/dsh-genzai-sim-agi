/**
 * @file tools/lib/video/asr-audiocpp.mjs
 * @role P76-S4 旧入口 `video_cli listen` 的新本地听音桥：把已抽好的窗口 wav 交给统一听音适配器的 Fun-ASR-Nano（audio.cpp CLI）。
 * @exports transcribeWithAudiocpp, audiocppAsrAvailability
 * @note 只做本地免费调用；失败/未安装/不支持语言返回 {ok:false,code,error,hint} 由 listen 决定回退旧 SenseVoice，不自动上云。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveAudioPaths, transcribeWav, runProcess } from '../../../lib/capabilities/audio-local.js';

export function audiocppAsrAvailability({ paths = resolveAudioPaths({}) } = {}) {
  let cli = false; let model = false;
  try { cli = fs.statSync(paths.cliPath).isFile(); } catch {}
  try { model = fs.statSync(paths.asrModel).isFile(); } catch {}
  return { ready: cli && model, cli, model, cliPath: paths.cliPath, modelPath: paths.asrModel };
}

/**
 * @param {{wavPath:string, language?:string, timeoutMs?:number, run?:Function, paths?:object, now?:Function}} opts
 */
export async function transcribeWithAudiocpp({ wavPath = '', language = 'zh', timeoutMs = 0, run = runProcess, paths = resolveAudioPaths({}), now = Date.now } = {}) {
  const started = now();
  const avail = audiocppAsrAvailability({ paths });
  if (!avail.ready) return { ok: false, provider: 'local-audiocpp', code: 'ASR_AUDIOCPP_NOT_READY', error: '本地听音新栈 Fun-ASR-Nano 未安装或不可用', hint: '可继续用旧 SenseVoice/Qwen 边车；见听音状态' };
  const lang = String(language || 'zh').toLowerCase();
  if (!['auto', 'zh', 'en', 'ja'].includes(lang)) {
    return { ok: false, provider: 'local-audiocpp', code: 'ASR_AUDIOCPP_LANGUAGE', error: `Fun-ASR-Nano 不支持语言 ${language}`, hint: '粤语/韩语请回退旧 SenseVoice' };
  }
  if (!wavPath || !fs.existsSync(String(wavPath))) return { ok: false, provider: 'local-audiocpp', code: 'ASR_AUDIOCPP_NO_WAV', error: '缺少抽好的窗口音频' };
  let tmpDir = '';
  try {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-audiocpp-'));
    if (!path.basename(tmpDir).startsWith('genzai-')) { tmpDir = ''; return { ok: false, provider: 'local-audiocpp', code: 'ASR_AUDIOCPP_TMP', error: '临时目录越界' }; }
    const r = await transcribeWav({ wavPath: String(wavPath), workDir: tmpDir, language: lang, paths, run, timeoutMs: Number(timeoutMs) || paths.asrTimeoutMs, vadFirst: true });
    return {
      ok: true, provider: 'local-audiocpp', model: 'Fun-ASR-Nano-2512', text: String(r.text ?? ''), segments: [],
      lang: lang === 'auto' ? '' : lang, ms: Math.max(0, now() - started), cached: false, cost: null,
      ...(r.source?.vadResult === 'no_speech' ? { noSpeech: true } : {}),
    };
  } catch (error) {
    const code = error?.__capability === true ? error.code : 'ASR_AUDIOCPP_FAILED';
    const map = { CAPABILITY_TIMEOUT: 'ASR_AUDIOCPP_TIMEOUT', CAPABILITY_CANCELLED: 'ASR_AUDIOCPP_CANCELLED', CAPABILITY_NOT_CONFIGURED: 'ASR_AUDIOCPP_NOT_READY', CAPABILITY_MEDIA_INVALID: 'ASR_AUDIOCPP_AUDIO', CAPABILITY_UNAVAILABLE: 'ASR_AUDIOCPP_UNAVAILABLE', CAPABILITY_PROVIDER_ERROR: 'ASR_AUDIOCPP_FAILED' };
    return { ok: false, provider: 'local-audiocpp', code: map[code] || 'ASR_AUDIOCPP_FAILED', error: String(error?.message || '本地 Fun-ASR-Nano 转写失败').slice(0, 200), hint: String(error?.hint || '').slice(0, 240) };
  } finally {
    if (tmpDir && path.basename(tmpDir).startsWith('genzai-audiocpp-')) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
  }
}
