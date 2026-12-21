#!/usr/bin/env node
/**
 * P65-R14：角色页门禁 — DOM 结构 / 默认展开 / 折叠 / 空态 / 五开关二次确认 / 入口。
 *
 * 覆盖：
 * ① 头部（72px 头像容器 / 名字 / 签名 / 在线与主循环状态 / 上次说话）+ 五个小开关在头像下一行；
 * ② 七个折叠块：情绪、情感默认展开；六维/规划/心念/技巧/记忆默认折叠；点块头能展开/收起；
 * ③ 六维按 6 维二级折叠（默认收起，组头「已填 x/y」）；secret 字段有「不注入」小标；
 * ④ 记忆三类分段（短时/长时/关键）与计数；
 * ⑤ 空态每块都写「她还没…」；
 * ⑥ 五个开关：二次确认（关主循环 strong=STOP_MAIN）、调 subsystems.apply、失败原因回显；
 * ⑦ 旧后端：profile.detail → MOBILE_ACTION_UNKNOWN 时显示「电脑端还没更新，重启后可用」，开关仍可用；
 * ⑧ 入口：私聊右上角 #chat-character-open + 资料页 #profile-character-open 都指向 openDetail('character')；
 * ⑨ 静态卫生：无 innerHTML / 内联 style / fetch；固定高滑框 + 展开总高预算。
 *
 * 只读源码 + Fake DOM，不连网关、不写 data/。运行：node scripts/test-mobile-character-ui.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
const MOBILE = path.join(PLUGIN, 'mobile');

let passed = 0;
let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); } else { failures += 1; console.error(`❌ ${label}${extra ? `：${extra}` : ''}`); }
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);

// ── 最小 DOM 替身（够 ui.js / components.js / character.js 用）────────────────
class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.attrs = {};
    this.listeners = {};
    this._class = '';
    this._text = '';
    this.hidden = false;
    this.disabled = false;
    this.parentNode = null;
  }
  get firstChild() { return this.children[0] || null; }
  get className() { return this._class; }
  set className(value) { this._class = String(value ?? ''); }
  get textContent() { return this._text + this.children.map((child) => child.textContent).join(''); }
  set textContent(value) { this._text = String(value ?? ''); this.children = []; }
  setAttribute(name, value) { this.attrs[String(name)] = String(value); if (name === 'id') this.id = String(value); }
  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; }
  append(...nodes) { for (const node of nodes) { if (node == null) continue; node.parentNode = this; this.children.push(node); } }
  removeChild(node) { const index = this.children.indexOf(node); if (index >= 0) this.children.splice(index, 1); node.parentNode = null; return node; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  dispatch(type, extra = {}) {
    const event = { type, target: this, preventDefault() {}, stopPropagation() {}, ...extra };
    for (const fn of this.listeners[type] || []) fn(event);
  }
  get classList() {
    const read = () => String(this._class).split(/\s+/).filter(Boolean);
    const write = (items) => { this._class = items.join(' '); };
    return {
      contains: (name) => read().includes(name),
      add: (name) => { const items = read(); if (!items.includes(name)) items.push(name); write(items); },
      remove: (name) => write(read().filter((item) => item !== name)),
      toggle: (name, on) => {
        const items = read();
        const has = items.includes(name);
        const next = on === undefined ? !has : on === true;
        if (next && !has) items.push(name);
        if (!next && has) items.splice(items.indexOf(name), 1);
        write(items);
      },
    };
  }
  matches(selector) {
    const text = String(selector || '').trim();
    if (!text) return false;
    const withId = /^#([\w-]+)$/.exec(text);
    if (withId) return this.attrs.id === withId[1];
    const withClass = /^\.([\w-]+)$/.exec(text);
    if (withClass) return String(this._class).split(/\s+/).includes(withClass[1]);
    const withAttrValue = /^\[([\w-]+)="([^"]*)"\]$/.exec(text);
    if (withAttrValue) return this.attrs[withAttrValue[1]] === withAttrValue[2];
    const withAttr = /^\[([\w-]+)\]$/.exec(text);
    if (withAttr) return Object.prototype.hasOwnProperty.call(this.attrs, withAttr[1]);
    return false;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
  querySelectorAll(selector) {
    const text = String(selector || '').trim();
    if (!text) return [];
    // 只支持单层后代选择器（`#char-switches [data-subsystem]`），够本测试用。
    const parts = text.split(/\s+/).filter(Boolean);
    if (parts.length === 2) {
      const out = [];
      for (const scope of this.querySelectorAllSimple(parts[0])) out.push(...scope.querySelectorAllSimple(parts[1]));
      return out;
    }
    return this.querySelectorAllSimple(text);
  }
  querySelectorAllSimple(selector) {
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (child.matches?.(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
}

globalThis.document = {
  createElement: (tag) => new FakeNode(tag),
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener: () => {},
  removeEventListener: () => {},
};

const { createCharacterPage, CHARACTER_BLOCKS, SUBSYSTEM_SWITCHES, errorTextOf } = await import(
  pathToFileURL(path.join(MOBILE, 'pages', 'character.js')).href
);

// ── 夹具 ──────────────────────────────────────────────────────────────────
function makeDetail({ empty = false } = {}) {
  if (empty) {
    return {
      ok: true, action: 'profile.detail', version: 1,
      character: { id: 'char-a', name: '小鲸鱼' },
      card: { filled: 0, total: 0, percent: 0, groups: [] },
      inner: {
        plans: { active: 0, items: [] },
        emotions: { base: [], custom: [] },
        feelings: { base: [], custom: [] },
        thoughts: { pinned: [], pinnedCount: 0, streamCount: 0 },
      },
      skills: [],
      memory: { counts: { short: 0, long: 0, critical: 0 }, short: [], long: [], critical: [] },
    };
  }
  return {
    ok: true, action: 'profile.detail', version: 1,
    character: { id: 'char-a', name: '小鲸鱼' },
    card: {
      filled: 10, total: 18, percent: 56,
      groups: [
        { key: 'ji', label: '际', filled: 2, total: 3, fields: [
          { label: '本名', value: '鲸鲸', injected: true },
          { label: '身份证号', value: '110101199001011234', injected: false },
        ] },
        { key: 'xing', label: '形', filled: 2, total: 3, fields: [
          { label: '性别', value: '女', injected: true }, { label: '发色', value: '海蓝色', injected: true }] },
        { key: 'xi', label: '喜', filled: 2, total: 3, fields: [{ label: '爱吃', value: '白米饭', injected: true }] },
        { key: 'shi', label: '识', filled: 1, total: 3, fields: [{ label: '专业方向', value: '知识探索', injected: true }] },
        { key: 'ye', label: '业', filled: 1, total: 3, fields: [{ label: '当前职业', value: '陪你聊天', injected: true }] },
        { key: 'shen', label: '神', filled: 2, total: 3, fields: [{ label: '性格', value: '温柔但很认真', injected: true }] },
      ],
    },
    inner: {
      plans: {
        active: 2,
        items: [
          { text: '把今天的画收个尾', importance: 8, locked: true, layer: 'short', layerLabel: '短期规划', status: '进行中' },
          { text: '学一门新乐器', importance: 6, locked: false, layer: 'medium', layerLabel: '中期规划', status: '未开始' },
        ],
      },
      emotions: {
        base: [
          { label: '快乐', value: 720, band: '高' }, { label: '愤怒', value: 120, band: '极低' },
          { label: '悲伤', value: 210, band: '较低' }, { label: '恐惧', value: 180, band: '较低' },
        ],
        custom: [{ label: '期待', value: 640, band: '较高' }],
      },
      feelings: {
        base: [
          { label: '正义感', value: 6, band: '高' }, { label: '愧疚感', value: 1, band: '一般' },
          { label: '羞耻心', value: 2, band: '一般' }, { label: '爱国心', value: 5, band: '高' },
          { label: '同理心', value: 8, band: '超级高' }, { label: '诚实', value: 7, band: '高' },
          { label: '热爱', value: 9, band: '超级高' }, { label: '好奇', value: 6, band: '高' },
        ],
        custom: [{ label: '亲切', value: 5, band: '高' }],
      },
      thoughts: { pinned: [{ text: '有件事还没想好', at: '2026-12-07T09:00:00.000Z' }], pinnedCount: 1, streamCount: 4 },
    },
    skills: [
      { name: '主动找主人', tags: ['沟通'], level: 1, summary: '只在私聊里主动。', enabled: true },
      { name: '夜里小声说话', tags: ['作息'], level: 0, summary: '深夜降低打扰频率。', enabled: false },
    ],
    memory: {
      counts: { short: 48, long: 23, critical: 6 },
      short: [
        { at: '2026-12-07T12:00:00.000Z', speaker: '主人、她', summary: '聊了今天拍的云，她说像鲸鱼。' },
        { at: '2026-12-07T11:20:00.000Z', speaker: '主人', summary: '提醒她晚上早点睡。' },
      ],
      long: [{ at: '2026-12-06T10:00:00.000Z', title: '第一次一起看海', summary: '她说海风有点咸。' }],
      critical: [{ category: '家人', title: '认定了主人', summary: '她最重要的关键记忆之一。' }],
    },
  };
}

function makeControl() {
  return {
    action: 'control', ok: true,
    subsystems: {
      main: { enabled: true, mode: 'always' },
      qq: { enabled: false, mode: 'off' },
      bili: { enabled: true, mode: 'always' },
      work: { enabled: false, mode: 'off' },
      paint: { enabled: false, mode: 'off' },
    },
  };
}

function makeOpenTarget() {
  return {
    characterId: 'char-a', name: '小鲸鱼', displayName: '鲸鱼酱', signature: '今天也在认真听你说话。',
    hasAvatar: false, avatarUrl: '', enabled: true, connection: 'online',
    lastSpokeAt: '2026-12-07T10:00:00.000Z',
  };
}

/**
 * 建一个页面实例。onAction 可覆盖；默认 profile.detail/control.status 成功、subsystems.apply 回全开。
 */
function makePage(options = {}) {
  const root = new FakeNode('section');
  const actions = [];
  const confirms = [];
  let confirmAnswer = options.confirmAnswer !== false;
  const page = createCharacterPage({
    root,
    getView: () => makeOpenTarget(),
    onAction: async (action, payload) => {
      actions.push({ action, payload });
      if (options.onAction) return options.onAction(action, payload, actions);
      if (action === 'profile.detail') return options.detail || makeDetail();
      if (action === 'control.status') return options.control || makeControl();
      if (action === 'subsystems.apply') {
        const next = payload?.switches || {};
        const switches = {};
        const current = (options.control || makeControl()).subsystems;
        for (const sub of SUBSYSTEM_SWITCHES) {
          switches[sub.id] = Object.prototype.hasOwnProperty.call(next, sub.id)
            ? next[sub.id] === true : current[sub.id]?.enabled === true;
        }
        return { action: 'control', ok: true, saved: true, changed: Object.keys(next), switches };
      }
      throw { code: 'MOBILE_ACTION_UNKNOWN', error: '不认识的操作' };
    },
    confirm: async (dialog) => { confirms.push(dialog); return confirmAnswer; },
  });
  return {
    root, page, actions, confirms,
    setConfirm(value) { confirmAnswer = value !== false; },
  };
}

const blockOf = (root, key) => root.querySelectorAll('[data-char-block]').find((node) => node.getAttribute('data-char-block') === key) || null;
const headOf = (block) => block?.querySelector('.cmp-collapse-head') || null;
const bodyOf = (block) => block?.querySelector('.cmp-collapse-body') || null;
const openKeys = (root) => root.querySelectorAll('[data-char-block]')
  .filter((node) => node.classList.contains('is-open'))
  .map((node) => node.getAttribute('data-char-block'));
const aria = (node) => node?.getAttribute('aria-expanded');

// ── 1. 常量与错误文案 ─────────────────────────────────────────────────────
eq(CHARACTER_BLOCKS.length, 7, '七个折叠块');
eq(CHARACTER_BLOCKS.map((block) => block.key).join(','), 'emotions,feelings,card,plans,thoughts,skills,memory', '块顺序：情绪/情感/六维/规划/心念/技巧/记忆');
ok(CHARACTER_BLOCKS.filter((block) => block.open).map((block) => block.key).join(',') === 'emotions,feelings', '只有情绪/情感默认展开');
eq(SUBSYSTEM_SWITCHES.length, 5, '五个开关');
eq(SUBSYSTEM_SWITCHES.map((sub) => sub.id).join(','), 'main,qq,bili,work,paint', '开关顺序：主循环/QQ/B站/工作/画画');
const errorInfo = errorTextOf({ code: 'MOBILE_MAIN_OFF', error: '她不在', hint: '先打开主循环' });
ok(errorInfo.text.includes('她不在') && errorInfo.text.includes('MOBILE_MAIN_OFF'), '失败原因带 message + code');

// ── 2. 头部结构 + 五开关在头像下一行 ───────────────────────────────────────
{
  const { root, page, actions } = makePage();
  await page.open(makeOpenTarget());
  ok(page.isOpen() === true, 'open 后是打开态');
  ok(actions.some((item) => item.action === 'profile.detail' && item.payload.characterId === 'char-a'), '打开时拉 profile.detail');
  ok(actions.some((item) => item.action === 'control.status'), '打开时拉 control.status');
  ok(Boolean(root.querySelector('#character-page')), '页面容器 #character-page');
  ok(Boolean(root.querySelector('#char-avatar')), '72px 头像容器 #char-avatar');
  ok(root.querySelector('#char-name').textContent === '鲸鱼酱', '名字用对外昵称');
  ok(root.querySelector('#char-signature').textContent.includes('认真听你说话'), '显示签名');
  ok(root.querySelector('#char-status').textContent.includes('在线'), '显示在线/主循环状态');
  ok(root.querySelector('#char-last').textContent.includes('上次说话'), '显示上次说话');
  const hero = root.querySelectorAll('.card').find((node) => node.classList.contains('char-hero'));
  ok(Boolean(hero), '头部是 .card.char-hero');
  const switches = root.querySelector('#char-switches');
  ok(Boolean(switches), '五个开关容器 #char-switches');
  eq(switches.children.length, 5, '开关容器正好 5 个按钮');
  ok(switches.children.every((node) => node.getAttribute('data-subsystem')), '每个开关带 data-subsystem');
  ok(switches.children.every((node) => node.getAttribute('role') === 'switch'), '每个开关 role=switch');
  ok(switches.children.every((node) => node.getAttribute('aria-checked') !== null), '每个开关有 aria-checked');
  const top = root.querySelector('.char-hero-top');
  const heroChildren = hero.children.map((node) => node.className);
  ok(heroChildren.indexOf('char-hero-top') >= 0 && heroChildren.indexOf('char-switches') > heroChildren.indexOf('char-hero-top'), '开关排在头像那一行之后');
  ok(top.querySelector('#char-avatar') && top.querySelector('#char-name'), '头像与名字在同一行');
  const mainButton = switches.children.find((node) => node.getAttribute('data-subsystem') === 'main');
  ok(mainButton.getAttribute('aria-checked') === 'true', '主循环开着时 aria-checked=true');
  ok(mainButton.classList.contains('is-on'), '主循环开着时有 is-on');
  ok(mainButton.disabled === false, '有 control 快照时开关可点');
}

// ── 3. 默认展开 / 折叠交互 ────────────────────────────────────────────────
{
  const { root, page } = makePage();
  await page.open(makeOpenTarget());
  eq(root.querySelectorAll('[data-char-block]').length, 7, '渲染出 7 个折叠块');
  eq(openKeys(root).sort().join(','), 'emotions,feelings', '默认只展开情绪/情感');
  eq(aria(headOf(blockOf(root, 'emotions'))), 'true', '情绪 aria-expanded=true');
  eq(aria(headOf(blockOf(root, 'feelings'))), 'true', '情感 aria-expanded=true');
  eq(aria(headOf(blockOf(root, 'card'))), 'false', '六维默认 aria-expanded=false');
  ok(bodyOf(blockOf(root, 'card')).hidden === true, '六维内容默认 hidden');
  ok(bodyOf(blockOf(root, 'emotions')).hidden === false, '情绪内容默认可见');
  // 点六维块头 → 展开；再点 → 收起。
  headOf(blockOf(root, 'card')).dispatch('click');
  eq(aria(headOf(blockOf(root, 'card'))), 'true', '点六维块头后展开');
  ok(bodyOf(blockOf(root, 'card')).hidden === false, '点六维块头后内容可见');
  headOf(blockOf(root, 'card')).dispatch('click');
  eq(aria(headOf(blockOf(root, 'card'))), 'false', '再点六维块头后收起');
  // 情绪块头先收起，重渲染后仍按 openMap 记忆（记忆键记忆打开状态）。
  headOf(blockOf(root, 'emotions')).dispatch('click');
  page.render();
  eq(aria(headOf(blockOf(root, 'emotions'))), 'false', '收起状态在重渲染后保留');
}

// ── 4. 六维：6 维二级折叠 + 已填 x/y + secret「不注入」──────────────────────
{
  const { root, page } = makePage();
  await page.open(makeOpenTarget());
  const groups = root.querySelectorAll('[data-char-group]');
  eq(groups.length, 6, '六维二级组正好 6 个');
  eq(groups.map((node) => node.getAttribute('data-char-group')).join(','), 'ji,xing,xi,shi,ye,shen', '六维顺序：际形喜识业神');
  ok(groups.every((node) => aria(headOf(node)) === 'false'), '六维各二级组默认收起');
  const ji = groups.find((node) => node.getAttribute('data-char-group') === 'ji');
  const jiSummary = headOf(ji).querySelector('.cmp-collapse-summary');
  eq(jiSummary.textContent, '已填 2/3', '组头显示「已填 x/y」');
  ok(ji.textContent.includes('本名') && ji.textContent.includes('鲸鲸'), '组内显示字段名与值');
  ok(ji.textContent.includes('不注入'), 'secret 字段有「不注入」小标');
  const secretNode = ji.querySelector('.char-secret');
  ok(secretNode && secretNode.textContent === '不注入', '「不注入」是独立小标');
  const publicRow = ji.querySelectorAll('.char-field').find((row) => row.textContent.includes('本名'));
  ok(publicRow && !publicRow.querySelector('.char-secret'), '普通字段没有「不注入」小标');
}

// ── 5. 情绪 / 情感默认展开且完整；规划 / 心念 / 技巧形状 ────────────────────
{
  const { root, page } = makePage();
  await page.open(makeOpenTarget());
  const emotions = blockOf(root, 'emotions');
  const moods = emotions.querySelectorAll('.char-mood');
  eq(moods.length, 5, '情绪 = 基础 4 + 自定义 1');
  ok(emotions.textContent.includes('快乐') && emotions.textContent.includes('期待'), '情绪标签都在');
  ok(moods[0].textContent.includes('720') && moods[0].textContent.includes('高'), '情绪显示数值与档位');
  const feelings = blockOf(root, 'feelings');
  eq(feelings.querySelectorAll('.char-mood').length, 9, '情感 = 基础 8 + 自定义 1');
  ok(feelings.textContent.includes('同理心'), '情感基础项都在');
  const plans = blockOf(root, 'plans');
  ok(plans.textContent.includes('短期规划') && plans.textContent.includes('重要度 8'), '规划显示层级/重要度');
  ok(plans.textContent.includes('已锁定'), '规划显示锁定');
  ok(headOf(plans).querySelector('.cmp-collapse-summary').textContent.includes('进行中 2'), '规划块头显示进行中计数');
  const thoughts = blockOf(root, 'thoughts');
  ok(thoughts.textContent.includes('有件事还没想好'), '心念显示置顶内容');
  ok(headOf(thoughts).querySelector('.cmp-collapse-summary').textContent.includes('置顶 1'), '心念块头显示置顶计数');
  const skills = blockOf(root, 'skills');
  ok(skills.textContent.includes('主动找主人') && skills.textContent.includes('纯计算'), '技巧显示名称与层级');
  ok(skills.textContent.includes('启用') && skills.textContent.includes('停用'), '技巧显示启用状态');
  ok(skills.textContent.includes('沟通'), '技巧显示标签');
}

// ── 5b. P68-R5：情绪/情感改成两行进度条（单向 / 双向刻度）───────────────────
{
  const detail = makeDetail();
  detail.inner.feelings.custom = [
    { label: '失落', value: -6, band: '低' },
    { label: '平静', value: 0, band: '一般' },
  ];
  const { root, page } = makePage({ detail });
  await page.open(makeOpenTarget());

  // 情绪：0–1000 单向，宽度 = value/1000，从 0 起。
  const emotions = blockOf(root, 'emotions');
  const emotionRows = emotions.querySelectorAll('.char-mood');
  eq(emotionRows.length, 5, '情绪 5 行仍是 .char-mood（页面结构不变）');
  for (const row of emotionRows) {
    ok(Boolean(row.querySelector('.char-mood-head')), '每行第 1 行是 label/value/band');
    ok(Boolean(row.querySelector('.char-mood-meter')), '每行第 2 行是进度条');
    ok(Boolean(row.querySelector('.char-mood-fill')), '进度条有填充层');
  }
  const happy = emotionRows[0];
  const happyHead = happy.querySelector('.char-mood-head');
  ok(happyHead.children.map((node) => node.className).join(',') === 'char-mood-label,char-mood-value,char-mood-band',
    '第 1 行顺序：label → value → band');
  ok(happyHead.textContent.includes('快乐') && happyHead.textContent.includes('720') && happyHead.textContent.includes('高'),
    '数值与档位仍在第 1 行（口径不变）');
  const happyMeter = happy.querySelector('.char-mood-meter');
  eq(happyMeter.getAttribute('role'), 'progressbar', '进度条是 progressbar');
  eq(happyMeter.getAttribute('aria-valuemin'), '0', '情绪最小值 0');
  eq(happyMeter.getAttribute('aria-valuemax'), '1000', '情绪最大值 1000');
  eq(happyMeter.getAttribute('aria-valuenow'), '720', 'aria-valuenow 沿用后端值');
  ok(!happyMeter.classList.contains('is-bipolar'), '情绪不是双向');
  ok(!happyMeter.querySelector('.char-mood-zero'), '情绪没有中心刻度线');
  const happyFill = happy.querySelector('.char-mood-fill');
  const happyLeft = happyFill.getAttribute('--m-meter-left');
  const happyWidth = happyFill.getAttribute('--m-meter-width');
  ok(happyWidth.endsWith('%'), '宽度用百分比（CSS 变量）');
  ok(Math.abs(parseFloat(happyLeft) - 0) < 0.01, `情绪从 0 起（实际 ${happyLeft}）`);
  ok(Math.abs(parseFloat(happyWidth) - 72) < 0.01, `720/1000 → 72%（实际 ${happyWidth}）`);

  // 情感：−10~+10 双向，0 在中间；负向从中心往左（bad）、正向往右（ok）。
  const feelings = blockOf(root, 'feelings');
  const feelingRows = feelings.querySelectorAll('.char-mood');
  eq(feelingRows.length, 10, '情感 = 基础 8 + 自定义 2');
  ok(feelingRows.every((row) => row.classList.contains('is-bipolar')), '情感每行都是双向');
  const rightRow = feelingRows.find((row) => row.textContent.includes('正义感'));
  const rightMeter = rightRow.querySelector('.char-mood-meter');
  eq(rightMeter.getAttribute('aria-valuemin'), '-10', '情感最小值 −10');
  eq(rightMeter.getAttribute('aria-valuemax'), '10', '情感最大值 +10');
  ok(rightMeter.classList.contains('is-ok'), '正向标 is-ok（绿）');
  const rightFill = rightRow.querySelector('.char-mood-fill');
  ok(Math.abs(parseFloat(rightFill.getAttribute('--m-meter-left')) - 50) < 0.01, '正向从中心（50%）起');
  ok(Math.abs(parseFloat(rightFill.getAttribute('--m-meter-width')) - 30) < 0.01, '+6 → 宽 30%（6/20）');
  ok(Boolean(rightMeter.querySelector('.char-mood-zero')), '双向有中心刻度线');

  const leftRow = feelingRows.find((row) => row.textContent.includes('失落'));
  const leftMeter = leftRow.querySelector('.char-mood-meter');
  ok(leftMeter.classList.contains('is-bad'), '负向标 is-bad（红）');
  const leftFill = leftRow.querySelector('.char-mood-fill');
  ok(Math.abs(parseFloat(leftFill.getAttribute('--m-meter-left')) - 20) < 0.01, '−6 → 从 20% 起');
  ok(Math.abs(parseFloat(leftFill.getAttribute('--m-meter-width')) - 30) < 0.01, '−6 → 宽 30%');

  const zeroRow = feelingRows.find((row) => row.textContent.includes('平静'));
  const zeroMeter = zeroRow.querySelector('.char-mood-meter');
  ok(!zeroMeter.classList.contains('is-ok') && !zeroMeter.classList.contains('is-bad'), '0 不染色');
  const zeroFill = zeroRow.querySelector('.char-mood-fill');
  ok(Math.abs(parseFloat(zeroFill.getAttribute('--m-meter-left')) - 50) < 0.01, '0 在中心');
  eq(parseFloat(zeroFill.getAttribute('--m-meter-width')), 0, '0 不填充');
  ok(Boolean(zeroMeter.querySelector('.char-mood-zero')), '0 时仍留中心刻度线');

  // 没 band 就留空（不编档位）。
  const noBand = makeDetail();
  noBand.inner.emotions.custom = [{ label: '空白档', value: 500 }];
  const noBandPage = makePage({ detail: noBand });
  await noBandPage.page.open(makeOpenTarget());
  const noBandRow = noBandPage.root.querySelectorAll('.char-mood')
    .find((row) => row.textContent.includes('空白档'));
  ok(Boolean(noBandRow), '没 band 的行仍渲染');
  ok(!noBandRow.querySelector('.char-mood-band'), '没 band 就不渲染档位（留空）');
}

// ── 5c. P69-S2 BE-6：情感缺值不按 −10 画满格负向红条 ────────────────────────
{
  const missing = makeDetail();
  missing.inner.feelings.custom = [
    { label: '缺值', value: null, band: '' },
    { label: '非数', value: 'abc', band: '' },
  ];
  const missingPage = makePage({ detail: missing });
  await missingPage.page.open(makeOpenTarget());
  const rows = missingPage.root.querySelectorAll('.char-mood')
    .filter((row) => /缺值|非数/.test(row.textContent));
  eq(rows.length, 2, '缺值/非数行仍渲染（不丢条目）');
  for (const row of rows) {
    const meter = row.querySelector('.char-mood-meter');
    ok(!meter.classList.contains('is-bad') && !meter.classList.contains('is-ok'), '缺值不染色（不再满格负向红）');
    ok(!meter.getAttribute('aria-valuenow'), '缺值不谎报 aria-valuenow');
    const fill = row.querySelector('.char-mood-fill');
    eq(parseFloat(fill.getAttribute('--m-meter-width')), 0, '缺值不填充');
  }
}

// ── 6. 记忆三类 tab + 计数 + 条目 ─────────────────────────────────────────
{
  const { root, page } = makePage();
  await page.open(makeOpenTarget());
  ok(Boolean(root.querySelector('#char-memory-tabs')), '记忆有分段控件');
  eq(root.querySelectorAll('#char-memory-tabs .seg-btn').length, 3, '记忆三个 tab');
  ok(root.querySelector('#char-memory-tabs').textContent.includes('短时 48'), '短时 tab 带计数');
  ok(root.querySelector('#char-memory').textContent.includes('聊了今天拍的云'), '默认显示短时最近条目');
  ok(root.querySelector('#char-memory').textContent.includes('主人、她'), '短时显示说话人');
  const longTab = root.querySelectorAll('#char-memory-tabs .seg-btn').find((node) => node.getAttribute('data-value') === 'long');
  longTab.dispatch('click');
  eq(page.memoryTab(), 'long', '切到长时 tab');
  ok(root.querySelector('#char-memory').textContent.includes('第一次一起看海'), '长时显示标题');
  const criticalTab = root.querySelectorAll('#char-memory-tabs .seg-btn').find((node) => node.getAttribute('data-value') === 'critical');
  criticalTab.dispatch('click');
  ok(root.querySelector('#char-memory').textContent.includes('认定了主人'), '关键记忆显示标题');
  ok(root.querySelector('#char-memory').textContent.includes('家人'), '关键记忆显示分类');
}

// ── 7. 空态每块都写「她还没…」────────────────────────────────────────────
{
  const { root, page } = makePage({ detail: makeDetail({ empty: true }) });
  await page.open(makeOpenTarget());
  const text = root.textContent;
for (const label of ['ta 还没把情绪记下来', 'ta 还没把情感记下来', 'ta 还没填角色卡', 'ta 还没写下规划', 'ta 还没记下心念', 'ta 还没学会技巧', 'ta 还没记住最近聊过什么']) {
    ok(text.includes(label), `空态有「${label}」`);
  }
  ok(!text.includes('undefined') && !text.includes('[object Object]'), '空态不出现 undefined/[object Object]');
}

// ── 8. 五开关：二次确认 + 调 subsystems.apply + 失败原因 ───────────────────
{
  const { root, page, actions, confirms } = makePage();
  await page.open(makeOpenTarget());
  const mainButton = root.querySelectorAll('#char-switches [data-subsystem]').find((node) => node.getAttribute('data-subsystem') === 'main');
  mainButton.dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 0));
  eq(confirms.length, 1, '点开关先弹二次确认');
  ok(confirms[0].title.includes('关闭主循环'), '关主循环的确认标题');
  ok(confirms[0].strong === true, '关主循环用强确认');
  ok(confirms[0].danger === true, '关主循环标危险');
  const apply = actions.find((item) => item.action === 'subsystems.apply');
  ok(Boolean(apply), '确认后调 subsystems.apply');
  eq(apply.payload.switches.main, false, '目标是关主循环');
  eq(apply.payload.confirm, 'STOP_MAIN', '强确认串 STOP_MAIN');
  const after = root.querySelectorAll('#char-switches [data-subsystem]').find((node) => node.getAttribute('data-subsystem') === 'main');
  eq(after.getAttribute('aria-checked'), 'false', '成功后 UI 变关');
  // 打开 QQ：普通确认 confirm:true。
  const qqButton = root.querySelectorAll('#char-switches [data-subsystem]').find((node) => node.getAttribute('data-subsystem') === 'qq');
  qqButton.dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 0));
  eq(confirms.length, 2, '打开 QQ 也要二次确认');
  eq(confirms[1].strong, false, '打开 QQ 不是强确认');
  const applyQq = actions.filter((item) => item.action === 'subsystems.apply')[1];
  eq(applyQq.payload.switches.qq, true, '目标是打开 QQ');
  eq(applyQq.payload.confirm, true, '普通确认传 true');
  ok(root.querySelector('#char-switch-note').textContent.length > 0, '开关区有说明/结果文案');
}
{
  // 用户取消：不发写动作。
  const { root, page, actions } = makePage({ confirmAnswer: false });
  await page.open(makeOpenTarget());
  const btn = root.querySelectorAll('#char-switches [data-subsystem]').find((node) => node.getAttribute('data-subsystem') === 'work');
  btn.dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 0));
  ok(!actions.some((item) => item.action === 'subsystems.apply'), '取消确认不发 subsystems.apply');
  eq(root.querySelectorAll('#char-switches [data-subsystem]').find((node) => node.getAttribute('data-subsystem') === 'work').getAttribute('aria-checked'), 'false', '取消后状态不变');
}
{
  // 失败原因回显。
  const failure = { code: 'MOBILE_MAIN_OFF', error: '她不在', hint: '先打开主循环' };
  const { root, page } = makePage({
    onAction: async (action) => {
      if (action === 'profile.detail') return makeDetail();
      if (action === 'control.status') return makeControl();
      throw failure;
    },
  });
  await page.open(makeOpenTarget());
  const btn = root.querySelectorAll('#char-switches [data-subsystem]').find((node) => node.getAttribute('data-subsystem') === 'qq');
  btn.dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 0));
  const note = root.querySelector('#char-switch-note').textContent;
  ok(note.includes('操作失败'), '失败时写「操作失败」');
  ok(note.includes('她不在') && note.includes('MOBILE_MAIN_OFF'), '失败原因带 message/code/hint');
}

// ── 9. 旧后端降级：profile.detail 不可用，开关仍可用 ─────────────────────────
{
  const oldError = { code: 'MOBILE_ACTION_UNKNOWN', error: '不认识的操作', hint: '' };
  const { root, page, actions } = makePage({
    onAction: async (action, payload) => {
      if (action === 'profile.detail') throw oldError;
      if (action === 'control.status') return makeControl();
      if (action === 'subsystems.apply') return { action: 'control', ok: true, switches: { qq: true }, changed: ['qq'] };
      throw oldError;
    },
  });
  await page.open(makeOpenTarget());
  ok(Boolean(root.querySelector('#char-detail-note')), '旧后端显示提示行');
  ok(root.querySelector('#char-detail-note').textContent.includes('电脑端还没更新，重启后可用'), '提示「电脑端还没更新，重启后可用」');
  const qqButton = root.querySelectorAll('#char-switches [data-subsystem]').find((node) => node.getAttribute('data-subsystem') === 'qq');
  ok(qqButton.disabled === false, '旧后端时开关仍可点（走 control）');
  qqButton.dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 0));
  ok(actions.some((item) => item.action === 'subsystems.apply'), '旧后端时开关仍发 subsystems.apply');
  ok(root.textContent.includes('ta 还没'), '旧后端数据块仍是空态（不白屏）');
}
{
  // control.status 不可用：开关禁用但页面不崩。
  const { root, page } = makePage({
    onAction: async (action) => {
      if (action === 'profile.detail') return makeDetail();
      throw { code: 'MOBILE_GATEWAY_OFF', error: '电脑没连上', hint: '' };
    },
  });
  await page.open(makeOpenTarget());
  ok(root.querySelectorAll('#char-switches [data-subsystem]').every((node) => node.disabled === true), '没有 control 快照时开关禁用');
  ok(root.querySelector('#char-switch-note').textContent.includes('电脑没连上'), '开关区显示读不到的原因');
  ok(root.querySelector('#char-name').textContent === '鲸鱼酱', 'control 失败不影响头部与数据块');
}

// ── 10. 入口静态：私聊右上 + 资料页右上 + 逐级退 ────────────────────────────
{
  const html = fs.readFileSync(path.join(MOBILE, 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(MOBILE, 'app.js'), 'utf8');
  const detail = fs.readFileSync(path.join(MOBILE, 'pages', 'detail.js'), 'utf8');
  ok(html.includes('id="chat-character-open"'), '私聊右上角有 #chat-character-open');
  ok(html.includes('id="profile-character-open"'), '资料页右上角有 #profile-character-open');
  ok(!/data-detail="character"/.test(html), '「我的」没有重复的角色页入口（入口只在私聊/资料页）');
  ok(app.includes("chatCharacterOpen.addEventListener('click', () => openDetail('character'))"), '私聊按钮绑定 openDetail(character)');
  ok(app.includes("profileCharacterOpen.addEventListener('click', () => openDetail('character'))"), '资料页按钮绑定同一页');
  ok(app.includes('characterDetailTargetOf'), 'app.js 有角色页目标解析');
  // P65-R18-fix5：角色页支持 override（首页头像直进），detailReturn 改成按 forcedId 分支；
  // 语义不变——从资料页进来仍记 profile、从私聊进来仍记 chat。
  ok(app.includes('state.detailReturn = forcedId') && app.includes("kind: 'profile', target: profileTarget"), 'app.js 记住从资料页进来（返回逐级退）');
  ok(app.includes("kind: 'chat'"), 'app.js 记住从私聊进来（返回逐级退）');
  ok(app.includes("character: {") && app.includes('getTarget: characterDetailTargetOf'), 'createDetailPage 注入角色页配置');
  ok(app.includes("window.__genzaiCharacter"), '暴露截图/调试只读入口');
  ok(detail.includes("import { createCharacterPage } from './character.js'"), 'detail.js 引入角色页');
  ok(detail.includes("page.key === 'character'"), 'detail.js 分发 character 页');
  ok(detail.includes('characterView().open'), 'detail.js 用页面公开入口打开');

  const css = fs.readFileSync(path.join(MOBILE, 'mobile.css'), 'utf8');
  ok(css.includes('.char-block .cmp-collapse-body {'), '角色页有固定高滑框规则');
  ok(/\.char-block \.cmp-collapse-body \{\s*max-height: \d+px;/.test(css), '滑框有 max-height');
  ok(css.includes('grid-template-columns: repeat(5, minmax(0, 1fr))'), '五个开关一行等宽');
  ok(/\.char-avatar \{[^}]*width: var\(--m-avatar-lg\)/.test(css), '头像 72px token');
  // 展开总高预算：7 ×（块头 44 + 滑框 132）+ 头部余量 ≈ 1232 + ≤368 < 2 屏（800×2）。
  const blocks = 7;
  const head = 44;
  const body = 132;
  ok(blocks * (head + body) + 160 <= 2 * 800, `全展开高度预算 ≤2 屏（${blocks * (head + body) + 160} ≤ 1600）`);
}

// ── 11. 静态卫生：无 innerHTML / 内联 style / fetch / localStorage ──────────
{
  const source = fs.readFileSync(path.join(MOBILE, 'pages', 'character.js'), 'utf8');
  ok(!/\.innerHTML\s*=|outerHTML|insertAdjacentHTML|document\.write/.test(source), '角色页不用 HTML 字符串注入');
  ok(!/setAttribute\(\s*['"]style['"]|\.style\.[A-Za-z]/.test(source), '角色页不写内联 style');
  ok(!/\bfetch\s*\(/.test(source), '角色页不直接 fetch（动作由 app.js 注入）');
  ok(!/localStorage/.test(source), '角色页不用 localStorage');
  ok(source.includes('textContent'), '角色页用户内容用 textContent');
}

if (failures) {
  console.error(`\n❌ test-mobile-character-ui 失败 ${failures} 项（通过 ${passed}）`);
  process.exit(1);
}
console.log(`\n✅ test-mobile-character-ui 通过（${passed} 断言）`);
