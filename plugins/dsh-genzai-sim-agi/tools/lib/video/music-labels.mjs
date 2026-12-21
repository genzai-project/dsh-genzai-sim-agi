/**
 * @file video/music-labels.mjs
 * @role P54-R10 音乐语义标签词表（纯数据 + 纯函数）：情绪 20 / 乐器 20 / 流派 10 / 场景 10；
 *       中英标签都给（`label` 中文用于显示，`en`/`prompt` 英文短语给 CLAP 零样本打分）。
 * @exports MUSIC_LABEL_GROUPS, MUSIC_LABEL_TOP_N, MUSIC_LABELS, MUSIC_LABEL_PROMPTS,
 *          labelGroupOf, aggregateClapLabels, normalizeLabelGroups, labelGroupSummary
 * @note 只放数据，不读文件、不联网、不依赖 torch：CLI/宿主/测试共用同一份词表。
 *       prompt 必须全局唯一（同一句英文只属于一个组），否则聚合会串组。
 *       权重没下载时由调用方给 `clap.ready=false`；本模块不判断安装状态。
 */

/** 四组语义标签（页面顺序也是这个顺序）。 */
export const MUSIC_LABEL_GROUPS = Object.freeze(['emotion', 'instruments', 'genre', 'scene']);

/** 页面默认每组显示前 3。 */
export const MUSIC_LABEL_TOP_N = 3;

/** @typedef {{key:string,label:string,en:string,prompt:string}} MusicLabel */

/** @type {Readonly<Record<string, ReadonlyArray<MusicLabel>>>} */
export const MUSIC_LABELS = Object.freeze({
  emotion: Object.freeze([
    { key: 'healing', label: '治愈', en: 'healing', prompt: 'healing and soothing music' },
    { key: 'warm', label: '温暖', en: 'warm', prompt: 'warm and cozy music' },
    { key: 'sad', label: '悲伤', en: 'sad', prompt: 'sad and melancholic music' },
    { key: 'cheerful', label: '欢快', en: 'cheerful', prompt: 'happy and cheerful music' },
    { key: 'intense', label: '激烈', en: 'intense', prompt: 'intense and aggressive music' },
    { key: 'calm', label: '安静', en: 'calm', prompt: 'quiet and calm music' },
    { key: 'romantic', label: '浪漫', en: 'romantic', prompt: 'romantic love music' },
    { key: 'lonely', label: '孤独', en: 'lonely', prompt: 'lonely and isolated music' },
    { key: 'nostalgic', label: '怀旧', en: 'nostalgic', prompt: 'nostalgic and memory-laden music' },
    { key: 'sacred', label: '神圣', en: 'sacred', prompt: 'sacred and spiritual music' },
    { key: 'dreamy', label: '梦幻', en: 'dreamy', prompt: 'dreamy and ethereal music' },
    { key: 'tense', label: '紧张', en: 'tense', prompt: 'tense and suspenseful music' },
    { key: 'angry', label: '愤怒', en: 'angry', prompt: 'angry and furious music' },
    { key: 'hopeful', label: '希望', en: 'hopeful', prompt: 'hopeful and uplifting music' },
    { key: 'relaxed', label: '放松', en: 'relaxed', prompt: 'relaxed and easygoing music' },
    { key: 'mysterious', label: '神秘', en: 'mysterious', prompt: 'mysterious and enigmatic music' },
    { key: 'epic', label: '史诗', en: 'epic', prompt: 'epic and cinematic music' },
    { key: 'sweet', label: '甜蜜', en: 'sweet', prompt: 'sweet and tender music' },
    { key: 'gloomy', label: '忧郁', en: 'gloomy', prompt: 'gloomy and dark music' },
    { key: 'energetic', label: '活力', en: 'energetic', prompt: 'energetic and upbeat music' },
  ]),
  instruments: Object.freeze([
    { key: 'piano', label: '钢琴', en: 'piano', prompt: 'solo piano' },
    { key: 'acoustic-guitar', label: '木吉他', en: 'acoustic guitar', prompt: 'acoustic guitar' },
    { key: 'electric-guitar', label: '电吉他', en: 'electric guitar', prompt: 'electric guitar' },
    { key: 'bass', label: '贝斯', en: 'bass guitar', prompt: 'bass guitar' },
    { key: 'drums', label: '鼓', en: 'drums', prompt: 'drum kit' },
    { key: 'violin', label: '小提琴', en: 'violin', prompt: 'violin' },
    { key: 'cello', label: '大提琴', en: 'cello', prompt: 'cello' },
    { key: 'strings', label: '弦乐', en: 'strings', prompt: 'string ensemble' },
    { key: 'flute', label: '长笛', en: 'flute', prompt: 'flute' },
    { key: 'saxophone', label: '萨克斯', en: 'saxophone', prompt: 'saxophone' },
    { key: 'trumpet', label: '小号', en: 'trumpet', prompt: 'trumpet' },
    { key: 'synthesizer', label: '合成器', en: 'synthesizer', prompt: 'synthesizer' },
    { key: 'electronic-drums', label: '电子鼓', en: 'electronic drums', prompt: 'electronic drum machine' },
    { key: 'guzheng', label: '古筝', en: 'guzheng', prompt: 'guzheng zither' },
    { key: 'erhu', label: '二胡', en: 'erhu', prompt: 'erhu fiddle' },
    { key: 'pipa', label: '琵琶', en: 'pipa', prompt: 'pipa lute' },
    { key: 'dizi', label: '笛子', en: 'dizi', prompt: 'dizi bamboo flute' },
    { key: 'organ', label: '管风琴', en: 'pipe organ', prompt: 'pipe organ' },
    { key: 'accordion', label: '手风琴', en: 'accordion', prompt: 'accordion' },
    { key: 'vocals', label: '人声', en: 'vocals', prompt: 'lead vocals' },
  ]),
  genre: Object.freeze([
    { key: 'pop', label: '流行', en: 'pop', prompt: 'pop music' },
    { key: 'rock', label: '摇滚', en: 'rock', prompt: 'rock music' },
    { key: 'edm', label: '电子', en: 'electronic dance', prompt: 'electronic dance music' },
    { key: 'hiphop', label: '嘻哈', en: 'hip hop', prompt: 'hip hop music' },
    { key: 'jazz', label: '爵士', en: 'jazz', prompt: 'jazz music' },
    { key: 'classical', label: '古典', en: 'classical', prompt: 'classical orchestral music' },
    { key: 'folk', label: '民谣', en: 'folk', prompt: 'acoustic folk music' },
    { key: 'rap', label: '说唱', en: 'rap', prompt: 'rap music' },
    { key: 'metal', label: '金属', en: 'metal', prompt: 'heavy metal music' },
    { key: 'guofeng', label: '古风', en: 'chinese traditional', prompt: 'chinese traditional style music' },
  ]),
  scene: Object.freeze([
    { key: 'night', label: '夜晚', en: 'night', prompt: 'music for the night' },
    { key: 'party', label: '派对', en: 'party', prompt: 'party dance floor music' },
    { key: 'cafe', label: '咖啡馆', en: 'cafe', prompt: 'cafe background music' },
    { key: 'gym', label: '健身房', en: 'gym', prompt: 'workout gym music' },
    { key: 'driving', label: '开车', en: 'driving', prompt: 'driving road trip music' },
    { key: 'bedtime', label: '睡前', en: 'bedtime', prompt: 'bedtime sleep music' },
    { key: 'rainy', label: '雨天', en: 'rainy day', prompt: 'rainy day music' },
    { key: 'wedding', label: '婚礼', en: 'wedding', prompt: 'wedding ceremony music' },
    { key: 'cinematic', label: '电影配乐', en: 'cinematic score', prompt: 'cinematic film score' },
    { key: 'video-game', label: '游戏', en: 'video game', prompt: 'video game soundtrack' },
  ]),
});

/** 全部英文 prompt（顺序 = 组顺序 + 组内顺序），直接给边车 `/music/clap` 的 `labels`。 */
export const MUSIC_LABEL_PROMPTS = Object.freeze(
  MUSIC_LABEL_GROUPS.flatMap((group) => MUSIC_LABELS[group].map((item) => item.prompt)),
);

const PROMPT_INDEX = (() => {
  /** @type {Record<string, {group:string,item:MusicLabel}>} */
  const map = {};
  for (const group of MUSIC_LABEL_GROUPS) {
    for (const item of MUSIC_LABELS[group]) map[item.prompt] = { group, item };
  }
  return Object.freeze(map);
})();

/** 英文 prompt → 所属组 + 词条；不认识返回 null（大小写/空白不敏感）。 */
export function labelGroupOf(prompt) {
  const key = String(prompt ?? '').trim().toLowerCase();
  if (!key) return null;
  return PROMPT_INDEX[key] || null;
}

function asScore(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function round4(value) {
  return Number(Number(value || 0).toFixed(4));
}

/**
 * CLAP 回包 → 四组 topN。
 * @param {Array<{label?:string,score?:number}>} rawLabels 边车返回的 `{label,score}`（label = 英文 prompt）
 * @param {{top?:number}} [opts]
 * @returns {{emotion:Array<{label:string,score:number}>, instruments:Array<...>,
 *            genre:Array<...>, scene:Array<...>, matched:number, ignored:number}}
 */
export function aggregateClapLabels(rawLabels, { top = MUSIC_LABEL_TOP_N } = {}) {
  const groups = { emotion: [], instruments: [], genre: [], scene: [] };
  const best = new Map(); // prompt -> score（重复同句取最高）
  let ignored = 0;
  for (const entry of Array.isArray(rawLabels) ? rawLabels : []) {
    const prompt = String(entry?.label ?? '').trim().toLowerCase();
    const score = asScore(entry?.score);
    const mapped = prompt ? labelGroupOf(prompt) : null;
    if (!mapped || score == null) { ignored += 1; continue; }
    const prev = best.get(prompt);
    if (prev == null || score > prev) best.set(prompt, score);
  }
  for (const [prompt, score] of best) {
    const mapped = labelGroupOf(prompt);
    if (!mapped) continue;
    groups[mapped.group].push({ label: mapped.item.label, key: mapped.item.key, score: round4(score) });
  }
  const limit = Math.max(1, Math.min(20, Math.floor(Number(top) || MUSIC_LABEL_TOP_N)));
  for (const group of MUSIC_LABEL_GROUPS) {
    groups[group].sort((a, b) => b.score - a.score || a.label.localeCompare(b.label, 'zh'));
    groups[group] = groups[group].slice(0, limit);
  }
  return { ...groups, matched: best.size, ignored };
}

const EMPTY_GROUPS = Object.freeze({
  emotion: Object.freeze([]), instruments: Object.freeze([]),
  genre: Object.freeze([]), scene: Object.freeze([]),
});

/**
 * 把缓存/边车里的组形状归一（损坏/缺项 → 空数组；分数钳到 0–1）。
 * 只保留 `{label,score}`（key 可选），过滤空 label；不排序、不截断（调用方决定）。
 */
export function normalizeLabelGroups(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const group of MUSIC_LABEL_GROUPS) {
    const list = Array.isArray(source[group]) ? source[group] : [];
    out[group] = list
      .map((item) => {
        const label = String(item?.label ?? '').trim();
        const score = asScore(item?.score);
        if (!label || score == null) return null;
        return { label, score: round4(Math.max(0, Math.min(1, score))) };
      })
      .filter(Boolean);
  }
  return out;
}

/** 页面一句话：每组 top1；全空返回空串（页面显示「未下载」由调用方决定）。 */
export function labelGroupSummary(groups) {
  const value = normalizeLabelGroups(groups);
  const parts = [];
  const names = { emotion: '情绪', instruments: '乐器', genre: '流派', scene: '场景' };
  for (const group of MUSIC_LABEL_GROUPS) {
    if (!value[group].length) continue;
    parts.push(`${names[group]} ${value[group].slice(0, MUSIC_LABEL_TOP_N).map((item) => item.label).join('/')}`);
  }
  return parts.join(' · ');
}

/** 空组常量（避免调用方每次 new）。 */
export const EMPTY_MUSIC_LABEL_GROUPS = EMPTY_GROUPS;
