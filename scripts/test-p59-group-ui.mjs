#!/usr/bin/env node
/**
 * P59-R17：电脑端群视图/群管理静态门禁。
 *
 * 钉住：
 * 1. 控制台对话页有房间切换（每个角色私聊 + 群房）；私聊/群都只列有权限的（/characters + /mobile-groups）；
 * 2. 群视图：消息流（头像/昵称/时间/正文、主人右侧）+ 输入发送（POST /mobile-groups action=send）；
 * 3. 3 秒可见性轮询（document.hidden 暂停，切换房间立即拉一次），不新增群 SSE；
 * 4. 群管理卡：成员勾选、四个数值（每分钟/每小时/冷却/链深）、互聊开关、清空（二次确认）；
 *    保存走 settings/members/clear，错误按 code/hint 显示；
 * 5. 视觉契约：1440 双列、1100 单列；新增 CSS 不写 height:100%；无 innerHTML。
 * 6. 后端：/console-chat 支持 ?characterId=（每角色私聊）；群服务 group.list 带最后一句、
 *    group.send 带 device+clientId 幂等；投递 block 附最近 5 条群消息。
 *
 * 运行：node scripts/test-p59-group-ui.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; return; }
  console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`);
  process.exit(1);
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);
const contains = (text, marker, label) => ok(String(text).includes(marker), label, `缺少 ${marker}`);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const consoleChat = read('plugins/dsh-genzai-sim-agi/src-ui/11c-console-chat.js');
const consoleCss = read('plugins/dsh-genzai-sim-agi/src-ui/console.css');
const route = read('plugins/dsh-genzai-sim-agi/lib/routes/console-chat.js');
const groups = read('plugins/dsh-genzai-sim-agi/lib/mobile-groups.js');
const client = read('plugins/dsh-genzai-sim-agi/lib/client.js');

// ── 1. 房间切换 ──────────────────────────────────────────────────────────
{
  contains(consoleChat, 'qbw-room-switch', '顶部房间切换条');
  contains(consoleChat, 'qbw-room-chip', '房间 chip');
  contains(consoleChat, '"aria-label": "房间切换"', '房间切换有无障碍名');
  contains(consoleChat, 'api("/characters")', '私聊房间来自名册');
  contains(consoleChat, 'api("/mobile-groups")', '群房来自群接口（只列返回的=有权限）');
  contains(consoleChat, 'private:${id}', '私聊房间键');
  contains(consoleChat, 'group:${id}', '群房间键');
  contains(consoleChat, 'role: "tab"', '房间按 tab 语义');
  contains(consoleChat, 'setRoomKey', '可切房间');
  contains(consoleChat, 'roomRef.current = room', '轮询读当前房间');
  contains(consoleChat, 'room?.kind === "private"', '发送按房间类型分流');
  contains(consoleChat, 'body.characterId = room.id', '私聊发送带 characterId');
}

// ── 2. 群视图与发送 ──────────────────────────────────────────────────────
{
  contains(consoleChat, 'function GroupConsole', '有群视图组件');
  contains(consoleChat, 'function GroupMessageRow', '有群消息行');
  contains(consoleChat, 'qbw-group-msg ${own ? "owner" : "her"}', '主人消息右侧样式');
  contains(consoleChat, 'qbw-group-msg-avatar', '群消息头像');
  contains(consoleChat, 'item?.name', '群消息昵称');
  contains(consoleChat, 'memClock(item?.at)', '群消息时间');
  contains(consoleChat, 'item?.chainDepth > 0', '接话链深度可见');
  contains(consoleChat, '`/mobile-groups?${q.toString()}`', '群消息读 GET /mobile-groups?roomId');
  contains(consoleChat, 'action: "send", roomId, text: value', '群发言 POST action=send');
  contains(consoleChat, 'className: "qbw-console-send"', '群发送按钮');
  contains(consoleChat, 'GROUP_TEXT_MAX', '群正文上限');
}

// ── 3. 3 秒可见性轮询 ────────────────────────────────────────────────────
{
  contains(consoleChat, 'GROUP_CONSOLE_POLL_MS = 3000', '群轮询 3 秒');
  contains(consoleChat, 'if (typeof document !== "undefined" && document.hidden) return;', '页面隐藏不轮询');
  contains(consoleChat, 'setInterval(tick, GROUP_CONSOLE_POLL_MS)', '群轮询定时器');
  contains(consoleChat, 'document.addEventListener("visibilitychange", onVisible)', '回到前台立即拉');
  contains(consoleChat, 'void tick();', '挂载/切换房间立即拉一次');
  eq((consoleChat.match(/new EventSource/g) || []).length, 0, '群视图不加 SSE');
}

// ── 4. 群管理卡 ─────────────────────────────────────────────────────────
{
  contains(consoleChat, 'function GroupAdminCard', '有群管理卡');
  contains(consoleChat, '"群管理"', '卡名写群管理');
  contains(consoleChat, 'type: "checkbox"', '成员勾选');
  contains(consoleChat, '暂离', '禁用角色显示暂离');
  contains(consoleChat, 'saveMembers', '成员保存');
  contains(consoleChat, 'action: "members"', '成员走 members');
  contains(consoleChat, 'maxRepliesPerMinute', '每分钟上限');
  contains(consoleChat, 'maxPerHour', '每小时上限');
  contains(consoleChat, 'cooldownSec', '冷却');
  contains(consoleChat, 'maxChainDepth', '链深');
  contains(consoleChat, 'allowCharacterToCharacter', '允许角色互聊');
  contains(consoleChat, 'action: "settings"', '设置走 settings');
  contains(consoleChat, 'title: `清空「${room?.name || "这个群"}」的全部群消息？`', '清空二次确认（站内标题）');
  contains(consoleChat, 'confirmText: "清空"', '清空确认键用动作词');
  contains(consoleChat, 'action: "clear"', '清空走 clear');
  contains(consoleChat, 'error?.code', '错误显示 code');
  contains(consoleChat, 'error?.hint', '错误显示 hint');
  contains(consoleChat, 'onNotice', '保存成功有回执');
  contains(consoleChat, 'await onChanged?.()', '保存后刷新房间');
}

// ── 5. 视觉与安全 ───────────────────────────────────────────────────────
{
  contains(consoleCss, '.qbw-room-switch', 'CSS 有房间切换条');
  contains(consoleCss, '.qbw-room-chip', 'CSS 有房间 chip');
  contains(consoleCss, '.qbw-group-console', 'CSS 有群视图布局');
  contains(consoleCss, 'grid-template-columns:minmax(0,1fr) 300px', '1440 双列（消息+管理）');
  contains(consoleCss, '@media (max-width:1280px)', '1100 单列断点');
  contains(consoleCss, '.qbw-group-admin', 'CSS 有群管理卡');
  contains(consoleCss, '.qbw-group-msg', 'CSS 有群消息');
  contains(consoleChat, 'groupTopicOf', '有群话题读法（P62-R10）');
  contains(consoleChat, 'qbw-room-chip-topic', '房间 chip 有话题小字');
  contains(consoleChat, 'qbw-group-topic', '群视图头部有话题胶囊');
  contains(consoleCss, '.qbw-group-topic', 'CSS 有群话题胶囊');
  contains(consoleCss, '.qbw-group-admin{display:flex;flex-direction:column;gap:10px;min-width:0;max-height:clamp(', '管理卡固定高度内滚');
  const block = consoleCss.slice(consoleCss.indexOf('P59-R17：控制台房间切换'));
  ok(block.length > 500, 'P59-R17 CSS 块存在');
  // 只禁「子卡自身 height:100%」；max-height:100% 是「不超出网格行」的合法上限（P63-R2）。
  // CSS 注释里的「子卡不写 height:100%」是规矩说明、不是声明，先剥离注释再判（块尾还有 P80 的块头注释）。
  const blockDecl = block.replace(/\/\*[\s\S]*?\*\//g, '');
  ok(!/(?:^|[;{\s])height:\s*100%/.test(blockDecl), '新增群 CSS 不写 height:100%（注释已剥离，只查声明）');
  ok(!/innerHTML|dangerouslySetInnerHTML|document\.write/.test(consoleChat), '11c 不用 HTML 字符串注入');
  ok(!/EventSource/.test(consoleChat), '11c 没有新增 SSE');
  ok(client.includes('qbw-room-switch') && client.includes('GroupAdminCard'), 'lib/client.js 已重建进群视图');
  ok(client.includes('GROUP_CONSOLE_POLL_MS'), 'lib/client.js 含 3 秒轮询常量');
}

// ── 5.1 P63-R2：群视图进入瞬时层满页 + 单列可滚动（不裁 composer）──────────
{
  const fullRule = '.qbw-body.qbw-p48-mem-fill .qbw-mem > .qbw-group-console{flex:1 1 auto;min-height:0;grid-template-rows:minmax(0,1fr);align-items:stretch}';
  contains(consoleCss, fullRule, '满页：群视图根节点参与撑满 + 行高 minmax(0,1fr) + stretch');
  contains(consoleCss, '.qbw-body.qbw-p48-mem-fill .qbw-group-view{min-height:0}', '满页：群视图可收缩');
  contains(consoleCss, '.qbw-body.qbw-p48-mem-fill .qbw-group-view .qbw-console-body{min-height:0}', '满页：群消息区可收缩');
  contains(consoleCss, '.qbw-body.qbw-p48-mem-fill .qbw-group-admin{max-height:none;min-height:0}', '满页：群管理卡不抢高度（stretch 撑满 + 内部滚动）');

  const start = consoleCss.indexOf('P63-R2：群视图进入瞬时层满页');
  const end = consoleCss.indexOf('P59-R19：四页紧凑化', start);
  const block = start >= 0 ? consoleCss.slice(start, end > start ? end : undefined) : '';
  ok(block.length > 300, 'P63-R2 CSS 块存在');
  ok(!/(?:^|[;{\s])height:\s*100%/.test(block), 'P63-R2 不给子卡写 height:100%');
  ok(!/:has\(/.test(block), 'P63-R2 不用 :has 猜');
  contains(block, 'qbw-mem-group', 'P63-R2 单列滚动模式用临时类');
  contains(block, 'overflow:auto', 'P63-R2 单列时允许整页滚动');
  contains(block, 'height:var(--qbw-console-h)', 'P63-R2 群视图保留固定高度（同一 clamp 口径）');
  contains(block, 'order:2;max-height:none', 'P63-R2 管理卡落下方、不抢高度');
  const widths = [...block.matchAll(/@media \(max-width:(\d+)px\)/g)].map((m) => Number(m[1]));
  ok(widths.length >= 1 && widths.every((w) => w >= 1100), 'P63-R2 单列滚动模式覆盖 1100');
  contains(consoleCss, '--qbw-console-h: clamp(420px, calc(100vh - 330px), 760px)', 'P63-R2 固定高度走新 token（原写死口径）');

  contains(consoleChat, 'classList.add("qbw-mem-group")', '群视图挂载加 qbw-mem-group');
  contains(consoleChat, 'classList.remove("qbw-mem-group")', '群视图卸载清 qbw-mem-group');
  contains(consoleChat, 'document.querySelector(".qbw-body")', '群视图给 .qbw-body 加类（不靠 :has）');
  eq((consoleChat.match(/classList\.add\("qbw-mem-group"\)/g) || []).length, 1, 'qbw-mem-group 只加一次');
}

// ── 6. 后端契约 ─────────────────────────────────────────────────────────
{
  contains(route, 'characterById', '路由支持按角色读私聊');
  contains(route, 'search?.get(\'characterId\')', 'GET 读 characterId');
  contains(route, 'characterId: String(body.characterId).trim()', 'POST 把 characterId 透传 sendOwner');
  ok(!route.includes('readState()'), 'readState 按角色调用');
  contains(route, 'supervisor.consoleState(characterId)', '状态按角色取');
  contains(groups, 'lastMessageOf', 'group.list 群卡最后一句');
  contains(groups, 'SEND_IDEMPOTENCY_MS = 10 * 60 * 1000', 'group.send 10 分钟幂等窗');
  contains(groups, 'sendIdempotency', 'group.send 幂等表');
  contains(groups, 'duplicate: true', '重复发送返回第一次结果');
  contains(groups, 'recentGroupLines', '投递 block 有最近群消息');
  contains(groups, 'maxItems = 5', '无话题兜底最近 5 条');
  contains(groups, 'maxPerItem = 60', '每条 ≤60 字');
  contains(groups, 'maxTotal = 400', '总 ≤400 字');
  contains(groups, '最近 ${maxItems} 条群消息', '有话题时标题按 3/5 条数走');
  contains(groups, 'topicLine(topic)', 'block 注入当前话题');
  contains(groups, 'group-topic-update', '话题更新写审计');
  contains(groups, "sanitizeRoomName(roomName) || MEMORY_SCENE", '群记忆带房间名');
}

console.log(`✓ test-p59-group-ui（${passed} 断言）`);
