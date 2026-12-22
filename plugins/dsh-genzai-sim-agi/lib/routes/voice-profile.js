/**
 * @file lib/routes/voice-profile.js
 * @role P80-S4「她的声音」主人控制面：GET /voice/profile（读状态）、POST /voice/profile（上传/替换参考音频、恢复回收站）、
 *       DELETE /voice/profile（删除参考音频，走回收）。
 * @exports createVoiceProfileHandler
 * @note 只认主人：路由外层（register.js 的 API 前缀）负责回环 + 同源 + DSH connection 鉴权；
 *       本 handler 再挡一层角色/渠道令牌（403 CONSOLE_ONLY），并只读写 `<DATA_HOME>/characters/<id>/`。
 *       响应不含绝对路径、不含密钥；参考音频的转写文本只在这里返回（主人面）。
 */
import { isOwnerRequest } from '../capabilities/routes.js';
import { resolveControlledMedia } from '../capabilities/audio-media.js';
import {
  readVoiceProfile, saveVoiceReference, deleteVoiceReference, restoreVoiceReference,
  listRecycledReferences, clearMirliVoice, describeVoiceProfile, VOICE_REF_MAX_BYTES, VOICE_REF_MAX_DURATION_MS, VOICE_ENGINE,
} from '../capabilities/voice-profile.js';
import { sanitizeMirliText } from '../capabilities/mirli-voice.js';

/** base64 的 JSON 请求体要比音频本身大 4/3，再留一点给字段名。 */
const MAX_BODY_BYTES = Math.ceil(VOICE_REF_MAX_BYTES * 1.4) + 64 * 1024;

function parseBody(raw) {
  if (raw && typeof raw === 'object') return raw;
  try { return JSON.parse(String(raw || '{}')); } catch { return null; }
}

function base64ToBuffer(text) {
  const clean = String(text || '').replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
  if (!clean) return null;
  if (!/^[A-Za-z0-9+/=_-]+$/.test(clean)) return null;
  if (Math.ceil((clean.length * 3) / 4) > VOICE_REF_MAX_BYTES) return null;
  try {
    const buf = Buffer.from(clean, 'base64');
    return buf.length ? buf : null;
  } catch { return null; }
}

function fail(json, res, status, code, error, hint) {
  json(res, status, { ok: false, code, error: String(error || code).slice(0, 240), hint: hint ? String(hint).slice(0, 240) : undefined });
}

/**
 * @param {{json:Function, readBody:Function, dataHome:string, workspaceRoot?:string, resolveCharacterId?:Function,
 *          now?:Function, pluginLog?:Function}} deps
 */
export function createVoiceProfileHandler(deps = {}) {
  const { json, readBody, dataHome = '', workspaceRoot = '', resolveCharacterId = (() => ''), now = Date.now, pluginLog = () => {} } = deps;
  if (typeof json !== 'function') throw new Error('createVoiceProfileHandler: 缺少 json');
  if (typeof readBody !== 'function') throw new Error('createVoiceProfileHandler: 缺少 readBody');

  function characterIdFrom(input) {
    const asked = String(input || '').trim();
    if (asked) return asked;
    try { return String(resolveCharacterId() || '').trim(); } catch { return ''; }
  }

  function statusOf(error) {
    const code = String(error?.code || '');
    if (code === 'VOICE_PROFILE_TOO_LARGE') return 413;
    if (code === 'VOICE_PROFILE_NOT_FOUND') return 404;
    if (code === 'VOICE_PROFILE_INVALID_ARGS' || code === 'VOICE_PROFILE_INVALID_ID') return 400;
    if (code === 'VOICE_PROFILE_BAD_AUDIO' || code === 'VOICE_PROFILE_FORMAT' || code === 'VOICE_PROFILE_TOO_LONG') return 400;
    return 500;
  }

  return async function voiceProfileHandler(req, res, url) {
    if (!isOwnerRequest(req)) {
      fail(json, res, 403, 'CONSOLE_ONLY', '仅主人控制台可以管理“她的声音”');
      return;
    }
    if (!dataHome) {
      fail(json, res, 503, 'VOICE_PROFILE_NO_DATA_HOME', '宿主没有数据根，音色档案不可用', '重启 DSH 后再看');
      return;
    }
    const query = (() => { try { return url?.searchParams || new URL('http://127.0.0.1/').searchParams; } catch { return new URL('http://127.0.0.1/').searchParams; } })();

    try {
      if (req.method === 'GET') {
        const characterId = characterIdFrom(query.get('characterId'));
        const reading = readVoiceProfile({ dataHome, characterId });
        const recycled = listRecycledReferences({ dataHome, characterId });
        json(res, 200, {
          ok: true,
          characterId,
          engine: VOICE_ENGINE,
          profile: describeVoiceProfile(reading, { includeReferenceText: true }),
          recycled: recycled.items,
          limits: { maxBytes: VOICE_REF_MAX_BYTES, maxDurationMs: VOICE_REF_MAX_DURATION_MS },
          hint: reading.state === 'configured'
            ? '参考音频只在本机数据目录；用 voice="self" 说话时才会送给本机 Mirli'
            : '上传一段 10–30 秒、干净的人声（WAV/MP3，≤60 秒/≤10MB），再用 CosyVoice3 克隆',
        });
        return;
      }

      if (req.method === 'POST') {
        let raw;
        try { raw = await readBody(req, MAX_BODY_BYTES); } catch (error) {
          const tooLarge = String(error?.code || '') === 'PAYLOAD_TOO_LARGE';
          fail(json, res, tooLarge ? 413 : 400, tooLarge ? 'VOICE_PROFILE_TOO_LARGE' : 'VOICE_PROFILE_BODY', tooLarge ? '请求体过大（参考音频上限 10MB）' : '读取请求体失败', tooLarge ? '裁剪到 60 秒内再上传' : '刷新页面后重试');
          return;
        }
        const body = parseBody(raw);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          fail(json, res, 400, 'VOICE_PROFILE_BODY', '请求体不是合法 JSON 对象', '刷新页面后重试');
          return;
        }
        const action = String(body.action || '').trim().toLowerCase();
        const characterId = characterIdFrom(body.characterId || query.get('characterId'));

        if (action === 'restore') {
          const restored = restoreVoiceReference({ dataHome, characterId, recycledName: body.recycledName, now });
          json(res, 200, { ok: true, characterId, restored: true, profile: restored.profile });
          return;
        }
        if (action === 'clearvoicebinding' || action === 'clear-voice-binding') {
          const cleared = clearMirliVoice({ dataHome, characterId, now });
          const reading = readVoiceProfile({ dataHome, characterId });
          json(res, 200, { ok: true, characterId, cleared: cleared.cleared === true, profile: describeVoiceProfile(reading, { includeReferenceText: true }) });
          return;
        }

        const referenceText = String(body.referenceText ?? '').slice(0, 20000);
        let saved;
        if (typeof body.audioBase64 === 'string' && body.audioBase64.trim()) {
          const buffer = base64ToBuffer(body.audioBase64);
          if (!buffer) {
            fail(json, res, 413, 'VOICE_PROFILE_TOO_LARGE', '参考音频太大或不是合法 base64（上限 10MB）', '裁剪到 60 秒内再上传（WAV 建议 16kHz/单声道）');
            return;
          }
          saved = saveVoiceReference({ dataHome, characterId, buffer, referenceText, now });
        } else if (typeof body.path === 'string' && body.path.trim()) {
          // 主人脚本/命令行路径：只接受受控媒体根内的音频文件（不接受任意绝对路径）。
          const resolved = resolveControlledMedia({
            input: { kind: 'path', path: body.path },
            // 受控媒体根来自宿主装配（不读请求体里的根，避免被指向任意目录）。
            dataHome, workspaceRoot, maxBytes: VOICE_REF_MAX_BYTES,
          });
          if (!resolved.ok) {
            fail(json, res, 400, 'VOICE_PROFILE_PATH_INVALID', '参考音频路径不在允许的媒体根内', '把文件放进 data/{music,video,paint}/、data/capabilities/media/ 或工作区 materials/renders/generate/，或改用页面上传');
            return;
          }
          saved = saveVoiceReference({ dataHome, characterId, srcPath: resolved.absPath, referenceText, now });
        } else {
          fail(json, res, 400, 'VOICE_PROFILE_INVALID_ARGS', '没有收到参考音频', '用页面选择文件上传（audioBase64），或给受控媒体根内的 path');
          return;
        }
        json(res, 200, {
          ok: true,
          characterId,
          replaced: saved.replaced === true,
          profile: saved.profile,
          hint: '已保存参考音频；用 voice="self" 说话时会先在本机 Mirli 建一次克隆音色（不联网、不上传）',
        });
        return;
      }

      if (req.method === 'DELETE') {
        const characterId = characterIdFrom(query.get('characterId'));
        const removed = deleteVoiceReference({ dataHome, characterId });
        json(res, 200, {
          ok: true,
          characterId,
          state: removed.state,
          recycled: Boolean(removed.recycled),
          note: removed.note,
          profile: describeVoiceProfile(readVoiceProfile({ dataHome, characterId }), { includeReferenceText: true }),
        });
        return;
      }

      fail(json, res, 405, 'METHOD_NOT_ALLOWED', '只支持 GET / POST / DELETE（/voice/profile）');
    } catch (error) {
      const code = String(error?.code || 'VOICE_PROFILE_FAILED');
      const status = statusOf(error);
      // 原始异常可能带路径：只写插件日志里的错误码，响应只给人话。
      try { pluginLog(`[voice-profile] 失败：${code}`); } catch { /* 忽略 */ }
      fail(json, res, status, code, status >= 500 ? '音色档案操作失败（已脱敏）' : sanitizeMirliText(error?.message || '音色档案操作失败', 200), error?.hint);
    }
  };
}
