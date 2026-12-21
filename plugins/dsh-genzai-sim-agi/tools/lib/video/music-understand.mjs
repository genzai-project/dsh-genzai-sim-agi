/**
 * @file video/music-understand.mjs
 * @role R10 宿主理解：把已组装的材料交给 `modelComplete.complete`，产出 ≤500 字“听懂了什么”并落盘。
 * @exports MUSIC_UNDERSTAND_SYSTEM, UNDERSTAND_MAX_TOKENS, UNDERSTAND_MAX_MATERIALS,
 *          buildUnderstandPrompt, understandMusic
 * @note 只消费调用方给的材料文本（≤8k）；不读用户文件、不联网（模型由宿主 seam 提供）。
 *       笔记脱敏/截断在 music-notes.mjs；失败统一 `{ok:false,code,error,hint}`，不抛。
 *       日志（宿主）只记 code/字数，不记材料/笔记全文。
 */
import {
  MUSIC_NOTE_MAX_CHARS, appendMusicNote, materialsHash, sanitizeNote,
} from './music-notes.mjs';

export const UNDERSTAND_MAX_TOKENS = 900;
export const UNDERSTAND_MAX_MATERIALS = 8000;

export const MUSIC_UNDERSTAND_SYSTEM = [
  '你是 GENZAI 的「听歌理解」助手。只根据用户给的材料，写一段中文笔记，回答“听懂了什么”。',
  '硬规则：',
  '1) 只引用材料里出现的信息；材料没写出的歌名/歌手/发行/年代，一律不猜、不编。',
  '2) 材料没听清或不够，就直接说“没听清/材料里没有”，再把能确认的听感说清楚。',
  '3) 不超过 500 字；直接一段话，不用列表，不用标题。',
  '4) 不写本机路径、URL、token、密钥。',
  '5) 不自称看过视频/听过完整歌曲；只说材料能支持的判断。',
  '6) 不翻译、不改写歌词；材料里没有的英文歌词不要写。UP/歌名只照材料，不改字。',
  '7) 只写一段话；BPM/调性这类参数除非对听感有用，不要罗列。',
].join('\n');

/**
 * 纯函数：给一次理解的 user 内容（材料已由调用方裁剪；这里只兜底长度）。
 * @param {string} materials
 */
export function buildUnderstandPrompt(materials) {
  const text = String(materials ?? '').trim();
  if (!text) return '';
  return text.slice(0, UNDERSTAND_MAX_MATERIALS);
}

/**
 * 跑一次理解并写笔记。
 * @param {object} opts
 * @param {string} opts.materials 已组装材料（≤8k）
 * @param {object} [opts.modelComplete] {complete, available, resolveModel}
 * @param {Function} [opts.deps.complete] 测试注入
 * @returns {Promise<{ok:true,note:string,chars:number,ms:number,duplicate:boolean,model:string,file:string}
 *          |{ok:false,code:string,error:string,hint:string}>}
 */
export async function understandMusic({
  materials = '', sourceId = '', title = '', modelComplete = null,
  notesFile = '', now = Date.now, deps = {},
} = {}) {
  const started = now();
  const text = buildUnderstandPrompt(materials);
  if (!text) {
    return { ok: false, code: 'UNDERSTAND_NO_MATERIALS', error: '没有材料，先跑 video music --materials', hint: '材料只从 B站/本地音乐标签/歌词/识曲来' };
  }
  if (String(materials).trim().length > UNDERSTAND_MAX_MATERIALS) {
    return {
      ok: false,
      code: 'UNDERSTAND_TOO_LONG',
      error: `材料超过 ${UNDERSTAND_MAX_MATERIALS} 字`,
      hint: '先按歌词/简介裁剪材料；宿主不把整段材料塞给模型',
    };
  }
  const complete = deps.complete || modelComplete?.complete;
  if (typeof complete !== 'function') {
    return {
      ok: false, code: 'UNDERSTAND_MODEL_UNAVAILABLE', error: '模型服务不可用',
      hint: '到「文字」页确认本地/云端模型；材料已生成，不丢',
    };
  }
  let raw = '';
  try {
    raw = await complete({
      system: MUSIC_UNDERSTAND_SYSTEM,
      user: text,
      maxTokens: UNDERSTAND_MAX_TOKENS,
      temperature: 0.4,
      task: 'videoMusic',
    });
  } catch (error) {
    const code = String(error?.code || 'UNDERSTAND_FAILED');
    return {
      ok: false, code,
      error: String(error?.message ?? error).slice(0, 300),
      hint: String(error?.hint || (code === 'MODEL_BUDGET' ? '到「用量与额度」调高额度' : '看宿主日志；材料已生成，不丢')).slice(0, 300),
    };
  }
  const note = sanitizeNote(raw, { max: MUSIC_NOTE_MAX_CHARS });
  if (!note) {
    return { ok: false, code: 'MODEL_EMPTY', error: '模型没有返回内容', hint: '重试一次，或换本地/云端模型' };
  }
  const model = (() => {
    try { return String(modelComplete?.resolveModel?.()?.model || '').slice(0, 80); } catch { return ''; }
  })();
  const saved = appendMusicNote({
    sourceId, title, note, model,
    materialsHash: materialsHash(text),
    file: notesFile,
    now,
  });
  if (!saved?.ok) {
    return { ok: false, code: saved?.code || 'MUSIC_NOTE_WRITE_FAILED', error: saved?.error || '笔记保存失败', hint: '检查 data/video/music 可写' };
  }
  return {
    ok: true,
    note,
    chars: note.length,
    ms: Math.max(0, now() - started),
    duplicate: saved.duplicate === true,
    model,
    file: saved.file,
  };
}
