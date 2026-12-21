/**
 * @file src/memory-inject-view.js
 * @role P58-R8 记忆页「三个数」的纯计算：硬盘占用 / 全量正文≈token / 真正进上下文≈token
 * @exports MEMORY_INJECT_FACES, memoryInjectView, tokensOfChars
 * @depends node:fs, node:path, ./memory-digest.js, ./memory-window.js, ./memory-v2.js
 * @note 只读：不写任何记忆文件、不改索引（清单/索引缺失时**不渲染清单**，readOnce 给 null，
 *       因为 renderMemoryChecklistSections 在索引缺失时会顺手重建 = 写盘）。
 *       token 一律是「字符 ÷ 2 向上取整」的粗估（沿用页面既有口径，不是模型真实 token）：
 *       中文一个字大约 0.5–1 token，宁可标 ≈ 也不假装精确。
 *       进上下文的口径：`指针 96 字（入口一句）+ 当前窗口的最近记忆`。
 *       指针只算一次（total），分层里每层都重复算它 —— 因为那句入口本来就是这层的入口。
 * @ai 改这里前：① 不要把「清单读一次」和「正文全量」混成一个数：前者是 readOnceTokens，
 *      后者是 bodyTokens；② 没有数据要返回 null 而不是 0（页面显示「—」）；
 *      ③ 不要为了显示去重建索引 —— 那会写盘。
 */
import fs from 'node:fs';
import path from 'node:path';
import { renderMemoryChecklistSections, renderMemoryDigestSections, renderRecentMemorySections } from './memory-digest.js';
import { recentWindowFor } from './memory-window.js';
import { memoryV2Paths } from './memory-v2.js';

/** 面的口径：main 看全部面；qq 只算主人私聊；bili 只算 B站。 */
export const MEMORY_INJECT_FACES = Object.freeze(['main', 'qq', 'bili']);

/** 粗估 token：2 字≈1 token，向上取整；非数返回 null（页面显示「—」）。 */
export function tokensOfChars(chars) {
  const n = Number(chars);
  if (!Number.isFinite(n) || n < 0) return null;
  return n === 0 ? 0 : Math.ceil(n / 2);
}

function fileBytes(file) {
  try { return fs.statSync(file).size; } catch { return 0; }
}

function dirBytes(dir) {
  let total = 0;
  let names = [];
  try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const item of names) {
    const full = path.join(dir, item.name);
    if (item.isDirectory()) total += dirBytes(full);
    else total += fileBytes(full);
  }
  return total;
}

function readJsonSafe(file, fallback = null) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch { return fallback; }
}

function strLen(value) {
  return String(value ?? '').length;
}

/** 短时正文全量：短时事件正文（含 `.1` 轮转）的字符数。 */
function shortBodyChars(characterDir) {
  const p = memoryV2Paths(characterDir);
  let chars = 0;
  for (const file of [`${p.short}.1`, p.short]) {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const item = JSON.parse(trimmed);
        chars += strLen(item?.text);
      } catch {}
    }
  }
  return chars;
}

/** 长时正文全量：long-term/*.jsonl 的 review+thought（含已归档条目，硬盘上就是这些字）。 */
function longBodyChars(characterDir) {
  const p = memoryV2Paths(characterDir);
  let chars = 0;
  let names = [];
  try { names = fs.readdirSync(p.longDir).filter((name) => /^\d{4}-\d{2}\.jsonl$/.test(name)); } catch { return 0; }
  for (const name of names) {
    let text = '';
    try { text = fs.readFileSync(path.join(p.longDir, name), 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const item = JSON.parse(trimmed);
        chars += strLen(item?.review) + strLen(item?.thought);
      } catch {}
    }
  }
  return chars;
}

/** 关键正文全量：critical/<分类>/*.md 的字符数（归档区里的旧文件不算，它们已是数字生命卡）。 */
function criticalBodyChars(characterDir) {
  const p = memoryV2Paths(characterDir);
  let chars = 0;
  let names = [];
  try { names = fs.readdirSync(p.criticalDir, { withFileTypes: true }); } catch { return 0; }
  for (const item of names) {
    if (!item.isDirectory()) continue;
    const dir = path.join(p.criticalDir, item.name);
    let files = [];
    try { files = fs.readdirSync(dir).filter((name) => name.endsWith('.md') && !name.startsWith('.')); } catch { continue; }
    for (const name of files) {
      try { chars += fs.readFileSync(path.join(dir, name), 'utf8').length; } catch {}
    }
  }
  return chars;
}

function configMemory(config) {
  const home = config && typeof config === 'object' ? config.characterHome : null;
  const memory = home && typeof home === 'object' ? home.memory : null;
  return memory && typeof memory === 'object' ? memory : {};
}

function ownerOf(config) {
  const value = String(config?.ownerQQ ?? '').trim();
  return value;
}

/**
 * 记忆页三个数（纯读）。
 * @param {string} characterDir 角色目录
 * @param {{face?:'main'|'qq'|'bili', now?:number, config?:object, lastPromptAt?:number,
 *          windowMode?:'wide'|'narrow'}} options
 *   lastPromptAt：上次主循环投递时间（页面从 subsystems/state.json 带进来）；缺省按「久别」算宽窗。
 *   windowMode：显式指定窗口（测试/预览用），优先于 lastPromptAt。
 * @returns {{ok:true, face:string, windowMode:'wide'|'narrow', windowLimitChars:number,
 *            pointerChars:number, recentChars:number, recentRounds:number,
 *            layers:{short:object,long:object,critical:object,digitalLife:{bytes:number}},
 *            total:{bytes:number, bodyChars:number, bodyTokens:number, injectedChars:number, injectedTokens:number}}}
 */
export function memoryInjectView(characterDir, {
  face = 'main', now = Date.now(), config = {}, lastPromptAt = 0, windowMode = '',
} = {}) {
  const dir = String(characterDir ?? '');
  if (!dir || !fs.existsSync(dir)) {
    return { ok: false, code: 'MEMORY_INJECT_NO_CHARACTER', error: '还没有角色目录', hint: '先在角色卡页新建一个角色' };
  }
  const resolvedFace = MEMORY_INJECT_FACES.includes(String(face)) ? String(face) : 'main';
  const at = Number.isFinite(Number(now)) && Number(now) > 0 ? Number(now) : Date.now();

  // 窗口：主循环看「上次提示词隔了多久」；QQ/B站 固定窄窗（同一刻 = 窄窗）。
  const wideWin = recentWindowFor({ lastPromptAt: 0, now: at, config });
  const narrowWin = recentWindowFor({ lastPromptAt: at, now: at, config });
  const detected = resolvedFace === 'main'
    ? recentWindowFor({ lastPromptAt, now: at, config })
    : narrowWin;
  const requested = String(windowMode ?? '');
  const recentMode = requested === 'wide' || requested === 'narrow' ? requested : detected.mode;
  const recentWin = recentMode === 'wide' ? wideWin : narrowWin;
  const recentLimit = recentWin.limitChars;

  // 当前窗口的最近记忆（真实渲染出来的字数，不是估算）。
  let recentChars = 0;
  let recentRounds = 0;
  // P74-R3：注入预览按真实读者算。QQ 面（管理员私聊预览）默认只读本会话 private:<ownerQQ>；
  // 没有 ownerQQ 就没有可读会话（不再用旧的“主人 + 别处最近”全量口径）。
  const previewOwnerQQ = ownerOf(config);
  const previewQqKey = previewOwnerQQ ? `private:${previewOwnerQQ}` : '';
  try {
    const options = { limitChars: recentLimit, maxRounds: recentWin.maxRounds };
    if (resolvedFace === 'qq') { options.mode = 'qq'; options.platform = 'qq'; options.ownerQQ = previewOwnerQQ; if (previewQqKey) options.key = previewQqKey; }
    else if (resolvedFace === 'bili') options.mode = 'bili';
    else options.mode = 'all';
    if (resolvedFace !== 'qq' || previewQqKey) {
      const recent = renderRecentMemorySections(dir, options);
      recentChars = Number(recent.chars) || 0;
      recentRounds = Number(recent.rounds) || 0;
    }
  } catch {
    recentChars = 0;
    recentRounds = 0;
  }

  // 指针：用真实渲染（自 P52 起就是固定一句入口，不读记忆正文）。
  let pointerChars = 0;
  try { pointerChars = Number(renderMemoryDigestSections(dir).chars) || 0; } catch { pointerChars = 0; }

  // 清单「读一次」的粗估：每层清单正文的字数（工具一次调用拿到的量级）。
  // 索引缺失/坏掉时不给这个数（页面显示「—」）—— 因为 renderMemoryChecklistSections
  // 在索引缺失时会顺手重建 = 写盘；体检只读，绝不为了显示去改文件。
  const v2 = memoryV2Paths(dir);
  const indexUsable = (file) => {
    const raw = readJsonSafe(file, null);
    return Boolean(raw && Array.isArray(raw.entries));
  };
  const canReadChecklist = indexUsable(v2.longIndex) && indexUsable(v2.criticalIndex);
  let checklist = { short: '', long: '', critical: '' };
  if (canReadChecklist) {
    try {
      const memory = configMemory(config);
      checklist = renderMemoryChecklistSections(dir, {
        mode: resolvedFace === 'bili' ? 'bili' : resolvedFace === 'qq' ? 'qq' : 'all',
        key: resolvedFace === 'qq' ? previewQqKey : '', platform: resolvedFace === 'main' ? 'main' : resolvedFace,
        ownerQQ: previewOwnerQQ,
        now: at,
        budgets: {
          short: memory.shortInjectChars ?? 30000,
          long: memory.longInjectChars ?? 10000,
          longCatalog: memory.longCatalogChars ?? 7000,
          longRecall: memory.longRecallChars ?? 3000,
          critical: memory.criticalInjectChars ?? 10000,
          preview: memory.previewChars ?? 300,
          recallEntry: memory.longRecallEntryChars ?? 800,
          maxRecall: memory.maxRecallEntries ?? 3,
          total: memory.digestMaxChars ?? 50000,
        },
        autoRecall: memory.autoRecall !== false,
      });
    } catch { checklist = { short: '', long: '', critical: '' }; }
  }

  const shortBody = shortBodyChars(dir);
  const longBody = longBodyChars(dir);
  const criticalBody = criticalBodyChars(dir);
  const digitalPaths = path.join(dir, 'memory-v2', 'digital-life');
  const digitalIndex = readJsonSafe(path.join(digitalPaths, 'index.json'), null);
  const digitalCount = Array.isArray(digitalIndex?.items) ? digitalIndex.items.length : 0;

  const bytes = {
    short: fileBytes(`${v2.short}.1`) + fileBytes(v2.short),
    long: dirBytes(v2.longDir),
    critical: dirBytes(v2.criticalDir),
    digitalLife: dirBytes(digitalPaths),
  };

  const layerOf = ({ bodyChars = 0, readChars = 0, injected = 0, extra = {} }) => ({
    bytes: 0,
    bodyChars,
    bodyTokens: tokensOfChars(bodyChars),
    // 进上下文：短时 = 指针 + 最近记忆；长时/关键 = 只算入口指针（正文不进提示词）。
    injectedChars: injected,
    injectedTokens: tokensOfChars(injected),
    // 读一次（清单整个读一遍）的粗估；没有清单数据给 null，页面显示「—」。
    readOnceChars: readChars > 0 ? readChars : null,
    readOnceTokens: readChars > 0 ? tokensOfChars(readChars) : null,
    ...extra,
  });

  const layers = {
    short: { ...layerOf({
      bodyChars: shortBody,
      readChars: strLen(checklist.short),
      injected: pointerChars + recentChars,
    }), bytes: bytes.short },
    long: { ...layerOf({
      bodyChars: longBody,
      readChars: strLen(checklist.long),
      injected: pointerChars,
    }), bytes: bytes.long },
    critical: { ...layerOf({
      bodyChars: criticalBody,
      readChars: strLen(checklist.critical),
      injected: pointerChars,
    }), bytes: bytes.critical },
    // 数字生命卡不进提示词：只给占用与条数，注入不给数（页面显示「—」）。
    digitalLife: { bytes: bytes.digitalLife, count: digitalCount },
  };

  const totalBody = shortBody + longBody + criticalBody;
  const totalInjected = pointerChars + recentChars;
  return {
    ok: true,
    face: resolvedFace,
    windowMode: recentMode,
    windowLimitChars: recentLimit,
    windowMaxRounds: recentWin.maxRounds,
    pointerChars,
    recentChars,
    recentRounds,
    layers,
    total: {
      bytes: bytes.short + bytes.long + bytes.critical + bytes.digitalLife,
      bodyChars: totalBody,
      bodyTokens: tokensOfChars(totalBody),
      injectedChars: totalInjected,
      injectedTokens: tokensOfChars(totalInjected),
    },
    note: 'token 是「字符 ÷ 2」的粗估；进上下文 = 指针 + 当前窗口最近记忆，正文靠工具按需读。',
  };
}
