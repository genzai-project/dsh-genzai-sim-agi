#!/usr/bin/env node
// @domain voice-pet
// @fast
/**
 * P67-S2 R6/R7 · 手势状态机纯逻辑回归（不启动 Electron、不读真实鼠标）。
 *
 * 钉住：
 *   · 50 次左键单击 0 菜单；10 次右键双击 10 次开菜单；左双击=反应（默认 right-double）；
 *   · 右键单击 400ms 延迟：始终=普通反应（R-FLASHALIVE：授权期间也不自动撤销电脑权限）；右键双击始终=菜单/旧激活方式；hotkey 方式右键双=反应；
 *   · 部位 head/face/body/tail/feet → pat/pat/poke/tail/tickle；
 *   · 长按 500ms（尾巴=持续拽）、连点 ≥3/1s=头晕、滚轮（尾巴/身体）、拖拽不误触；
 *   · 冷却（startle/wheel）与连摸 5 次害羞、连戳 5 次生气；
 *   · partAt：manifest.hit.parts 的 rect/ellipse/未知 id 兜底。
 *
 * 运行：node scripts/test-pet-gesture.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import {
  DEFAULT_PET_LINES, REACTION_LINE_KEYS, LINE_KEYS, LINE_LIMITS,
  normalizeLinesDoc, linesFor, createLinePicker,
} from '../plugins/dsh-genzai-sim-agi/lib/pet-lines.js';

const require = createRequire(import.meta.url);
const g = require('../plugins/dsh-genzai-sim-agi/pet-app/src/renderer/gesture.js');
const core = require('../plugins/dsh-genzai-sim-agi/pet-app/src/renderer/menu-core.js');

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
};

function makeMachine(options = {}) {
  const activation = options.activation || 'right-double';
  return g.createGestureMachine({ ...options, gate: core.createActivationGate({ activation }) });
}

/** 单击一下（down+up），返回 up 的事件。 */
function click(m, { at, region = 'body', button = 0, movePx = 0, leaseActive = false, ctrl = false }) {
  m.down({ button, at, region });
  return m.up({ button, at: at + 40, region, movePx, leaseActive, ctrl });
}

/** 双击（两次 down+up，间隔 gapMs）。 */
function doubleClick(m, { at, region = 'body', button = 0, gapMs = 180 }) {
  click(m, { at, region, button });
  return click(m, { at: at + gapMs, region, button });
}

console.log('## 1. 部位 → 单击反应');
{
  const m = makeMachine();
  const expect = { head: 'pat', face: 'pat', body: 'poke', tail: 'tail', feet: 'tickle' };
  let t = 1000;
  for (const [region, reaction] of Object.entries(expect)) {
    t += 600;
    const event = click(m, { at: t, region });
    ok(event.action === 'reaction' && event.reaction === reaction, `${region} → ${reaction}（${event.reaction}）`);
  }
  const unknown = click(m, { at: t + 600, region: 'wat' });
  ok(unknown.action === 'reaction' && unknown.reaction === 'poke', '未知部位按身体 poke');
  const right = click(m, { at: t + 1200, region: 'body', button: 2 });
  ok(right.reason === 'right-pending', '右键按下先挂起（400ms 判定）');
}

console.log('## 2. 50 单击 0 菜单 / 10 右键双击 10 开 / 左双击=反应');
{
  const m = makeMachine();
  let menus = 0;
  let reactions = 0;
  let t = 1000;
  for (let index = 0; index < 50; index += 1) {
    t += 600;
    const event = click(m, { at: t, region: index % 2 ? 'head' : 'body' });
    if (event.action === 'menu' || event.action === 'wrench') menus += 1;
    if (event.action === 'reaction') reactions += 1;
  }
  ok(menus === 0, `50 次左键单击 0 次弹菜单（${menus}）`);
  ok(reactions === 50, `50 次左键单击 50 次反应（${reactions}）`);

  const rights = makeMachine();
  let opens = 0;
  t = 10000;
  for (let index = 0; index < 10; index += 1) {
    t += 1200;
    const first = click(rights, { at: t, button: 2 });
    const second = click(rights, { at: t + 180, button: 2 });
    if (first.action === 'none' && second.action === 'menu') opens += 1;
  }
  ok(opens === 10, `10 次右键双击 10 次开菜单（${opens}）`);
  ok(rights.state().total.menus === 10, `状态机记录 10 次菜单（${rights.state().total.menus}）`);

  const leftDouble = makeMachine();
  const startle = doubleClick(leftDouble, { at: 20000, region: 'head' });
  ok(startle.action === 'reaction' && startle.reaction === 'startle' && startle.source === 'double',
    '左键双击 → startle 反应（不再开菜单）');
  const legacy = makeMachine({ activation: 'double' });
  const wrench = doubleClick(legacy, { at: 21000, region: 'head' });
  ok(wrench.action === 'wrench', '旧 double 激活方式：左双击仍出扳手');
}

console.log('## 3. 右键单击 400ms 判定 / 授权期间不自动收回 / hotkey 方式');
{
  const m = makeMachine();
  click(m, { at: 30000, button: 2, region: 'head' });
  const early = m.tick({ at: 30180, leaseActive: false });
  const late = m.tick({ at: 30450, leaseActive: false });
  ok(early.action === 'none' && early.reason === 'right-pending', '400ms 内不判定');
  ok(late.action === 'reaction' && late.reaction === 'right', '右键单击无授权 → 问号/哼反应');

  const lease = makeMachine();
  click(lease, { at: 31000, button: 2 });
  const leasedRight = lease.tick({ at: 31450, leaseActive: true });
  ok(leasedRight.action === 'reaction' && leasedRight.reaction === 'right', '授权中右键单击 → 仍按普通右键反应（问号/哼），不再撤销电脑权限');
  ok(lease.state().total.revokes === 0, '授权中右键单击不再记录 revoke（revokes=0）');

  const leaseDouble = makeMachine();
  const leaseFirst = click(leaseDouble, { at: 31500, button: 2, leaseActive: true });
  const leaseSecond = click(leaseDouble, { at: 31680, button: 2, leaseActive: true });
  ok(leaseFirst.action === 'none' && leaseFirst.reason === 'right-pending' && leaseSecond.action === 'menu' && leaseSecond.source === 'right-double', '授权中右键双击 → 照常开菜单（不 revoke、不中止电脑任务）');
  ok(leaseDouble.state().total.revokes === 0, '授权中右键双击不产生 revoke');

  const hotkey = makeMachine({ activation: 'hotkey' });
  const hk = doubleClick(hotkey, { at: 32000, button: 2 });
  ok(hk.action === 'reaction' && hk.reaction === 'right', 'hotkey 方式：右键双击 → 反应（不弹菜单）');

  const rightMove = makeMachine();
  rightMove.down({ at: 33000, button: 2, region: 'body' });
  rightMove.move({ dx: 8, dy: 0, at: 33080 });
  const rightDrag = rightMove.up({ button: 2, at: 33120, movePx: 8, region: 'body' });
  ok(rightDrag.action === 'none' && rightDrag.reason === 'drag', '右键位移 ≥6px 不误判单击');
}

console.log('## 4. 长按 / 连点 / 滚轮');
{
  const m = makeMachine();
  m.down({ at: 40000, region: 'body' });
  const before = m.tick({ at: 40300, leaseActive: false });
  const hold = m.tick({ at: 40560, leaseActive: false });
  const release = m.up({ button: 0, at: 40700, movePx: 0, region: 'body' });
  ok(before.action === 'none', '按 300ms 还没长按');
  ok(hold.action === 'reaction' && hold.reaction === 'hold' && hold.source === 'long', '按满 500ms → 抱起来/捏脸（hold）');
  ok(release.action === 'none' && release.reason === 'long-fired', '长按松手不重复算单击');

  const tailLong = makeMachine();
  tailLong.down({ at: 41000, region: 'tail' });
  const tailHold = tailLong.tick({ at: 41560, leaseActive: false });
  tailLong.up({ button: 0, at: 41700, movePx: 0, region: 'tail' });
  ok(tailHold.reaction === 'tail', '长按尾巴 → 持续拽（tail）');

  const multi = makeMachine();
  let t = 42000;
  const events = [];
  for (let index = 0; index < 3; index += 1) {
    events.push(click(multi, { at: t, region: 'body' }));
    t += 300;
  }
  ok(events[2].reaction === 'dizzy' && events[2].source === 'multi', '1 秒内连点 3 次 → 头晕（dizzy）');
  ok(events.filter((item) => item.action === 'menu' || item.action === 'wrench').length === 0, '连点不弹菜单');

  const wheel = makeMachine();
  const wheelTail = wheel.wheel({ at: 43000, deltaY: 120, region: 'tail' });
  const wheelCool = wheel.wheel({ at: 43100, deltaY: 120, region: 'tail' });
  const wheelBody = wheel.wheel({ at: 43420, deltaY: -120, region: 'body' });
  ok(wheelTail.reaction === 'tail', '滚轮在尾巴 → 摸尾巴');
  ok(wheelCool.action === 'none' && wheelCool.reason === 'cooldown', '滚轮 350ms 冷却');
  ok(wheelBody.reaction === 'happy', '滚轮在身体 → 换表情（happy）');
  const wheelZero = wheel.wheel({ at: 44000, deltaY: 0, region: 'body' });
  ok(wheelZero.action === 'none', 'deltaY=0 不触发');
}

console.log('## 5. 拖拽 / 冷却 / 连摸连戳');
{
  const m = makeMachine();
  m.down({ at: 50000, region: 'head' });
  m.move({ dx: 3, dy: 3, at: 50020 });
  const shortMove = m.up({ button: 0, at: 50050, movePx: 4.2, region: 'head' });
  ok(shortMove.action === 'reaction' && shortMove.reaction === 'pat', '位移 <6px 仍算单击');

  m.down({ at: 51000, region: 'head' });
  m.move({ dx: 4, dy: 4, at: 51020 });
  m.move({ dx: 4, dy: 0, at: 51040 });
  const dragged = m.up({ button: 0, at: 51080, movePx: 8.9, region: 'head' });
  ok(dragged.action === 'drag' && dragged.reason === 'left-move', '位移 ≥6px → 拖拽不触发反应');

  const startleCd = makeMachine({ multiCount: 99 });
  const firstStartle = doubleClick(startleCd, { at: 52000, region: 'head' });
  const secondStartle = doubleClick(startleCd, { at: 52400, region: 'head' });
  ok(firstStartle.reaction === 'startle', '第一次双击 → startle');
  ok(secondStartle.action === 'none' && secondStartle.reason === 'cooldown', 'startle 1.2s 冷却内不重复');

  const pats = makeMachine();
  let t = 53000;
  let last = null;
  for (let index = 0; index < 5; index += 1) {
    last = click(pats, { at: t, region: 'head' });
    t += 600;
  }
  ok(last.reaction === 'shy' && last.source === 'streak', '连摸 5 次 → 害羞（shy）');

  const pokes = makeMachine();
  t = 56000;
  last = null;
  for (let index = 0; index < 5; index += 1) {
    last = click(pokes, { at: t, region: 'body' });
    t += 600;
  }
  ok(last.reaction === 'angry' && last.source === 'streak', '连戳 5 次 → 生气（angry）');
}

console.log('## 6. partAt（manifest.hit.parts）');
{
  const parts = [
    { id: 'face', shape: 'rect', x: 0.36, y: 0.44, w: 0.30, h: 0.18 },
    { id: 'feet', shape: 'rect', x: 0.38, y: 0.86, w: 0.30, h: 0.10 },
    { id: 'tail', shape: 'ellipse', cx: 0.80, cy: 0.70, rx: 0.15, ry: 0.18 },
    { id: 'head', shape: 'rect', x: 0.20, y: 0.22, w: 0.62, h: 0.42 },
    { id: 'body', shape: 'rect', x: 0.24, y: 0.60, w: 0.54, h: 0.30 },
  ];
  ok(g.partAt(0.5, 0.5, parts) === 'face', '脸中心 → face（先于 head）');
  ok(g.partAt(0.5, 0.92, parts) === 'feet', '脚 → feet');
  ok(g.partAt(0.82, 0.70, parts) === 'tail', '椭圆尾巴 → tail');
  ok(g.partAt(0.30, 0.30, parts) === 'head', '头部边缘 → head');
  ok(g.partAt(0.50, 0.75, parts) === 'body', '身体 → body');
  ok(g.partAt(0.01, 0.01, parts) === '', '空白 → 不命中（调用方走旧 fallback）');
  ok(g.partAt(NaN, 0.5, parts) === '' && g.partAt(0.5, 0.5, null) === '', '非法输入安全返回空');
  const unknown = [{ id: 'evil', shape: 'rect', x: 0, y: 0, w: 1, h: 1 }];
  ok(g.partAt(0.5, 0.5, unknown) === '', '未知 part id 忽略');
  ok(g.reactionForRegion('face') === 'pat' && g.reactionForRegion('feet') === 'tickle' && g.reactionForRegion('wat') === 'poke',
    '部位 → 反应映射');
}

console.log('## 7. 运行期 manifest（data/pet，测试机上有才断言）');
{
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const file = path.join(root, 'data', 'pet', 'packs', 'aboutme', 'manifest.json');
  if (fs.existsSync(file)) {
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    const parts = manifest?.hit?.parts;
    if (Array.isArray(parts)) {
      ok(parts.length >= 5, '运行期 manifest 有 hit.parts（head/face/body/tail/feet）');
      const ids = new Set(parts.map((item) => item.id));
      ok(['head', 'face', 'body', 'tail', 'feet'].every((id) => ids.has(id)), `hit.parts 覆盖五个部位（${[...ids].join(',')}）`);
      const head = parts.find((item) => item.id === 'head');
      ok(Boolean(head) && g.partAt(0.5, Number(head.y) + Number(head.h) / 2, parts) !== '', 'head 区域能命中');
    } else {
      ok(true, '运行期 manifest 还没有 hit.parts（R7 补）；纯逻辑 §6 已覆盖');
    }
  } else {
    ok(true, '本机未导入运行期帧包，跳过 manifest.parts 断言（纯逻辑已在 §6 覆盖）');
  }
}

console.log('## 7.5 P70-S7：genzai-v4 运行期 hit.parts 重标（有素材才断言）');
{
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const v4SkinFile = path.join(root, 'data', 'pet', 'skins', 'genzai-v4', 'skin.json');
  const v4PackFile = path.join(root, 'data', 'pet', 'packs', 'genzai-v4', 'manifest.json');
  if (fs.existsSync(v4SkinFile) && fs.existsSync(v4PackFile)) {
    const v4Skin = JSON.parse(fs.readFileSync(v4SkinFile, 'utf8'));
    const v4Manifest = JSON.parse(fs.readFileSync(v4PackFile, 'utf8'));
    const v4Parts = Array.isArray(v4Manifest?.hit?.parts) ? v4Manifest.hit.parts : [];
    const ids = v4Parts.map((item) => item.id);
    ok(ids.join(',') === 'tail,head,feet,body', `v4 hit.parts 顺序 tail→head→feet→body（实际 ${ids.join(',')}；body 兜底）`);
    ok(ids.every((id) => g.PART_IDS.includes(id)), `v4 hit.parts 只用允许的部位名（${ids.join(',')}）`);
    ok(v4Parts.every((p) => p.x >= 0 && p.y >= 0 && p.w > 0 && p.h > 0 && p.x + p.w <= 1.0001 && p.y + p.h <= 1.0001),
      'v4 hit.parts 归一化都在 0..1 内');
    const skinParts = Array.isArray(v4Skin?.hit?.parts) ? v4Skin.hit.parts : [];
    ok(['head', 'body', 'tail', 'feet'].every((id) => skinParts.includes(id) && ids.includes(id)),
      `v4 皮肤白名单与帧包 hit.parts 都有 head/body/tail/feet（皮肤：${skinParts.join(',')}）`);
    const samples = [['head', 0.375, 0.21], ['body', 0.495, 0.55], ['tail', 0.725, 0.55], ['feet', 0.6, 0.905]];
    ok(samples.every(([id, x, y]) => g.partAt(x, y, v4Parts) === id),
      'v4 头部/身体/尾巴/脚取样点都判到对应部位（alpha 实测 ≥200，见 hit-verify.json）');
    ok(g.partAt(0.02, 0.02, v4Parts) === '' && g.partAt(0.95, 0.1, v4Parts) === '',
      'v4 透明角落不在任何部位矩形（渲染层 alpha 掩膜先拒）');
    ok(g.partAt(0.72, 0.52, v4Parts) === 'tail', 'v4 尾框内空洞仍归 tail，但 alpha=0 由掩膜拒绝（透明不命中）');
    ok(v4Manifest?.hit?.partsSource && /P70-S7/.test(String(v4Manifest.hit.partsSource)),
      'v4 manifest.hit.partsSource 记录 S7 重标口径');
  } else {
    ok(true, '未装 genzai-v4 运行期素材 → 跳过 v4 hit.parts 断言');
  }
}

console.log('## 8. 反应用语组（pet-lines）');
{
  const expected = ['pat', 'poke', 'tickle', 'tail', 'hold', 'dizzy', 'startle', 'happy', 'angry', 'shy', 'right', 'revoke'];
  ok(REACTION_LINE_KEYS.join(',') === expected.join(','), `12 组反应台词（${REACTION_LINE_KEYS.join(',')}；revoke 台词仅保留数据兼容，右键不再触发自动收回）`);
  ok(expected.every((key) => LINE_KEYS.includes(key)), '反应组都进 LINE_KEYS（页面可编辑）');
  for (const key of expected) {
    const list = (DEFAULT_PET_LINES.reactions || {})[key] || [];
    ok(list.length >= 2 && list.length <= LINE_LIMITS.maxLinesPerKey, `${key} 有 2–5 句（${list.length}）`);
    ok(list.every((line) => Array.from(line).length <= LINE_LIMITS.maxLineChars), `${key} 每句 ≤60 字`);
    ok(linesFor(DEFAULT_PET_LINES, key).length >= 2, `${key} 可被 linesFor 取到`);
  }
  const doc = normalizeLinesDoc({ reactions: { pat: ['鱼'.repeat(80)] } });
  ok(doc.reactions.pat.length === 1 && Array.from(doc.reactions.pat[0]).length === LINE_LIMITS.maxLineChars,
    '超长反应台词截到 60 字');
  ok(normalizeLinesDoc({ reactions: { evil: ['x'] } }).reactions.evil === undefined, '未知反应组丢弃');

  const picker = createLinePicker({ doc: DEFAULT_PET_LINES, seed: 7, now: () => 0 });
  const first = picker.pick('pat', { at: 1000 });
  const second = picker.pick('pat', { at: 2000 });
  const third = picker.pick('pat', { at: 35000 });
  ok(Boolean(first) && Boolean(second) && first !== second, '30 秒内换一句，不重复');
  ok(Boolean(third), '30 秒后可再选');
  ok(picker.pick('no-such-reaction', { at: 40000 }) === '', '未知反应 key 返回空');
}

console.log('## 8b. 鲸鱼形态手势映射（P68-S2 R4）');
{
  const plan = (event, menuOpen = false) => g.whaleGesturePlan({ event, menuOpen });
  ok(plan({ action: 'menu', source: 'right-double' }).action === 'menu', '右键双击 → 菜单 toggle（与人形同一套）');
  ok(plan({ action: 'wrench' }).action === 'menu', '旧 double 的扳手在鲸鱼形态也当菜单入口');
  const human = plan({ action: 'reaction', reaction: 'startle', source: 'double' });
  ok(human.action === 'human' && human.reason === 'left-double', '左键双击 → 变回人形');
  const single = plan({ action: 'reaction', reaction: 'poke', source: 'left' });
  ok(single.action === 'say' && single.reaction === 'poke', '左键单击 → 冒一句（poke 台词组）');
  ok(plan({ action: 'reaction', reaction: 'hold', source: 'long' }).reaction === 'hold', '长按 → 仍是反应（hold 台词）');
  ok(plan({ action: 'reaction', reaction: 'dizzy', source: 'multi' }).reaction === 'dizzy', '连点 → 仍是反应（dizzy）');
  ok(plan({ action: 'reaction', reaction: 'happy', source: 'wheel' }).reaction === 'happy', '滚轮 → 仍是反应（happy）');
  ok(plan({ action: 'reaction', reaction: 'right', source: 'right' }).reaction === 'right', '右键单击 → 仍是反应（right）');
  ok(plan({ action: 'reaction', reaction: 'poke', source: 'left' }, true).action === 'ignore', '菜单开着时不冒台词');
  ok(plan({ action: 'reaction', reaction: 'startle', source: 'double' }, true).action === 'ignore', '菜单开着时双击不变身（先关菜单）');
  ok(plan({ action: 'menu', source: 'right-double' }, true).action === 'menu', '菜单开着时右键双击仍能关');
  ok(plan({ action: 'reaction', reaction: 'startle', source: 'cursor' }).action === 'say', '其它 startle 来源按反应处理');
  ok(plan(null).action === 'ignore' && plan(undefined).reason === 'no-event', '空事件安全');
  ok(plan({ action: 'revoke' }).action === 'ignore', '旧 revoke 事件在鲸鱼形态不做事（R-FLASHALIVE 后右键不再产生 revoke）');
  // 人形手势映射没变：同一份状态机 + gate 仍出 pat/poke/startle。
  const m = makeMachine();
  const pat = click(m, { at: 60000, region: 'head' });
  ok(pat.action === 'reaction' && pat.reaction === 'pat', '人形单击地图不变（head → pat）');
}

console.log('## 9. 常量');
{
  ok(g.GESTURE.doubleMs === 400 && g.GESTURE.maxMovePx === 6, '双击 400ms/6px');
  ok(g.GESTURE.longPressMs === 500 && g.GESTURE.multiCount === 3 && g.GESTURE.multiWindowMs === 1000,
    '长按 500ms / 连点 3 次 1s');
  ok(g.GESTURE.wheelCooldownMs === 350 && g.GESTURE.streakCount === 5, '滚轮 350ms / 连击 5 次');
  assert.equal(typeof g.createGestureMachine, 'function');
}

console.log(failures === 0 ? '\n✅ test-pet-gesture 通过' : `\n❌ ${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
