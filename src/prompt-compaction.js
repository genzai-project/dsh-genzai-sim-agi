/**
 * @file src/prompt-compaction.js
 * @role P74-S7 R23：常驻面 DSH compaction-basic 提前压缩策略（纯计算/校验，不重造摘要）。
 * @exports COMPACTION_POLICY, COMPACTION_WINDOWS, resolveCompactionPlan, validateCompactionPolicy, renderPresetCompactionYaml
 * @depends 无
 * @note 触发公式（安装版 0.3.0-rc.2 README）：threshold = floor(min(W × thresholdRatio, W − O − headroomTokens))；
 *       近期逐字保留 = (W − O) × retainRatio（或 retainTokens，必须 < threshold）。摘要与裁剪由 DSH 原生插件做。
 *       P74 取 thresholdRatio 0.62、headroom 32768、retainRatio 0.12，对 1M/200k/128k/64k 窗口都早于硬上限并留余量；
 *       小窗口 W−O−B 太小时按公式自然收紧（阈值取较小值），若仍非正/保留≥阈值则给出 modelPolicies 兜底建议。
 * @ai 改策略必须同步更新 dsh/agent-presets/<preset>/agent.cordis.yml 与 scripts/test-context-p74.mjs；不要写死某一家模型名。
 */
export const COMPACTION_POLICY = Object.freeze({
  thresholdRatio: 0.62,
  headroomTokens: 32768,
  retainRatio: 0.12,
  maxTokens: 8192,
  compactionRetries: 1,
  maxOverflowRetries: 1,
  auto: true,
});

export const COMPACTION_WINDOWS = Object.freeze([
  Object.freeze({ label: '1,000,000 窗口 / 32k 输出', windowTokens: 1_000_000, outputReserveTokens: 32_000 }),
  Object.freeze({ label: '200,000 窗口 / 16k 输出', windowTokens: 200_000, outputReserveTokens: 16_000 }),
  Object.freeze({ label: '128,000 窗口 / 16k 输出', windowTokens: 128_000, outputReserveTokens: 16_000 }),
  Object.freeze({ label: '64,000 小窗口 / 8k 输出', windowTokens: 64_000, outputReserveTokens: 8_000 }),
]);

export function validateCompactionPolicy(policy = COMPACTION_POLICY) {
  const errors = [];
  const p = policy || {};
  if (!(Number(p.thresholdRatio) > 0 && Number(p.thresholdRatio) < 1)) errors.push('thresholdRatio 必须在 (0,1)');
  if (!Number.isInteger(Number(p.headroomTokens)) || Number(p.headroomTokens) < 0) errors.push('headroomTokens 必须是非负整数');
  if (p.retainTokens !== undefined && p.retainRatio !== undefined) errors.push('retainTokens 与 retainRatio 互斥');
  if (p.retainRatio !== undefined && !(Number(p.retainRatio) > 0 && Number(p.retainRatio) < Number(p.thresholdRatio))) errors.push('retainRatio 必须小于 thresholdRatio');
  if (!(Number(p.maxTokens) > 0)) errors.push('maxTokens 必须为正数');
  if (p.auto === false) errors.push('auto=false 会关闭原生自动压缩（P74 不允许）');
  return { ok: errors.length === 0, errors };
}

/**
 * 计算某个实际模型窗口的触发/保留预算；返回安全余量与 fallback 建议。
 * @param {{windowTokens:number, outputReserveTokens?:number, policy?:object}} input
 */
export function resolveCompactionPlan({ windowTokens, outputReserveTokens = 0, policy = COMPACTION_POLICY } = {}) {
  const W = Math.max(0, Math.floor(Number(windowTokens) || 0));
  const O = Math.max(0, Math.min(W, Math.floor(Number(outputReserveTokens) || 0)));
  const p = { ...COMPACTION_POLICY, ...(policy || {}) };
  const usable = Math.max(0, W - O);
  const headroom = Math.floor(Number(p.headroomTokens) || 0);
  const ratioLine = Math.floor(W * Number(p.thresholdRatio) + 1e-6);
  const headroomLine = Math.max(0, usable - headroom);
  const threshold = Math.max(0, Math.min(ratioLine, headroomLine));
  let retain = Math.floor(usable * Number(p.retainRatio));
  if (p.retainTokens !== undefined) retain = Math.floor(Number(p.retainTokens) || 0);
  const valid = W > 0 && threshold > 0 && retain < threshold && usable - headroom > 0;
  return Object.freeze({
    windowTokens: W, outputReserveTokens: O, usableTokens: usable,
    thresholdTokens: threshold, ratioLineTokens: ratioLine, headroomLineTokens: headroomLine,
    retainTokens: Math.max(0, retain), headroomTokens: headroom, maxTokens: Math.floor(Number(p.maxTokens) || 8192),
    tokensBeforeHardLimit: Math.max(0, W - threshold),
    valid,
    fallbackHint: valid ? '' : '窗口过小或余量过大：为该路由写 modelPolicies（更小 headroomTokens/thresholdRatio 或显式 maxTokens），并留出输出/系统/工具余量',
  });
}

/** 生成挂进 agent.cordis.yml 的 compaction-basic 配置块（测试核对安装版可接受字段）。 */
export function renderPresetCompactionYaml(policy = COMPACTION_POLICY, indent = '      ') {
  const lines = [`${indent}config:`];
  for (const [key, value] of Object.entries(policy)) lines.push(`${indent}  ${key}: ${value}`);
  return lines.join('\n');
}
