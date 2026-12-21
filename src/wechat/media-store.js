/**
 * @file src/wechat/media-store.js
 * @role P73-S6：微信受控媒体库（图片库 / 表情库 / 收到媒体缓存 / TTS 输出）与真实路径硬闸
 * @exports WECHAT_MEDIA_LIMITS, WECHAT_IMAGE_EXTS, WECHAT_STICKER_EXTS, WECHAT_VOICE_EXTS, createWechatMediaStore, sniffImageMime
 * @note 全部可发送文件必须落在 `<dataRoot>/wechat/media/` 之下（helper 的 data_dir=<dataRoot>/wechat，
 *       它的受管发送目录默认就是 <data_dir>/media）。每次解析都对 realpath 做包含校验（防符号链接逃逸）。
 *       本模块只接受受控来源：图片库 id、表情库编号/id、当前会话收到的媒体（由调用方先用 helper 定位），
 *       永远不接受模型给的本机路径。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeStickerEntry, findSticker, formatStickerList, saveStickerStore } from '../sticker-lib.js';
import { ensureStickerIndex, rankStickers, emotionLabel } from '../sticker-semantics.js';
import { atomicWriteJsonFile, readJsonFile, ensurePrivateDir } from '../bridge/wechat/file-store.js';

export const WECHAT_MEDIA_LIMITS = Object.freeze({
  imageMaxBytes: 10 * 1024 * 1024,
  stickerMaxBytes: 5 * 1024 * 1024,
  voiceMaxBytes: 5 * 1024 * 1024,
  ttsMaxChars: 500,
  maxLibraryItems: 2000,
  maxImagesPerMessage: 4,
  maxVisionImages: 4,
  maxStickerResults: 20,
});
export const WECHAT_IMAGE_EXTS = Object.freeze(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);
export const WECHAT_STICKER_EXTS = Object.freeze(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
export const WECHAT_VOICE_EXTS = Object.freeze(['.wav', '.mp3', '.ogg']);

function safeSegment(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.@+\-]{0,127}$/.test(value);
}

/** 按文件头识别常见图片类型；不认识返回 ''（收藏/入库必须能识别成图片）。 */
export function sniffImageMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return '';
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.subarray(0, 6).toString('ascii') === 'GIF87a' || buffer.subarray(0, 6).toString('ascii') === 'GIF89a') return 'image/gif';
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buffer[0] === 0x42 && buffer[1] === 0x4d) return 'image/bmp';
  return '';
}

const MIME_EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'image/bmp': '.bmp' };

function insideRoot(realTarget, realRoot) {
  const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const t = norm(realTarget);
  const r = norm(realRoot);
  if (t === r) return true;
  return t.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/**
 * @param {{dataRoot:string, now?:()=>number}} options
 */
export function createWechatMediaStore({ dataRoot, now = () => Date.now() } = {}) {
  if (!dataRoot) throw new Error('createWechatMediaStore: 缺少 dataRoot');
  const rootAbs = path.resolve(String(dataRoot));
  const mediaDir = path.join(rootAbs, 'wechat', 'media');
  const imagesDir = path.join(mediaDir, 'images');
  const stickersDir = path.join(mediaDir, 'stickers');
  const voiceOutDir = path.join(mediaDir, 'voice-out');
  const receivedDir = path.join(mediaDir, 'received');
  const imagesIndexFile = path.join(imagesDir, 'index.json');
  const stickersIndexFile = path.join(stickersDir, 'index.json');
  const idOf = (prefix, bytes) => `${prefix}_${crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16)}`;

  function ensureDirs() {
    for (const dir of [mediaDir, imagesDir, stickersDir, voiceOutDir, receivedDir]) ensurePrivateDir(dir);
  }

  function realpathInside(candidate, roots) {
    const text = typeof candidate === 'string' ? candidate.trim() : '';
    if (!text || !path.isAbsolute(text) || /[\u0000\r\n]/.test(text)) return null;
    let real = '';
    try { real = fs.realpathSync(text); } catch { return null; }
    let ok = false;
    for (const root of roots) {
      let realRoot = '';
      try { realRoot = fs.realpathSync(root); } catch { continue; }
      if (insideRoot(real, realRoot)) { ok = true; break; }
    }
    if (!ok) return null;
    let st;
    try { st = fs.statSync(real); } catch { return null; }
    if (!st.isFile()) return null;
    return { real, size: st.size };
  }

  /**
   * 发送前硬闸：受控目录 + 真实路径 + 普通文件 + 扩展名/大小。
   * kind: image | sticker | voice
   */
  function assertSendableFile(kind, candidate) {
    const fail = (code, error, hint) => ({ ok: false, code, error, hint });
    const cfg = kind === 'image' ? { roots: [imagesDir, receivedDir], exts: WECHAT_IMAGE_EXTS, max: WECHAT_MEDIA_LIMITS.imageMaxBytes }
      : kind === 'sticker' ? { roots: [stickersDir], exts: WECHAT_STICKER_EXTS, max: WECHAT_MEDIA_LIMITS.stickerMaxBytes }
        : kind === 'voice' ? { roots: [voiceOutDir], exts: WECHAT_VOICE_EXTS, max: WECHAT_MEDIA_LIMITS.voiceMaxBytes }
          : null;
    if (!cfg) return fail('WECHAT_INVALID_REQUEST', '未知媒体类型', '只支持 image / sticker / voice');
    const resolved = realpathInside(candidate, cfg.roots);
    if (!resolved) return fail('WECHAT_MEDIA_NOT_ALLOWED', '文件不在受管媒体目录内或不存在，已拒绝发送', '只允许发送受管图片库/表情库/收到的媒体/TTS 输出目录里的实际文件');
    const ext = path.extname(resolved.real).toLowerCase();
    if (!cfg.exts.includes(ext)) return fail('WECHAT_MEDIA_NOT_ALLOWED', `文件类型不在 ${kind} 允许范围（${cfg.exts.join('/')}）`, '只发送图片/表情/语音支持的格式');
    if (resolved.size <= 0 || resolved.size > cfg.max) return fail('WECHAT_MEDIA_TOO_LARGE', `文件大小 ${resolved.size} 字节超出上限（${cfg.max}）`, '换小一点的文件');
    return { ok: true, path: resolved.real, sizeBytes: resolved.size, ext };
  }

  // ── 表情库（复用 sticker-lib 归一 + sticker-semantics 语义检索；文件与索引放在微信受管目录，不碰 QQ 表情库）──
  function loadStickersRaw() {
    if (!fs.existsSync(stickersIndexFile)) return [];
    const read = readJsonFile(stickersIndexFile, null);
    if (!read.exists || read.error || !Array.isArray(read.value)) return { error: true };
    return read.value;
  }
  function loadStickers() {
    const raw = loadStickersRaw();
    if (raw && raw.error) return { ok: false, code: 'WECHAT_STORAGE_ERROR', error: '微信表情库索引损坏或不可读', hint: '检查 dataRoot/wechat/media/stickers/index.json；不会按空库覆盖' };
    const out = [];
    for (const item of raw) {
      if (!isPlainObject(item)) continue;
      const base = normalizeStickerEntry(item);
      if (!base) continue;
      out.push({
        ...base,
        // normalizeStickerEntry 只认 manual/ai/qq 三种来源；微信侧额外保留原始来源标记与受管文件名。
        origin: item.origin === 'wechat-collected' ? 'wechat-collected' : (item.origin === 'wechat-library' ? 'wechat-library' : 'wechat-library'),
        file: typeof item.file === 'string' ? item.file : '',
        sha256: typeof item.sha256 === 'string' ? item.sha256 : '',
        mime: typeof item.mime === 'string' ? item.mime : '',
        collectedAt: Number(item.collectedAt) || 0,
        sourceMsgHash: typeof item.sourceMsgHash === 'string' ? item.sourceMsgHash : '',
        sourceChatType: item.sourceChatType === 'group' ? 'group' : (item.sourceChatType === 'private' ? 'private' : ''),
        sourceSenderName: typeof item.sourceSenderName === 'string' ? item.sourceSenderName.slice(0, 40) : '',
      });
    }
    return { ok: true, entries: ensureStickerIndex(out).entries };
  }
  function saveStickers(entries) {
    ensureDirs();
    const ordered = ensureStickerIndex(entries.map((e) => normalizeStickerEntry(e)).filter(Boolean).map((base) => {
      const full = entries.find((x) => x && x.id === base.id) || {};
      return { ...base, source: 'manual', origin: full.origin || 'wechat-library', file: full.file || '', sha256: full.sha256 || '', mime: full.mime || '', collectedAt: full.collectedAt || 0, sourceMsgHash: full.sourceMsgHash || '', sourceChatType: full.sourceChatType || '', sourceSenderName: full.sourceSenderName || '' };
    })).entries;
    saveStickerStore(stickersIndexFile, ordered);
    return ordered;
  }

  function listStickers({ query = '', limit = 12, semantic = true } = {}) {
    const loaded = loadStickers();
    if (!loaded.ok) return loaded;
    const entries = loaded.entries;
    const lim = Math.max(1, Math.min(Number(WECHAT_MEDIA_LIMITS.maxStickerResults), Number.isInteger(Number(limit)) ? Number(limit) : 12));
    const q = typeof query === 'string' ? query.trim().slice(0, 200) : '';
    let items;
    let mode;
    if (q && semantic) {
      const ranked = rankStickers(entries, q, { topK: lim, now: Number(now()) || Date.now() });
      mode = 'semantic';
      items = ranked.map((r) => {
        const e = entries.find((x) => x.id === r.id) || {};
        return {
          id: r.id, no: r.no, ref: r.no ? `#${String(r.no).padStart(2, '0')}` : '',
          emotion: r.emotion || e.emotion || '', emotionLabel: r.emotionLabel || emotionLabel(e.emotion),
          content: r.content || e.content || '', desc: e.desc || '', keywords: e.keywords || [], usage: e.usage || '',
          score: Number.isFinite(Number(r.score)) ? Math.round(Number(r.score) * 1000) / 1000 : 0,
          reason: typeof r.reason === 'string' ? r.reason : '', useCount: Number(e.useCount) || 0,
        };
      });
      if (!items.length) {
        // 语义没命中时退回关键词子串过滤（同一库），仍只暴露受控库内信息。
        const shown = formatStickerList(entries, q, lim);
        items = shown.stickers ? shown.stickers.map(compact) : [];
        mode = 'keyword';
      }
    } else {
      const shown = formatStickerList(entries, q, lim);
      items = shown.stickers ? shown.stickers.map(compact) : [];
      mode = q ? 'keyword' : 'all';
    }
    return { ok: true, mode, query: q, count: items.length, total: entries.length, items };
    function compact(x) {
      return { id: x.id, no: x.no, ref: x.ref, emotion: x.emotion, emotionLabel: x.emotionLabel, content: x.content, desc: x.desc || '', keywords: x.keywords || [], usage: x.usage || '', useCount: x.useCount || 0 };
    }
  }

  function resolveSticker(ref) {
    const loaded = loadStickers();
    if (!loaded.ok) return loaded;
    const entry = findSticker(loaded.entries, ref);
    if (!entry) return { ok: false, code: 'WECHAT_NOT_FOUND', error: '表情库里没有这个编号/id', hint: '先用 wx_list_stickers 查编号；只接受微信表情库里的编号或 id' };
    if (!entry.file) return { ok: false, code: 'WECHAT_FEATURE_DISABLED', error: '这个表情条目没有受管图片文件，无法发送', hint: '先用 wx_collect_sticker 收藏收到表情，或使用有文件的库内条目' };
    const checked = assertSendableFile('sticker', path.join(stickersDir, entry.file));
    if (!checked.ok) return checked;
    return { ok: true, entry, path: checked.path, sizeBytes: checked.sizeBytes };
  }

  /** 收藏一个收到的表情图片（buffer 已由调用方从受管来源取出并限制大小）。重复返回 duplicate:true。 */
  function collectSticker({ buffer, mime = '', msgId = '', chatType = '', senderName = '', content = '', keywords = [], emotion = '', localNote = '' } = {}) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) return { ok: false, code: 'WECHAT_MEDIA_EMPTY', error: '表情内容为空', hint: '重新获取该消息的媒体后再收藏' };
    if (buffer.length > WECHAT_MEDIA_LIMITS.stickerMaxBytes) return { ok: false, code: 'WECHAT_MEDIA_TOO_LARGE', error: '表情图片超过大小上限', hint: '这张图太大，不适合入库' };
    const sniffed = sniffImageMime(buffer);
    if (!sniffed || !MIME_EXT[sniffed]) return { ok: false, code: 'WECHAT_MEDIA_UNSUPPORTED', error: '该媒体不是可收藏的图片格式（PNG/JPEG/GIF/WebP/BMP）', hint: '只有图片/表情消息能收藏为表情；语音不能收藏' };
    const loaded = loadStickers();
    if (!loaded.ok) return loaded;
    const entries = loaded.entries;
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const existing = entries.find((e) => e.sha256 === sha256 && e.file);
    if (existing) return { ok: true, duplicate: true, entry: publicSticker(existing) };
    if (entries.length >= WECHAT_MEDIA_LIMITS.maxLibraryItems) return { ok: false, code: 'WECHAT_STICKER_LIBRARY_FULL', error: '微信表情库已满', hint: '先清理不用的表情再收藏' };
    ensureDirs();
    const id = `wxs_${sha256.slice(0, 16)}`;
    const ext = MIME_EXT[sniffed];
    const file = `${id}${ext}`;
    const target = path.join(stickersDir, file);
    const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, buffer, { mode: 0o600 });
    fs.renameSync(tmp, target);
    const maxNo = entries.reduce((m, e) => Math.max(m, Number(e.no) || 0), 0);
    const at = Number(now()) || Date.now();
    const base = normalizeStickerEntry({
      id, no: Math.min(9999, maxNo + 1), resId: id, desc: typeof content === 'string' ? content : '', content: typeof content === 'string' ? content : '',
      keywords: Array.isArray(keywords) ? keywords : [], emotion: typeof emotion === 'string' ? emotion : '', localNote: typeof localNote === 'string' ? localNote : '',
      source: 'manual', createdAt: new Date(at).toISOString(), updatedAt: new Date(at).toISOString(),
    });
    const entry = {
      ...base, source: 'manual', origin: 'wechat-collected', file, sha256, mime: sniffed, collectedAt: at,
      sourceMsgHash: msgId ? crypto.createHash('sha256').update(String(msgId)).digest('hex').slice(0, 16) : '',
      sourceChatType: chatType === 'group' ? 'group' : (chatType === 'private' ? 'private' : ''),
      sourceSenderName: typeof senderName === 'string' ? senderName.slice(0, 40) : '',
    };
    saveStickers([...entries, entry]);
    return { ok: true, duplicate: false, entry: publicSticker(entry) };
  }
  function publicSticker(e) {
    return {
      id: e.id, no: e.no, ref: e.no ? `#${String(e.no).padStart(2, '0')}` : '', emotion: e.emotion || '',
      emotionLabel: emotionLabel(e.emotion), content: e.content || '', desc: e.desc || '', keywords: e.keywords || [],
      usage: e.usage || '', origin: e.origin || 'wechat-library', useCount: Number(e.useCount) || 0,
      collectedAt: Number(e.collectedAt) || 0, sourceMsgHash: e.sourceMsgHash || '', sourceChatType: e.sourceChatType || '', sourceSenderName: e.sourceSenderName || '',
      file: e.file || '',
    };
  }
  function markStickerUsed(id) {
    const loaded = loadStickers();
    if (!loaded.ok) return loaded;
    const entries = loaded.entries.map((e) => (e.id === id ? { ...e, useCount: (Number(e.useCount) || 0) + 1, lastUsedAt: Number(now()) || Date.now() } : e));
    try { saveStickers(entries); } catch { /* 使用计数写失败不影响已确定的发送结果 */ }
    return { ok: true };
  }

  // ── 受控图片库（<dataRoot>/wechat/media/images/<id>.<ext> + index.json）────────────────
  function loadImages() {
    if (!fs.existsSync(imagesIndexFile)) return { ok: true, entries: [] };
    const read = readJsonFile(imagesIndexFile, null);
    if (!read.exists || read.error || !isPlainObject(read.value) || !Array.isArray(read.value.images)) {
      return { ok: false, code: 'WECHAT_STORAGE_ERROR', error: '微信图片库索引损坏或不可读', hint: '检查 dataRoot/wechat/media/images/index.json' };
    }
    const entries = [];
    for (const item of read.value.images) {
      if (!isPlainObject(item)) continue;
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      const file = typeof item.file === 'string' ? item.file.trim() : '';
      if (!safeSegment(id) || !safeSegment(file)) continue;
      entries.push({ id, file, mime: typeof item.mime === 'string' ? item.mime : '', sizeBytes: Number(item.sizeBytes) || 0, desc: typeof item.desc === 'string' ? item.desc.slice(0, 200) : '', createdAt: Number(item.createdAt) || 0 });
    }
    return { ok: true, entries };
  }
  function saveImages(entries) {
    ensureDirs();
    atomicWriteJsonFile(imagesIndexFile, { version: 1, updatedAt: Number(now()) || Date.now(), images: entries });
  }
  /** 维护/测试/未来 S7 素材导入用；不注册成模型工具。 */
  function addImage({ buffer, mime = '', desc = '' } = {}) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) return { ok: false, code: 'WECHAT_MEDIA_EMPTY', error: '图片内容为空', hint: '' };
    if (buffer.length > WECHAT_MEDIA_LIMITS.imageMaxBytes) return { ok: false, code: 'WECHAT_MEDIA_TOO_LARGE', error: '图片超过大小上限', hint: '' };
    const sniffed = sniffImageMime(buffer);
    if (!sniffed || !MIME_EXT[sniffed]) return { ok: false, code: 'WECHAT_MEDIA_UNSUPPORTED', error: '不是受支持的图片格式', hint: '支持 PNG/JPEG/GIF/WebP/BMP' };
    const loaded = loadImages();
    if (!loaded.ok) return loaded;
    if (loaded.entries.length >= WECHAT_MEDIA_LIMITS.maxLibraryItems) return { ok: false, code: 'WECHAT_IMAGE_LIBRARY_FULL', error: '微信图片库已满', hint: '' };
    ensureDirs();
    const sha = crypto.createHash('sha256').update(buffer).digest('hex');
    const existing = loaded.entries.find((e) => e.id === `wxi_${sha.slice(0, 16)}`);
    if (existing) return { ok: true, duplicate: true, entry: existing };
    const id = `wxi_${sha.slice(0, 16)}`;
    const file = `${id}${MIME_EXT[sniffed]}`;
    const target = path.join(imagesDir, file);
    const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, buffer, { mode: 0o600 });
    fs.renameSync(tmp, target);
    const entry = { id, file, mime: sniffed, sizeBytes: buffer.length, desc: String(desc || '').slice(0, 200), createdAt: Number(now()) || Date.now() };
    saveImages([...loaded.entries, entry]);
    return { ok: true, duplicate: false, entry };
  }
  function listImages({ limit = 50 } = {}) {
    const loaded = loadImages();
    if (!loaded.ok) return loaded;
    const lim = Math.max(1, Math.min(200, Number(limit) || 50));
    return { ok: true, total: loaded.entries.length, images: loaded.entries.slice(0, lim).map((e) => ({ id: e.id, mime: e.mime, sizeBytes: e.sizeBytes, desc: e.desc || '', createdAt: e.createdAt || 0 })) };
  }
  function resolveImage(imageId) {
    const id = typeof imageId === 'string' ? imageId.trim() : '';
    if (!safeSegment(id)) return { ok: false, code: 'WECHAT_INVALID_REQUEST', error: 'imageId 缺失或格式不符', hint: '用微信受控图片库里的 id（wxi_…）；不接受路径' };
    const loaded = loadImages();
    if (!loaded.ok) return loaded;
    const entry = loaded.entries.find((e) => e.id === id);
    if (!entry) return { ok: false, code: 'WECHAT_NOT_FOUND', error: '图片库里没有这个 id', hint: '只接受受控图片库里的 id 或当前会话收到的图片（msgId+mediaId）' };
    const checked = assertSendableFile('image', path.join(imagesDir, entry.file));
    if (!checked.ok) return checked;
    return { ok: true, entry, path: checked.path, sizeBytes: checked.sizeBytes };
  }

  /** 把 helper 取回的收到媒体复制到受管 received 目录（路径先过 helper 媒体目录的真实路径包含校验）。 */
  function saveReceivedMedia({ buffer, mime = '', type = 'image' } = {}) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) return { ok: false, code: 'WECHAT_MEDIA_EMPTY', error: '媒体内容为空', hint: '消息可能已过期或媒体下载失败' };
    const max = type === 'sticker' ? WECHAT_MEDIA_LIMITS.stickerMaxBytes : WECHAT_MEDIA_LIMITS.imageMaxBytes;
    if (buffer.length > max) return { ok: false, code: 'WECHAT_MEDIA_TOO_LARGE', error: '媒体文件超过大小上限', hint: '' };
    const sniffed = (type === 'image' || type === 'sticker') ? sniffImageMime(buffer) : '';
    if ((type === 'image' || type === 'sticker') && !sniffed) return { ok: false, code: 'WECHAT_MEDIA_UNSUPPORTED', error: '媒体不是可发送的图片格式', hint: '' };
    ensureDirs();
    const ext = sniffed ? MIME_EXT[sniffed] : '.bin';
    const file = `${crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 24)}${ext}`;
    const target = path.join(receivedDir, file);
    const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, buffer, { mode: 0o600 });
    fs.renameSync(tmp, target);
    return { ok: true, path: target, mime: sniffed || mime };
  }

  /** 读取 helper 落盘文件（必须位于 <dataRoot>/wechat/media 之下，非符号链接逃逸，大小受限）。 */
  function readManagedMedia(helperPath, maxBytes) {
    const roots = [mediaDir];
    const resolved = realpathInside(helperPath, roots);
    if (!resolved) return { ok: false, code: 'WECHAT_MEDIA_NOT_ALLOWED', error: '小助手返回的媒体路径不在受管目录或文件不存在', hint: '检查小助手配置与受管 media 目录' };
    if (resolved.size <= 0 || resolved.size > maxBytes) return { ok: false, code: 'WECHAT_MEDIA_TOO_LARGE', error: `媒体文件大小 ${resolved.size} 字节超出上限（${maxBytes}）`, hint: '' };
    try { return { ok: true, buffer: fs.readFileSync(resolved.real), sizeBytes: resolved.size }; } catch { return { ok: false, code: 'WECHAT_STORAGE_ERROR', error: '读取媒体文件失败', hint: '检查数据目录权限' }; }
  }

  /** TTS 输出目录（受管子目录）：返回实际文件路径；文件名由调用方给定安全文件名。 */
  function voiceOutPath(fileName) {
    if (!safeSegment(fileName) || !WECHAT_VOICE_EXTS.includes(path.extname(fileName).toLowerCase())) {
      return { ok: false, code: 'WECHAT_INVALID_REQUEST', error: '语音输出文件名非法', hint: '' };
    }
    ensureDirs();
    return { ok: true, path: path.join(voiceOutDir, fileName) };
  }

  return {
    dataRoot: rootAbs,
    paths: { mediaDir, imagesDir, stickersDir, voiceOutDir, receivedDir, imagesIndexFile, stickersIndexFile },
    ensureDirs,
    assertSendableFile,
    readManagedMedia,
    voiceOutPath,
    listStickers, loadStickers, resolveSticker, collectSticker, markStickerUsed, publicSticker,
    listImages, loadImages, addImage, resolveImage,
    saveReceivedMedia,
  };
}
