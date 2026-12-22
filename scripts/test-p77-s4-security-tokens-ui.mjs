#!/usr/bin/env node
// @domain ui
// @gate
/**
 * @file scripts/test-p77-s4-security-tokens-ui.mjs
 * @role P77-S4 阶段门禁（离线 UI 结构 + 交互 + 无头 Edge 真实布局度量；不连 DSH、不写真实 data/config）：
 *   A. 安全与隐私：一条安全结论 + 2×2 四张固定高度卡片（检查与风险 / 留下的记录 / 我的数据 / 高级工具），
 *      全部默认可见、等高、卡头固定、卡身独立滚动、无整页横向溢出；1440/1100 两列，768/760 单列（容器宽度）；
 *      浅/深主题对比度与状态色（真实风险才红，无法确认中性灰）；关键操作仍走真实 API 且破坏性操作仍有站内确认。
 *   B. 用量与额度：七张分系统卡 + 总额 hero + 周报 + 历史 + 底部唯一能力与额度卡；
 *      DeepSeek 统一入口与实际凭据来源写清；旧分系统凭据只在统一入口折叠面板里留档/清理，默认收起、卡里不再重复；
 *      清理仍走既有 onKeyAction("clear", id) 与站内确认；onChange(scope,pair) / onSaveScope(scope) / savingScope 不变；
 *      迷你柱固定 7 槽，不再出现只有今天时的一根深蓝大横条。
 * 做法：极小 React 运行时加载真实 lib/client.js，fetch 全部内存 mock；布局层用无头 Edge（独立临时 profile，结束清理）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
const UI = path.join(PLUGIN, 'src-ui');
const CLIENT = path.join(PLUGIN, 'lib', 'client.js');
const source = fs.readFileSync(CLIENT, 'utf8');
const readUi = (name) => fs.readFileSync(path.join(UI, name), 'utf8');
const secSrc = readUi('16-security.js');
const tokSrc = readUi('14-token.js');
const css = readUi('console.css');

let passed = 0; const failures = [];
const ok = (cond, label, extra = '') => { if (cond) passed += 1; else { failures.push(label); console.error(`❌ ${label}${extra ? ` — ${String(extra).slice(0, 360)}` : ''}`); } };
const norm = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));

// ═══════════════════════════════════════════════════════════════════════════════
// 一、静态契约（源码 / CSS 口径）
// ═══════════════════════════════════════════════════════════════════════════════
console.log('## 1. 静态契约：安全页四卡 + 统一密钥口径');

// 安全页结构
ok(secSrc.includes('className: "qbw-card qbw-sec-card"') && secSrc.includes('"data-sec-card": id') && secSrc.includes('className: "qbw-sec-card-body", role: "region", tabIndex: 0'), '安全：统一固定卡组件（data-sec-card + 可聚焦滚动区）');
ok(!secSrc.includes('defaultOpen') && !secSrc.includes('aria-expanded') && !secSrc.includes('qbw-sec-arrow') && !secSrc.includes('setOpen((v) => !v)'), '安全：四卡无折叠开关、无 defaultOpen（全部默认可见）');
ok(!secSrc.includes('h(StatusHero, {') && !secSrc.includes('h(StatusCard, {'), '安全：顶部不再重复摆 StatusHero + 三张状态卡');
ok(secSrc.includes('className: "qbw-card qbw-sec-verdict"') && secSrc.includes('"data-sec-verdict": "1"') && secSrc.includes('"data-hero": "security-overall"') && secSrc.includes('"data-sec-urgent": "1"'), '安全：顶部是一条紧凑结论条（结论 + 关键数字 + 最紧急操作）');
for (const [id, title] of [['checks', '检查与风险'], ['records', '留下的记录'], ['data', '我的数据'], ['advanced', '高级工具']]) {
  ok(new RegExp(`id: "${id}",\\s*\\n\\s*title: "${title}"`).test(secSrc), `安全：四卡之一「${title}」（id=${id}）`);
}
const secFeatureNeedles = [
  ['立即加固', '加固'], ['重新检测外网', '重新检测外网'], ['重建基线', '重建基线'], ['查看完整路径', '完整路径折叠（securityPathFold）'],
  ['归档日志…', '归档日志'], ['跨会话记忆审批', '记忆申请只读入口'], ['高风险技巧汇报', '高风险技巧汇报'], ['最近安全事件', '最近安全事件'],
  ['打开文件夹', '打开数据文件夹'], ['自检', '数据根自检'], ['搬家…', '搬家'], ['清理可重建…', '清缓存'], ['导出（', '导出（脱敏）'], ['归档…', '归档（可恢复）'], ['恢复', '恢复归档'],
  ['日志记录内容', '日志内容级别'], ['只记事件（推荐）', '日志只记事件'], ['完整内容（排错用）', '日志完整内容选项'],
  ['开发调试放行', '开发调试放行'], ['临时放行…', '临时放行'], ['受保护文件', '受保护文件'], ['目录权限', '目录权限明细'], ['日志体检', '日志体检'], ['查看原始报告', '原始报告'], ['data-sec-lockout', '最近锁定提示'],
];
for (const [needle, label] of secFeatureNeedles) ok(secSrc.includes(needle), `安全功能不丢：${label}`);
ok((secSrc.match(/askConfirm\(\{/g) ?? []).length >= 8 && !secSrc.includes('window.confirm('), '安全：破坏性/敏感操作仍走站内 askConfirm（无原生 confirm）');
ok(secSrc.includes('api("/security", { method: "POST"') && secSrc.includes('api("/privacy/data", { method: "POST"') && secSrc.includes('api("/data-home", { method: "POST"'), '安全：全部调用现有真实 API（/security、/privacy/data、/data-home）');
ok(secSrc.includes('action: "harden"') && secSrc.includes('action: "recheck-exposure"') && secSrc.includes('action: "rebaseline"') && secSrc.includes('action: "archive-log"') && secSrc.includes('action: "set-dev-mode"') && secSrc.includes('action: "ack-exposure"'), '安全：加固/复检/重建基线/归档日志/开发放行/临时放行 POST body 保持');
ok(secSrc.includes('homeAction("clean-cache", { ids: items.map((x) => x.id), confirm: true }') && secSrc.includes('homeAction("retire-legacy", { confirm: true }') && secSrc.includes('homeAction("relocate", { target, confirm: true }') && secSrc.includes('runData("export"') && secSrc.includes('runData("archive"') && secSrc.includes('runData("restore"') && secSrc.includes('runData("set-log-content"'), '安全：我的数据动作（清缓存/收尾/搬家/导出/归档/恢复/日志级别）接线保持');
ok(!/toast\(`[✓✗⚠⏳]/.test(secSrc) && !/toast\("[✓✗⚠]/.test(secSrc), '安全：通知不再依赖 ✓/✗/⚠ 前缀，全部走外壳 notify 的 level 选项');
ok(secSrc.includes('{ level: "error"') && secSrc.includes('{ level: "ok"') && secSrc.includes('{ level: "warn"') && !secSrc.includes('window.__genzaiToast'), '安全：成功/警告/错误进消息台统一通道，不改全局 toast 机制');
// 状态色口径
ok(secSrc.includes('const checkTone = (check) => (check.ok ? "ok"') && secSrc.includes('check.level === "high" ? "bad"') && secSrc.includes('check.level === "medium" || check.level === "warn" ? "warn"') && secSrc.includes(': "neutral")'), '安全状态色：high→bad、medium/warn→warn、low/无法确认→neutral');
ok(secSrc.includes('const verdictTone = highFailing.length ? "bad" : (dev.enabled || warnFailing.length) ? "warn" : noteFailing.length ? "" : "good"'), '安全状态色：总体结论只在有 high 风险时红，仅提示/无法确认保持中性');
ok(secSrc.includes('h("span", { className: "qbw-badge bad" }, "未收紧")') && secSrc.includes('h("span", { className: "qbw-badge" }, row.exists ? "无法判断" : "未创建")'), '安全状态色：目录未收紧=红；无法判断/未创建=中性灰');
ok(!secSrc.includes('toast("⚠') && !secSrc.includes('只读审计'), '安全：过时文案已清理');

// 安全页 CSS
const secRuleStart = css.indexOf('.qbw-v3 .qbw-sec-page{--qbw-sec-card-h');
const secBlockStart = secRuleStart >= 0 ? css.lastIndexOf('/*', secRuleStart) : -1;
const secBlockEnd = css.indexOf('P77-S4：用量页统一入口行', secRuleStart);
const secCss = secBlockStart >= 0 && secBlockEnd > secBlockStart ? css.slice(secBlockStart, secBlockEnd) : '';
ok(secCss.length > 1500, '安全 CSS：P77-S4 块存在');
// P77-FIX2：四卡抬高（下限 16.5rem / 上限 28rem / 中间项按 100vh-17rem 配平），且不再按窗口高度退回旧配平。
ok(secCss.includes('--qbw-sec-card-h:clamp(16.5rem,calc((100vh - 17rem) / 2),28rem)'), '安全 CSS：四卡统一固定高度变量（clamp，按视口高度自适应）');
ok(!secCss.includes('clamp(13rem,calc((100vh - 24rem) / 2),26rem)'), '安全 CSS：不再有“矮窗口退回旧高度”的分档（否则 ~900px 内容区看不到变化）');
ok(secCss.includes('.qbw-sec-page > .qbw-sec-cards{display:grid;grid-template-columns:repeat(2,minmax(0,1fr))'), '安全 CSS：2 列等宽网格');
ok(secCss.includes('.qbw-sec-card{display:flex;flex-direction:column;height:var(--qbw-sec-card-h);min-height:0;min-width:0;padding:0;overflow:hidden}'), '安全 CSS：卡片 flex 列 + 固定高度 + overflow hidden');
ok(secCss.includes('.qbw-sec-card-head{flex:0 0 auto;'), '安全 CSS：卡头不参与滚动（flex none）');
ok(secCss.includes('.qbw-sec-card-body{flex:1 1 0;min-height:0;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;scrollbar-gutter:stable;'), '安全 CSS：卡身 flex:1 + 独立纵向滚动');
ok(secCss.includes('@media (max-width:53.75em){\n  .qbw-v3 .qbw-sec-page > .qbw-sec-cards{grid-template-columns:minmax(0,1fr)}\n}'), '安全 CSS：≤53.75em（860px）单列（768/760 单列，1100/1440 两列）');
const secCssRules = secCss.replace(/\/\*[\s\S]*?\*\//g, '');
ok(!secCssRules.includes('height:100%') && !/#[0-9a-fA-F]{3,8}\b/.test(secCssRules) && !/rgba?\(/.test(secCssRules), '安全 CSS：无 height:100%、无写死 hex/rgba（全 token）');
ok(!/\.qbw-sec-card[^{]*\{[^}]*height\s*:\s*100%/.test(css), '安全 CSS：网格子卡没有 height:100%');

// 额度页口径
const scopesMatch = tokSrc.match(/const TOKEN_SCOPES = \[([\s\S]*?)\n    \];/);
ok(Boolean(scopesMatch), '额度页：TOKEN_SCOPES 存在');
const scopeIds = scopesMatch ? [...scopesMatch[1].matchAll(/id: "([a-z]+)"/g)].map((m) => m[1]) : [];
ok(scopeIds.join(',') === 'main,qq,wechat,bili,work,paint,game,other', `额度页：八张分系统卡顺序不变（game 在 paint 后、other 前；${scopeIds.join(',')}）`);
ok(scopesMatch && !scopesMatch[1].includes('hasKey'), '额度页：TOKEN_SCOPES 不再有 hasKey（不再按子系统分密钥）');
ok(!tokSrc.includes('function KeyRow') && !tokSrc.includes('KEY_SCOPES') && !tokSrc.includes('hasKey'), '额度页：KeyRow / KEY_SCOPES / hasKey 已退役');
ok(tokSrc.includes('function LegacyKeys(') && tokSrc.includes('data-legacy-toggle') && tokSrc.includes('data-legacy-panel') && tokSrc.includes('data-legacy-system'), '额度页：旧分系统凭据集中到 LegacyKeys 折叠面板');
const legacyFn = (tokSrc.match(/function LegacyKeys\([\s\S]*?\n    \}\n/) ?? [''])[0];
ok(legacyFn.includes('const [open, setOpen] = useState(false)') && legacyFn.includes('aria-expanded'), '额度页：旧凭据面板默认收起、可键盘展开（aria-expanded）');
ok(legacyFn.includes('title: `清除「${label}」的旧分系统凭据？`') && legacyFn.includes('这只是清理旧凭据，清除后不可恢复；调用统一走 deepseek-official，不受影响。') && legacyFn.includes('confirmText: "清除"') && legacyFn.includes('danger: true'), '额度页：清理旧凭据仍有站内危险确认');
ok(legacyFn.includes('onAction("clear", id, {})') && !legacyFn.includes('action: "set"') && !legacyFn.includes('action: "mode"') && !legacyFn.includes('apply-routes') && !legacyFn.includes('type: "password"'), '额度页：面板只读留档 + 清理，不提供写 key/切路由入口');
ok(legacyFn.includes('如果旧凭据来自数据目录里的 model-keys.json') && legacyFn.includes('旧分系统凭据') && legacyFn.includes('没有发现旧分系统凭据'), '额度页：旧凭据空态 / 手动清理说明 / 报错位置齐全');
const sysCardFn = (tokSrc.match(/function SystemCard\([\s\S]*?\n    \}\n/) ?? [''])[0];
ok(sysCardFn.length > 200 && !sysCardFn.includes('LegacyKeys') && !sysCardFn.includes('keyInfo') && !sysCardFn.includes('旧分系统') && !sysCardFn.includes('deepseek-official'), '额度页：七张系统卡不再出现任何密钥行/统一入口重复说明');
ok(tokSrc.includes('所有子系统共用同一份默认 DeepSeek 凭据') && tokSrc.includes('DEEPSEEK_API_KEY') && tokSrc.includes('model-keys.json') && tokSrc.includes('DSH 凭据') && tokSrc.includes('本页只读余额，不改密钥'), '额度页：统一入口写明共用同一份凭据 + 三种实际来源 + 本页只读');
ok(tokSrc.includes('"DeepSeek 统一入口"') && tokSrc.includes('"deepseek-official"') && tokSrc.includes('data-unified-entry'), '额度页：只解释 deepseek-official 一个入口');
for (const bad of ['微信用默认模型 key', '不单列密钥行', '调用走默认 key', '调用走自己的 key', '写入 DSH 路由', '旧分系统密钥', '保存 key', 'apply-routes', 'action: "set"']) {
  ok(!tokSrc.includes(bad), `额度页：不再出现过时/误导文案或入口「${bad}」`);
}
ok(tokSrc.includes('onChange(meta.id, { ...pair, [unit]: value })') && tokSrc.includes('onSave(meta.id)') && tokSrc.includes('onSaveScope("total")') && tokSrc.includes('savingScope === "total"'), '额度页：onChange(scope,pair) / onSaveScope(scope) / savingScope 接口保持不变');
ok(tokSrc.includes('onAction("clear", id, {})') || legacyFn.includes('onAction("clear", id, {})'), '额度页：清理仍调用既有 onKeyAction → /token-keys clear');
const capMounts = tokSrc.match(/h\(CapabilityBudgetCard,/g) ?? [];
ok(capMounts.length === 1 && tokSrc.includes('h(CapabilityBudgetCard, { id: "tokens-budget", toast })'), '额度页：底部唯一「能力与额度」卡仍在（P76-FIX 迁移未回退）');
ok(tokSrc.indexOf('h(CapabilityBudgetCard') > tokSrc.indexOf('h(HistoryCard') && tokSrc.indexOf('h(CapabilityBudgetCard') > tokSrc.indexOf('...TOKEN_SCOPES.map'), '额度页：能力与额度卡位于七卡/历史之后（正文最末）');
ok(tokSrc.includes('for (let i = 6; i >= 0; i -= 1)') && tokSrc.includes('className: "is-empty"') && css.includes('.qbw-budget-mini i.is-empty{background:color-mix(in srgb,var(--qbw-brand) 14%,transparent)}'), '额度页：7 天迷你柱固定 7 个自然日槽位，缺数据=浅色空槽（修掉单日深蓝大横条）');
ok(tokSrc.includes('onClick: () => onSaveScope("total")') && (tokSrc.match(/onClick: \(\) => onSave\(meta\.id\)/g) ?? []).length === 1, '额度页：保存总额 / 每卡独立保存仍在');
// 旧密钥 CSS 清理
ok(!css.includes('.qbw-key-row') && !css.includes('.qbw-key-mode-note') && !css.includes('.qbw-key-summary-head') && !css.includes('.qbw-key-grid') && !css.includes('.qbw-key-cell'), '额度页 CSS：旧 KeyRow 样式已清理（无死样式）');
ok(css.includes('.qbw-v3 .qbw-legacy-toggle{') && css.includes('.qbw-v3 .qbw-legacy-panel{flex:1 1 100%') && css.includes('.qbw-v3 .qbw-legacy-row{'), '额度页 CSS：统一入口折叠面板样式齐全（token 化）');

// ═══════════════════════════════════════════════════════════════════════════════
// 二、极小 React 运行时 + fetch 内存 mock（加载真实 lib/client.js）
// ═══════════════════════════════════════════════════════════════════════════════
console.log('## 2. 离线渲染与交互（真实 lib/client.js）');
const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) });
function createRuntime() {
  const hookMap = new Map(); let cursor = null; let effects = []; let dirty = false;
  class Component { constructor(props) { this.props = props ?? {}; this.state = {}; } setState(next) { const value = typeof next === 'function' ? next(this.state) : next; this.state = { ...this.state, ...(value ?? {}) }; } }
  Component.prototype.isReactComponent = true;
  const useState = (init) => { const ctx = cursor; const i = ctx.i++; if (!(i in ctx.hooks)) ctx.hooks[i] = typeof init === 'function' ? init() : init; return [ctx.hooks[i], (next) => { const value = typeof next === 'function' ? next(ctx.hooks[i]) : next; if (value !== ctx.hooks[i]) { ctx.hooks[i] = value; dirty = true; } }]; };
  const useRef = (init) => { const ctx = cursor; const i = ctx.i++; if (!(i in ctx.hooks)) ctx.hooks[i] = { current: init }; return ctx.hooks[i]; };
  const useCallback = (fn) => { const ctx = cursor; const i = ctx.i++; if (!(i in ctx.hooks)) ctx.hooks[i] = fn; return ctx.hooks[i]; };
  const useMemo = (fn, deps) => { const ctx = cursor; const i = ctx.i++; const prev = ctx.hooks[i]; const list = Array.isArray(deps) ? deps : null; const same = prev && list && prev.deps && list.length === prev.deps.length && list.every((v, j) => Object.is(v, prev.deps[j])); if (!prev || !same) ctx.hooks[i] = { value: fn(), deps: list ? [...list] : null }; return ctx.hooks[i].value; };
  const useEffect = (fn, deps) => { const ctx = cursor; const i = ctx.i++; const prev = ctx.hooks[i]; const list = Array.isArray(deps) ? deps : null; const same = prev && list && prev.deps && list.length === list.length && list.every((v, j) => Object.is(v, prev.deps[j])); if (!prev || !same) { ctx.hooks[i] = { deps: list ? [...list] : null }; effects.push(fn); } };
  const React = { Fragment: 'Fragment', Component, createElement: h, useState, useRef, useCallback, useMemo, useEffect, useLayoutEffect: useEffect };
  const renderNode = (node, key) => {
    if (node == null || node === false || node === true) return null;
    if (typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map((n, i) => renderNode(n, `${key}.${i}`));
    if (node.type === 'Fragment') return (node.children || []).map((n, i) => renderNode(n, `${key}.f${i}`));
    if (typeof node.type === 'function') {
      if (node.type.prototype && node.type.prototype.isReactComponent) { const instance = new node.type({ ...node.props, children: node.children }); return renderNode(instance.render(), `${key}/class`); }
      const hooks = hookMap.get(key) || []; hookMap.set(key, hooks);
      const prev = cursor; cursor = { i: 0, hooks };
      let out; try { out = node.type({ ...node.props, children: node.children && node.children.length ? node.children : node.props.children }); } finally { cursor = prev; }
      return renderNode(out, `${key}/c`);
    }
    return { ...node, children: (node.children || []).map((n, i) => renderNode(n, `${key}.${i}`)) };
  };
  async function render(vnode) {
    let tree = null;
    for (let pass = 0; pass < 20; pass += 1) {
      effects = []; dirty = false; tree = renderNode(vnode, 'root');
      for (const effect of effects) { try { effect(); } catch (error) { failures.push(`effect 异常：${error.message}`); } }
      await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); await Promise.resolve();
      if (!dirty) break;
    }
    return tree;
  }
  async function settle() { for (let k = 0; k < 4; k += 1) { await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); await Promise.resolve(); } }
  return { React, render, settle, reset: () => hookMap.clear() };
}
const rt = createRuntime();
const React = rt.React;
function walk(node, fn, hidden = false) {
  if (node == null || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((n) => walk(n, fn, hidden)); return; }
  const style = node.props && node.props.style;
  const nowHidden = hidden || Boolean(style && style.display === 'none');
  fn(node, nowHidden);
  for (const child of node.children || []) walk(child, fn, nowHidden);
}
function findAll(tree, pred) { const out = []; walk(tree, (n) => { if (pred(n)) out.push(n); }); return out; }
const hasClass = (node, name) => String((node && node.props && node.props.className) || '').split(/\s+/).includes(name);
const byClass = (tree, name) => findAll(tree, (n) => hasClass(n, name));
const byAttr = (tree, attr, value) => findAll(tree, (n) => n.props && n.props[attr] !== undefined && (value === undefined || n.props[attr] === value));
function textOf(node) {
  if (node == null || node === false || node === true) return '';
  if (typeof node !== 'object') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(' ');
  if (node.type === 'input' || node.type === 'select' || node.type === 'textarea') return '';
  return (node.children || []).map(textOf).join(' ');
}
const btnText = (n) => norm(textOf(n));
function findButton(tree, text, pred = () => true) {
  return findAll(tree, (n) => n.type === 'button' && pred(n) && btnText(n).includes(text))[0];
}

const mkResp = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data, text: async () => JSON.stringify(data) });
const ISO = '2026-12-20T07:10:00.000Z';
const world = { requests: [], toasts: [], confirms: [], opened: [], reloads: 0, confirmResult: true, hardenOk: true, recordKeys: [] };

function makeSecurity(risk = true) {
  const base = {
    ok: true, generatedAt: ISO, platform: 'win32', privacyPolicyVersion: 3, rules: [],
    checks: [
      { id: 'integrity', level: 'ok', title: '本体文件', ok: true, detail: '与发布清单一致（2654 个文件）', hint: '', action: '' },
      { id: 'exposure', level: 'info', title: '外网可达', ok: true, detail: '只对本机开放（端口 3199）', hint: '', action: '' },
      { id: 'acl', level: 'info', title: '文件权限', ok: true, detail: '4 个目录都是仅本人可读写', hint: '', action: '' },
      { id: 'secret-files', level: 'info', title: '配置里的密钥', ok: true, detail: '3 个文件保存了密钥，权限仅本人', hint: '', action: '' },
      { id: 'log-leak', level: 'info', title: '日志里的敏感信息', ok: true, detail: '最近日志里没有命中隐私规则', hint: '', action: '' },
      { id: 'developer-mode', level: 'info', title: '开发调试放行', ok: true, detail: '关闭（推荐保持关闭）', hint: '', action: '' },
      { id: 'state-dir', level: 'info', title: '运行时数据目录', ok: true, detail: '18 个文件 · 2.4 MB · 备份 3 份', hint: '', action: '' },
    ],
    secrets: [
      { id: 'config', label: '主配置', configured: true, permissive: false, bytes: 17315, permission: 'ACL（见文件权限）', path: '$DSH_HOME/GENZAI/config.json' },
      { id: 'model-keys', label: '模型凭据', configured: false, permissive: false, bytes: 0, permission: '无文件', path: '$DSH_HOME/GENZAI/data/model-keys.json' },
    ],
    acl: [
      { id: 'data', label: '数据目录', path: '$DSH_HOME/surfcore/data', exists: true, hardened: true, detail: 'icacls 仅本人' },
      { id: 'state', label: '状态目录', path: '$DSH_HOME/surfcore/state', exists: true, hardened: true, detail: 'icacls 仅本人' },
    ],
    memoryAccess: { stats: { pendingOwner: 1, granted: 3, denied: 1, activeGrants: 2, consumedGrants: 1 }, requests: [{ id: 'mr1', query: '读取上次约定好的周末安排', status: 'pending-owner', createdAt: ISO, requester: 'qq', requesterKey: '群 123456' }], grants: [] },
    skillReports: [{ id: 'sr1', skillTitle: '文件批量整理', skillId: 'file-organize', at: ISO, note: '标注为高风险，需要主人确认' }],
    log: { scannedBytes: 262144, hits: [] },
    platformCapabilities: { acl: true, chmod: false },
    developerMode: { enabled: false },
    exposure: { status: 'local', checkedAt: ISO, port: 3199 },
    gate: { ackRemainingMs: 0, reason: '', hint: '' },
    integrity: { status: 'ok', source: 'release-manifest', total: 2654, baselineAt: '2026-12-19T12:00:00.000Z', counts: { changed: 0, added: 0, removed: 0 }, changed: [], added: [], removed: [] },
    attack: { lockouts24h: 0, lastLockoutAt: '' },
    events: [{ action: 'harden', at: '2026-12-19T10:00:00.000Z', note: '收紧 4 个目录' }],
    paths: { stateDir: '$DSH_HOME/surfcore/state', memoryDir: '$DSH_HOME/surfcore/memory' },
  };
  if (risk) {
    base.exposure = { status: 'exposed', checkedAt: ISO, port: 3199 };
    base.gate = { ackRemainingMs: 0, reason: '有本机地址能连到端口 3199', hint: '点「重新检测」确认。' };
    base.checks[1] = { id: 'exposure', level: 'high', title: '外网可达', ok: false, detail: '有本机地址能连到端口 3199', hint: base.gate.hint, action: '' };
    base.acl[1] = { ...base.acl[1], hardened: false, detail: '同组/其他用户可读' };
    base.checks[2] = { id: 'acl', level: 'high', title: '文件权限', ok: false, detail: '1 个目录其他账号可能可读：状态目录', hint: '点「立即加固」收紧到仅本人。', action: 'harden' };
    base.checks[4] = { id: 'log-leak', level: 'high', title: '日志里的敏感信息', ok: false, detail: 'plugin.log 最近 256KB 命中 2 处严重项：API 密钥', hint: '不要直接分享 plugin.log；点「归档日志」把旧日志移到可恢复的归档。', action: 'archive-log' };
    base.log = { scannedBytes: 262144, hits: [{ kind: 'apikey', label: 'API 密钥', severe: true }, { kind: 'apikey', label: 'API 密钥', severe: true }] };
    base.integrity = { status: 'drift', source: 'local-baseline', total: 2654, baselineAt: '2026-12-19T12:00:00.000Z', counts: { changed: 1, added: 1, removed: 0 }, changed: [{ path: 'plugins/dsh-genzai-sim-agi/lib/client.js' }], added: [{ path: 'docs/cases/new.md' }], removed: [] };
    base.checks[0] = { id: 'integrity', level: 'warn', title: '本体文件', ok: false, detail: '与基线不同：改 1 · 新增 1 · 删除 0', hint: '确认是自己改的就重建基线。', action: 'rebaseline' };
    base.attack = { lockouts24h: 3, lastLockoutAt: '2026-12-20T06:40:00.000Z' };
  }
  return base;
}
const privacyFixture = {
  ok: true, groups: [
    { id: 'characters', label: '角色与人格', description: '角色卡与人格', risk: 'normal', protected: false, files: 12, bytes: 48213, updatedAt: ISO },
    { id: 'memory', label: '记忆', description: '四层记忆', risk: 'high', protected: false, files: 34, bytes: 1820344, updatedAt: ISO },
    { id: 'security', label: '安全模式与审计', description: '安全模式与审计事件', risk: 'normal', protected: true, files: 3, bytes: 12480, updatedAt: ISO },
  ],
  logContent: { mode: 'off', label: '只记事件' },
  trash: [{ id: 'trash-1', at: '2026-12-18T01:02:03.000Z', groups: ['会话与日志'], files: 4, bytes: 182340, path: '$DSH_HOME/surfcore/state/trash/trash-1' }],
  exports: [{ id: 'exp-1', at: '2026-12-17T02:03:04.000Z', files: 16, bytes: 623440, path: '$DSH_HOME/surfcore/state/exports/exp-1' }],
  bridgeRunning: false,
};
const homeFixture = { ok: true, root: 'D:/GENZAI/data', layout: 'data', writable: true, bridgeRunning: false, pending: ['state'], locator: '', total: 3400000, cache: [{ id: 'tts', label: '语音缓存', bytes: 1234567 }], job: { running: false } };
let securityFixture = makeSecurity(true);

function budgetFixture() {
  return {
    ok: true, day: '2026-12-20', updatedAt: 1766205000000,
    limits: { main: { cny: 10, tokens: null }, qq: { cny: 5, tokens: 8_000_000 }, wechat: { cny: null, tokens: null }, bili: { cny: null, tokens: 5_000_000 }, work: { cny: null, tokens: null }, paint: { cny: 2, tokens: null }, other: { cny: null, tokens: null }, total: { cny: 30, tokens: 50_000_000 } },
    usage: { main: { cost: 0.12, tokens: 15230 }, qq: { cost: 0.56, tokens: 48210 }, wechat: { cost: 0.03, tokens: 3210 }, bili: { cost: 0.21, tokens: 18340 }, work: { cost: 0, tokens: 0 }, paint: { cost: 0.08, tokens: 920 }, other: { cost: 0.01, tokens: 810 }, total: { cost: 1.01, tokens: 86720 } },
    ratios: { main: { cny: 0.012 }, qq: { cny: 0.112, tokens: 0.006 }, wechat: {}, bili: { tokens: 0.0037 }, work: {}, paint: { cny: 0.04 }, other: {}, total: { cny: 0.0337, tokens: 0.0017 } },
    blocked: {}, alertedToday: null, priceTable: { version: '2026-12-01' },
    official: { ok: true, available: true, configured: true, balances: [{ total: '48.26', granted: '10.00', toppedUp: '38.26', currency: 'CNY' }] },
    peak: { source: 'rules', known: true, peak: false, label: '空闲（半价）', reason: 'weekend', window: { start: '00:30', end: '08:30' } },
  };
}
function historyFixture() {
  const days = [];
  for (let i = 12; i >= 1; i -= 1) { const day = `2026-12-${String(20 - i).padStart(2, '0')}`; days.push({ day, main: { cost: 0.1, tokens: 9000 }, wechat: { cost: 0.02, tokens: 2000 }, total: { cost: 0.73, tokens: 56400 } }); }
  return { ok: true, retentionDays: 90, firstDay: '2026-12-08', today: '2026-12-20', days, reports: { week: { startDay: '2026-12-15', endDay: '2026-12-20', dayCount: 6, total: { cost: 4.38, tokens: 338400 }, dailyAvg: { cost: 0.73, tokens: 56400 }, scopeShare: 'cost', prevTotal: { cost: 4.1, tokens: 310000 }, deltaPct: { cost: 0.068 }, bestDay: { day: '2026-12-19', cost: 1.02, tokens: 72000 }, partialReasons: ['today', 'period'], scopeRows: [{ id: 'main', label: '主循环', cost: 2.5, tokens: 190000, share: 0.57 }, { id: 'qq', label: 'QQ', cost: 1.3, tokens: 110000, share: 0.3 }, { id: 'wechat', label: '微信', cost: 0.12, tokens: 12000, share: 0.03 }, { id: 'bili', label: 'B站', cost: 0.3, tokens: 22000, share: 0.07 }, { id: 'work', label: '工作', cost: 0, tokens: 0, share: 0 }, { id: 'paint', label: '画画', cost: 0.12, tokens: 3000, share: 0.03 }, { id: 'other', label: '后台其他', cost: 0.04, tokens: 1400, share: 0.01 }] }, month: null } };
}
function keysFixture(empty = false) {
  const sys = (id, label, configured, legacyRoute = false) => ({ system: id, label, ref: `GENZAI_${id.toUpperCase()}_KEY`, supported: true, configured: !empty && configured, writable: true, source: configured ? 'credentials' : '', mode: legacyRoute ? 'legacy-route' : 'default', legacyRoute: !empty && legacyRoute, model: legacyRoute ? `genzai-${id}/deepseek-v4-pro` : '', routeModel: 'deepseek-official/deepseek-flash', lastTest: null });
  return { ok: true, supported: true, accountNote: '', generatedAt: ISO, systems: { main: sys('main', '主循环', true, true), qq: sys('qq', 'QQ', true), wechat: sys('wechat', '微信', false), bili: sys('bili', 'B站', false), work: sys('work', '工作', false), paint: sys('paint', '画画', false) }, routes: { applied: true, needsRestart: false, file: '', appliedAt: 0 } };
}
function overviewFixture() {
  return { ok: true, version: '1.31.0', privacyPolicyVersion: 3, bridge: { running: true, ok: true, port: 3100, pid: 42, snowluma: { connected: true, everConnected: true } }, bili: { available: true, enabled: true }, memory: { qqToBili: { enabled: true, chars: 100 }, paths: {} }, memoryV2: { short: 1, long: 2, critical: 3, categories: 4 }, scheduler: { running: true }, snowluma: { diagnosis: { hint: '' } }, updates: { pendingCount: 0, results: [], pending: [] }, launch: {}, alignment: { links: 0, candidates: 0 }, mode: { effective: 'reserved2', allowGroups: 1, allowPrivate: 1 }, character: { id: 'c1', name: '测试角色' }, orchestrator: { enabled: false, ready: false, steps: [], platforms: [] }, subsystems: { ok: true, switches: { main: true, qq: true, wechat: false, bili: true, work: false, paint: false }, main: { running: true, error: '' }, qq: { running: true }, wechat: { bridgeRunning: true }, bili: { running: true }, work: { running: false, armed: true }, paint: { running: false, armed: true }, fleet: { characters: [] }, work: { queueByOwner: [] }, paint: { queueByOwner: [] } }, security: {}, paths: {}, files: {} };
}
const capBudgetFixture = { ok: true, budget: { schemaVersion: 1, currency: 'CNY', limits: { perTaskMicros: 2000000, dailyMicros: 20000000, monthlyMicros: 200000000 }, paidAdapters: {} }, view: { limits: { perTaskMicros: 2000000, dailyMicros: 20000000, monthlyMicros: 200000000 }, dayUsedMicros: 0, dayHeldMicros: 0, dayRemainingMicros: 20000000, monthUsedMicros: 0, monthHeldMicros: 0, monthRemainingMicros: 200000000, paused: false, pausedInfo: null, capsSet: true, paidEnabledCount: 0, dayKey: '2026-12-20', monthKey: '2026-12' } };
let keysVariant = { empty: false, supported: true };
async function fetchStub(url, init = {}) {
  const u = String(url); const method = String(init.method || 'GET').toUpperCase();
  let body = {}; try { body = init.body ? JSON.parse(String(init.body)) : {}; } catch {}
  world.requests.push({ url: u, method, body });
  if (u.includes('/bootstrap')) return mkResp({ ok: true, checkedAt: ISO, errors: [], overview: overviewFixture(), config: { qq: { allow: { groups: [], private: [] }, subsystems: { main: { enabled: true }, qq: { enabled: true }, wechat: { enabled: false }, bili: { enabled: true }, work: { enabled: false }, paint: { enabled: false } } }, bili: { owner: { mid: '12345' }, limits: {}, night: { windows: [] } }, unified: { admin: { qq: '456', biliMid: '12345' }, memory: {}, persona: {}, platforms: {} }, stamps: { qq: 'q1', bili: 'b1', unified: 'u1' } }, budget: budgetFixture(), processes: { rows: {}, counts: {} } });
  if (u.includes('/security')) {
    if (method === 'POST') {
      world.recordKeys.push(body.action);
      if (body.action === 'harden') return mkResp({ ok: world.hardenOk, applied: [{ id: 'state', ok: world.hardenOk, error: world.hardenOk ? undefined : '拒绝访问' }], note: '已按系统 ACL 收紧' });
      if (body.action === 'recheck-exposure') return mkResp({ exposure: { status: 'local', checkedAt: ISO, port: 3199 }, gate: { ackRemainingMs: 0 } });
      if (body.action === 'rebaseline') return mkResp({ ok: true, integrity: { files: 2654 } });
      if (body.action === 'archive-log') return mkResp({ ok: true, bytes: 2048 });
      return mkResp({ ok: true });
    }
    return mkResp(clone(securityFixture));
  }
  if (u.includes('/privacy/data')) {
    if (method === 'POST') {
      world.recordKeys.push(body.action);
      if (body.action === 'export') return mkResp({ ok: true, files: 15, masked: 3, totalSkipped: 0 });
      if (body.action === 'archive') return mkResp({ ok: true, files: 15 });
      if (body.action === 'restore') return mkResp({ ok: true, restored: 4, currentConflicts: 0 });
      if (body.action === 'set-log-content') { privacyFixture.logContent = { mode: body.mode, label: '测试' }; return mkResp({ ok: true, mode: body.mode }); }
      return mkResp({ ok: true, files: 1, masked: 1, removed: [] });
    }
    return mkResp(clone(privacyFixture));
  }
  if (u.includes('/data-home')) {
    if (method === 'POST') {
      world.recordKeys.push(body.action);
      if (body.action === 'open') return mkResp({ ok: true, path: 'D:/GENZAI/data' });
      if (body.action === 'verify') return mkResp({ ok: true, checks: [{ ok: true }, { ok: true }] });
      if (body.action === 'clean-cache') return mkResp({ ok: true, removed: [{ id: 'tts' }], freed: 1234567 });
      if (body.action === 'retire-legacy') return mkResp({ ok: true, pending: [] });
      if (body.action === 'relocate') return mkResp({ ok: true });
      return mkResp({ ok: true });
    }
    return mkResp(clone(homeFixture));
  }
  if (u.includes('/token-budget-history')) return mkResp(historyFixture());
  if (u.includes('/token-budget')) return mkResp(budgetFixture());
  if (u.includes('/token-keys')) {
    if (method === 'POST') { world.recordKeys.push(`keys:${body.action}:${body.system || ''}`); return mkResp({ ok: true }); }
    const fx = keysFixture(keysVariant.empty); fx.supported = keysVariant.supported; return mkResp(fx);
  }
  if (u.includes('/characters')) return mkResp({ characters: [{ id: 'c1', name: '测试角色', enabled: true, current: true }] });
  if (u.includes('/character-profile')) return mkResp({ characters: [] });
  if (u.includes('/capabilities/status')) return mkResp({ ok: true, adapters: [] });
  if (u.includes('/capabilities/budget')) return mkResp(capBudgetFixture);
  if (u.includes('/capabilities/ledger')) return mkResp({ ok: true, total: 0, events: [] });
  if (u.includes('/overview')) return mkResp(overviewFixture());
  return mkResp({ ok: true });
}
const styleTags = new Map(); const winListeners = new Map();
const documentStub = { getElementById: (id) => styleTags.get(id) ?? null, createElement: () => ({ set textContent(v) { this._text = v; }, get textContent() { return this._text; } }), head: { appendChild: () => {} }, body: { style: {} }, documentElement: { style: { setProperty: () => {}, removeProperty: () => {} } }, querySelector: () => null, querySelectorAll: () => [], addEventListener: () => {}, removeEventListener: () => {}, hidden: false };
const windowStub = {
  __ModuleLoader__: { load({ factory }) { windowStub.__factory = factory; } },
  open: (url) => { world.opened.push(String(url)); }, location: { href: 'http://127.0.0.1:3158/' }, innerHeight: 1000, innerWidth: 1440,
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} }, __surfcoreToast: undefined,
  addEventListener: (type, fn) => { if (!winListeners.has(type)) winListeners.set(type, new Set()); winListeners.get(type).add(fn); },
  removeEventListener: (type, fn) => { winListeners.get(type)?.delete(fn); },
  dispatchEvent: (event) => {
    if (event && event.type === 'genzai:confirm-request') { world.confirms.push(event.detail.options); event.detail.resolve(world.confirmResult === true); return true; }
    for (const fn of [...(winListeners.get(event.type) || [])]) fn(event); return true;
  },
};
const runClient = new Function('window', 'document', 'navigator', 'localStorage', 'fetch', 'AbortSignal', 'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', source);
runClient(windowStub, documentStub, { clipboard: { writeText: async () => {} }, userAgent: 'node' }, windowStub.localStorage, (url, init) => fetchStub(url, init), { timeout: () => ({}) }, { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, () => 1, () => {});
const moduleExports = windowStub.__factory((name) => { if (name === 'react') return React; throw new Error(`require ${name}`); });
const pages = moduleExports.__pages;

// ── 安全页：离线渲染 + 逐项交互 ────────────────────────────────────────────────
const settle = () => rt.settle();
rt.reset();
const toastRecorder = (msg, opts) => world.toasts.push({ msg: String(msg), opts: opts || null });
const secProps = { busy: "", setBusy: () => {}, toast: toastRecorder, reload: async () => { world.reloads += 1; } };
const renderSec = () => rt.render(React.createElement(pages.SecurityTab, secProps));
let secTree = await renderSec();
ok(byAttr(secTree, 'data-sec-card').length === 4, '安全渲染：四张卡同时存在（默认全部展开）');
ok(byAttr(secTree, 'data-sec-verdict').length === 1 && String(byAttr(secTree, 'data-sec-verdict')[0].props['data-hero']) === 'security-overall', '安全渲染：顶部一条安全结论（data-sec-verdict / data-hero=security-overall）');
const cardIds = byAttr(secTree, 'data-sec-card').map((n) => n.props['data-sec-card']);
ok(cardIds.join(',') === 'checks,records,data,advanced', `安全渲染：四卡顺序 checks/records/data/advanced（实得 ${cardIds.join(',')}）`);
ok(byAttr(secTree, 'data-sec-card').every((c) => byClass(c, 'qbw-sec-card-body').length === 1 && String(c.props.style?.display || '') !== 'none'), '安全渲染：每张卡都有独立正文滚动区且未被隐藏');
const verdictNode = byAttr(secTree, 'data-sec-verdict')[0];
ok(verdictNode.props['data-tone'] === 'bad' && norm(textOf(verdictNode)).includes('3 项要处理'), '安全渲染：真实风险（外网暴露/权限未收紧/严重日志命中）判红「3 项要处理」');
ok(byAttr(secTree, 'data-sec-metric').map((n) => n.props['data-sec-metric']).join(',') === 'todo,acl,integrity,exposure', '安全渲染：关键数字并入结论条（待处理/文件权限/本体完整性/外网可达）');
ok(norm(textOf(byAttr(secTree, 'data-sec-urgent')[0])).includes('重新检测外网') && norm(textOf(byAttr(secTree, 'data-sec-urgent')[0])).includes('临时放行…'), '安全渲染：最紧急操作 = 重新检测外网 + 临时放行（外网暴露时）');
ok(norm(textOf(byClass(secTree, 'qbw-sec-card')[0])).includes('立即加固') && norm(textOf(byClass(secTree, 'qbw-sec-card')[0])).includes('重建基线') && norm(textOf(byClass(secTree, 'qbw-sec-card')[0])).includes('重新检测外网'), '安全渲染：检查与风险卡头保留加固/重建基线/重新检测外网');
ok(norm(textOf(secTree)).includes('最近 24 小时控制台令牌连续错误被锁定 3 次'), '安全渲染：最近锁定提示仍在');
ok(norm(textOf(secTree)).includes('API 密钥') && norm(textOf(secTree)).includes('日志里的敏感信息'), '安全渲染：日志敏感命中仍在检查项里');
ok(byAttr(secTree, 'data-sec-check', 'integrity')[0].props['data-tone'] === 'warn' && byAttr(secTree, 'data-sec-check', 'exposure')[0].props['data-tone'] === 'bad' && byAttr(secTree, 'data-sec-check', 'secret-files')[0].props['data-tone'] === 'ok', '安全渲染：检查项 tone（warn/bad/ok）准确');
const secHtmlForDetails = findAll(secTree, (n) => n.type === 'details');
ok(secHtmlForDetails.length >= 1 && secHtmlForDetails.every((d) => !d.props.open), '安全渲染：完整路径全部在默认折叠的 details 里（不直接铺开）');
ok(!norm(textOf(secTree)).includes('$DSH_HOME/surfcore/state ·'), '安全渲染：默认可见文本只露目录/文件名（完整路径不直接展示）');

const activate = async (btn, expected) => { world.requests.length = 0; world.toasts.length = 0; await btn.props.onClick(); await settle(); secTree = await renderSec(); return expected; };
// 1) 重新检测外网
let btn = findButton(secTree, '重新检测外网', (n) => byAttr(n, 'data-sec-urgent').length === 0);
let before = world.requests.length; await btn.props.onClick(); await settle(); secTree = await renderSec();
ok(world.requests.some((r) => r.method === 'POST' && r.url.includes('/security') && r.body.action === 'recheck-exposure'), '交互：重新检测外网 → POST /security recheck-exposure');
// 2) 立即加固（站内确认）
world.confirms.length = 0; world.requests.length = 0;
btn = findButton(secTree, '立即加固'); await btn.props.onClick(); await settle(); secTree = await renderSec();
ok(world.confirms.length >= 1 && world.confirms[0].title.includes('立即加固文件权限') && world.confirms[0].confirmText === '加固', '交互：立即加固先走站内确认（居中确认框）');
ok(world.requests.some((r) => r.body.action === 'harden') && world.toasts.some((t) => t.opts && t.opts.level === 'ok'), '交互：确认后 POST /security harden，成功进消息台 ok');
ok(norm(textOf(secTree)).includes('上次加固结果'), '交互：加固结果显示在高级工具卡里');
// 3) 重建基线（站内确认）
world.confirms.length = 0; world.requests.length = 0;
btn = findButton(secTree, '重建基线'); await btn.props.onClick(); await settle(); secTree = await renderSec();
ok(world.confirms.some((c) => c.title.includes('重建本体基线') && c.danger === true) && world.requests.some((r) => r.body.action === 'rebaseline' && r.body.confirm === true), '交互：重建基线走危险确认并 POST rebaseline confirm:true');
// 4) 归档日志（检查项动作 / 站内确认）
world.confirms.length = 0; world.requests.length = 0;
btn = findButton(secTree, '归档日志…'); await btn.props.onClick(); await settle(); secTree = await renderSec();
ok(world.confirms.some((c) => c.title.includes('归档当前日志')) && world.requests.some((r) => r.body.action === 'archive-log' && r.body.confirm === true), '交互：归档日志走确认并 POST archive-log confirm:true');
// 5) 临时放行弹窗：无理由不提交，填理由后提交 warn
world.requests.length = 0; world.toasts.length = 0;
btn = findButton(secTree, '临时放行…'); await btn.props.onClick(); await settle(); secTree = await renderSec();
ok(norm(textOf(secTree)).includes('临时放行外网访问'), '交互：临时放行打开居中弹窗');
btn = findButton(secTree, '确认放行'); await btn.props.onClick(); await settle(); secTree = await renderSec();
ok(!world.requests.some((r) => r.body.action === 'ack-exposure') && world.toasts.some((t) => t.opts && t.opts.level === 'error'), '交互：临时放行未填理由 → 不提交且 error 进消息台');
let ackInput = findAll(secTree, (n) => n.type === 'input' && n.props.className === 'qbw-input' && String(n.props.placeholder || '').includes('手机'))[0];
ackInput.props.onChange({ target: { value: '手机调试看一眼' } }); await settle(); secTree = await renderSec();
btn = findButton(secTree, '确认放行'); world.requests.length = 0; await btn.props.onClick(); await settle(); secTree = await renderSec();
ok(world.requests.some((r) => r.body.action === 'ack-exposure' && r.body.note === '手机调试看一眼' && r.body.hours === 24) && world.toasts.some((t) => t.opts && t.opts.level === 'warn'), '交互：临时放行提交 hours/note 并 POST ack-exposure，warn 进消息台');
// 6) 开发调试放行：理由/勾选校验 + 提交
world.confirms.length = 0; world.requests.length = 0; world.toasts.length = 0;
btn = findButton(secTree, '开启开发调试放行…'); await btn.props.onClick(); await settle(); secTree = await renderSec();
ok(norm(textOf(secTree)).includes('开启开发调试放行？') && norm(textOf(secTree)).includes('理由（必填，至少 4 字）'), '交互：开发调试放行打开理由确认弹窗');
btn = findButton(secTree, '确认开启'); await btn.props.onClick(); await settle(); secTree = await renderSec();
ok(!world.requests.some((r) => r.body.action === 'set-dev-mode') && world.toasts.some((t) => t.opts && t.opts.level === 'error'), '交互：开发放行未写理由 → 拒绝提交并 error');
let devInput = findAll(secTree, (n) => n.type === 'input' && n.props.className === 'qbw-input' && String(n.props.placeholder || '').includes('调手机端'))[0];
devInput.props.onChange({ target: { value: '调手机端页面' } }); await settle(); secTree = await renderSec();
btn = findButton(secTree, '确认开启'); world.requests.length = 0; await btn.props.onClick(); await settle(); secTree = await renderSec();
ok(!world.requests.some((r) => r.body.action === 'set-dev-mode') && world.toasts.some((t) => (/勾选/.test(t.msg) || (t.opts && t.opts.level === 'error'))), '交互：开发放行未勾选确认 → 拒绝提交并 error');
btn = findButton(secTree, '开启开发调试放行…'); await btn.props.onClick(); await settle(); secTree = await renderSec();
devInput = findAll(secTree, (n) => n.type === 'input' && n.props.className === 'qbw-input' && String(n.props.placeholder || '').includes('调手机端'))[0];
devInput.props.onChange({ target: { value: '调手机端页面' } }); await settle(); secTree = await renderSec();
let devCheck = findAll(secTree, (n) => n.type === 'input' && n.props.type === 'checkbox' && String(n.children ? textOf(n) : '').length >= 0 && n.props.checked === false)[0];
const devLabels = findAll(secTree, (n) => n.type === 'label' && norm(textOf(n)).includes('这是我在开发机上主动打开的'));
let devBox = findAll(devLabels[0], (n) => n.type === 'input' && n.props.type === 'checkbox')[0];
devBox.props.onChange({ target: { checked: true } }); await settle(); secTree = await renderSec();
btn = findButton(secTree, '确认开启'); world.requests.length = 0; await btn.props.onClick(); await settle(); secTree = await renderSec();
ok(world.requests.some((r) => r.body.action === 'set-dev-mode' && r.body.enabled === true && r.body.note === '调手机端页面'), '交互：理由 ≥4 字 + 勾选确认后 POST set-dev-mode enabled:true');
// 7) 我的数据：打开文件夹 / 自检 / 清理可重建 / 导出 / 归档 / 恢复 / 日志级别
world.requests.length = 0; btn = findButton(secTree, '打开文件夹'); await btn.props.onClick(); await settle(); secTree = await renderSec();
ok(world.requests.some((r) => r.body.action === 'open') && world.toasts.some((t) => t.opts && t.opts.level === 'ok'), '交互：打开文件夹 → POST /data-home open');
world.requests.length = 0; btn = findButton(secTree, '自检'); await btn.props.onClick(); await settle(); secTree = await renderSec();
ok(world.requests.some((r) => r.body.action === 'verify'), '交互：自检 → POST /data-home verify');
world.confirms.length = 0; world.requests.length = 0; btn = findButton(secTree, '清理可重建…'); await btn.props.onClick(); await settle(); secTree = await renderSec();
ok(world.confirms.some((c) => c.title.includes('清理可重建缓存')) && world.requests.some((r) => r.body.action === 'clean-cache' && r.body.confirm === true && r.body.ids.includes('tts')), '交互：清理可重建缓存先确认再 POST clean-cache(confirm,ids)');
world.confirms.length = 0; world.requests.length = 0; btn = findButton(secTree, '导出（'); await btn.props.onClick(); await settle(); secTree = await renderSec();
ok(world.confirms.some((c) => c.title.includes('导出 3 个分组')) && world.requests.some((r) => r.body.action === 'export' && r.body.groups.length === 3), '交互：导出先确认再 POST export(groups)');
world.confirms.length = 0; world.requests.length = 0; btn = findButton(secTree, '归档…'); await btn.props.onClick(); await settle(); secTree = await renderSec();
ok(world.confirms.some((c) => c.title.includes('归档这些分组') && c.danger === true) && world.requests.some((r) => r.body.action === 'archive' && r.body.confirm === true), '交互：归档先危险确认再 POST archive(confirm)');
world.confirms.length = 0; world.requests.length = 0; btn = findButton(secTree, '恢复'); await btn.props.onClick(); await settle(); secTree = await renderSec();
ok(world.confirms.some((c) => c.title.includes('恢复这份归档')) && world.requests.some((r) => r.body.action === 'restore' && r.body.id === 'trash-1'), '交互：恢复先确认再 POST restore(id)');
world.confirms.length = 0; world.requests.length = 0;
const fullRadio = findAll(secTree, (n) => n.type === 'input' && n.props.type === 'radio' && n.props.name === 'log-content')[2];
fullRadio.props.onChange(); await settle(); secTree = await renderSec();
ok(world.requests.some((r) => r.body.action === 'set-log-content' && r.body.mode === 'full') && world.toasts.some((t) => t.opts && t.opts.level === 'warn'), '交互：日志级别切到完整内容 → POST set-log-content(full)，warn 提醒');
// 8) 收尾旧目录 + 搬家
world.confirms.length = 0; world.requests.length = 0; btn = findButton(secTree, '收尾旧目录'); await btn.props.onClick(); await settle(); secTree = await renderSec();
ok(world.confirms.some((c) => c.title.includes('收尾旧数据目录')) && world.requests.some((r) => r.body.action === 'retire-legacy' && r.body.confirm === true), '交互：收尾旧目录先确认再 POST retire-legacy(confirm)');
world.requests.length = 0; btn = findButton(secTree, '搬家…'); await btn.props.onClick(); await settle(); secTree = await renderSec();
let relInput = findAll(secTree, (n) => n.type === 'input' && n.props.className === 'qbw-input' && String(n.props.placeholder || '').includes('GENZAI-DATA'))[0];
relInput.props.onChange({ target: { value: '<本机路径>' } }); await settle(); secTree = await renderSec();
const relLabel = findAll(secTree, (n) => n.type === 'label' && norm(textOf(n)).includes('复制校验完成后自动切换'))[0];
let relBox = findAll(relLabel, (n) => n.type === 'input' && n.props.type === 'checkbox')[0];
relBox.props.onChange({ target: { checked: true } }); await settle(); secTree = await renderSec();
world.requests.length = 0; btn = findButton(secTree, '开始搬家'); await btn.props.onClick(); await settle(); secTree = await renderSec();
ok(world.requests.some((r) => r.body.action === 'relocate' && r.body.target === '<本机路径>' && r.body.confirm === true), '交互：搬家弹窗选路径 + 勾选确认 → POST relocate(target,confirm)');
// 9) 原始报告
btn = findButton(secTree, '查看原始报告'); await btn.props.onClick();
ok(world.opened.includes('/dsh-genzai-sim-agi/api/security'), '交互：查看原始报告 → 新窗口打开只读 JSON 接口');

// 状态色真实渲染：全部通过/无法确认时不染红
securityFixture = makeSecurity(false);
securityFixture.exposure = { status: 'unknown' };
securityFixture.checks[1] = { id: 'exposure', level: 'low', title: '外网可达', ok: false, detail: '还没确认（拿不到端口或探测失败）；这不等于安全', hint: '确认 DSH 正常运行后点「重新检测」。', action: '' };
securityFixture.integrity = { status: 'unknown', source: 'none', counts: {}, changed: [], added: [], removed: [] };
securityFixture.checks[0] = { id: 'integrity', level: 'low', title: '本体文件', ok: false, detail: '无法确认：还没有本地基线，也没有可用的发布清单', hint: '先重建基线。', action: 'rebaseline' };
securityFixture.checks[4] = { id: 'log-leak', level: 'low', title: '日志里的敏感信息', ok: false, detail: 'plugin.log 最近 256KB 有 2 处隐私痕迹（IP），未命中密钥', hint: '', action: 'archive-log' };
rt.reset(); secTree = await renderSec();
const neutralVerdict = byAttr(secTree, 'data-sec-verdict')[0];
ok(neutralVerdict.props['data-tone'] === 'neutral' && norm(textOf(neutralVerdict)).includes('3 条提示待确认') && !norm(textOf(neutralVerdict)).includes('要处理'), '状态色：只有 low/无法确认时结论保持中性灰，不染红不吓人');
ok(byAttr(secTree, 'data-sec-check', 'exposure')[0].props['data-tone'] === 'neutral' && byAttr(secTree, 'data-sec-check', 'integrity')[0].props['data-tone'] === 'neutral' && byAttr(secTree, 'data-sec-check', 'log-leak')[0].props['data-tone'] === 'neutral', '状态色：无法确认/隐私痕迹/尚无基线检查项均为 neutral（不红不黄）');
securityFixture = makeSecurity(false); securityFixture.acl[0] = { ...securityFixture.acl[0], hardened: null };
rt.reset(); secTree = await renderSec();
ok(byAttr(secTree, 'data-sec-verdict')[0].props['data-tone'] === 'good' && norm(textOf(byAttr(secTree, 'data-sec-verdict')[0])).includes('未见风险') && norm(textOf(secTree)).includes('无法判断'), '状态色：全部通过但个别目录无法判断 → 结论正常，目录行标「无法判断」中性');

// ── 用量与额度：离线渲染 + 交互 ────────────────────────────────────────────────
console.log('## 3. 用量与额度页：统一入口 + 旧凭据折叠 + 保存接口');
rt.reset();
const budget = budgetFixture();
let draftLimits = clone(budget.limits);
const tokenCalls = { change: [], save: [], key: [], days: [] };
const tokenProps = {
  budget, limits: draftLimits, disabled: false, savingScope: "", alertedToday: null,
  history: historyFixture(), historyDays: 30, historyLoading: false, reportHistory: historyFixture(),
  onChange: (scope, pair) => { tokenCalls.change.push([scope, clone(pair)]); draftLimits = { ...draftLimits, [scope]: clone(pair) }; tokenProps.limits = draftLimits; },
  onSaveScope: (scope) => { tokenCalls.save.push(scope); },
  onHistoryDays: (n) => { tokenCalls.days.push(n); },
  keys: keysFixture(false), keyBusy: "", onKeyAction: async (action, system, payload) => { tokenCalls.key.push([action, system, payload]); },
  toast: toastRecorder,
};
const renderTok = () => { tokenProps.keys = keysFixture(keysVariant.empty); tokenProps.keys.supported = keysVariant.supported; return rt.render(React.createElement(pages.TokenTab, tokenProps)); };
let tokTree = await renderTok();
const tokenCards = byClass(tokTree, 'qbw-budget-card');
ok(tokenCards.length === 8, `额度页：八张分系统卡都在（实得 ${tokenCards.length}）`);
ok((norm(textOf(tokTree)).match(/保存这张卡/g) ?? []).length === 8 && norm(textOf(tokTree)).includes('保存总额'), '额度页：八张卡各自保存 + 总额一个保存入口');
ok(tokenCards.every((c) => !norm(textOf(c)).includes('旧') && !norm(textOf(c)).includes('密钥') && !norm(textOf(c)).includes('deepseek-official')), '额度页：七张卡里没有任何旧密钥行/统一密钥说明重复');
const unifiedNode = byAttr(tokTree, 'data-unified-entry')[0];
ok(Boolean(unifiedNode) && norm(textOf(unifiedNode)).includes('DeepSeek 统一入口') && norm(textOf(unifiedNode)).includes('deepseek-official') && norm(textOf(unifiedNode)).includes('所有子系统共用同一份默认 DeepSeek 凭据') && norm(textOf(unifiedNode)).includes('DEEPSEEK_API_KEY') && norm(textOf(unifiedNode)).includes('model-keys.json') && norm(textOf(unifiedNode)).includes('DSH 凭据'), '额度页：统一入口写明 deepseek-official + 共用同一份默认凭据 + 三种实际来源');
ok(norm(textOf(tokTree)).includes('本页只读余额，不改密钥') && norm(textOf(tokTree)).includes('旧分系统凭据 · 2 项待清理'), '额度页：只读余额口径 + 旧凭据待清理计数（集中一处）');
let legacyToggle = byAttr(tokTree, 'data-legacy-toggle')[0];
ok(Boolean(legacyToggle) && String(legacyToggle.props['aria-expanded']) === 'false' && byAttr(tokTree, 'data-legacy-panel').length === 0, '额度页：旧分系统凭据折叠面板默认收起（aria-expanded=false，无面板内容）');
ok(!tokTree || byAttr(tokTree, 'data-legacy-system').length === 0, '额度页：收起时不渲染任何旧凭据行');
ok(findAll(tokTree, (n) => n.type === 'input' && n.props.type === 'password').length === 0 && byClass(tokTree, 'qbw-key-row').length === 0, '额度页：没有任何按子系统的密钥输入（password 输入/旧 key 行 = 0）');
ok(norm(textOf(byAttr(tokTree, 'data-official-balance')[0])).includes('官方余额') && norm(textOf(byAttr(tokTree, 'data-official-balance')[0])).includes('¥48.26'), '额度页：官方余额摘要仍在统一入口同行');
ok(norm(textOf(tokTree)).includes('周报') && norm(textOf(tokTree)).includes('历史') && norm(textOf(tokTree)).includes('保留 90 天') && norm(textOf(tokTree)).includes('7 天') && norm(textOf(tokTree)).includes('30 天') && norm(textOf(tokTree)).includes('90 天'), '额度页：周报 / 历史 7·30·90 天仍在');
const tokPageNode = byClass(tokTree, 'qbw-token-page')[0];
const tokPageKids = (tokPageNode.children || []).filter((c) => c && typeof c === 'object' && c.type);
ok(hasClass(tokPageKids[tokPageKids.length - 1], 'qbw-capability-budget') && byClass(tokTree, 'qbw-capability-budget').length === 1, '额度页：正文最后一个子节点 = 唯一「能力与额度」卡');
// 迷你柱：只有今天一天用量时也铺满 7 槽（一根细柱，不是深蓝大横条）
const miniBars = byClass(tokTree, 'qbw-budget-mini')[0];
ok(miniBars && miniBars.children.length === 7 && norm(textOf(miniBars)).trim() === '', '额度页：迷你柱 = 固定 7 个自然日槽位（DOM 7 个 i）');
const firstHistDays = historyFixture().days.length;
ok(firstHistDays === 12, '额度页：历史夹具 12 天（7 槽取最近 7 天）');
const miniTitles = byClass(tokTree, 'qbw-budget-mini')[0].children.map((n) => String(n.props.title || ''));
ok(miniTitles[6].startsWith('2026-12-20 · 15,230 token · ¥0.12') && miniTitles.every((t) => t.includes('token')), '额度页：迷你柱最右槽为今天（真实 token/金额），7 槽都有标题');
// 展开旧凭据面板
await legacyToggle.props.onClick(); await settle(); tokTree = await renderTok();
ok(byAttr(tokTree, 'data-legacy-panel').length === 1 && String(byAttr(tokTree, 'data-legacy-toggle')[0].props['aria-expanded']) === 'true', '额度页：点旧凭据按钮展开面板（aria-expanded=true）');
const legacyRows = byAttr(tokTree, 'data-legacy-system');
ok(legacyRows.map((n) => n.props['data-legacy-system']).join(',') === 'main,qq', '额度页：只有已配置旧凭据的子系统列出来（main,qq；未配置的不铺列表）');
ok(norm(textOf(legacyRows[0])).includes('主循环') && norm(textOf(legacyRows[0])).includes('旧凭据已配置（仅留档）') && norm(textOf(legacyRows[0])).includes('旧路由写法（只读）'), '额度页：旧凭据行只读展示已配置/旧路由写法（不显示 key 值/ref/路径）');
const legacyText = norm(textOf(byAttr(tokTree, 'data-legacy-panel')[0]));
ok(!legacyText.includes('GENZAI_MAIN_KEY') && !legacyText.includes('sk-') && !legacyText.includes('credentials'), '额度页：旧凭据面板不暴露 key 引用名/值/存储路径');
ok(legacyText.includes('所有子系统共用同一份默认 DeepSeek 凭据') && legacyText.includes('DEEPSEEK_API_KEY') && legacyText.includes('genzai-*') && legacyText.includes('DSH profile') && legacyText.includes('先备份再自行清理'), '额度页：展开面板说明统一入口/来源/旧路由块自行清理');
// 清理：成功 + 失败都验证
world.confirms.length = 0; tokenCalls.key.length = 0;
let clearBtn = findButton(legacyRows[0], '清除…'); await clearBtn.props.onClick(); await settle(); tokTree = await renderTok();
ok(world.confirms.length === 1 && world.confirms[0].title === '清除「主循环」的旧分系统凭据？' && world.confirms[0].confirmText === '清除' && world.confirms[0].danger === true, '额度页：清除旧凭据先走站内危险确认（按子系统名）');
ok(tokenCalls.key.length === 1 && tokenCalls.key[0][0] === 'clear' && tokenCalls.key[0][1] === 'main', '额度页：确认后调用既有 onKeyAction("clear","main",{})（不改后端）');
ok(norm(textOf(byAttr(tokTree, 'data-legacy-note')[0] || {})).includes('已清除「主循环」的旧分系统凭据'), '额度页：清除成功在面板内给出结果提示');
const origKeyAction = tokenProps.onKeyAction;
tokenProps.onKeyAction = async () => { const err = new Error('这个 key 来自 model-keys.json，界面删不掉：请手动删除 bySystem.qq 后再清除'); throw err; };
tokTree = await renderTok();
clearBtn = findButton(byAttr(tokTree, 'data-legacy-system', 'qq')[0], '清除…'); await clearBtn.props.onClick(); await settle(); tokTree = await renderTok();
ok(norm(textOf(byAttr(tokTree, 'data-legacy-error')[0] || {})).includes('界面删不掉') && byAttr(tokTree, 'data-legacy-panel').length === 1, '额度页：清除失败在面板内保留错误条（真实原因），不假装清掉');
tokenProps.onKeyAction = origKeyAction;
// 空态 + 不支持清理
keysVariant = { empty: true, supported: true };
tokTree = await renderTok();
if (String(byAttr(tokTree, 'data-legacy-toggle')[0].props['aria-expanded']) !== 'true') {
  await byAttr(tokTree, 'data-legacy-toggle')[0].props.onClick(); await settle(); tokTree = await renderTok();
}
ok(byAttr(tokTree, 'data-legacy-system').length === 0 && norm(textOf(tokTree)).includes('没有发现旧分系统凭据') && norm(textOf(byAttr(tokTree, 'data-legacy-toggle')[0])).includes('旧分系统凭据说明'), '额度页：没有旧凭据时只显示说明按钮 + 「没有发现旧分系统凭据」空态');
keysVariant = { empty: false, supported: false };
tokTree = await renderTok();
if (String(byAttr(tokTree, 'data-legacy-toggle')[0].props['aria-expanded']) !== 'true') {
  await byAttr(tokTree, 'data-legacy-toggle')[0].props.onClick(); await settle(); tokTree = await renderTok();
}
clearBtn = findButton(byAttr(tokTree, 'data-legacy-system', 'main')[0], '清除…');
ok(Boolean(clearBtn) && clearBtn.props.disabled === true && norm(textOf(byAttr(tokTree, 'data-legacy-panel')[0])).includes('当前 DSH 版本没有提供凭据清理服务'), '额度页：当前 DSH 不支持清理时按钮禁用并说明手动删除方式');
keysVariant = { empty: false, supported: true };
// onChange(scope,pair) / onSaveScope / savingScope
tokTree = await renderTok();
const mainCard = byClass(tokTree, 'qbw-budget-card')[0];
const mainCny = findAll(mainCard, (n) => n.type === 'input' && String(n.props.placeholder || '').includes('¥8 / 8元'))[0];
tokenCalls.change.length = 0;
mainCny.props.onChange({ target: { value: '12' } }); await settle(); tokTree = await renderTok();
ok(tokenCalls.change.length === 1 && tokenCalls.change[0][0] === 'main' && tokenCalls.change[0][1].cny === 12 && tokenCalls.change[0][1].tokens === null, '额度页：修改主循环人民币额度 → onChange("main",{cny:12,tokens:null})（保留同卡另一单位）');
const heroNode = byClass(tokTree, 'qbw-p48-token-hero')[0];
const totalCny = findAll(heroNode, (n) => n.type === 'input' && String(n.props.placeholder || '').includes('¥8 / 8元'))[0];
tokenCalls.change.length = 0; totalCny.props.onChange({ target: { value: '35' } }); await settle(); tokTree = await renderTok();
ok(tokenCalls.change.length === 1 && tokenCalls.change[0][0] === 'total' && tokenCalls.change[0][1].cny === 35 && tokenCalls.change[0][1].tokens === 50_000_000, '额度页：修改总额人民币 → onChange("total",{cny:35,tokens:50000000})');
tokenCalls.save.length = 0;
await findButton(byClass(tokTree, 'qbw-budget-card')[1], '保存这张卡').props.onClick(); await settle(); tokTree = await renderTok();
ok(tokenCalls.save.length === 1 && tokenCalls.save[0] === 'qq', '额度页：QQ 卡「保存这张卡」→ onSaveScope("qq")（只提交本卡）');
tokenCalls.save.length = 0; await findButton(tokTree, '保存总额').props.onClick(); await settle(); tokTree = await renderTok();
ok(tokenCalls.save.length === 1 && tokenCalls.save[0] === 'total', '额度页：「保存总额」→ onSaveScope("total")');
tokenProps.savingScope = 'main'; tokTree = await renderTok();
const savingMain = byClass(tokTree, 'qbw-budget-card')[0];
ok(findButton(savingMain, '保存中…').props.disabled === true && findButton(byClass(tokTree, 'qbw-budget-card')[1], '保存这张卡').props.disabled === false, '额度页：savingScope="main" 只禁用主循环卡按钮，不锁其它卡');
tokenProps.savingScope = '';
tokenCalls.days.length = 0; tokTree = await renderTok();
await findButton(tokTree, '7 天').props.onClick(); await settle();
ok(tokenCalls.days.includes(7), '额度页：历史切 7 天 → onHistoryDays(7)');
console.log(`  （离线渲染/交互断言：${passed} 项通过，${failures.length} 项失败）`);

// ═══════════════════════════════════════════════════════════════════════════════
// 三、无头 Edge 真实布局度量（整壳 .qbw-app；独立临时 profile，结束清理）
// ═══════════════════════════════════════════════════════════════════════════════
console.log('## 4. 无头 Edge 真实布局度量（1440/1100/768/760 × 浅/深）');
const EDGE = [process.env.EDGE_PATH || '', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => p && fs.existsSync(p));
ok(Boolean(EDGE), '渲染测量依赖本机 Edge（可用 EDGE_PATH 指定）');
if (EDGE) {
  const VOID = new Set(['input', 'img', 'br', 'hr', 'meta', 'link']);
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const styleText = (obj) => Object.entries(obj || {}).filter(([, v]) => v != null && v !== false).map(([k, v]) => `${k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}:${String(v)}`).join(';');
  function attrsOf(props) {
    const out = [];
    for (const [k, v] of Object.entries(props || {})) {
      if (k === 'children' || k === 'key' || k === 'ref' || typeof v === 'function' || v === undefined || v === null || v === false) continue;
      if (k === 'style' && v && typeof v === 'object') { out.push(` style="${esc(styleText(v))}"`); continue; }
      if (k === 'className') { out.push(` class="${esc(v)}"`); continue; }
      if (k === 'htmlFor') { out.push(` for="${esc(v)}"`); continue; }
      if (v === true) { out.push(` ${k}`); continue; }
      out.push(` ${k}="${esc(v)}"`);
    }
    return out.join('');
  }
  function toHtml(node) {
    if (node == null || node === false || node === true) return '';
    if (typeof node === 'string' || typeof node === 'number') return esc(node);
    if (Array.isArray(node)) return node.map(toHtml).join('');
    const tag = String(node.type); const attrs = attrsOf(node.props);
    if (VOID.has(tag)) return `<${tag}${attrs}>`;
    return `<${tag}${attrs}>${(node.children || []).map(toHtml).join('')}</${tag}>`;
  }
  // 整壳：真实 Shell 引导 → 点导航进页 → 序列化 .qbw-app
  async function shellHtml(tabLabel, scenario) {
    keysVariant = { empty: scenario === 'tok-empty', supported: true };
    rt.reset(); securityFixture = makeSecurity(scenario === 'sec-risk'); privacyFixture.logContent = { mode: 'off', label: '只记事件' };
    let tree = await rt.render(React.createElement(pages.Shell));
    const navBtn = findAll(tree, (n) => n.type === 'button' && hasClass(n, 'qbw-nav-btn') && norm(textOf(n)).includes(tabLabel))[0];
    if (!navBtn) throw new Error(`找不到导航 ${tabLabel}`);
    await navBtn.props.onClick(); await settle();
    tree = await rt.render(React.createElement(pages.Shell));
    if (scenario === 'tok-open') {
      const toggle = byAttr(tree, 'data-legacy-toggle')[0];
      await toggle.props.onClick(); await settle();
      tree = await rt.render(React.createElement(pages.Shell));
    }
    return toHtml(tree);
  }
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p77-s4-edge-'));
  if (!profile.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error('临时 profile 越界');
  const metricScript = `<script>window.addEventListener('load',function(){setTimeout(function(){
  function rect(el){if(!el)return null;var r=el.getBoundingClientRect();return {top:Math.round(r.top),bottom:Math.round(r.bottom),left:Math.round(r.left),right:Math.round(r.right),w:Math.round(r.width),h:Math.round(r.height)};}
  var de=document.documentElement,b=document.body,body=document.querySelector('.qbw-main .qbw-body');
  var m={vw:innerWidth,vh:innerHeight,overflowX:Math.max(de.scrollWidth-de.clientWidth,b.scrollWidth-de.clientWidth),bodyClientH:body?body.clientHeight:0,bodyScrollH:body?body.scrollHeight:0};
  var page=document.querySelector('.qbw-sec-page')||document.querySelector('.qbw-token-page');m.pageScrollW=page?page.scrollWidth:0;m.pageClientW=page?page.clientWidth:0;
  if(document.querySelector('.qbw-sec-page')){
    m.kind='security';var cs=Array.prototype.slice.call(document.querySelectorAll('[data-sec-card]'));
    m.cards=cs.map(function(c){var be=c.querySelector('.qbw-sec-card-body'),he=c.querySelector('.qbw-sec-card-head');var r=c.getBoundingClientRect(),hr=he?he.getBoundingClientRect():null;var bt=hr?Math.round(hr.top):null,ct=Math.round(r.top);var sc=0;if(be){be.scrollTop=300;sc=be.scrollTop;}var at=he?Math.round(he.getBoundingClientRect().top):null;var cta=Math.round(c.getBoundingClientRect().top);if(be)be.scrollTop=0;return {id:c.getAttribute('data-sec-card'),top:ct,left:Math.round(r.left),w:Math.round(r.width),h:Math.round(r.height),headH:hr?Math.round(hr.height):0,headMove:at!==null&&bt!==null?at-bt:null,cardMoved:cta-ct,bodyClientH:be?be.clientHeight:0,bodyScrollH:be?be.scrollHeight:0,scrolledTo:sc,overflowY:be?getComputedStyle(be).overflowY:null};});
    m.cols=getComputedStyle(document.querySelector('.qbw-sec-cards')).gridTemplateColumns.split(' ').filter(function(x){return x&&x!=='0px';}).length;
    m.tone=document.querySelector('.qbw-sec-verdict').getAttribute('data-tone');m.verdict=document.querySelector('.qbw-sec-verdict').getBoundingClientRect().height;
  } else if(document.querySelector('.qbw-token-page')){
    m.kind='tokens';var cards=Array.prototype.slice.call(document.querySelectorAll('.qbw-budget-grid-auto > .qbw-budget-card'));
    m.cards=cards.map(function(c){var r=c.getBoundingClientRect();return {top:Math.round(r.top),left:Math.round(r.left),w:Math.round(r.width),h:Math.round(r.height)};});
    m.cols=getComputedStyle(document.querySelector('.qbw-budget-grid-auto')).gridTemplateColumns.split(' ').filter(function(x){return x&&x!=='0px';}).length;
    var off=document.querySelector('.qbw-p48-token-hero .qbw-p48-hero-official'),pan=document.querySelector('[data-legacy-panel]'),uni=document.querySelector('[data-unified-entry]'),bal=document.querySelector('[data-official-balance]');
    m.official=rect(off);m.panel=rect(pan);m.unified=rect(uni);m.balance=rect(bal);m.panelRows=document.querySelectorAll('[data-legacy-system]').length;
    m.unifiedText=uni?uni.textContent:'';m.legacyInCards=cards.some(function(c){return c.textContent.indexOf('旧分系统')>=0;});m.toggleExpanded=document.querySelector('[data-legacy-toggle]')?document.querySelector('[data-legacy-toggle]').getAttribute('aria-expanded'):null;
    var last=document.querySelector('.qbw-token-page').lastElementChild;m.lastClass=last?last.className:'';m.capCount=document.querySelectorAll('.qbw-capability-budget').length;
    m.mini=Array.prototype.slice.call(document.querySelectorAll('.qbw-budget-mini')).map(function(x){return {bars:x.children.length,today:x.querySelectorAll('i.today').length,todayW:x.querySelector('i.today')?Math.round(x.querySelector('i.today').getBoundingClientRect().width):0,miniW:Math.round(x.getBoundingClientRect().width)};});
  }
  var pre=document.createElement('pre');pre.id='metrics';pre.style.display='none';pre.textContent=JSON.stringify(m);b.appendChild(pre);
},320);});</script>`;
  const runEdge = (inner, theme, w, hh) => {
    const file = path.join(profile, `page-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.html`);
    fs.writeFileSync(file, `<!doctype html><html lang="zh-CN"${theme === 'dark' ? ' style="color-scheme:dark"' : ''}><head><meta charset="utf-8"><style>${css}</style><style>html,body{margin:0;padding:0;height:100%;background:var(--qbw-surface);overflow:hidden}*,*::before,*::after{animation:none!important;transition:none!important}</style></head><body${theme === 'dark' ? ' data-ds-dark-theme' : ''}><div class="qbw-panel-host" style="height:100vh">${inner}</div>${metricScript}</body></html>`, 'utf8');
    const res = spawnSync(EDGE, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--disable-extensions', `--user-data-dir=${profile}`, `--window-size=${w},${hh}`, '--virtual-time-budget=2200', '--dump-dom', 'file:///' + file.replace(/\\/g, '/')], { encoding: 'utf8', timeout: 60000, windowsHide: true, maxBuffer: 60 * 1024 * 1024 });
    try { fs.rmSync(file, { force: true }); } catch {}
    const mm = /<pre id="metrics"[^>]*>([\s\S]*?)<\/pre>/.exec(String(res.stdout || ''));
    if (!mm) return null;
    try { return JSON.parse(mm[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')); } catch { return null; }
  };
  try {
    const secCleanHtml = await shellHtml('安全与隐私', 'sec-clean');
    const secRiskHtml = await shellHtml('安全与隐私', 'sec-risk');
    const tokIdleHtml = await shellHtml('用量与额度', 'tok-idle');
    const tokOpenHtml = await shellHtml('用量与额度', 'tok-open');
    ok(secCleanHtml.includes('qbw-sec-page') && secRiskHtml.includes('data-tone="bad"'), '整壳渲染：安全页（正常 / 风险）导出成功');
    ok(tokIdleHtml.includes('qbw-token-page') && tokOpenHtml.includes('data-legacy-panel'), '整壳渲染：额度页（收起 / 展开旧凭据）导出成功');
    // 安全页：四宽度 × 深浅
    for (const theme of ['light', 'dark']) {
      for (const [w, hh, expectCols] of [[1440, 1000, 2], [1100, 900, 2], [768, 1000, 1], [760, 1000, 1]]) {
        const m = runEdge(secCleanHtml, theme, w, hh);
        const tag = `安全 ${theme} ${w}×${hh}`;
        if (!m) { ok(false, `${tag}：Edge 度量失败`); continue; }
        ok(m.kind === 'security' && m.overflowX === 0 && m.pageScrollW <= m.pageClientW + 1, `${tag}：无整页横向溢出（overflowX=${m.overflowX}）`);
        ok(m.cards.length === 4 && m.cards.every((c) => c.w > 0 && c.h > 0) && m.cards.every((c) => c.id && c.top >= 0), `${tag}：四卡默认全部可见`);
        const hs = m.cards.map((c) => c.h), ws = m.cards.map((c) => c.w);
        ok(new Set(hs).size === 1 && new Set(ws).size === 1, `${tag}：四卡等宽等高（${ws[0]}×${hs[0]}）`, JSON.stringify({ hs, ws }));
        ok(m.cards.every((c) => c.bodyClientH > 0 && c.overflowY === 'auto' && c.bodyScrollH > c.bodyClientH && c.scrolledTo > 0), `${tag}：卡身独立可滚（scrollHeight > clientHeight，实测可滚）`);
        ok(m.cards.every((c) => c.headMove === 0 && c.cardMoved === 0 && c.headH > 0), `${tag}：卡内滚动时卡头/卡片不滚走（标题固定）`);
        ok(m.cols === expectCols && (expectCols === 2 ? (m.cards[0].top === m.cards[1].top && m.cards[2].top === m.cards[3].top && m.cards[0].left === m.cards[2].left) : (m.cards[1].top > m.cards[0].top && m.cards[1].left === m.cards[0].left)), `${tag}：${expectCols === 2 ? '2 列对称' : '单列堆叠'}（cols=${m.cols}）`);
    // P77-FIX2 修正：为了把四卡抬高（主人反馈“太低了”），两列时允许少量页内纵向滚动（≤120px），
    // 但必须仍：四卡等高、卡头固定、卡身自滚、无横向溢出。以前“绝不滚动”的断言会挡住抬高。
    if (expectCols === 2) ok(m.bodyScrollH - m.bodyClientH <= 120, `${tag}：2 列时页内纵向滚动 ≤120px（正文 ${m.bodyClientH}/${m.bodyScrollH}）`);
        else ok(m.bodyScrollH > m.bodyClientH, `${tag}：单列时整页正常纵向滚动（正文 ${m.bodyClientH}/${m.bodyScrollH}）`);
      }
    }
    // 风险结论条（两行）在 1440/1100：四卡仍等高、页内滚动仍受控（≤120px）、无横向溢出
    for (const [w, hh] of [[1440, 1000], [1100, 900]]) {
      const m = runEdge(secRiskHtml, 'light', w, hh);
      ok(Boolean(m) && m.kind === 'security' && m.tone === 'bad' && m.cards.length === 4 && m.cards.every((c) => c.h === m.cards[0].h) && m.bodyScrollH - m.bodyClientH <= 120 && m.overflowX === 0, `安全风险态 ${w}×${hh}：结论判红但仍 2×2 四卡等高、页内滚动 ≤120px、无横向溢出`, JSON.stringify(m && { tone: m.tone, body: `${m.bodyClientH}/${m.bodyScrollH}`, hs: m.cards.map((c) => c.h) }));
    }
    // 额度页：三宽度 × 浅深（收起）+ 展开旧凭据
    // P80-S9：八桶（加游戏）→ 1440 4×2 / 1100 2×4 / 760 单列。
    for (const theme of ['light', 'dark']) {
      for (const [w, hh, expectCols] of [[1440, 1000, 4], [1100, 900, 2], [760, 1000, 1]]) {
        const m = runEdge(tokIdleHtml, theme, w, hh);
        const tag = `额度 ${theme} ${w}×${hh}`;
        if (!m) { ok(false, `${tag}：Edge 度量失败`); continue; }
        ok(m.kind === 'tokens' && m.overflowX === 0 && m.pageScrollW <= m.pageClientW + 1, `${tag}：无横向溢出（overflowX=${m.overflowX}）`);
        ok(m.cards.length === 8 && m.cols === expectCols, `${tag}：八张分系统卡 + ${expectCols} 列网格（cols=${m.cols}）`);
        const rows = new Map(); for (const c of m.cards) { const key = c.top; if (!rows.has(key)) rows.set(key, []); rows.get(key).push(c); }
        ok([...rows.values()].every((row) => row.every((c) => c.w === row[0].w && c.h === row[0].h) && row.length <= expectCols), `${tag}：同排卡片等宽等高（对称）`);
        ok(m.balance && m.unified && m.official && m.balance.left >= m.official.left - 1 && m.balance.right <= m.official.right + 1 && m.unified.left >= m.official.left - 1 && m.unified.right <= m.official.right + 1 && m.balance.bottom <= m.official.bottom + 1 && m.unified.bottom <= m.official.bottom + 1, `${tag}：官方余额与统一入口同处 hero 的官方行内、不越界`);
        ok(String(m.unifiedText || '').includes('DeepSeek 统一入口') && String(m.unifiedText || '').includes('deepseek-official') && String(m.unifiedText || '').includes('DEEPSEEK_API_KEY') && String(m.unifiedText || '').includes('model-keys.json'), `${tag}：统一入口口径就位`);
        ok(m.legacyInCards === false && m.toggleExpanded === 'false' && m.panel === null, `${tag}：卡内无旧凭据行，折叠面板默认收起`);
        ok(m.lastClass.includes('qbw-capability-budget') && m.capCount === 1, `${tag}：末尾唯一能力与额度卡`);
        ok(m.mini.length === 8 && m.mini.every((x) => x.bars === 7) && m.mini[0].todayW > 0 && m.mini[0].todayW < m.mini[0].miniW / 2, `${tag}：迷你柱固定 7 槽，今天一根细柱（${m.mini[0].todayW}/${m.mini[0].miniW}px），不再拉满成深蓝大横条`);
      }
    }
    for (const [w, hh] of [[1440, 1000], [1100, 900], [760, 1000]]) {
      const m = runEdge(tokOpenHtml, 'light', w, hh);
      const tag = `额度展开旧凭据 light ${w}×${hh}`;
      ok(Boolean(m) && m.kind === 'tokens' && m.overflowX === 0 && m.toggleExpanded === 'true' && m.panel && m.panel.w > 0 && m.panel.h > 0 && m.panelRows === 2, `${tag}：折叠面板展开（2 行待清理）`);
      ok(Boolean(m) && m.panel && m.official && m.panel.left >= m.official.left - 1 && m.panel.right <= m.official.right + 1 && m.pageScrollW <= m.pageClientW + 1, `${tag}：展开面板在统一入口行内换行、不横向溢出`);
    }
  } finally {
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  }
}

console.log(`\n${failures.length ? '✗' : '✓'} test-p77-s4-security-tokens-ui：${passed} 项通过，${failures.length} 项失败`);
if (failures.length) { console.error(failures.join('\n')); process.exit(1); }
process.exit(0);
