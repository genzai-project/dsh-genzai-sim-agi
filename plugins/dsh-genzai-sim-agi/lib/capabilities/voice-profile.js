/**
 * @file lib/capabilities/voice-profile.js
 * @role P80-S4「她的声音」音色档案：`<DATA_HOME>/characters/<id>/voice-profile.json` + `<id>/voice/ref-*.wav`。
 *       只存**相对数据根**的引用路径；参考音频 ≤60 秒 / ≤10MB，WAV/MP3 按文件头校验；替换与删除都走回收（可恢复）。
 * @exports VOICE_PROFILE_SCHEMA_VERSION, VOICE_PROFILE_FILE, VOICE_REF_MAX_BYTES, VOICE_REF_MAX_DURATION_MS,
 *          VOICE_ENGINE, VOICE_STATES, voiceProfileError, validateCharacterId, voiceProfilePaths,
 *          probeReferenceAudio, readVoiceProfile, saveVoiceReference, deleteVoiceReference,
 *          restoreVoiceReference, listRecycledReferences, resolveVoiceReference,
 *          attachMirliVoice, clearMirliVoice, describeVoiceProfile
 * @note 本模块只碰 `<DATA_HOME>/characters/<id>/` 下的文件；不读别的角色、不写 `data/` 之外的路径。
 *       错误文案与返回摘要都不含绝对路径、不含被合成的正文；参考音频的转写文本只在主人控制面返回。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { parseWavInfo } from './voice-local.js';

export const VOICE_PROFILE_SCHEMA_VERSION = 1;
export const VOICE_PROFILE_FILE = 'voice-profile.json';
export const VOICE_DIR_NAME = 'voice';
export const VOICE_RECYCLE_NAME = 'recycle';
/** 单个参考音频上限（主人选一段干净的人声即可；太长的参考并不会更好）。 */
export const VOICE_REF_MAX_BYTES = 10 * 1024 * 1024;
export const VOICE_REF_MAX_DURATION_MS = 60000;
/** 当前唯一支持的克隆引擎（适配器模型 id）；以后换模型只改这里与 manifest。 */
export const VOICE_ENGINE = 'mirli-cosyvoice3';
export const VOICE_STATES = Object.freeze(['configured', 'missing', 'reference-missing', 'invalid']);

const WAV_EXT = '.wav';
const MP3_EXT = '.mp3';
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

export function voiceProfileError(code, message = '', hint = '', extra = {}) {
  const error = new Error(String(message || code).slice(0, 240));
  error.__capability = true;
  error.code = String(code || 'VOICE_PROFILE_FAILED');
  if (hint) error.hint = String(hint).slice(0, 240);
  Object.assign(error, extra);
  return error;
}

/**
 * 角色 id 只允许字母数字与 `. _ -`，不以符号开头，拒绝 `.`/`..`/盘符/分隔符。
 * 角色目录由这里派生后必须仍在 `<DATA_HOME>/characters/` 下（双重保险）。
 */
export function validateCharacterId(raw) {
  const id = String(raw ?? '').trim();
  if (!id) return { ok: false, code: 'VOICE_PROFILE_INVALID_ID', error: '缺少角色 id', hint: '刷新页面后重试；角色 id 由控制台给出' };
  if (id === '.' || id === '..' || !ID_RE.test(id)) {
    return { ok: false, code: 'VOICE_PROFILE_INVALID_ID', error: '角色 id 不合法', hint: '只允许字母/数字/点/下划线/连字符（≤64）' };
  }
  return { ok: true, id };
}

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** 角色目录/档案/音频/回收站路径（全部从 dataHome 派生；越界直接抛）。 */
export function voiceProfilePaths({ dataHome, characterId } = {}) {
  const root = path.resolve(String(dataHome || ''));
  if (!dataHome) throw voiceProfileError('VOICE_PROFILE_NO_DATA_HOME', '宿主缺少数据根', '适配器装配错误');
  const checked = validateCharacterId(characterId);
  if (!checked.ok) throw voiceProfileError(checked.code, checked.error, checked.hint);
  const charactersDir = path.join(root, 'characters');
  const dir = path.join(charactersDir, checked.id);
  if (!isInside(charactersDir, dir)) throw voiceProfileError('VOICE_PROFILE_PATH_INVALID', '角色目录越界', '拒绝写入数据根之外的路径');
  const voiceDir = path.join(dir, VOICE_DIR_NAME);
  return {
    id: checked.id,
    root,
    charactersDir,
    dir,
    profileFile: path.join(dir, VOICE_PROFILE_FILE),
    voiceDir,
    recycleDir: path.join(voiceDir, VOICE_RECYCLE_NAME),
    /** 对外只给人看的相对引用，如 `voice/ref-20261222-....wav`（永远用正斜杠）。 */
    relativeRef: (fileName) => `${VOICE_DIR_NAME}/${fileName}`,
  };
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/**
 * 参考音频探测：只认文件头（不看扩展名）。
 * WAV 用项目既有 `parseWavInfo`；MP3 读第一帧的比特率/采样率估总时长（VBR 会有偏差，返回 estimated:true）。
 * @returns {{ok:true, format:'wav'|'mp3', durationMs:number, estimated:boolean, sampleRate:number, channels:number} |
 *           {ok:false, error:object}}
 */
export function probeReferenceAudio(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 44) {
    return { ok: false, error: voiceProfileError('VOICE_PROFILE_BAD_AUDIO', '参考音频不是有效文件（太小）', '换一段 1–60 秒的 WAV 或 MP3') };
  }
  if (buffer.length > VOICE_REF_MAX_BYTES) {
    return { ok: false, error: voiceProfileError('VOICE_PROFILE_TOO_LARGE', '参考音频超过 10MB', '裁剪到 60 秒内再上传（WAV 建议 16kHz/单声道）') };
  }
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WAVE') {
    const info = parseWavInfo(buffer);
    if (!info.ok || !(info.durationMs > 0)) {
      return { ok: false, error: voiceProfileError('VOICE_PROFILE_BAD_AUDIO', 'WAV 头解析失败或时长为 0', '换一段正常的 WAV（PCM/16bit/单声道最佳）') };
    }
    if (info.durationMs > VOICE_REF_MAX_DURATION_MS) {
      return { ok: false, error: voiceProfileError('VOICE_PROFILE_TOO_LONG', `参考音频 ${(info.durationMs / 1000).toFixed(1)} 秒，超过 60 秒上限`, '裁到 60 秒以内（10–30 秒足够克隆音色）') };
    }
    return { ok: true, format: 'wav', durationMs: info.durationMs, estimated: false, sampleRate: info.sampleRate || 0, channels: info.channels || 0 };
  }
  const mp3 = probeMp3(buffer);
  if (mp3.ok) {
    if (mp3.durationMs > VOICE_REF_MAX_DURATION_MS) {
      return { ok: false, error: voiceProfileError('VOICE_PROFILE_TOO_LONG', `参考音频约 ${(mp3.durationMs / 1000).toFixed(1)} 秒，超过 60 秒上限`, '裁到 60 秒以内（10–30 秒足够克隆音色）') };
    }
    return mp3;
  }
  return { ok: false, error: voiceProfileError('VOICE_PROFILE_FORMAT', '参考音频只支持 WAV 或 MP3', '导出成 WAV/MP3 后再上传；不支持的格式不会被复制进数据目录') };
}

/** 极简 MP3 探测：跳 ID3v2，找第一帧同步字，读 MPEG 版本/层/比特率/采样率，按比特率估时长。 */
function probeMp3(buffer) {
  let offset = 0;
  if (buffer.toString('ascii', 0, 3) === 'ID3') {
    if (buffer.length < 10) return { ok: false };
    const size = ((buffer[6] & 0x7f) << 21) | ((buffer[7] & 0x7f) << 14) | ((buffer[8] & 0x7f) << 7) | (buffer[9] & 0x7f);
    offset = 10 + size;
  }
  const max = Math.min(buffer.length - 4, offset + 200000);
  for (let i = Math.max(0, offset); i < max; i += 1) {
    if (buffer[i] !== 0xff || (buffer[i + 1] & 0xe0) !== 0xe0) continue;
    const versionBits = (buffer[i + 1] >> 3) & 0x03;
    const layerBits = (buffer[i + 1] >> 1) & 0x03;
    if (versionBits === 1 || layerBits === 0) continue;
    const bitrateIndex = (buffer[i + 2] >> 4) & 0x0f;
    const sampleRateIndex = (buffer[i + 2] >> 2) & 0x03;
    if (bitrateIndex === 0 || bitrateIndex === 15 || sampleRateIndex === 3) continue;
    const isMpeg1 = versionBits === 3;
    const bitrateTable = isMpeg1
      ? [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
      : [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
    const sampleRateTable = isMpeg1 ? [44100, 48000, 32000] : (versionBits === 2 ? [22050, 24000, 16000] : [11025, 12000, 8000]);
    const bitrateKbps = bitrateTable[bitrateIndex];
    const sampleRate = sampleRateTable[sampleRateIndex];
    if (!bitrateKbps || !sampleRate) continue;
    const audioBytes = Math.max(0, buffer.length - i);
    const durationMs = Math.round((audioBytes * 8 * 1000) / (bitrateKbps * 1000));
    if (!(durationMs > 0)) continue;
    return {
      ok: true, format: 'mp3', durationMs,
      // 按固定比特率换算：VBR 文件会偏差，明确标成估算值，页面/接口据此提示“约”。
      estimated: true, sampleRate, channels: 0,
    };
  }
  return { ok: false };
}

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

function isFile(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

/** 相对引用校验：只允许 `voice/<裸文件名>`；拒绝绝对路径/.. /盘符/反斜杠/控制字符。 */
function checkRelativeRef(ref) {
  const text = String(ref ?? '').trim();
  if (!text) return { ok: false };
  if (CONTROL_CHARS.test(text)) return { ok: false };
  if (text.includes('\\') || text.startsWith('/') || /^[A-Za-z]:/.test(text)) return { ok: false };
  const parts = text.split('/');
  if (parts.length !== 2 || parts[0] !== VOICE_DIR_NAME) return { ok: false };
  const name = parts[1];
  if (!name || name === '.' || name === '..' || name.includes('..')) return { ok: false };
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.(?:wav|mp3)$/i.test(name)) return { ok: false };
  return { ok: true, name };
}

function normalizeProfile(raw, paths) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const ref = checkRelativeRef(raw.referenceFile);
  return {
    schemaVersion: VOICE_PROFILE_SCHEMA_VERSION,
    engine: String(raw.engine || VOICE_ENGINE),
    referenceFile: ref.ok ? String(raw.referenceFile) : '',
    referenceText: typeof raw.referenceText === 'string' ? raw.referenceText.slice(0, 20000) : '',
    referenceBytes: Number(raw.referenceBytes) || 0,
    referenceDurationMs: Number(raw.referenceDurationMs) || 0,
    referenceFormat: String(raw.referenceFormat || ''),
    referenceSha256: typeof raw.referenceSha256 === 'string' ? raw.referenceSha256.slice(0, 64) : '',
    // Mirli 侧克隆音色的 id 缓存：第一次上传后记下来，之后直接复用（它只存在 Mirli 自己的库里）。
    mirliVoiceId: typeof raw.mirliVoiceId === 'string' ? raw.mirliVoiceId.slice(0, 120) : '',
    createdAt: String(raw.createdAt || ''),
    updatedAt: String(raw.updatedAt || ''),
    paths,
  };
}

/**
 * 读档案（只读）。state:
 *  - `missing`：没有档案（从没配过）
 *  - `reference-missing`：档案在，但参考音频文件不在了（被打断/手工删了）
 *  - `invalid`：档案 JSON 坏了
 *  - `configured`：档案与参考音频都在
 */
export function readVoiceProfile({ dataHome, characterId } = {}) {
  const paths = voiceProfilePaths({ dataHome, characterId });
  if (!isFile(paths.profileFile)) {
    return { ok: true, state: 'missing', profile: null, paths };
  }
  const raw = readJsonSafe(paths.profileFile);
  if (!raw) return { ok: true, state: 'invalid', profile: null, paths };
  const profile = normalizeProfile(raw, paths);
  if (!profile) return { ok: true, state: 'invalid', profile: null, paths };
  if (!profile.referenceFile) return { ok: true, state: 'missing', profile, paths };
  const abs = path.join(paths.dir, ...profile.referenceFile.split('/'));
  if (!isInside(paths.dir, abs) || !isFile(abs)) return { ok: true, state: 'reference-missing', profile, paths };
  return { ok: true, state: 'configured', profile, paths };
}

function newReferenceName(format, now) {
  const when = new Date(Number(now()) || Date.now());
  const stamp = `${when.getUTCFullYear()}${String(when.getUTCMonth() + 1).padStart(2, '0')}${String(when.getUTCDate()).padStart(2, '0')}-${String(when.getUTCHours()).padStart(2, '0')}${String(when.getUTCMinutes()).padStart(2, '0')}${String(when.getUTCSeconds()).padStart(2, '0')}`;
  return `ref-${stamp}-${randomBytes(3).toString('hex')}${format === 'wav' ? WAV_EXT : MP3_EXT}`;
}

/** 把旧参考音频挪进回收站（不覆盖、不删，可 restore）。 */
function recycleFile(paths, absFile) {
  fs.mkdirSync(paths.recycleDir, { recursive: true });
  const base = path.basename(absFile);
  let target = path.join(paths.recycleDir, base);
  if (fs.existsSync(target)) target = path.join(paths.recycleDir, `${Date.now()}-${randomBytes(3).toString('hex')}-${base}`);
  fs.renameSync(absFile, target);
  return path.basename(target);
}

/**
 * 保存/替换参考音频，并写档案。
 * @param {{dataHome:string, characterId:string, buffer?:Buffer, srcPath?:string, originalName?:string,
 *          referenceText?:string, now?:Function}} opts
 * @returns {{ok:true, state:string, profile:object, replaced:boolean, recycled:string}}
 */
export function saveVoiceReference({ dataHome, characterId, buffer = null, srcPath = '', originalName = '', referenceText = '', now = Date.now } = {}) {
  const paths = voiceProfilePaths({ dataHome, characterId });
  let bytes = buffer;
  if (!Buffer.isBuffer(bytes)) {
    const src = String(srcPath || '');
    if (!src) throw voiceProfileError('VOICE_PROFILE_BAD_AUDIO', '没有收到参考音频', '重新选择文件后再上传');
    let stat;
    try { stat = fs.statSync(src); } catch { throw voiceProfileError('VOICE_PROFILE_BAD_AUDIO', '参考音频文件不存在或不可读', '重新选择文件后再上传'); }
    if (!stat.isFile()) throw voiceProfileError('VOICE_PROFILE_BAD_AUDIO', '参考音频不是普通文件', '重新选择文件后再上传');
    if (stat.size > VOICE_REF_MAX_BYTES) throw voiceProfileError('VOICE_PROFILE_TOO_LARGE', '参考音频超过 10MB', '裁剪到 60 秒内再上传');
    bytes = fs.readFileSync(src);
  }
  const probe = probeReferenceAudio(bytes);
  if (!probe.ok) throw probe.error;

  fs.mkdirSync(paths.voiceDir, { recursive: true });
  const previous = readVoiceProfile({ dataHome, characterId });
  const fileName = newReferenceName(probe.format, now);
  const dest = path.join(paths.voiceDir, fileName);
  if (!isInside(paths.voiceDir, dest)) throw voiceProfileError('VOICE_PROFILE_PATH_INVALID', '参考音频目标路径越界', '拒绝写入数据目录之外');
  if (fs.existsSync(dest)) throw voiceProfileError('VOICE_PROFILE_WRITE_FAILED', '参考音频目标文件已存在（不覆盖）', '重试一次');
  fs.writeFileSync(dest, bytes, { mode: 0o600 });

  // 旧参考音频进回收站；只有新文件写成功后才动旧的（失败时旧档案仍可用）。
  let recycled = '';
  const oldRel = previous.profile?.referenceFile || '';
  if (oldRel) {
    const oldAbs = path.join(paths.dir, ...oldRel.split('/'));
    if (isInside(paths.dir, oldAbs) && isFile(oldAbs)) {
      try { recycled = recycleFile(paths, oldAbs); } catch { recycled = ''; }
    }
  }

  const when = new Date(Number(now()) || Date.now()).toISOString();
  const profile = {
    schemaVersion: VOICE_PROFILE_SCHEMA_VERSION,
    engine: VOICE_ENGINE,
    referenceFile: paths.relativeRef(fileName),
    referenceText: String(referenceText ?? '').slice(0, 20000),
    referenceBytes: bytes.length,
    referenceDurationMs: probe.durationMs,
    referenceFormat: probe.format,
    referenceSha256: sha256(bytes),
    // 换了参考音频，旧的克隆音色就不代表“她”了，清掉缓存的 Mirli voice id（下次说话会用新参考重建）。
    mirliVoiceId: '',
    createdAt: previous.profile?.createdAt || when,
    updatedAt: when,
  };
  writeJsonAtomic(paths.profileFile, profile);
  return {
    ok: true,
    state: 'configured',
    replaced: Boolean(oldRel),
    recycled,
    profile: describeVoiceProfile({ state: 'configured', profile, paths }, { includeReferenceText: true }),
  };
}

/**
 * 删除参考音频：文件挪进回收站（可 restore），档案删除。返回回收站里的文件名（不含路径）。
 */
export function deleteVoiceReference({ dataHome, characterId } = {}) {
  const paths = voiceProfilePaths({ dataHome, characterId });
  const current = readVoiceProfile({ dataHome, characterId });
  if (!current.profile && current.state === 'missing') {
    return { ok: true, state: 'missing', recycled: '', note: '本来就没有音色档案' };
  }
  let recycled = '';
  const rel = current.profile?.referenceFile || '';
  if (rel) {
    const abs = path.join(paths.dir, ...rel.split('/'));
    if (isInside(paths.dir, abs) && isFile(abs)) recycled = recycleFile(paths, abs);
  }
  try { fs.rmSync(paths.profileFile, { force: true }); } catch {
    throw voiceProfileError('VOICE_PROFILE_DELETE_FAILED', '删除音色档案失败', '稍后重试；参考音频已在回收站（可恢复）');
  }
  return { ok: true, state: 'missing', recycled, note: recycled ? '参考音频已移入回收站（可恢复）' : '已清空音色档案' };
}

/** 回收站内容（只给文件名与大小，不给路径）。 */
export function listRecycledReferences({ dataHome, characterId } = {}) {
  const paths = voiceProfilePaths({ dataHome, characterId });
  let names = [];
  try { names = fs.readdirSync(paths.recycleDir); } catch { return { ok: true, items: [] }; }
  const items = names.filter((n) => /\.(wav|mp3)$/i.test(n)).sort().slice(-50).map((name) => {
    let bytes = 0;
    try { bytes = fs.statSync(path.join(paths.recycleDir, name)).size; } catch { bytes = 0; }
    return { name, bytes };
  });
  return { ok: true, items };
}

/**
 * 从回收站恢复一份参考音频，并重写档案指向它。
 * @param {{dataHome:string, characterId:string, recycledName:string, now?:Function}} opts
 */
export function restoreVoiceReference({ dataHome, characterId, recycledName, now = Date.now } = {}) {
  const paths = voiceProfilePaths({ dataHome, characterId });
  const name = String(recycledName ?? '').trim();
  if (!name || name.includes('..') || /[\\/]/.test(name) || !/\.(wav|mp3)$/i.test(name)) {
    throw voiceProfileError('VOICE_PROFILE_INVALID_ARGS', '要恢复的文件名不合法', '从回收站列表里选一个');
  }
  const src = path.join(paths.recycleDir, name);
  if (!isInside(paths.recycleDir, src) || !isFile(src)) {
    throw voiceProfileError('VOICE_PROFILE_NOT_FOUND', '回收站里没有这个文件', '刷新回收站列表后重试');
  }
  const buffer = fs.readFileSync(src);
  const probe = probeReferenceAudio(buffer);
  if (!probe.ok) throw probe.error;
  fs.mkdirSync(paths.voiceDir, { recursive: true });
  // 恢复时不沿用回收站里的时间戳前缀，重新起一个干净文件名。
  const fileName = newReferenceName(probe.format, now);
  const dest = path.join(paths.voiceDir, fileName);
  if (!isInside(paths.voiceDir, dest)) throw voiceProfileError('VOICE_PROFILE_PATH_INVALID', '目标路径越界', '拒绝写入数据目录之外');
  fs.renameSync(src, dest);
  const when = new Date(Number(now()) || Date.now()).toISOString();
  const previous = readVoiceProfile({ dataHome, characterId });
  const profile = {
    schemaVersion: VOICE_PROFILE_SCHEMA_VERSION,
    engine: VOICE_ENGINE,
    referenceFile: paths.relativeRef(fileName),
    referenceText: String(previous.profile?.referenceText || '').slice(0, 20000),
    referenceBytes: buffer.length,
    referenceDurationMs: probe.durationMs,
    referenceFormat: probe.format,
    referenceSha256: sha256(buffer),
    mirliVoiceId: '',
    createdAt: previous.profile?.createdAt || when,
    updatedAt: when,
  };
  writeJsonAtomic(paths.profileFile, profile);
  return { ok: true, state: 'configured', profile: describeVoiceProfile({ state: 'configured', profile, paths }, { includeReferenceText: true }) };
}

/** 记下 Mirli 侧克隆音色 id（只在档案存在时）；不写绝对路径。 */
export function attachMirliVoice({ dataHome, characterId, voiceId, now = Date.now } = {}) {
  const current = readVoiceProfile({ dataHome, characterId });
  if (current.state !== 'configured' || !current.profile) {
    throw voiceProfileError('VOICE_PROFILE_NOT_FOUND', '还没有可用的音色档案，无法绑定克隆音色', '先在发声页上传参考音频');
  }
  const id = String(voiceId ?? '').trim().slice(0, 120);
  if (!id) throw voiceProfileError('VOICE_PROFILE_INVALID_ARGS', '缺少要绑定的音色 id', '适配器装配错误');
  const profile = { ...current.profile, mirliVoiceId: id, updatedAt: new Date(Number(now()) || Date.now()).toISOString() };
  delete profile.paths;
  writeJsonAtomic(current.paths.profileFile, profile);
  return { ok: true, profile: describeVoiceProfile({ state: 'configured', profile, paths: current.paths }, { includeReferenceText: true }) };
}

export function clearMirliVoice({ dataHome, characterId, now = Date.now } = {}) {
  const current = readVoiceProfile({ dataHome, characterId });
  if (!current.profile) return { ok: true, cleared: false };
  const profile = { ...current.profile, mirliVoiceId: '', updatedAt: new Date(Number(now()) || Date.now()).toISOString() };
  delete profile.paths;
  writeJsonAtomic(current.paths.profileFile, profile);
  return { ok: true, cleared: true };
}

/**
 * 给说话用的内部解析：返回绝对路径（只在本进程内用，不写日志/不回页面）。
 * @returns {{ok:true, absPath:string, bytes:number, durationMs:number, format:string, referenceText:string,
 *            mirliVoiceId:string, engine:string, state:string} | {ok:false, code:string, error:string, hint:string, state:string}}
 */
export function resolveVoiceReference({ dataHome, characterId } = {}) {
  const current = readVoiceProfile({ dataHome, characterId });
  if (current.state === 'configured' && current.profile) {
    const abs = path.join(current.paths.dir, ...current.profile.referenceFile.split('/'));
    if (!isInside(current.paths.dir, abs) || !isFile(abs)) {
      return { ok: false, code: 'VOICE_PROFILE_REFERENCE_MISSING', error: '音色档案在，但参考音频文件丢了', hint: '到发声页「她的声音」重新上传参考音频', state: 'reference-missing' };
    }
    return {
      ok: true,
      state: 'configured',
      absPath: abs,
      bytes: current.profile.referenceBytes,
      durationMs: current.profile.referenceDurationMs,
      format: current.profile.referenceFormat,
      referenceText: current.profile.referenceText,
      mirliVoiceId: current.profile.mirliVoiceId,
      engine: current.profile.engine,
    };
  }
  if (current.state === 'invalid') {
    return { ok: false, code: 'VOICE_PROFILE_INVALID', error: '音色档案损坏（JSON 读不了）', hint: '到发声页「她的声音」删除后重新上传', state: 'invalid' };
  }
  if (current.state === 'reference-missing') {
    return { ok: false, code: 'VOICE_PROFILE_REFERENCE_MISSING', error: '音色档案在，但参考音频文件丢了', hint: '到发声页「她的声音」重新上传参考音频', state: 'reference-missing' };
  }
  return { ok: false, code: 'VOICE_PROFILE_MISSING', error: '还没有配置她的声音（没有音色档案）', hint: '到发声页「她的声音」上传一段 10–30 秒的参考音频，再用 CosyVoice3 克隆', state: 'missing' };
}

/**
 * 对外摘要：默认不含参考音频的转写文本（能力结果/日志用）；主人控制面传 includeReferenceText:true。
 * 永远不含绝对路径。
 */
export function describeVoiceProfile(reading, { includeReferenceText = false } = {}) {
  const state = String(reading?.state || 'missing');
  const profile = reading?.profile || null;
  return {
    state,
    engine: profile?.engine || VOICE_ENGINE,
    configured: state === 'configured',
    hasReference: Boolean(profile?.referenceFile),
    format: profile?.referenceFormat || '',
    durationMs: Number(profile?.referenceDurationMs) || 0,
    bytes: Number(profile?.referenceBytes) || 0,
    ...(includeReferenceText ? { referenceText: profile?.referenceText || '' } : {}),
    voiceIdBound: Boolean(profile?.mirliVoiceId),
    createdAt: profile?.createdAt || '',
    updatedAt: profile?.updatedAt || '',
    reason: state === 'missing' ? '还没有配置她的声音（没有音色档案）'
      : state === 'reference-missing' ? '音色档案在，但参考音频文件丢了'
        : state === 'invalid' ? '音色档案损坏（JSON 读不了）'
          : '',
  };
}