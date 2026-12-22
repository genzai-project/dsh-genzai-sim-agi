// @domain config-security,bridge
// P73-S5：微信 token 分类桶 —— src/token-budget.js（SCOPES/标签/默认额度）、src/token-report.js（周报 scopeRows）、
// 插件 token-usage-pure.js（CATEGORY_KEYS/emptyCategories）与插件 token-budget.js（isTrackedSession/contextSummary 认 wechat）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CATEGORY_SCOPES, SCOPES, SCOPE_LABELS, DEFAULT_LIMITS, normalizeUsage, normalizeLimits, evaluateBudget } from '../src/token-budget.js';
import { buildTokenReport } from '../src/token-report.js';
import { CATEGORY_KEYS, emptyCategories, normalizeCategories } from '../plugins/dsh-genzai-sim-agi/lib/token-usage-pure.js';
import { createTokenBudgetService } from '../plugins/dsh-genzai-sim-agi/lib/token-budget.js';

let checks = 0;
const ok = (cond, label, extra = '') => { checks += 1; if (!cond) throw new Error(`${label}${extra ? `：${extra}` : ''}`); };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-s5-tokenbucket-'));
assert.ok(tmp.startsWith(os.tmpdir()) && path.basename(tmp).startsWith('genzai-s5-tokenbucket-'), '临时目录从 TEMP 派生');
try {
  // src/token-budget.js
  // P80-S6：加游戏桶 → 八类分项（game 在 paint 之后、other 之前）。
  assert.deepEqual([...CATEGORY_SCOPES], ['main', 'qq', 'wechat', 'bili', 'work', 'paint', 'game', 'other'], 'CATEGORY_SCOPES 八类（wechat 在 qq 之后、game 在 paint 之后）');
  ok(SCOPES.length === 9 && SCOPES.at(-1) === 'total', 'SCOPES = 八类 + total');
  ok(SCOPE_LABELS.wechat === '微信', 'SCOPE_LABELS.wechat = 微信');
  ok(DEFAULT_LIMITS.wechat && DEFAULT_LIMITS.wechat.cny === null && DEFAULT_LIMITS.wechat.tokens === null, '默认微信额度不限');
  const usage = normalizeUsage({ wechat: { cost: 1.5, tokens: 1500 }, total: { cost: 1.5, tokens: 1500 } });
  ok(usage.wechat.cost === 1.5 && usage.wechat.tokens === 1500, 'normalizeUsage 保留 wechat 桶');
  ok(usage.total.cost === 1.5 && usage.total.tokens === 1500, 'total = 各分项（含 wechat）之和，不重复计');
  const limits = normalizeLimits({ wechat: { cny: 5, tokens: 500000 } }, DEFAULT_LIMITS);
  ok(limits.wechat.cny === 5 && limits.wechat.tokens === 500000, 'normalizeLimits 保留 wechat 额度');
  const budget = evaluateBudget({ wechat: { cost: 5, tokens: 500000 } }, { ...limits, wechat: { cny: 2, tokens: null } });
  ok(budget.blocked === true && budget.scopes.wechat === true, 'evaluateBudget 按 wechat 桶拦截/命中');
  // src/token-report.js
  const day = (d, scopes) => ({ day: d, ...normalizeUsage(scopes) });
  const rpt = buildTokenReport({
    days: [day('2026-12-08', { main: { cost: 1, tokens: 1000 }, wechat: { cost: 2, tokens: 2000 }, qq: { cost: 0.5, tokens: 500 }, total: { cost: 3.5, tokens: 3500 } })],
    range: 'week', now: new Date(2026, 11, 9, 12).getTime(),
  });
  ok(rpt.byScope.wechat.tokens === 2000 && rpt.byScope.wechat.cost === 2, '周报 byScope.wechat 归属');
  ok(rpt.scopeRows.length === 8 && rpt.scopeRows.some((r) => r.id === 'wechat' && r.label === '微信'), '周报 scopeRows 八项含微信（P80-S6 加游戏桶）');
  ok(Math.abs(rpt.scopeRows.reduce((s, r) => s + r.share, 0) - 1) < 1e-9, '周报占比相加 = 100%（含微信）');
  // 插件纯函数
  assert.deepEqual([...CATEGORY_KEYS], ['main', 'qq', 'wechat', 'bili', 'work', 'paint', 'game', 'other'], '插件 CATEGORY_KEYS 八类（P80-S6 加游戏桶）');
  const empty = emptyCategories();
  ok(empty.wechat && empty.wechat.cost === 0 && empty.wechat.tokens === 0, 'emptyCategories 含 wechat 零桶');
  ok(Object.keys(empty).length === 8 && empty.game.cost === 0, 'emptyCategories 八项（含游戏零桶）');
  const norm = normalizeCategories({ wechat: { cost: 3, tokens: 300 } });
  ok(norm.wechat.cost === 3 && norm.wechat.tokens === 300 && norm.main.cost === 0 && norm.game.tokens === 0, 'normalizeCategories 补齐八桶并保留 wechat');
  // 插件 token-budget 服务：新会话分类 by id / preset / wechat-sessions.json 映射
  const home = path.join(tmp, '.dsh');
  fs.mkdirSync(path.join(home, 'surfcore', 'state'), { recursive: true });
  const qqStateDir = path.join(home, 'qq-state');
  fs.mkdirSync(qqStateDir, { recursive: true });
  fs.writeFileSync(path.join(home, 'surfcore', 'state', 'wechat-sessions.json'), JSON.stringify({
    version: 1, sessions: { 'wechat:wxid_a:private:wxid_b': { sessionId: 'custom-wechat-session-id', preset: 'genzai-wechat' } },
  }), 'utf8');
  const svc = createTokenBudgetService({ dshHome: home, qqStateDir, getQqConfig: () => ({ subsystems: { wechat: { contextBudgetTokens: 123456, forceAtTokens: 150000, handoffEnabled: true } } }) });
  ok(path.resolve(svc.dir) === path.resolve(home, 'surfcore'), '测试用临时 dshHome（不碰真实 data）');
  ok(svc.isTrackedSession({ id: 'genzai-wechat-abc', header: {} }) === true, 'id 前缀 genzai-wechat-* → 跟踪（wechat 桶）');
  ok(svc.isTrackedSession({ id: 'sess-1', header: { agentPreset: 'genzai-wechat' } }) === true, 'agentPreset genzai-wechat → 跟踪');
  ok(svc.isTrackedSession({ id: 'custom-wechat-session-id', header: {} }) === true, 'wechat-sessions.json 映射的会话 id → 跟踪');
  ok(svc.isTrackedSession({ id: 'qq-1', header: { agentPreset: 'qq-chat-v2' } }) === true, 'QQ 分类不回归');
  ok(svc.isTrackedSession({ id: 'user-own-session', header: { agentPreset: 'standard' } }) === false, '用户自己的 DSH 会话不计入');
  const cs = svc.contextSummary({ days: 7, nowMs: Date.now() });
  ok(cs.categories && cs.categories.wechat && cs.categories.wechat.budgetTokens === 123456 && cs.categories.wechat.forceTokens === 150000, 'contextSummary.categories.wechat 带预算阈值（提醒/强制交接用）');
  ok(cs.categories.qq && cs.categories.bili && cs.categories.paint && cs.categories.main, 'contextSummary 其它面不回归');
  try { svc.dispose?.(); } catch {}
  console.log(`test-wechat-token-bucket: ${checks} 项断言通过`);
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}
