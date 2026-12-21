/**
 * @file lib/memory-v2.js
 * @role 四层记忆宿主服务：查询 / 搜索 / 新增 / 纠正 / 归档 / 迁移
 * @exports createMemoryV2Service
 * @depends src/character-persona.js, src/memory-v2.js, src/memory-write-service.js, src/character-home-guard.js
 * @note 长时/关键只追加；纠正用 revises；删除=归档。短时由桥接脚本自动写，宿主只读；
 *       唯一例外是主人主动删掉一轮（delete-short），必须走 memory-write-service 的角色写锁。
 *       所有正文写入过共享 guard.scanMemoryText；能力范围以当前角色目录为界。
 * @ai 改这个文件前：① 不要在宿主里裸读-改-写短时（走 deleteShortRound 锁内实现，见 R-7）；
 *     ② 关键索引按时间升序；③ 迁移只跑一次且幂等；④ 失败带 code/error/hint。
 */
import fs from 'node:fs';
import path from 'node:path';
import { sessionKind } from '../../../src/qq-key.js';
import { characterPaths, readCurrentCharacter, readManifest } from '../../../src/character-persona.js';
import {
  readLongTerm, readLongTermById, searchLongTerm, readCritical, readCriticalIndex,
  searchCritical, readShortTerm, readTransient, memoryV2Stats, criticalCategories,
  CRITICAL_LABELS,
  groupShortTermRounds, shortRoundById, searchShortTermRounds, readShortTermTitles, writeShortTermTitle,
  readCriticalComments,
} from '../../../src/memory-v2.js';
import {
  appendCommentMemory, archiveLongMemory, archiveKeyMemory, migrateMemory,
  getMemoryClarity, setMemoryClarity, forgetMemory, deleteShortRound,
  requestCriticalForget, forceForgetCritical, restoreMemory, restoreArchiveSafe, listMemoryArchive,
  memoryArchiveStats, listMemoryForgetRequests, sweepForget,
} from '../../../src/memory-write-service.js';
import { renderMemoryDigest, renderMemoryDigestSections } from '../../../src/memory-digest.js';
import { memoryInjectView } from '../../../src/memory-inject-view.js';
import { checkMemoryIndex, repairMemoryIndex } from '../../../src/memory-index-check.js';
import { readDiaryStatus } from '../../../src/memory-diary.js';
import { resolveTimezone } from '../../../src/local-time.js';
import {
  listConsolidationDrafts, readConsolidationDraft, applyConsolidationDraft, rejectConsolidationDraft,
} from '../../../src/memory-consolidation.js';
import { readSubsystemState } from '../../../src/subsystems/state.js';
import { scanMemoryText } from '../../../src/character-home-guard.js';
import { readQqConfig } from './store.js';
import { consoleLogPath, readConsoleRecords } from './console-chat-store.js';

function fail(code, error, hint) {
  return { ok: false, code, error, hint };
}

function resolveTarget(id) {
  const current = readCurrentCharacter();
  const targetId = String(id ?? '').trim() || current?.id;
  if (!targetId) return { error: fail('NO_CHARACTER', '还没有角色', '先在「角色卡」页新建一个角色') };
  const manifest = readManifest(targetId);
  if (!manifest) return { error: fail('NO_CHARACTER', `角色不存在：${targetId}`, '刷新页面后重新选择角色') };
  return { id: targetId, manifest, paths: characterPaths(targetId), isCurrent: current?.id === targetId };
}

async function ensureMigrated(target) {
  try {
    return await migrateMemory(target.paths.dir, {
      memoryJson: target.paths.memoryJson,
      memoryFullJsonl: target.paths.memoryFullJsonl,
    });
  } catch {
    return { ok: false, skipped: true };
  }
}

function memoryConfigOf() {
  try { return readQqConfig().config?.characterHome?.memory ?? {}; } catch { return {}; }
}

/** P77-FIX2：记忆页「今天有没有写日记」中性提示的真源（只读长时层，按配置时区算本地日）。 */
function diaryStatusOf(target) {
  try {
    const cfg = readQqConfig()?.config || {};
    return readDiaryStatus(target.paths.dir, { now: Date.now(), timeZone: resolveTimezone(cfg) });
  } catch (error) {
    return { ok: false, written: false, count: 0, day: '', latestAt: '', error: String(error?.message ?? error) };
  }
}

function memoryBudgetsOf(cfg = memoryConfigOf()) {
  const inject = cfg.inject && typeof cfg.inject === 'object' ? cfg.inject : {};
  return {
    short: Math.max(200, Number(cfg.shortInjectChars) || 30000),
    long: Math.max(200, Number(cfg.longInjectChars) || 10000),
    longCatalog: Math.max(200, Number(cfg.longCatalogChars) || 7000),
    longRecall: Math.max(200, Number(cfg.longRecallChars) || 3000),
    critical: Math.max(100, Number(cfg.criticalInjectChars) || 10000),
    preview: Math.max(50, Number(cfg.previewChars) || 300),
    recallEntry: Math.max(100, Number(cfg.longRecallEntryChars) || 800),
    maxRecall: Math.max(1, Number(cfg.maxRecallEntries) || 3),
    total: Math.max(1000, Number(cfg.digestMaxChars) || 50000),
  };
}

function injectionStats(target) {
  const cfg = memoryConfigOf();
  const budget = memoryBudgetsOf(cfg);
  let sections = { short: '', long: '', critical: '', chars: 0 };
  try {
    sections = renderMemoryDigestSections(target.paths.dir, {
      mode: 'all', key: '', platform: 'qq', budgets: budget, autoRecall: cfg.autoRecall !== false,
    });
  } catch {}
  const tokens = (chars) => Math.max(0, Math.ceil(Number(chars) / 2));
  const one = (chars, cap) => ({ chars, tokens: tokens(chars), budget: cap });
  const totalChars = Number(sections.chars) || 0;
  return {
    short: one(String(sections.short || '').length, budget.short),
    long: one(String(sections.long || '').length, budget.long),
    critical: one(String(sections.critical || '').length, budget.critical),
    total: { chars: totalChars, tokens: tokens(totalChars), budget: budget.total },
  };
}

/** 清晰度分布：0=已遗忘，1–5=可读线索，6–10=必读线索（正文仍用工具读）。 */
function clarityDistribution(target, gapMinutes = 30) {
  const out = {
    short: { zero: 0, low: 0, high: 0 },
    long: { zero: 0, low: 0, high: 0 },
  };
  try {
    const records = readShortTerm(target.paths.dir, { hours: 24 * 365, maxEvents: 5000 });
    for (const round of groupShortTermRounds(records, { gapMinutes, limit: 0 })) {
      const value = getMemoryClarity(target.paths.dir, { layer: 'short', id: round.id, since: round.startedAt });
      if (value <= 0) out.short.zero += 1;
      else if (value <= 5) out.short.low += 1;
      else out.short.high += 1;
    }
    // P74-R3：控制台记忆页是主人面的人看视图（不进模型），按主循环 on-demand 读者显示全部非真空条目。
    for (const entry of readLongTerm(target.paths.dir, { limit: 1000, mode: 'on-demand', reader: 'main' })) {
      const value = getMemoryClarity(target.paths.dir, { layer: 'long', id: entry.id, since: entry.at });
      if (value <= 0) out.long.zero += 1;
      else if (value <= 5) out.long.low += 1;
      else out.long.high += 1;
    }
  } catch {}
  return out;
}

/**
 * P59-R20：控制台记录（console-log.jsonl）的真实统计，只读。
 * 文件不存在/读不到 → null（页面显示「—」，不拿 0 冒充「没有」）。
 * bodyTokens 沿用页面口径「正文字数 ÷ 2 向上取整」的粗估。
 */
function consoleLogDigest(characterDir) {
  try {
    const file = consoleLogPath(characterDir);
    if (!fs.existsSync(file)) return null;
    const records = readConsoleRecords(characterDir, { limit: 8000 });
    let chars = 0;
    for (const record of records) chars += String(record?.text ?? '').length;
    return {
      bytes: fs.statSync(file).size,
      bodyTokens: chars === 0 ? 0 : Math.ceil(chars / 2),
      events: records.length,
    };
  } catch {
    return null;
  }
}

function statsOf(target, { gapMinutes = 30 } = {}) {
  const stats = memoryV2Stats(target.paths.dir);
  let shortRounds = 0;
  try {
    const records = readShortTerm(target.paths.dir, { hours: 24 * 365, maxEvents: 500 });
    shortRounds = groupShortTermRounds(records, { gapMinutes }).length;
  } catch {}
  return {
    ...stats,
    console: Number(stats.console) || 0,
    // P59-R20：控制台对话记录（console-log.jsonl）的真实占用/正文/条数；取不到给 null。
    consoleLog: consoleLogDigest(target.paths.dir),
    shortRounds,
    inject: injectionStats(target),
    clarity: clarityDistribution(target, gapMinutes),
    digital: memoryArchiveStats(target.paths.dir),
    forgetPending: listMemoryForgetRequests(target.paths.dir, { status: 'pending' }).items.length,
    categoriesList: criticalCategories(target.paths.dir).map((item) => ({ ...item, label: CRITICAL_LABELS[item.id] || item.label })),
  };
}

async function snapshot(id, query = {}) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  await ensureMigrated(target);
  const layer = ['transient', 'short', 'long', 'critical', 'digital', 'all'].includes(query.layer) ? query.layer : 'short';
  const key = String(query.key ?? '').trim();
  const q = String(query.q ?? '').trim();
  const category = String(query.category ?? '').trim();
  const gapMinutes = Math.max(5, Math.min(240, Number(query.gap) || 30));
  const limit = Math.max(1, Math.min(500, Number(query.limit) || 40));
  const ownerQQ = String(readQqConfig()?.config?.ownerQQ ?? '').trim();
  const isOwnerScope = (scope) => Boolean(ownerQQ) && String(scope ?? '') === `private:${ownerQQ}`;
  const base = {
    ok: true,
    character: { id: target.id, name: target.manifest.name, isCurrent: target.isCurrent },
    layer,
    stats: statsOf(target, { gapMinutes }),
    // P58-R8：打开记忆页就体检一次索引（只读）；不一致时页面标红 + 一键修。
    indexCheck: checkMemoryIndex(target.paths.dir, { now: Date.now() }),
    // P77-FIX2：日记只看长时层；页面只显示「今天还没写 / 今天已写」，不弹窗打扰主人。
    diary: diaryStatusOf(target),
    categories: criticalCategories(target.paths.dir).map((item) => ({ ...item, label: CRITICAL_LABELS[item.id] || item.label })),
    paths: { dir: target.paths.memoryV2Dir, short: path.join(target.paths.memoryV2Dir, 'short-term.jsonl') },
  };
  if (layer === 'transient') {
    return {
      ...base,
      records: readTransient(target.paths.dir, { key, limit: Math.min(200, limit) }),
      note: '瞬时记忆只做控制台对话回放，没有单独存储，也不进提示词。',
    };
  }
  if (layer === 'short') {
    // 页面看的是“已经存下来的短时记忆”，不受注入用的 48 小时窗限制；轮数由 memoryUi 控制。
    const records = readShortTerm(target.paths.dir, { key, hours: 24 * 365, maxEvents: 500 });
    const titles = readShortTermTitles(target.paths.dir).entries;
    const allRounds = groupShortTermRounds(records, { gapMinutes, limit: 0 }).map((round) => {
      const cached = titles[round.id];
      const clarity = getMemoryClarity(target.paths.dir, { layer: 'short', id: round.id, since: round.startedAt });
      const named = Boolean(cached?.title);
      const owner = isOwnerScope(round.key);
      if (!named) return { ...round, clarity, owner, unnamed: true };
      return { ...round, clarity, owner, title: cached.title, titleSource: cached.by === 'owner' ? 'owner' : 'model' };
    });
    const conversations = (() => {
      const map = new Map();
      for (const round of allRounds) {
        const key = String(round.key ?? '');
        const owner = isOwnerScope(key);
        // P59-R18：群聊短时记忆 key=group:<roomId>，不是 QQ 数字会话键；单独给「群聊 · 她的家」标签。
        const groupKey = key.startsWith('group:') || key.startsWith('mobile:group:');
        const label = groupKey
          ? (round.groupName ? `群聊 · ${round.groupName}` : '群聊')
          : sessionKind(key) === 'group'
          ? (round.groupName || 'QQ群聊')
          : sessionKind(key) === 'private'
            ? (owner ? '主人私聊' : 'QQ私聊')
            : key === 'bili-dm' ? 'B站私信'
              : key === 'bili' ? 'B站'
                : key === 'console' ? '主循环'
                  : key === 'pet' ? '桌宠' : (key || '对话');
        const item = map.get(key) || { key, label, owner: false, count: 0 };
        item.count += 1;
        item.owner = item.owner || owner;
        map.set(key, item);
      }
      return [...map.values()].sort((a, b) => b.count - a.count);
    })();
    const filtered = q ? searchShortTermRounds(allRounds, q) : allRounds;
    const rounds = filtered.slice(-limit);
    return {
      ...base,
      records,
      rounds,
      conversations,
      titles,
      gapMinutes,
    };
  }
  if (layer === 'long') {
    const uiPolicy = key ? {} : { mode: 'on-demand', reader: 'main' };
    const records = q || query.tag || query.from || query.to
      ? await searchLongTerm(target.paths.dir, { q, tag: query.tag, from: query.from, to: query.to, key, limit, ...uiPolicy })
      : readLongTerm(target.paths.dir, { limit, key, ...uiPolicy });
    return {
      ...base,
      records: records.map((entry) => ({
        ...entry,
        owner: isOwnerScope(entry.scope),
        clarity: getMemoryClarity(target.paths.dir, { layer: 'long', id: entry.id, since: entry.at }),
      })),
    };
  }
  if (layer === 'critical') {
    const id2 = String(query.entry ?? '').trim();
    if (id2) {
      const entry = readCritical(target.paths.dir, id2);
      if (!entry) return fail('MEMORY_NOT_FOUND', '关键记忆不存在', '刷新列表后重试');
      return { ...base, entry, comments: readCriticalComments(target.paths.dir, entry.id) };
    }
    const comments = readCriticalComments(target.paths.dir);
    const pending = new Set(listMemoryForgetRequests(target.paths.dir, { status: 'pending' }).items.map((item) => item.memoryId));
    const uiPolicy = key ? {} : { mode: 'on-demand', reader: 'main' };
    const records = q || category || query.from || query.to
      ? searchCritical(target.paths.dir, { q, category, key, from: query.from, to: query.to, limit, ...uiPolicy })
      : readCriticalIndex(target.paths.dir).entries.slice().reverse().slice(0, limit);
    return {
      ...base,
      forgetRequests: listMemoryForgetRequests(target.paths.dir).items,
      records: records.map((entry) => ({
        ...entry,
        owner: isOwnerScope(entry.scope),
        commentCount: (comments[entry.id] ?? []).length,
        forgetPending: pending.has(entry.id),
      })),
    };
  }
  if (layer === 'digital') {
    return {
      ...base,
      items: listMemoryArchive(target.paths.dir, { q, limit }),
      digital: memoryArchiveStats(target.paths.dir),
    };
  }
  // all：跨长时 + 关键搜索
  const uiPolicy = key ? {} : { mode: 'on-demand', reader: 'main' };
  const [long, critical] = await Promise.all([
    q ? searchLongTerm(target.paths.dir, { q, key, limit, ...uiPolicy }) : Promise.resolve([]),
    Promise.resolve(q ? searchCritical(target.paths.dir, { q, key, limit, ...uiPolicy }) : []),
  ]);
  return { ...base, long, critical };
}

function addLong(id, body = {}) {
  void id; void body;
  return fail('MEMORY_ADD_DISABLED', '控制台不再手动新增长时记忆', '长时记忆由角色在主循环/QQ/B站里自己写');
}

function addKey(id, body = {}) {
  void id; void body;
  return fail('MEMORY_ADD_DISABLED', '控制台不再手动新增关键记忆', '关键记忆由角色在主循环/QQ/B站里自己写');
}

function archive(id, body = {}) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const layer = String(body.layer ?? '');
  const memoryId = String(body.id ?? '').trim();
  if (!memoryId) return fail('MEMORY_ID', '缺少记忆 id', '刷新列表后重试');
  try {
    const result = layer === 'critical'
      ? archiveKeyMemory(target.paths.dir, memoryId, { source: 'owner' })
      : archiveLongMemory(target.paths.dir, memoryId, { source: 'owner' });
    if (result.ok === false) return fail('MEMORY_ARCHIVE', result.error || '归档失败', '刷新列表后重试');
    return { ok: true, ...(result.result ?? {}), revision: result.revision, stats: statsOf(target) };
  } catch (error) {
    return fail('MEMORY_ARCHIVE', `归档失败：${String(error?.message ?? error)}`, '检查角色目录是否可写');
  }
}

function deleteShort(id, body = {}) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const roundId = String(body.roundId ?? body.id ?? '').trim();
  if (!roundId) return fail('MEMORY_ROUND', '缺少短时轮次 id', '刷新列表后重试');
  const gapMinutes = Math.max(5, Math.min(240, Number(body.gapMinutes) || 30));
  try {
    const records = readShortTerm(target.paths.dir, { hours: 24 * 365, maxEvents: 5000 });
    const round = shortRoundById(records, roundId, { gapMinutes });
    if (!round) return fail('MEMORY_ROUND', '这一轮已经变了或不存在', '刷新列表后重试');
    const ids = round.messages.map((item) => String(item.id ?? '')).filter(Boolean);
    // P33-R3（诊断 R-7）：删除必须走 memory-write-service 的角色写锁。
    // 旧实现锁外 readFileSync → filter → renameSync：窗口内桥接 append 的新行不在
    // 快照里，rename 后丢失；还会和 2MB 轮转 rename 互踩。现在只按这批 id 删，
    // 期间新写入的行必然保留；`.1` 轮转、清晰度、标题缓存一并处理。
    const deleted = deleteShortRound(target.paths.dir, { ids, roundId: round.id });
    if (!deleted.ok) {
      return fail(deleted.code || 'MEMORY_DELETE', deleted.error || '短时删除失败', deleted.hint || '检查角色目录是否可写');
    }
    return {
      ok: true,
      roundId,
      removed: deleted.removed,
      titleCleaned: deleted.titleCleaned === true,
      backup: path.join(target.paths.dir, '_work', 'memory-archive-backup'),
      stats: statsOf(target),
    };
  } catch (error) {
    return fail('MEMORY_DELETE', `短时删除失败：${String(error?.message ?? error)}`, '检查角色目录是否可写');
  }
}
function cleanShortTitle(value) {
  return String(value ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/^[\s"'“”‘’《》【】]+|[\s"'“”‘’《》【】]+$/g, '')
    .replace(/[。！？!?；;，,、：:]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 24);
}

async function titleShort(id, body = {}, complete = null) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const roundId = String(body.roundId ?? '').trim();
  if (!roundId) return fail('MEMORY_ROUND', '缺少轮次 id', '刷新短时列表后重试');
  const gapMinutes = Math.max(5, Math.min(240, Number(body.gapMinutes) || 30));
  const records = readShortTerm(target.paths.dir, { maxEvents: 500 });
  const round = shortRoundById(records, roundId, { gapMinutes });
  if (!round) return fail('MEMORY_ROUND', '这一轮已经变了或不存在', '刷新短时列表后重试');
  const cached = readShortTermTitles(target.paths.dir).entries[round.id];
  if (cached?.title) return { ok: true, roundId: round.id, title: cached.title, cached: true };
  if (typeof complete !== 'function') {
    return fail('MODEL_UNAVAILABLE', '当前没有可用的模型来取名', '检查 DSH 默认模型或稍后重试；标题会保留场景名');
  }
  const transcript = round.messages.slice(0, 80).map((item) => {
    const who = item.isSelf ? 'ta' : item.isOwner ? '主人' : (item.speaker || '对方');
    return `[${String(item.at).slice(11, 16)}] ${who}：${String(item.text ?? '').slice(0, 220)}`;
  }).join('\n').slice(0, 1800);
  try {
    const raw = await complete({
      system: `你是「${target.manifest.name}」。下面是你刚经历的一段对话。请用第一人称、口语化地给它起一个 4-12 个字的记忆标题，像日记标题，具体、不剧透。只输出标题本身，不要引号、标点或解释。`,
      user: `场景：${round.scene}\n时间：${round.startedAt} ~ ${round.endedAt}\n${transcript}`,
      maxTokens: 60,
      temperature: 0.7,
      task: 'memoryTitle',
    });
    const title = cleanShortTitle(raw);
    if (!title) return fail('MODEL_EMPTY', '模型没有给出可用标题', '可以再点一次「让角色取名」，或先保留场景标题');
    writeShortTermTitle(target.paths.dir, round.id, title, { by: 'model' });
    return { ok: true, roundId: round.id, title, cached: false };
  } catch (error) {
    return fail(error?.code || 'MEMORY_TITLE', `取名失败：${String(error?.message ?? error)}`, error?.hint || '标题会保留场景名；可以稍后再试');
  }
}

function addComment(id, body = {}) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const entryId = String(body.id ?? '').trim();
  const text = String(body.text ?? '').trim();
  if (!entryId) return fail('MEMORY_ID', '缺少关键记忆 id', '刷新列表后重试');
  if (!text) return fail('MEMORY_COMMENT_EMPTY', '评论不能为空', '写一句话再提交');
  const entry = readCritical(target.paths.dir, entryId);
  if (!entry) return fail('MEMORY_NOT_FOUND', '关键记忆不存在', '刷新列表后重试');
  const problem = scanMemoryText(text);
  if (problem) return problem;
  const result = appendCommentMemory(target.paths.dir, { id: entryId, text, author: '主人', authorType: 'owner' }, { source: 'owner', idempotencyKey: body.idempotencyKey });
  if (!result.ok) return fail(result.code || 'MEMORY_COMMENT_LIMIT', result.error || '这条记忆的评论太多，或内容为空', '先整理旧评论；单条记忆最多 200 条评论');
  return { ok: true, comment: result.comment, duplicate: result.duplicate === true, comments: readCriticalComments(target.paths.dir, entryId), stats: statsOf(target) };
}

async function action(id, body = {}, complete = null) {
  const act = String(body.action ?? '');
  if (act === 'add-long') return addLong(id, body);
  if (act === 'add-key') return addKey(id, body);
  if (act === 'title-short') return titleShort(id, body, complete);
  if (act === 'add-comment') return addComment(id, body);
  if (act === 'forget') {
    const target = resolveTarget(id);
    if (target.error) return target.error;
    const layer = String(body.layer ?? '').trim();
    const memoryId = String(body.id ?? body.memoryId ?? '').trim();
    if (!memoryId) return fail('MEMORY_ID', '缺少记忆 id', '刷新列表后重试');
    const result = layer === 'critical'
      ? requestCriticalForget(target.paths.dir, { memoryId })
      : forgetMemory(target.paths.dir, { layer, id: memoryId });
    if (!result.ok) return fail(result.code || 'MEMORY_FORGET', result.error || '遗忘失败', result.hint || '刷新后重试');
    return { ...result, stats: statsOf(target) };
  }
  if (act === 'set-clarity') {
    const target = resolveTarget(id);
    if (target.error) return target.error;
    const result = setMemoryClarity(target.paths.dir, {
      layer: String(body.layer ?? '').trim(),
      id: String(body.id ?? '').trim(),
      value: Number(body.value),
    });
    if (!result.ok) return fail(result.code || 'MEMORY_CLARITY', result.error || '清晰度保存失败', result.hint || '刷新后重试');
    // 主人把清晰度拖到 0：立即归档，不等下一轮 sweep。
    const swept = Number(result.value) <= 0 ? sweepForget(target.paths.dir) : null;
    return { ...result, swept, stats: statsOf(target) };
  }
  if (act === 'force-forget') {
    const target = resolveTarget(id);
    if (target.error) return target.error;
    const result = forceForgetCritical(target.paths.dir, { memoryId: String(body.id ?? '').trim() });
    if (!result.ok) return fail(result.code || 'MEMORY_FORGET', result.error || '强制归档失败', result.hint || '刷新后重试');
    return { ...result, stats: statsOf(target) };
  }
  if (act === 'restore') {
    const target = resolveTarget(id);
    if (target.error) return target.error;
    const archiveId = String(body.archiveId ?? body.id ?? '').trim();
    if (!archiveId) return fail('ARCHIVE_ID', '缺少归档 id', '刷新数字生命卡后重试');
    const result = restoreMemory(target.paths.dir, archiveId);
    if (!result.ok) return fail(result.code || 'MEMORY_RESTORE', result.error || '恢复失败', result.hint || '刷新后重试');
    return { ...result, stats: statsOf(target) };
  }
  if (act === 'archive') return archive(id, body);
  if (act === 'delete-short') return deleteShort(id, body);
  if (act === 'migrate') {
    const target = resolveTarget(id);
    if (target.error) return target.error;
    return { ok: true, ...(await ensureMigrated(target)), stats: statsOf(target) };
  }
  if (act === 'rebuild-index') {
    const target = resolveTarget(id);
    if (target.error) return target.error;
    const result = readCriticalIndex(target.paths.dir);
    return { ok: true, ...result, stats: statsOf(target) };
  }
  return fail('MEMORY_UNKNOWN_ACTION', `未知操作：${act}`, '刷新页面后重试');
}

function fullConfigOf() {
  try { return readQqConfig().config ?? {}; } catch { return {}; }
}

function characterBrief(target) {
  return { id: target.id, name: target.manifest.name, isCurrent: target.isCurrent };
}

/** P58-R8：记忆页三个数（占用 / 正文≈token / 进上下文≈token + 每层读一次≈token）。 */
function injectView(id, query = {}) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const config = fullConfigOf();
  let lastPromptAt = 0;
  try { lastPromptAt = Number(readSubsystemState(target.paths.dir, target.id)?.lastMainPromptAt) || 0; } catch {}
  const view = memoryInjectView(target.paths.dir, {
    face: String(query.face ?? 'main'),
    windowMode: String(query.mode ?? ''),
    lastPromptAt,
    config,
    now: Date.now(),
  });
  if (view.ok === false) return view;
  return {
    ...view,
    character: characterBrief(target),
    // P59-R20：瞬时 = 控制台对话回放；这三个数来自当前角色的 console-log.jsonl（只读）。
    console: consoleLogDigest(target.paths.dir),
    indexCheck: checkMemoryIndex(target.paths.dir, { now: Date.now() }),
  };
}

/** P58-R8：索引体检（GET）/ 一键修（POST action=repair，先备份 index.json 再重建）。 */
function indexCheck(id, query = {}, body = {}) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const action = String(body.action ?? query.action ?? '').trim();
  if (action === 'repair') {
    const repaired = repairMemoryIndex(target.paths.dir, { now: Date.now() });
    if (repaired.ok === false && repaired.code === 'MEMORY_INDEX_NO_CHARACTER') return repaired;
    return { ...repaired, character: characterBrief(target) };
  }
  if (action && action !== 'check') {
    return fail('MEMORY_INDEX_ACTION', `未知操作：${action}`, '只支持 check / repair');
  }
  const result = checkMemoryIndex(target.paths.dir, { now: Date.now() });
  return { ...result, character: characterBrief(target) };
}

/**
 * P58-R9：整理草稿抽屉。GET=列草稿 + 最新一份全文；POST {action:'apply'|'reject'}。
 * 页面点「收」就是主人在过目，所以 reviewedBy 固定 'owner:console'（不是模型自称）。
 */
function consolidation(id, query = {}, body = {}) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const action = String(body.action ?? query.action ?? 'list').trim();
  const draftId = String(body.draftId ?? body.draft ?? query.draft ?? '').trim();
  if (action === 'list' || action === 'read') {
    const status = String(query.status ?? body.status ?? '').trim();
    const drafts = listConsolidationDrafts(target.paths.dir, { status, limit: 30 });
    // 优先给「最新一份待过目」；没有待过目的，就给最新一份（哪怕已经 applied/rejected），
    // 这样页面还能显示「谁批的、收了几条、拒了几条」。
    const draft = draftId
      ? readConsolidationDraft(target.paths.dir, draftId)
      : (readConsolidationDraft(target.paths.dir, '')
        ?? (drafts[0] ? readConsolidationDraft(target.paths.dir, drafts[0].id) : null));
    return {
      ok: true,
      character: characterBrief(target),
      drafts,
      draft,
      reviewedByLabel: '主人（控制台）',
      note: '整理草稿先逐条过目：收哪条就只传那条；一条都不收就整份拒。',
    };
  }
  if (action === 'apply') {
    if (!draftId) return fail('CONSOLIDATION_ID', '缺少草稿 id', '先刷新草稿列表');
    const result = applyConsolidationDraft(target.paths.dir, draftId, {
      reviewedBy: 'owner:console',
      accepted: Array.isArray(body.accepted) ? body.accepted : null,
      experiences: body.experiences,
      corrections: body.corrections,
      editedSelfView: String(body.editedSelfView ?? ''),
      questions: Array.isArray(body.questions) ? body.questions : [],
      scope: 'shared',
      by: 'owner',
      now: Date.now(),
    });
    return { ...result, character: characterBrief(target) };
  }
  if (action === 'reject') {
    if (!draftId) return fail('CONSOLIDATION_ID', '缺少草稿 id', '先刷新草稿列表');
    const result = rejectConsolidationDraft(target.paths.dir, draftId, {
      reason: String(body.reason ?? ''), by: 'owner:console', now: Date.now(),
    });
    return { ...result, character: characterBrief(target) };
  }
  return fail('CONSOLIDATION_ACTION', `未知操作：${action}`, '只支持 list / read / apply / reject');
}

/** P58-R8：归档搜索（关键词 / 层 / 条数 / 起止日期）+ 单条详情。只读。 */
function archiveSearch(id, query = {}) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const archiveId = String(query.id ?? query.archiveId ?? '').trim();
  if (archiveId) {
    const payload = readDigitalLifeEntry(target.paths.dir, archiveId);
    if (!payload) return fail('ARCHIVE_NOT_FOUND', '数字生命卡里没有这条记忆', '刷新数字生命卡后重试');
    return {
      ok: true,
      character: characterBrief(target),
      entry: { id: payload.id, layer: payload.layer, title: payload.title, at: payload.at, archivedAt: payload.archivedAt, reason: payload.reason },
      data: payload.data && typeof payload.data === 'object' ? payload.data : {},
    };
  }
  const layer = ['short', 'long', 'critical'].includes(String(query.layer ?? '')) ? String(query.layer) : '';
  const q = String(query.q ?? '').trim();
  const limit = Math.max(1, Math.min(1000, Number(query.limit) || 50));
  const from = String(query.from ?? '').trim().slice(0, 10);
  const to = String(query.to ?? '').trim().slice(0, 10);
  // 时间范围按「归档时间」的日期算（页面用 YYYY-MM-DD 的 date input）。
  const inRange = (item) => {
    if (!from && !to) return true;
    const day = String(item?.archivedAt ?? '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
    if (from && day < from) return false;
    if (to && day > to) return false;
    return true;
  };
  const items = listMemoryArchive(target.paths.dir, { layer, q, limit: (from || to) ? 1000 : limit }).filter(inRange).slice(0, limit);
  return {
    ok: true,
    character: characterBrief(target),
    layer, q, limit, from, to,
    total: memoryArchiveStats(target.paths.dir).total,
    items,
    note: '归档件只读；恢复用 POST /memory-v2/archive/restore（恢复前会先把归档件复制一份到 _work）',
  };
}

/** P58-R8：恢复归档（复用既有恢复逻辑；恢复前备份归档件，重放幂等）。 */
function archiveRestore(id, body = {}) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const archiveId = String(body.archiveId ?? body.id ?? '').trim();
  if (!archiveId) return fail('ARCHIVE_ID', '缺少归档 id', '刷新数字生命卡后重试');
  const result = restoreArchiveSafe(target.paths.dir, archiveId, {
    now: Date.now(),
    layer: String(body.layer ?? '').trim(),
  });
  if (result.ok === false) {
    return fail(result.code || 'MEMORY_RESTORE', result.error || '恢复失败', result.hint || '刷新后重试');
  }
  return { ...result, character: characterBrief(target), stats: statsOf(target) };
}

export function createMemoryV2Service({ complete = null } = {}) {
  return {
    snapshot,
    action: (id, body = {}) => action(id, body, complete),
    injectView: (id, query = {}) => injectView(id, query),
    indexCheck: (id, query = {}, body = {}) => indexCheck(id, query, body),
    archiveSearch: (id, query = {}) => archiveSearch(id, query),
    archiveRestore: (id, body = {}) => archiveRestore(id, body),
    consolidation: (id, query = {}, body = {}) => consolidation(id, query, body),
    render: (id, key = '') => {
      const target = resolveTarget(id);
      if (target.error) return '';
      const cfg = memoryConfigOf();
      const mode = !key || String(key).startsWith('subsystem:main') ? 'all' : String(key) === 'bili' ? 'bili' : 'qq';
      return renderMemoryDigest(target.paths.dir, {
        mode, key, platform: String(key).startsWith('subsystem:main') ? 'main' : String(key) === 'bili' ? 'bili' : 'qq',
        budgets: memoryBudgetsOf(cfg), autoRecall: cfg.autoRecall !== false,
      });
    },
  };
}
