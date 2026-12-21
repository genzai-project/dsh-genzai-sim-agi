/**
 * @file src/capabilities/cards.js
 * @role P76-S9 R27 能力卡生成器：把能力服务的 `list` 快照（注册表 + 健康 + 主人启用/额度状态 + 未注册声明来源）
 *       格式化成角色可读的紧凑说明「现在能用什么、何时用、付费/未配置」。
 * @exports formatCapabilityCards, CAPABILITY_CARD_WHEN, CAPABILITY_CARD_DEFAULT_MAX_CHARS, CAPABILITY_CARD_HARD_MAX_CHARS
 * @depends ./constants.js
 * @note 纯函数（无 fs/网络/计时器）。**只**消费 list 快照里的公开安全字段：
 *       label / displayName / origin / billable / enabled / unit / health.state / cancel，
 *       以及 declared 里的 displayName / state / code。绝不输出 health.reasons、hint、budgetHint、
 *       适配器/模型 id、密钥引用、路径或任何具体价格数字；未注册来源只来自快照 declared（真实状态，不硬编码“可用”）。
 */
import { MODEL_CAPABILITIES, CAPABILITY_LABELS } from './constants.js';

export const CAPABILITY_CARD_DEFAULT_MAX_CHARS = 1200;
export const CAPABILITY_CARD_HARD_MAX_CHARS = 1600;

/** 每个能力的“何时用”（角色语言，不含供应商/模型/价格）。 */
export const CAPABILITY_CARD_WHEN = Object.freeze({
  text: '写字/总结/整理/起标题',
  understand_video: '看懂已有视频的要点/问答/转写/关键帧（不生成）',
  understand_audio: '听声音：转写/音乐/音轨/分离（分人按实际）',
  speak: '朗读/配音（只产出音频引用，不自动发送）',
  sing: '唱歌',
  song: '歌曲/纯音乐',
  image: '生成/编辑图片',
  video: '生成视频（提交后查任务）',
});

const UNIT_TEXT = Object.freeze({
  second: '按秒', char: '按字符', token: '按 token', image: '按张', request: '按次', song: '按首',
});

function clampInt(value, lo, hi, fallback) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, n));
}

function shortName(value, max = 18) {
  const text = String(value ?? '').replace(/[\r\n\u0000-\u001f]+/g, ' ').trim();
  if (!text) return '';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function codeText(code) {
  const c = String(code ?? '').trim();
  if (c === 'PRICE_UNKNOWN') return '价格未核实，不调用';
  if (c === 'NOT_CONFIGURED' || c === 'CLOUD_NOT_ENABLED' || c === 'CAPABILITY_NOT_CONFIGURED') return '未配置，不调用';
  return '未启用，不调用';
}

function laneEntry(snapshot, id) {
  const list = Array.isArray(snapshot?.capabilities) ? snapshot.capabilities : [];
  const found = list.find((item) => item && item.id === id);
  return found && typeof found === 'object' ? found : null;
}

function laneDeclared(snapshot, id) {
  const list = Array.isArray(snapshot?.declared) ? snapshot.declared : [];
  return list.filter((d) => d && typeof d === 'object' && d.capability === id && d.state !== 'ready');
}

/**
 * 单个能力的一行状态。compact=true 时不写适配器显示名（用于预算收紧）。
 * 状态只来自快照：health.state/ billable / enabled / paid.capsSet / declared。
 */
function laneStatus(entry, declared, capsSet, compact) {
  const adapters = entry && Array.isArray(entry.adapters) ? entry.adapters.filter((a) => a && typeof a === 'object') : [];
  if (!adapters.length && !declared.length) return '未配置（待主人设置/批准）';
  const stateOf = (a) => (a?.health && typeof a.health === 'object' ? a.health.state : 'unconfigured');
  const ready = adapters.filter((a) => stateOf(a) === 'ready');
  const freeReady = ready.filter((a) => a.billable !== true);
  const paidReady = ready.filter((a) => a.billable === true);
  const freeUnready = adapters.filter((a) => a.billable !== true && stateOf(a) !== 'ready');
  const paidUnready = adapters.filter((a) => a.billable === true && stateOf(a) !== 'ready');
  const nameList = (list, max = 2) => {
    if (compact) return '';
    const names = list.map((a) => shortName(a.displayName)).filter(Boolean).slice(0, max);
    return names.length ? `：${names.join('、')}${list.length > max ? '等' : ''}` : '';
  };
  const parts = [];
  if (freeReady.length) parts.push(`可用·本地免费${nameList(freeReady)}`);
  else if (freeUnready.length) parts.push(freeUnready.some((a) => stateOf(a) === 'unavailable') ? '本地项暂不可用' : '本地项未配置');
  if (paidReady.length) {
    const enabledReady = paidReady.filter((a) => a.enabled === true);
    const unit = UNIT_TEXT[String(enabledReady[0]?.unit ?? paidReady[0]?.unit ?? '')] || '按量';
    if (enabledReady.length && capsSet) parts.push(`付费已启用${nameList(enabledReady)}（${unit}，仅主人派发且受三档额度）`);
    else if (enabledReady.length) parts.push(`付费未生效（已启用但三档额度未设${nameList(enabledReady)}）`);
    else parts.push(`付费未启用（需主人设额度并启用${nameList(paidReady)}）`);
  } else if (paidUnready.length) {
    parts.push(paidUnready.every((a) => stateOf(a) === 'unavailable') ? '付费项暂不可用' : '付费项未配置');
  }
  let out = parts.join('；') || '未配置（待主人设置/批准）';
  if (declared.length) {
    if (compact) out += '；另有未注册来源不放行';
    else {
      const notes = declared.slice(0, 2).map((d) => `${shortName(d.displayName, 16)}（${codeText(d.code)}）`).join('、');
      out += `；未注册来源：${notes}${declared.length > 2 ? '等' : ''}`;
    }
  }
  return out;
}

function buildLines(snapshot, capsSet, compact) {
  return MODEL_CAPABILITIES.map((id) => {
    const entry = laneEntry(snapshot, id);
    const label = String(entry?.label || CAPABILITY_LABELS[id] || id).replace(/[\r\n]+/g, ' ').slice(0, 16);
    const when = CAPABILITY_CARD_WHEN[id] || '按需';
    return `- ${label} ${id}：${laneStatus(entry, laneDeclared(snapshot, id), capsSet, compact)}；${when}。`;
  });
}

const HEADER = '【能力概况】由注册表实时生成；调用统一用 home_capability（先 list 看实时状态/缺项）。';
const FOOTER_FULL = '用法：home_capability(action="run", capability=…, mode=…, params={…})；提交后 status 查、能取消才 cancel。本地优先；云端/付费只在主人明确派发且受三档额度时可用；未配置/未启用/价格未知一律不调用。';
const FOOTER_SHORT = '用法：home_capability(action="run", capability, mode, params)；先 list；本地优先；云端/付费需主人明确且受额度；未配置/未启用/未知价不调用。';

/**
 * 生成紧凑能力卡文本。
 * @param {object} snapshot `home_capability list`（includeUnavailable=true 的口径）快照：
 *        `{ capabilities:[{id,label,adapters:[{displayName,origin,billable,enabled,unit,health:{state},cancel}],...}], paid:{capsSet,...}, declared:[...] }`
 * @param {{maxChars?:number}} [options] 目标上限（默认 1200，硬上限 1600；低于 400 按 400 处理）
 * @returns {string}
 */
export function formatCapabilityCards(snapshot, options = {}) {
  const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const maxChars = clampInt(options?.maxChars, 400, CAPABILITY_CARD_HARD_MAX_CHARS, CAPABILITY_CARD_DEFAULT_MAX_CHARS);
  const capsSet = snap.paid?.capsSet === true;
  const join = (header, lines, footer) => [header, ...lines, footer].join('\n');

  let lines = buildLines(snap, capsSet, false);
  let footer = FOOTER_FULL;
  let text = join(HEADER, lines, footer);
  if (text.length > maxChars) {
    footer = FOOTER_SHORT;
    text = join(HEADER, lines, footer);
  }
  if (text.length > maxChars) {
    lines = buildLines(snap, capsSet, true);
    text = join(HEADER, lines, footer);
  }
  if (text.length > maxChars) {
    // 仍超长（极端快照）：按行均分预算截断，保留每行开头的“能力 + 状态”，不丢整个能力。
    const overhead = HEADER.length + footer.length + lines.length + 1;
    const per = Math.max(24, Math.floor((maxChars - overhead) / lines.length) - 1);
    lines = lines.map((line) => (line.length > per ? `${line.slice(0, per - 1)}…` : line));
    text = join(HEADER, lines, footer);
  }
  if (text.length > maxChars) text = text.slice(0, Math.max(0, maxChars - 1)) + '…';
  return text;
}
