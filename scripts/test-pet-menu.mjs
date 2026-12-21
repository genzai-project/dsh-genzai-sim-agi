#!/usr/bin/env node
// @domain voice-pet
/**
 * P66-S5 功能键/说话 · 纯逻辑回归（不发网络、不碰真实用户数据）。
 *
 * 钉住：
 *   · 50 次普通单击 0 弹；10 次双击 10 开；拖拽/冷却不误触；Ctrl+单击直接开；
 *   · 8 个图标顺序、200° 弧位、1440/1100/窄屏/顶部翻转；
 *   · Esc/5s 收起判定；菜单窗不自动聚焦（focusable:false 在主进程，这里验收起逻辑）；
 *   · 输入 1200 字/emoji/空白；聊天错误码；历史 20 条；
 *   · 设置归一/原子写；桌宠包 manifest 校验/导入导出；工作台 motions/lines 保存。
 *
 * 运行：node scripts/test-pet-menu.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import {
  ICONS, MOUSE_PERMISSION, ARC, HOTKEY, DOUBLE_MS, MAX_MOVE_PX, MENU_AUTO_CLOSE_MS,
  arcLayout, wrenchPlacement, menuPlacement, createActivationGate, menuShouldAutoClose,
  wrenchShouldAutoClose, iconAction, validateChatInput, chatErrorCode, cleanBubbleText,
  trimChatHistory, publicChatResult, validatePackManifest, validateWorkbenchDoc,
  workbenchSnapshot, saveWorkbenchDoc, importPackManifest, exportPackManifest,
} from '../plugins/dsh-genzai-sim-agi/lib/pet-menu.js';
import {
  readPetSettings, writePetSettings, normalizePetSettings, DEFAULT_PET_SETTINGS,
  PET_SETTINGS_VERSION, migratePetSettings,
} from '../plugins/dsh-genzai-sim-agi/lib/pet-config.js';

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
};

const require = createRequire(import.meta.url);
const core = require('../plugins/dsh-genzai-sim-agi/pet-app/src/renderer/menu-core.js');

console.log('## 1. 手势：激活方式 / 50 单击 / 10 右双 / 左双反应 / 右键撤销 / 冷却');
{
  // 默认 right-double：左键单击/双击都不开菜单，右键双击开菜单。
  const gate = createActivationGate();
  let fired = 0;
  let t = 1000;
  for (let index = 0; index < 50; index += 1) {
    t += 700; // 间隔 >400ms，算两次独立的单击
    const result = gate.click({ at: t, movePx: index % 5, button: 0 });
    if (result.action !== 'none') fired += 1;
  }
  ok(gate.activation === 'right-double', '默认激活方式 right-double');
  ok(fired === 0, `50 次左键单击 0 次弹出（实际 ${fired}）`);

  const rights = createActivationGate();
  let opens = 0;
  t = 10000;
  for (let index = 0; index < 10; index += 1) {
    t += 1200;
    const first = rights.click({ at: t, movePx: 0, button: 2 });
    const second = rights.click({ at: t + 180, movePx: 2, button: 2 });
    if (first.reason === 'right-pending' && second.action === 'menu') opens += 1;
  }
  ok(opens === 10, `10 次右键双击 10 次开菜单（实际 ${opens}）`);

  const leftDouble = createActivationGate();
  const l1 = leftDouble.click({ at: 5000, movePx: 0, button: 0 });
  const l2 = leftDouble.click({ at: 5180, movePx: 2, button: 0 });
  ok(l1.action === 'none' && l2.action === 'none' && l2.reason === 'double', '左键双击=反应（默认 right-double 不再出扳手）');

  const legacy = createActivationGate({ activation: 'double' });
  const legacyFirst = legacy.click({ at: 6000, movePx: 0, button: 0 });
  const legacySecond = legacy.click({ at: 6180, movePx: 1, button: 0 });
  ok(legacyFirst.action === 'none' && legacySecond.action === 'wrench', '旧 double 兼容：左双击=扳手');

  const hotkey = createActivationGate({ activation: 'hotkey' });
  hotkey.click({ at: 7000, movePx: 0, button: 2 });
  const hotkeySecond = hotkey.click({ at: 7180, movePx: 0, button: 2 });
  ok(hotkeySecond.action === 'none' && hotkeySecond.reason === 'activation-off', 'hotkey 方式：右键双击不弹菜单');

  const both = createActivationGate({ activation: 'both' });
  both.click({ at: 8000, movePx: 0, button: 2 });
  const bothRight = both.click({ at: 8180, movePx: 0, button: 2 });
  const bothLeft = both.click({ at: 9000, movePx: 0, button: 0 });
  const bothLeftDouble = both.click({ at: 9180, movePx: 0, button: 0 });
  ok(bothRight.action === 'menu', 'both：右键双击开菜单');
  ok(bothLeftDouble.action === 'wrench', 'both：左双击仍出扳手（旧习惯）');

  const pending = createActivationGate();
  pending.click({ at: 11000, movePx: 0, button: 2 });
  const early = pending.tick({ at: 11200, leaseActive: false });
  const late = pending.tick({ at: 11420, leaseActive: false });
  ok(early.action === 'none' && early.reason === 'right-pending', '右键单击 400ms 内不判定');
  ok(late.action === 'right-reaction', '右键单击无授权 → 反应（问号/哼）');

  const lease = createActivationGate();
  lease.click({ at: 12000, movePx: 0, button: 2 });
  const leasedRight = lease.tick({ at: 12420, leaseActive: true });
  ok(leasedRight.action === 'right-reaction', '右键单击在授权中 → 仍普通右键反应，不自动收回电脑权限');
  const lease2 = createActivationGate();
  lease2.click({ at: 12500, movePx: 0, button: 2 });
  const leasedDouble = lease2.click({ at: 12680, movePx: 0, button: 2, leaseActive: true });
  ok(leasedDouble.action === 'menu', '右键双击在授权中 → 照常开菜单（不 revoke）');

  const dragGate = createActivationGate();
  const dragFirst = dragGate.click({ at: 13000, movePx: 0, button: 2 });
  const dragSecond = dragGate.click({ at: 13100, movePx: MAX_MOVE_PX, button: 2 });
  ok(dragFirst.action === 'none' && dragSecond.action === 'none' && dragSecond.reason === 'drag', '位移 ≥6px 不弹（拖拽/右键划过）');

  const coolGate = createActivationGate();
  coolGate.click({ at: 14000, movePx: 0, button: 2 });
  const firstOpen = coolGate.click({ at: 14180, movePx: 0, button: 2 });
  coolGate.click({ at: 14300, movePx: 0, button: 2 });
  const cooled = coolGate.click({ at: 14480, movePx: 0, button: 2 });
  ok(firstOpen.action === 'menu' && cooled.action === 'none' && cooled.reason === 'cooldown', '触发后 700ms 冷却，连点不重复弹');

  const ctrl = createActivationGate().click({ at: 15000, movePx: 0, ctrl: true });
  ok(ctrl.action === 'menu', 'Ctrl+单击直接开菜单');
  ok(DOUBLE_MS === 400 && MAX_MOVE_PX === 6, `阈值 400ms/6px（${DOUBLE_MS}/${MAX_MOVE_PX}）`);
  ok(core.ACTIVATIONS.join(',') === 'right-double,double,hotkey,both' && core.DEFAULT_ACTIVATION === 'right-double',
    '激活方式白名单/默认值（right-double/double/hotkey/both）');
}

console.log('## 2. 收起：Esc / 空白 / 5s');
{
  ok(menuShouldAutoClose({ openedAt: 0, touchedAt: 1000, now: 1000 + MENU_AUTO_CLOSE_MS - 1, view: 'ring' }) === false, '5s 内不收');
  ok(menuShouldAutoClose({ openedAt: 0, touchedAt: 1000, now: 1000 + MENU_AUTO_CLOSE_MS, view: 'ring' }) === true, '满 5s 自动收');
  ok(menuShouldAutoClose({ openedAt: 0, touchedAt: 1000, now: 9000, view: 'settings' }) === false, '设置面板不自动收（有内容要读）');
  ok(menuShouldAutoClose({ openedAt: 1000, touchedAt: 4000, now: 8999, view: 'ring' }) === false, '有操作会重置 5s');
  ok(wrenchShouldAutoClose({ shownAt: 1000, now: 1000 + 8000 }) === true, '扳手 8s 自动收');
  ok(MENU_AUTO_CLOSE_MS === 5000, '菜单 5s 常量');
}

console.log('## 2b. 右键双击开关（P68-S2 R3）');
{
  // menuTogglePlan：未开→开；环上→关；设置/退出/说明页→先回环；刚开 300ms 内忽略。
  ok(core.MENU_TOGGLE_DEBOUNCE_MS === 300, `开关去抖 300ms（${core.MENU_TOGGLE_DEBOUNCE_MS}）`);
  const closed = core.menuTogglePlan({ menuOpen: false, view: 'ring', now: 5000 });
  ok(closed.action === 'open', '没开 → 展开');
  const ring = core.menuTogglePlan({ menuOpen: true, view: 'ring', openedAt: 1000, now: 5000 });
  ok(ring.action === 'close' && ring.reason === 'toggle', '开在图标环 → 同一手势收起');
  ok(core.menuTogglePlan({ menuOpen: true, view: 'settings', openedAt: 1000, now: 5000 }).action === 'back',
    '开在设置页 → 先回图标环（不误关）');
  ok(core.menuTogglePlan({ menuOpen: true, view: 'help', openedAt: 1000, now: 5000 }).action === 'back',
    '开在说明页 → 先回图标环');
  ok(core.menuTogglePlan({ menuOpen: true, view: 'quit', openedAt: 1000, now: 5000 }).action === 'back',
    '开在退出确认 → 先回图标环');
  const debounceJust = core.menuTogglePlan({ menuOpen: true, view: 'ring', openedAt: 1000, now: 1299 });
  ok(debounceJust.action === 'ignore' && debounceJust.reason === 'recent-open', `刚开 299ms 内忽略（${debounceJust.reason}）`);
  ok(core.menuTogglePlan({ menuOpen: true, view: 'ring', openedAt: 1000, now: 1300 }).action === 'close',
    '满 300ms 再双击才关（边界）');
  ok(core.menuTogglePlan({ menuOpen: true, view: 'ring', openedAt: 1000, now: 1000, debounceMs: 0 }).action === 'close',
    'debounceMs:0 可立即关（脚本/测试用）');
  ok(core.menuTogglePlan({ menuOpen: true, view: 'wat', openedAt: 0, now: 9000 }).action === 'close',
    '非法 view 按图标环处理');
  ok(core.menuTogglePlan(null).action === 'open', '空输入安全 → 展开');

  // menuRightDoubleClose：菜单窗自己的右键双击关闭（复用 DOUBLE_MS/MAX_MOVE_PX）。
  ok(core.menuRightDoubleClose({ view: 'ring', at: 2000, lastAt: 0 }).close === false
    && core.menuRightDoubleClose({ view: 'ring', at: 2000, lastAt: 0 }).reason === 'first', '第一下右键只记时，不关');
  const doubleHit = core.menuRightDoubleClose({
    view: 'ring', at: 2180, lastAt: 2000, x: 100, y: 90, lastX: 101, lastY: 90, movePx: 1,
  });
  ok(doubleHit.close === true && doubleHit.reason === 'right-double', '400ms 内两下（位移 <6px）→ 关');
  ok(core.menuRightDoubleClose({
    view: 'ring', at: 2400, lastAt: 2000, x: 100, y: 90, lastX: 101, lastY: 90,
  }).close === true, '正好 400ms 仍算双击（边界闭）');
  ok(core.menuRightDoubleClose({
    view: 'ring', at: 2401, lastAt: 2000, x: 100, y: 90, lastX: 100, lastY: 90,
  }).reason === 'gap', '401ms → 超时不算双击');
  ok(core.menuRightDoubleClose({
    view: 'ring', at: 2180, lastAt: 2000, x: 100, y: 90, lastX: 105, lastY: 90,
  }).close === true, '两下相距 5px 仍算（<6px）');
  ok(core.menuRightDoubleClose({
    view: 'ring', at: 2180, lastAt: 2000, x: 106, y: 90, lastX: 100, lastY: 90,
  }).reason === 'moved', '两下相距 6px → 不算（拖拽）');
  ok(core.menuRightDoubleClose({
    view: 'ring', at: 2180, lastAt: 2000, x: 100, y: 90, lastX: 100, lastY: 90, movePx: 6,
  }).reason === 'drag', '这一下自己拖了 ≥6px → 不关');
  ok(core.menuRightDoubleClose({
    view: 'ring', at: 2180, lastAt: 2000, x: 100, y: 90, lastX: 100, lastY: 90, dragMoved: true,
  }).reason === 'drag', '按下后鼠标划开 → 不关');
  ok(core.menuRightDoubleClose({
    view: 'settings', at: 2180, lastAt: 2000, x: 100, y: 90, lastX: 100, lastY: 90,
  }).close === false, '设置页右键双击不误关（Esc/关闭按钮照旧）');
  ok(core.menuRightDoubleClose({
    view: 'ring', at: 2300, lastAt: 2200, openedAt: 2100, x: 10, y: 10, lastX: 10, lastY: 10,
  }).reason === 'recent-open', '刚开 200ms 内右键双击不关（防开→关手抖）');
  ok(core.menuRightDoubleClose({
    view: 'ring', at: 2400, lastAt: 2300, openedAt: 2100, x: 10, y: 10, lastX: 10, lastY: 10,
  }).close === true, '满 300ms 后右键双击才关（去抖边界）');
  ok(core.menuRightDoubleClose({
    view: 'ring', at: 2300, lastAt: 2200, openedAt: 2100, x: 10, y: 10, lastX: 10, lastY: 10, debounceMs: 0,
  }).close === true, 'debounceMs:0 可立即关（脚本/测试用）');
  ok(core.menuRightDoubleClose({ view: 'ring', at: 1900, lastAt: 2000 }).reason === 'order', '时间倒序安全');
}

console.log('## 3. 图标顺序 / 弧位 / 多屏与窄屏');
{
  const ids = ICONS.map((item) => item.id);
  ok(ids.join(',') === 'settings,camera,screen,talk,outfit,focus,hide,quit', `8 图标顺序固定（${ids.join(',')}）`);
  ok(ICONS.every((item) => item.label && item.icon && item.action), '每个图标有标签/图标/动作');
  ok(MOUSE_PERMISSION.enabled === true && iconAction('cursor') === 'permission', 'P71-S8：电脑权限是第 9 个可用入口（点它授权/打开权限页）');
  ok(iconAction('settings') === 'settings' && iconAction('quit') === 'quit' && iconAction('nope') === '', '图标动作映射');

  const points = arcLayout({ count: 8, radius: 120, anchorX: 180, anchorY: 400, startDeg: 170, endDeg: 370, size: 44 });
  ok(points.length === 8, '弧上 8 个点');
  ok(points[0].left < points[7].left, '从左到右排开');
  ok(points[0].left === 360 - 44 - points[7].left, `左右对称（${points[0].left}/${points[7].left}）`);
  ok(Math.abs(points[3].top - points[4].top) <= 1, '中间两个按钮接近顶部');
  ok(points.every((p) => p.left >= 0 && p.left <= 360 - 44 + 1), '1440/360 宽窗内不出框');
  ok(ARC.spanDeg === 200 && Math.abs(points[7].deg - points[0].deg - 200) < 0.01, '弧跨 200°');
  ok(ARC.buttonSize === 44 && ARC.radius === 120, '44px 圆钮 / 半径 120');

  const wide = menuPlacement({ character: { x: 1100, y: 600, width: 300, height: 340 }, workArea: { x: 0, y: 0, width: 1440, height: 900 } });
  ok(wide.arcAbove === true && wide.anchorY > 300 && wide.anchorY < 480, `1440 正常在上方展开（anchor ${wide.anchorX},${wide.anchorY}）`);
  ok(wide.x >= 0 && wide.x + wide.width <= 1440, '菜单窗不出屏（1440）');
  const narrow = menuPlacement({ character: { x: 700, y: 600, width: 300, height: 340 }, workArea: { x: 0, y: 0, width: 800, height: 700 } });
  ok(narrow.x + narrow.width <= 800 && narrow.x >= 0, `窄屏钳在屏内（x=${narrow.x}）`);
  const top = menuPlacement({ character: { x: 300, y: 0, width: 300, height: 340 }, workArea: { x: 0, y: 0, width: 1440, height: 900 } });
  ok(top.arcAbove === false && top.startDeg === 10 && top.endDeg === 210, '她贴屏幕顶时弧翻到下方（不出屏）');
  const multi = menuPlacement({ character: { x: 1500, y: 500, width: 300, height: 340 }, workArea: { x: 1440, y: 0, width: 1280, height: 1024 } });
  ok(multi.x >= 1440 && multi.x + multi.width <= 2720 && multi.arcAbove === true, '多屏：按所在屏工作区展开');

  const wrench = wrenchPlacement({ character: { x: 1000, y: 500, width: 300, height: 340 }, workArea: { x: 0, y: 0, width: 1440, height: 900 }, size: 48, gap: 24 });
  ok(wrench.y < 500 && wrench.y >= 0 && wrench.flipped === false, `扳手在头顶上方 24px（y=${wrench.y}）`);
  const wrenchTop = wrenchPlacement({ character: { x: 1000, y: 0, width: 300, height: 340 }, workArea: { x: 0, y: 0, width: 1440, height: 900 }, size: 48 });
  ok(wrenchTop.y >= 0, '贴屏幕顶时扳手不出屏');

  // 渲染层与宿主层共用同一份 menu-core：host 再导出后结果必须一致。
  const hostArc = arcLayout({ count: 8, radius: 120, anchorX: 180, anchorY: 400, startDeg: 170, endDeg: 370, size: 44 });
  ok(JSON.stringify(hostArc) === JSON.stringify(core.arcLayout({ count: 8, radius: 120, anchorX: 180, anchorY: 400, startDeg: 170, endDeg: 370, size: 44 })), '宿主/渲染层弧位同一份实现');
  ok(HOTKEY === 'Control+Alt+M' && core.HOTKEY === HOTKEY, 'Ctrl+Alt+M 快捷键常量一致');
}

console.log('## 4. 输入 / 聊天错误 / 历史');
{
  ok(validateChatInput('').ok === false && validateChatInput('   ').code === 'PET_CHAT_EMPTY', '空白不发');
  const short = validateChatInput('在吗？😊');
  ok(short.ok === true && short.length === 4, `emoji 按 1 个码点（${short.length}）`);
  const max = validateChatInput('鱼'.repeat(1200));
  ok(max.ok === true && max.length === 1200, '1200 字可发');
  const tooLong = validateChatInput('鱼'.repeat(1201));
  ok(tooLong.ok === false && tooLong.code === 'PET_CHAT_TOO_LONG', '1201 字拒绝');
  ok(validateChatInput('a\r\nb').text === 'a\nb', 'CRLF 归一成 LF');

  ok(chatErrorCode({ code: 'PET_RATE_LIMIT', error: 'x' }) === 'PET_RATE_LIMIT', '宿主 code 原样透传');
  ok(chatErrorCode('一分钟内最多 20 次对话，先歇一下') === 'PET_RATE_LIMIT', '限流文案 → PET_RATE_LIMIT');
  ok(chatErrorCode('今天的 token 额度用完了') === 'PET_CHAT_BUDGET', '额度文案 → PET_CHAT_BUDGET');
  ok(chatErrorCode('桌宠对话已关闭') === 'PET_CHAT_DISABLED', '关闭文案 → PET_CHAT_DISABLED');
  ok(chatErrorCode('DSH 模型服务还没就绪') === 'PET_LLM_NOT_READY', '模型未就绪 → PET_LLM_NOT_READY');
  ok(chatErrorCode('网络 timeout') === 'PET_CHAT_TIMEOUT', '超时 → PET_CHAT_TIMEOUT');

  const pub = publicChatResult({ ok: true, reply: { id: 'm1', text: '好呀\n\n\n我在' }, latencyMs: 1200 });
  ok(pub.ok === true && pub.text === '好呀\n\n我在' && pub.messageId === 'm1', '回复清洗空行、只留安全字段');
  const err = publicChatResult({ ok: false, error: '一分钟内最多 20 次对话' });
  ok(err.ok === false && err.code === 'PET_RATE_LIMIT', '失败结果带 code');
  ok(cleanBubbleText('a'.repeat(700)).endsWith('…'), '气泡文字限长加省略号');
  ok(Array.from(cleanBubbleText('🐟'.repeat(30))).length === 30, 'emoji 不被截断');
  const history = trimChatHistory(Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: String(i) })), 20);
  ok(history.length === 20 && history[0].text === '10' && history[19].text === '29', '历史只留最近 20 条');
}

console.log('## 5. 设置归一 / 原子写');
{
  ok(DEFAULT_PET_SETTINGS.menu.activation === 'right-double', '设置默认 menu.activation=right-double');
  ok(normalizePetSettings({ menu: { activation: 'right-double' } }).menu.activation === 'right-double', 'right-double 允许');
  ok(normalizePetSettings({ menu: { activation: 'double' } }).menu.activation === 'double', '旧 double 继续允许（兼容）');
  ok(normalizePetSettings({ menu: { activation: 'wat' } }).menu.activation === 'right-double', '未知激活方式回默认');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-pet-menu-'));
  if (!tmpDir.startsWith(os.tmpdir())) throw new Error(`临时目录越界：${tmpDir}`);
  try {
    const saved = writePetSettings(tmpDir, {
      scale: 9, opacity: 0, clickThrough: false, alwaysOnTop: false,
      quiet: { enabled: false, from: '24:99', to: '07:30' },
      talk: { proactive: true, perHour: 99 },
      menu: { activation: 'hotkey', hotkey: 'Ctrl+Alt+M', tooltips: false },
    });
    ok(saved.scale === 1.8 && saved.opacity === 0.2, `缩放/透明度钳制（${saved.scale}/${saved.opacity}）`);
    ok(saved.clickThrough === false && saved.alwaysOnTop === false, '穿透/置顶按输入保存');
    ok(saved.quiet.enabled === false && saved.quiet.from === '23:00' && saved.quiet.to === '07:30', '安静时段：非法时间回默认');
    ok(saved.talk.proactive === true && saved.talk.perHour === 12, '主动开口/频率钳制');
    ok(saved.menu.activation === 'hotkey' && saved.menu.tooltips === false, '激活方式/提示可关');
    const reread = readPetSettings(tmpDir);
    ok(reread.scale === 1.8 && reread.menu.tooltips === false, '重新读设置一致');
    const file = path.join(tmpDir, 'pet', 'settings.json');
    ok(fs.existsSync(file), '设置写到 data/pet/settings.json');
    const leftovers = fs.readdirSync(path.dirname(file)).filter((name) => name.includes('.tmp'));
    ok(leftovers.length === 0, '没有遗留 .tmp（原子写）');
    const text = fs.readFileSync(file, 'utf8');
    ok(!text.includes('token') && !text.includes('apiKey'), '设置文件不含密钥');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

console.log('## 5b. 旧设置一次性迁移（v1 double → right-double）');
{
  ok(PET_SETTINGS_VERSION === 2 && DEFAULT_PET_SETTINGS.version === 2, '设置版本升到 2');
  const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-pet-mig-'));
  if (!migDir.startsWith(os.tmpdir())) throw new Error(`临时目录越界：${migDir}`);
  try {
    const file = path.join(migDir, 'pet', 'settings.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ version: 1, scale: 0.8, menu: { activation: 'double' } }, null, 2)}\n`);

    const migrated = readPetSettings(migDir);
    ok(migrated.version === 2 && migrated.menu.activation === 'right-double',
      `v1 旧默认 double → right-double（${migrated.version}/${migrated.menu.activation}）`);
    ok(migrated.scale === 0.8, '迁移保留其它设置（scale）');
    ok(fs.existsSync(`${file}.bak-p67s2`), '迁移前备份 settings.json.bak-p67s2');
    const rawAfter = JSON.parse(fs.readFileSync(file, 'utf8'));
    ok(rawAfter.version === 2 && rawAfter.menu.activation === 'right-double', '迁移后原子写回 v2');

    const again = migratePetSettings(migDir, rawAfter);
    ok(again.migrated === false && again.backup === '', '迁移幂等（v2 再读不再写）');
    const preserved = readPetSettings(migDir);
    ok(preserved.menu.activation === 'right-double', '再次读取仍是 right-double');

    fs.writeFileSync(file, `${JSON.stringify({ version: 2, menu: { activation: 'double' } }, null, 2)}\n`);
    ok(readPetSettings(migDir).menu.activation === 'double', 'v2 的 double 视为显式老习惯，保留');

    fs.writeFileSync(file, `${JSON.stringify({ version: 2, menu: { activation: 'wat' } }, null, 2)}\n`);
    ok(readPetSettings(migDir).menu.activation === 'right-double', '未知激活方式回默认');
  } finally {
    fs.rmSync(migDir, { recursive: true, force: true });
  }
}

console.log('## 6. 桌宠包 / 工作台');
{
  const valid = validatePackManifest({ schema: 1, id: 'local_fish', name: '本地小鱼', backend: 'sprite' });
  ok(valid.ok === true && valid.manifest.id === 'local_fish', '合法 manifest 通过');
  ok(validatePackManifest({ schema: 1, id: '../evil', name: 'x' }).ok === false, 'id 含目录穿越 → 拒绝');
  ok(validatePackManifest({ schema: 2, id: 'ok', name: 'x' }).code === 'PET_PACK_BAD_SCHEMA', 'schema 必须为 1');
  ok(validatePackManifest({ schema: 1, id: 'ok', name: 'x', backend: 'evil' }).code === 'PET_PACK_BAD_BACKEND', '后端白名单');
  ok(validateWorkbenchDoc('motions', []).ok === false, '工作台只收 JSON 对象');
  ok(validateWorkbenchDoc('motions', { click: 'click' }).ok === true, 'motions 可存');
  ok(validateWorkbenchDoc('lines', { idle: ['…'] }).ok === true, 'lines 可存');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-pet-wb-'));
  if (!tmpDir.startsWith(os.tmpdir())) throw new Error(`临时目录越界：${tmpDir}`);
  try {
    const imported = importPackManifest(tmpDir, { schema: 1, id: 'local_fish', name: '本地小鱼', backend: 'sprite' });
    ok(imported.ok === true && fs.existsSync(path.join(tmpDir, 'pet', 'models', 'local_fish', 'manifest.json')), '导入装到 data/pet/models/<id>/');
    const again = importPackManifest(tmpDir, { schema: 1, id: 'local_fish', name: '本地小鱼', backend: 'sprite' });
    ok(again.ok === false && again.code === 'PET_PACK_EXISTS', '默认不覆盖已存在包');
    const overwritten = importPackManifest(tmpDir, { schema: 1, id: 'local_fish', name: '新名字', backend: 'sprite' }, { overwrite: true });
    ok(overwritten.ok === true && overwritten.overwritten === true, 'overwrite:true 才覆盖');
    const exported = exportPackManifest(tmpDir, 'local_fish');
    ok(exported.ok === true && exported.manifest.name === '新名字' && exported.source === 'models', '导出 manifest');
    ok(exportPackManifest(tmpDir, '../etc').ok === false, '导出 id 不合法 → 拒绝');

    const savedMotions = saveWorkbenchDoc(tmpDir, 'motions', { idle: 'idle', click: 'click' });
    ok(savedMotions.ok === true && fs.existsSync(path.join(tmpDir, 'pet', 'motions.json')), 'motions 原子写');
    const savedLines = saveWorkbenchDoc(tmpDir, 'lines', { idle: ['在呢'] });
    ok(savedLines.ok === true, 'lines 原子写');
    const snapshot = workbenchSnapshot({ stateDir: tmpDir, modelInfo: { id: 'whale-maid' }, diagnostics: { fps: 30 } });
    ok(snapshot.ok === true && snapshot.motions.click === 'click' && snapshot.lines.idle[0] === '在呢', '工作台快照读到保存内容');
    ok(snapshot.packs.some((item) => item.id === 'local_fish'), '工作台列出已装桌宠包');
    ok(Array.isArray(snapshot.sections) && snapshot.sections.length === 6, '工作台 6 个架子区块');
ok(/完整时间轴/.test(snapshot.hint) && /还没做/.test(snapshot.hint) && !/P\d|S\d/.test(snapshot.hint), '完整时间轴的说明已去掉过期 P67 节点且不留工单号');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

console.log('## 7. 可爱化（P68-S3 R6）：token 唯一来源 / 投影内收 / 图标 / P69 文案');
{
  const RENDERER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..',
    'plugins/dsh-genzai-sim-agi/pet-app/src/renderer');
  const readText = (name) => fs.readFileSync(path.join(RENDERER, name), 'utf8');
  const tokens = readText('theme-tokens.css');
  const bubbleCss = readText('bubble.css');
  const menuCss = readText('menu.css');
  const menuHtml = readText('menu.html');
  const bubbleHtml = readText('bubble.html');
  const menuJs = readText('menu.js');
  const coreJs = readText('menu-core.js');

  // 7.1 一份 token：theme-tokens.css 定义、bubble/menu 都 link、bubble.css 不再定义。
  ok(fs.existsSync(path.join(RENDERER, 'theme-tokens.css')), 'theme-tokens.css 存在（--gz-* 唯一来源）');
  for (const [name, value] of [
    ['--gz-surface', '#FBFDFF'], ['--gz-surface-2', '#F2F8FD'], ['--gz-ink', '#2C4A63'],
    ['--gz-ink-muted', '#55708A'], ['--gz-line', '#C9DCEB'], ['--gz-accent', '#5B8FB9'],
    ['--gz-accent-soft', '#E4F0FA'], ['--gz-radius', '14px'], ['--gz-ok', '#2A7355'], ['--gz-bad', '#B8455A'],
  ]) {
    ok(new RegExp(`${name}\\s*:\\s*${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(tokens),
      `token 值不变：${name} = ${value}`);
  }
  ok(/--gz-shadow:\s*0 8px 24px rgba\(44, 74, 99, \.14\)/.test(tokens), '--gz-shadow 仍是 S1 收口的 8/24 柔和投影');
  ok(!/--gz-[a-z-]+\s*:/.test(bubbleCss), 'bubble.css 不再自己定义 --gz-*（只引用）');
  ok(/var\(--gz-surface\)/.test(bubbleCss) && /var\(--gz-ink\)/.test(bubbleCss), 'bubble.css 仍引用同一套 token');
  ok(/--bb-pad:\s*32px/.test(bubbleCss) && /--bb-radius:/.test(bubbleCss), '气泡自己的尺寸/形状 token 留在 bubble.css');
  for (const [name, html] of [['bubble.html', bubbleHtml], ['menu.html', menuHtml]]) {
    ok(/<link rel="stylesheet" href="theme-tokens.css" \/>/.test(html), `${name} link 了 theme-tokens.css`);
    ok(html.indexOf('theme-tokens.css') < html.indexOf(name === 'menu.html' ? 'menu.css' : 'bubble.css'),
      `${name}：theme-tokens.css 在页面自己的 CSS 之前`);
  }

  // 7.2 投影内收：面板 pad ≥ 投影 blur+offset；圆钮贴边余量 ≥ 自身投影。
  const panelPad = Number((menuCss.match(/--mn-pad:\s*(\d+)px/) || [])[1]) || 0;
  const shadow = menuCss.match(/--mn-shadow:\s*0 (\d+)px (\d+)px/) || [];
  const shadowExtent = Number(shadow[1]) + Number(shadow[2]);
  ok(panelPad === 16 && shadowExtent === 13 && shadowExtent < panelPad,
    `面板四周内缩 ${panelPad}px > 投影最远 ${shadowExtent}px（能在窗内衰减完）`);
  ok(/#panel\s*\{[^}]*\}/.test(menuCss)
    && ['left', 'right', 'top', 'bottom'].every((side) => new RegExp(`#panel\\s*\\{[^}]*${side}:\\s*var\\(--mn-pad\\)`).test(menuCss)),
    '#panel 四边统一内缩 var(--mn-pad)');
  ok(!/rgba\(20,\s*24,\s*34/.test(menuCss), '旧深色底 rgba(20,24,34,…) 已删干净');
  ok(/\.mn-panel\s*\{[^}]*background:\s*var\(--gz-surface\)[^}]*border:\s*1px solid var\(--gz-line\)[^}]*border-radius:\s*var\(--gz-radius\)/.test(menuCss),
    '面板 = 奶白面 + 1px 细描边 + --gz-radius 圆角');
  ok(/\.mn-btn\s*\{[^}]*border:\s*1\.5px solid var\(--gz-line\)[^}]*background:\s*var\(--gz-surface\)/.test(menuCss),
    '圆钮 = 奶白面 + 1.5px 细描边');
  const btnShadow = menuCss.match(/--mn-btn-shadow:\s*0 (\d+)px (\d+)px/) || [];
  const btnExtent = Number(btnShadow[1]) + Number(btnShadow[2]);
  const bleed = Number((menuJs.match(/const BLEED = (\d+)/) || [])[1]) || 0;
  ok(bleed === 14 && btnExtent === 4 && btnExtent < bleed,
    `圆钮贴边余量 ${bleed}px > 自身投影 ${btnExtent}px（clamp 后不会被裁）`);
  ok(/#wrench\s*\{[^}]*box-shadow:\s*none/.test(menuCss), '扳手窗只有 2px 余量：不画外投影（只留描边）');
  ok(/--mn-shadow: 0 2px 8px rgba\(var\(--gz-ink-rgb-dark\), \.30\)/.test(menuCss), '系统深色仍白底，只加深投影（2+8px，175% 底边 alpha=0）');
  ok(/--gz-ink-rgb:\s*44, 74, 99;/.test(tokens) && /--gz-ink-rgb-dark:\s*15, 32, 48;/.test(tokens),
    '投影 RGB 收进 theme-tokens.css（--gz-ink-rgb / --gz-ink-rgb-dark）');
  const whaleSource = fs.readFileSync(path.join(RENDERER, 'engine', 'whale-renderer.js'), 'utf8');
  ok(/--gz-pet-body/.test(tokens) && /--gz-pet-belly/.test(tokens) && /--gz-pet-ink/.test(tokens),
    '鲸鱼画布 token 在 theme-tokens.css（--gz-pet-body/belly/ink）');
  ok(/getComputedStyle/.test(whaleSource) && /--gz-pet-body/.test(whaleSource) && /COLOR_FALLBACK/.test(whaleSource),
    'whale-renderer 调色板读 --gz-pet-*（取不到用兜底）');

  // 7.3 图标：9 个都换成 1.5px 细线、round 线头；顺序/动作不变。
  const iconKeys = [...menuJs.matchAll(/^\s+'?([a-z-]+)'?:\s*'</gm)].map((m) => m[1]);
  for (const id of core.ICONS.map((item) => item.icon).concat(core.MOUSE_PERMISSION.icon)) {
    ok(iconKeys.includes(id), `图标已重绘并在 ICON_PATHS 里：${id}`);
  }
  ok((menuCss.match(/stroke-width:\s*1\.5/g) || []).length >= 4, 'menu.css 统一 stroke-width 1.5（按钮/图标/扳手/弹层图标）');
  ok((menuCss.match(/stroke-linecap:\s*round/g) || []).length >= 3, '图标线头 round');
  ok(!/#121722|#222a3d|#2a3348|#dbe4ff|#dfe7ff|#dce5ff/i.test(menuCss + menuJs), '旧深色 hex（#121722 等）已清掉');
  ok(!/var\(--mn-bg\)|var\(--mn-border\)|var\(--mn-text\)/.test(menuCss + menuJs), '旧 --mn-* 深色 token 已不再引用');
  ok(/#FBFDFF|#C9DCEB|#5B8FB9/i.test(tokens) && !/#FBFDFF|#C9DCEB|#5B8FB9/i.test(menuCss),
    '颜色只写在 theme-tokens.css，menu.css 不抄色值');

  // 7.4 P71-S8/R-FLASHALIVE：第 9 个入口为真正的电脑权限（授权/倒计时/菜单图标再点收回并中止）；右键不再自动收回。
  ok(core.MOUSE_PERMISSION.hint.includes('授权') && !core.MOUSE_PERMISSION.hint.includes('P69') && !core.MOUSE_PERMISSION.hint.includes('P68'),
    `电脑权限 hint 写授权说明且不带轮次号（${core.MOUSE_PERMISSION.hint.slice(0, 14)}…）`);
  ok(/function renderPermission\(\)/.test(menuJs) && !menuJs.includes('暂未开放'), '权限页标题/正文已改为可用状态（无「暂未开放」）');
  ok(!/电脑权限（P68）|P68 启用/.test(coreJs) && !/电脑权限（P68）|P68 启用/.test(menuJs),
    '菜单源码里不再出现 P68 的电脑权限文案');
  ok(/\.mn-btn\.is-gray\s*\{[^}]*border-style:\s*dashed[^}]*opacity:\s*\.68/.test(menuCss),
    '灰入口 = 虚线描边 + 半透明');
  ok(/\.mn-btn\.is-gray:hover\s*\{[^}]*border-style:\s*solid/.test(menuCss), '灰入口 hover 变实线鲸蓝描边');

  // 7.5 滚动条/表单项也走同一套白底奶蓝。
  ok(/\.mn-body::-webkit-scrollbar\s*\{\s*width:\s*7px/.test(menuCss), '设置面板滚动条 7px');
  ok(/\.mn-body::-webkit-scrollbar-thumb\s*\{[^}]*background:\s*var\(--gz-line\)/.test(menuCss)
    && /::-webkit-scrollbar-thumb:hover\s*\{[^}]*background:\s*var\(--gz-accent\)/.test(menuCss),
    '滚动条静止用 --gz-line、hover 变鲸蓝');
  ok(/\.mn-row select\.mn-select\s*\{[^}]*background:\s*var\(--gz-surface-2\)/.test(menuCss)
    && /className: 'mn-select'/.test(menuJs), '下拉框改走 .mn-select（不再写内联深色）');
  ok(/\.mn-dialog h3/.test(menuCss) && /\.mn-dialog p/.test(menuCss), '退出/权限弹层同一套白底排版');

  // 7.6 DSH 桌宠页：换皮不改 IA（6 个一级块、无 height:100%）。
  const consoleCss = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..',
    'plugins/dsh-genzai-sim-agi/src-ui/console.css'), 'utf8');
  const petCss = consoleCss.split('\n').filter((line) => line.includes('.qbw-pet-') || line.includes('.qbw-pet-page')).join('\n');
  ok(petCss.length > 2000, 'console.css 桌宠段存在');
  ok(!/height:\s*100%/.test(petCss), '桌宠页/子卡没有 height:100%');
  ok(/scrollbar-gutter:\s*stable/.test(consoleCss), '切页保留 scrollbar-gutter:stable');
  ok(/min-height:\s*57px/.test(consoleCss), '顶栏 min-height:57px 仍在');
  const petJs = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..',
    'plugins/dsh-genzai-sim-agi/src-ui/16p-pet.js'), 'utf8');
  ok(!/height:\s*["']100%["']/.test(petJs), '桌宠页 JSX 没有 height:100%');
  ok(petJs.includes('点桌宠菜单第 9 个「电脑权限」授权（默认 ') && petJs.includes('DSH 自带自动电脑操作 · 菜单授权 · 菜单内收回') && !petJs.includes('电脑权限：本版只说明'),
    '电脑权限说明保留授权入口与收回口径（P75-S6 收进问号/一句结论，去掉旧文案）');
  ok(!/P68 启用/.test(petJs), '页面里不再写「P68 启用」');
}

console.log('## 8. 菜单「隐藏」= 原地 toggle（主人实测：不是原地 / 再点消失）');
{
  const PET_APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..',
    'plugins/dsh-genzai-sim-agi/pet-app');
  const mainJs = fs.readFileSync(path.join(PET_APP, 'src/main.js'), 'utf8');
  const whaleRender = require(path.join(PET_APP, 'src/renderer/engine/whale-renderer.js'));
  const whaleRendererSource = fs.readFileSync(path.join(PET_APP, 'src/renderer/engine/whale-renderer.js'), 'utf8');
  const hideBody = (mainJs.match(/async function hideCharacterFromMenu\(\) \{([\s\S]*?)\n\}/) || [])[1] || '';

  // P70-S6：水彩鲸运行期素材只读白名单（data/pet/whale/），由 pet-asset://whale/ 提供给渲染器。
  ok(/const WHALE_ASSET_FILES = new Set\(\['whale\.png', 'whale-blink\.png', 'whale\.json', 'style\.txt'\]\)/.test(mainJs),
    'main.js 鲸鱼素材白名单（whale.png/whale-blink.png/whale.json/style.txt）');
  ok(/url\.host === 'whale' \? path\.join\(DATA_DIR, 'whale'\)/.test(mainJs)
    && /url\.host === 'whale' && !WHALE_ASSET_FILES\.has\(relative\)/.test(mainJs),
  'pet-asset://whale/ 只读 data/pet/whale 且拒绝白名单外文件');
  ok(/pet-asset:\/\/whale\/whale\.png/.test(whaleRendererSource)
    && /style\.txt/.test(whaleRendererSource) && /style-vector/.test(whaleRendererSource)
    && /image-error/.test(whaleRendererSource),
  '水彩鲸渲染器：pet-asset://whale 图片 + style.txt=vector 开关 + 缺图自动回退');
  ok(/imageStyle === 'image' && image/.test(whaleRendererSource)
    && /drawWhaleImage\(mctx, image, \{ at: 0, reducedMotion: true, box: box\(\), silhouette: true, config: imageConfig \}\)/.test(whaleRendererSource),
  '水彩鲸图片掩膜来自自身 alpha（不是矢量剪影）');
  ok(/imageWhalePose|imageTailOffset/.test(whaleRendererSource) && /reducedMotion === true/.test(whaleRendererSource),
    '水彩鲸呼吸/摆尾尊重 reduced-motion');
  ok(/onMask/.test(fs.readFileSync(path.join(PET_APP, 'src/renderer/character.js'), 'utf8')),
    'character.js 在图片到达后重新回传掩膜（onMask）');

  // 原地落点：读当前窗口位置，不读 rememberedWhalePosition 的旧值。
  ok(/function inPlaceWhaleTarget\(\) \{[\s\S]*?contentBoundsNow\(\)[\s\S]*?clampWhalePosition\(box\.x, box\.y\)/.test(mainJs),
    'inPlaceWhaleTarget = 当前 contentBounds + clampWhalePosition（原地）');
  ok(/const target = inPlace \? inPlaceWhaleTarget\(\) : rememberedWhalePosition\(\);/.test(mainJs),
    '菜单隐藏走 inPlaceWhaleTarget，其它入口仍可用记住的位置');
  ok(/options\.inPlace === true/.test(mainJs) && /enterWhaleForm\('menu-hide', \{ inPlace: true \}\)/.test(hideBody),
    'hide → 鲸鱼传 inPlace:true');
  ok(/saveWhaleState\(\{ x: target\.x, y: target\.y, displayId: target\.displayId \}, `to-whale:\$\{reason\}`\)/.test(mainJs),
    '原地落点仍写 state.json（重启按 form=whale + whale.x 恢复）');

  // 鲸鱼再点隐藏 → 原地变回人形，不进托盘。
  ok(/restoreHumanForm\('menu-hide', \{ baseX: box \? box\.x : undefined \}\)/.test(hideBody),
    '鲸鱼点隐藏 → restoreHumanForm，baseX = 鲸鱼当前 x');
  ok(!/userHidden = true/.test(hideBody) && !/characterWindow\.hide\(\)/.test(hideBody),
    '鲸鱼点隐藏不再 userHidden / 不再 hide 窗口（不进托盘）');
  ok(!/已收进托盘/.test(hideBody), '旧「已收进托盘」文案已删');
  ok(/options\.baseX/.test(mainJs) && /const restoreX = baseX != null \? baseX :/.test(mainJs),
    'restoreHumanForm 支持 baseX（原地站位），其余照地面逻辑');
  ok(/restoreHumanForm\('tray-show'\)/.test(mainJs), '托盘「显示桌宠」仍回人形（不变）');

  // 文案。
  ok(hideBody.includes('变成小鲸鱼啦：点我说一句，双击变回来'), '人形提示「变成小鲸鱼啦…双击变回来」');
  ok(hideBody.includes('变回来啦：再点隐藏还能变回去'), '鲸鱼提示「变回来啦…再点隐藏还能变回去」');

  // 纯逻辑模拟：旧 defaultTarget（右下）会跳走；原地 clamp 保持当前 x。
  const area = { x: 0, y: 0, width: 1440, height: 900 };
  const size = { width: 300, height: 340 };
  const here = whaleRender.clampTarget({ x: 432, y: 180, size, area });
  const off = whaleRender.clampTarget({ x: -32000, y: -32000, size, area });
  const fallback = whaleRender.defaultTarget(area, size);
  ok(here.x === 432 && here.y === 180 && here.clamped === false, '屏内落点 = 当前 x/y（432,180）');
  ok(off.x === 0 && off.y === 0 && off.clamped === true, '屏外落点夹回可见区（0,0）');
  ok(fallback.x !== here.x || fallback.y !== here.y, '原地落点 ≠ 旧「屏幕右下」默认点');
}

console.log('## 9. P69 死链路/退出定时器/口径收口（静态接线）');
{
  const fsExtra = fs;
  const dirname = path.dirname(fileURLToPath(import.meta.url));
  const PET_APP = path.resolve(dirname, '..', 'plugins/dsh-genzai-sim-agi/pet-app');
  const mainJs = fsExtra.readFileSync(path.join(PET_APP, 'src/main.js'), 'utf8');
  const preload = fsExtra.readFileSync(path.join(PET_APP, 'src/preload.cjs'), 'utf8');
  const character = fsExtra.readFileSync(path.join(PET_APP, 'src/renderer/character.js'), 'utf8');
  const phaseMap = fsExtra.readFileSync(path.join(PET_APP, 'src/renderer/driver/phase-map.js'), 'utf8');
  const frameEngine = fsExtra.readFileSync(path.join(PET_APP, 'src/renderer/frame-engine.js'), 'utf8');
  const desktopJs = fsExtra.readFileSync(path.join(PET_APP, 'src/desktop.js'), 'utf8');
  const groundJs = fsExtra.readFileSync(path.join(PET_APP, 'src/ground.js'), 'utf8');

  ok(!/pet:bubble-show'/.test(preload) && !/bubbleShow:/.test(preload), 'pet:bubble-show 死通道已删（preload）');
  ok(!/bubbleHide:|bubbleClose:|bubbleShown:|pet:bubble-hide|pet:bubble-close|pet:bubble-shown/.test(preload),
    'P75-R7 / D4-R02：pet:bubble-hide/close/shown 三个无 handler 空桥接已删（preload）');
  ok(!/function requestBubble|phaseFrame\.bubble/.test(character), 'character 不再请求本地相位气泡');
  ok(!/bubbleFor|lastBubbleAt|stats\.bubbles|stats\.lines/.test(phaseMap), 'phase-map 不再生成本地气泡/统计（BE-30 一并删）');
  ok(!/pet:set-interactive|inputLeaseActive/.test(mainJs) && !/setInteractive/.test(preload),
    '空 IPC/lease flag 已删');
  ok(/send\('pet:lease-state', computerStatus\.active === true\)/.test(mainJs), 'lease-state 改下发真实租约状态（P71-S8）');
  ok(!/lastPetState/.test(character), 'character 的只写状态 lastPetState 已删');
  ok(!/onBubbleSide/.test(character + preload), 'onBubbleSide 永不生效的订阅已删');

  const quitMatch = mainJs.match(/app\.on\('before-quit', \(\) => \{[\s\S]*?\n  \}\);/);
  const quitBlock = quitMatch ? quitMatch[0] : '';
  for (const timer of ['bubbleHideTimer', 'bubbleTalkTimer', 'bubbleHitTimer', 'bubbleFollowTimer',
    'menuToastTimer', 'sceneRetriggerTimer', 'shellReleaseTimer', 'menuTickTimer']) {
    ok(new RegExp(`${timer}\\)`).test(quitBlock) && new RegExp(`${timer} = null`).test(quitBlock),
      `退出清定时器 ${timer}`);
  }

  const guardAt = frameEngine.indexOf('if (nx < 0 || ny < 0 || nx > 1 || ny > 1) return false;');
  const clampAt = frameEngine.indexOf('const x = clamp(toNumber(nx, -1), 0, 0.999999);');
  ok(guardAt > 0 && clampAt > guardAt, 'BE-40：先用原始值判边界，再 clamp 取掩膜下标（不是冗余删除）');
  ok(/redactText\(rawText, maskOptions\)/.test(desktopJs) && !/normalizeMask\(undefined\)/.test(desktopJs.slice(desktopJs.indexOf('ocrSummary') - 200, desktopJs.indexOf('ocrSummary'))),
    'BE-33：OCR 摘要与位图掩码同一 maskOptions');
  ok(/MIN_FOREGROUND_WIDTH/.test(groundJs) && /MIN_FOREGROUND_HEIGHT/.test(groundJs)
    && /ground\.MIN_FOREGROUND_WIDTH/.test(mainJs) && !/rect\.width < 120/.test(mainJs),
    'BE-39：前景最小尺寸复用 ground 常量');
  ok(!/function whaleWorkArea\(/.test(mainJs) && /workAreaForRect\(/.test(mainJs), 'BE-32：workAreaForRect 一份');
  ok(/addEventListener\('change'/.test(character) && /prefers-reduced-motion/.test(character)
    && /let reducedMotion = Boolean\(reducedMotionQuery/.test(character), 'BE-38：matchMedia change 实时切换');
}

console.log(failures === 0 ? '\n✅ test-pet-menu 通过' : `\n❌ ${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
