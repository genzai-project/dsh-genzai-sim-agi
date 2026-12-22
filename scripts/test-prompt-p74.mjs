#!/usr/bin/env node
// @domain prompt
// @fast
/**
 * test-prompt-p74.mjs —— P74-S7 R21：六面默认手册/场景文案新口径、去重/旧口径零残留、旧角色迁移（备份/拆分/个人补充原样保留/幂等）。
 * 临时目录 + 合成样例文本；不读真实 data/、不打印正文/令牌。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PLATFORMS, PROMPT_SEGMENTS, REGISTRY_VERSION, DEFAULT_LAYOUTS, readPromptModules, promptModulesPath,
} from '../src/prompt-modules.js';
import { migrateRolePrompt } from './migrate-prompt-p74.mjs';

let passed = 0; let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const eq = (a, b, label) => ok(a === b, label, `（实际 ${JSON.stringify(a)} / 期望 ${JSON.stringify(b)}）`);
const byId = new Map(PROMPT_SEGMENTS.map((s) => [s.id, s]));
const body = (id) => String(byId.get(id)?.factoryBody ?? '');
const surface = (id) => byId.get(id)?.scope ?? '';
// P80-S6：第七面 game 加入后，这份 P74 验收仍覆盖当时六面 + 新增游戏面。
const SURFACES = ['main', 'qq', 'wechat', 'bili', 'paint', 'work', 'game'];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p74-prompt-'));

try {
  // ── 1. 注册表/布局结构 ────────────────────────────────────────────────
  // P80-S6：registry 41 → 42（游戏面 +12 段 → 130 段）。
  eq(REGISTRY_VERSION, 42, 'registry 升到 42（P80-S6）');
  eq(PROMPT_SEGMENTS.length, 130, '注册表 130 段（P73 微信 18 + P80 游戏 12）');
  eq(PLATFORMS.join(','), 'main,qq,wechat,bili,work,paint,game', '七面布局齐全（含 wechat / game）');
  ok(DEFAULT_LAYOUTS.wechat.length > 20 && DEFAULT_LAYOUTS.wechat.includes('wechat-tools'), '默认布局含微信完整面');
  ok(byId.get('backend-capabilities')?.safety === true && byId.get('qq-boundary')?.safety === true && byId.get('wechat-boundary')?.safety === true && byId.get('main-boundary')?.safety === true, '安全段/硬闸索引标记 safety:true');
  for (const id of ['main-boundary', 'qq-boundary', 'wechat-boundary', 'bili-boundary', 'paint-boundary', 'work-boundary', 'backend-capabilities']) {
    eq(byId.get(id)?.turn, 'both', `${id} 每轮都在（turn=both）`);
  }

  // ── 2. 旧口径零残留（只查出厂正文，不查段 id/内部 variant 名）───────────
  const banned = [/5\s*分钟心跳/, /沉睡前观察/, /连续等待次数/, /tick\s*\/\s*think/, /到\s*30\s*万/, /到\s*35\s*万/, /30\s*\/\s*35\s*万/, /自动\s*30\s*\/\s*35\s*万/, /最后设下次唤醒/, /再\s*set_wake_config/, /不用.*close.*收尾/];
  for (const seg of PROMPT_SEGMENTS) {
    if (!['main', 'qq', 'wechat', 'global'].includes(seg.scope)) continue;
    const b = String(seg.factoryBody ?? '');
    for (const re of banned) ok(!re.test(b), `${seg.id} 不含旧口径 ${re}`);
  }

  // ── 3. 六面新机制口径 ─────────────────────────────────────────────────
  const mainAll = ['main-framework', 'main-tools', 'main-checklist', 'main-boundary'].map(body).join('\n');
  for (const needle of ['home_subsystem(action="wait")', '5–10 分钟', 'set-rhythm', 'sleep', 'alarm-add', '我醒着它们才行动', 'conversation:<key>', 'home_memory_access', '每天第一次启动', 'DSH 自带压缩', '不按固定 token 线']) {
    ok(mainAll.includes(needle), `主循环默认手册写清新机制：${needle}`);
  }
  const qqAll = ['qq-framework', 'qq-tools', 'qq-checklist', 'qq-wake-steps', 'qq-expression', 'qq-boundary', 'qq-takeover'].map(body).join('\n');
  for (const needle of ['5 分钟', 'followUpAfterMs', '最多补发 2 次', '默认叫我才看/回', '长期在线', '暗号', '主动开话题默认关', 'home_memory_access(action="submit"', '主循环睡着时其他面全冻结', '每天第一次启动', 'qq_wait_for_messages']) {
    ok(qqAll.includes(needle), `QQ 默认手册写清新机制：${needle}`);
  }
  const wxAll = ['wechat-framework', 'wechat-tools', 'wechat-checklist', 'wechat-wake-steps', 'wechat-expression', 'wechat-boundary'].map(body).join('\n');
  for (const needle of ['5 分钟', 'wx_wait_for_messages', 'followUpAfterMs', '最多 2 次', '默认叫我才看/回', '长期在线', '暗号', '主动开话题默认关', 'home_memory_access(action="submit"', '主循环睡着时其他面全冻结', '每天第一次启动']) {
    ok(wxAll.includes(needle), `微信默认手册写清新机制：${needle}`);
  }
  ok(/home_mailbox\(action="send".*to="conversation:<key>"/s.test(mainAll), '主循环手册写明 home_mailbox(to="conversation:<key>") 定向汇报');
  ok(qqAll.includes('home_memory_access') && !/ask_user_question|todo_write/.test(body('qq-tools') + body('qq-framework')), 'QQ 手册不要求弹窗提问/待办工具');
  ok(!/ask_user_question|todo_write/.test(body('wechat-tools') + body('wechat-framework')), '微信手册不要求弹窗提问/待办工具');
  ok(!/qq_set_wake_config|qq_close_conversation|qq_reply_and_finish|沉睡前观察/.test(qqAll), 'QQ 默认手册不再要求旧收尾/设唤醒工具');
  ok(!/home_language_mode/.test(qqAll), 'QQ 默认手册不再要求 QQ 看不到的语言模式工具');
  ok(body('spine-continue').includes('精简开场') && body('spine-continue').includes('今天这个面的完整手册已经投过'), 'spine-continue 改成同日续接/新会话精简开场口径');
  ok(body('spine-task-ledger').includes('checkpoint') && body('spine-recovery').includes('压缩'), '脊梁台账/恢复段面向轻量台账与原生压缩');
  // 六面同口径：各面自己的边界仍在且不重复贴全套主循环手册
  ok(surface('main-boundary') === 'main' && body('main-boundary').length < 500 && body('qq-boundary').length < 700 && body('wechat-boundary').length < 1300, '边界段保持精简（不把整本手册复制进边界）');

  // ── 4. 旧角色迁移：合成样例（不碰真实数据）────────────────────────────
  const roleDir = path.join(tmp, 'char-old');
  fs.mkdirSync(roleDir, { recursive: true });
  const oldLayout = { main: [...DEFAULT_LAYOUTS.main], qq: [...DEFAULT_LAYOUTS.qq], bili: [...DEFAULT_LAYOUTS.bili], work: [...DEFAULT_LAYOUTS.work], paint: [...DEFAULT_LAYOUTS.paint] };
  const oldSegs = {
    'main-head': { body: '【主线身份】核心旧句' },
    'qq-tools': { body: '【QQ 工具】核心旧工具手册（旧口径）' },
    'qq-checklist': { body: '【必读清单】\n1) 旧核心\n4) 我留意我的主循环给我的信。\n8) 旧核心二' },
    'main-checklist': { body: '【必读清单】\n3) 上下文到 30 万先写交接\n10) 调工具参数必须是合法 JSON；长中文先简化。' },
    'spine-address-book': { body: '【地址簿】旧核心\n\n【思维循环】\n我的个人阅读顺序 {{cardUri}} 原文。' },
    'bili-materials': { body: '【资料】旧核心' },
    'other-custom': { title: '主人自己的段', body: '不该被动的自定义段' },
  };
  const oldStore = { version: 4, registryVersion: 39, layout: { ...oldLayout, qq: [...oldLayout.qq, 'other-custom'] }, segments: oldSegs, defaults: {}, languageMode: { qq: 'scene' } };
  fs.writeFileSync(promptModulesPath(roleDir), `${JSON.stringify(oldStore, null, 2)}\n`, 'utf8');
  const external = path.join(tmp, 'external-backup');
  const dry = migrateRolePrompt({ roleDir, backupDir: external, apply: false });
  ok(dry.ok && dry.dryRun && dry.from === 39 && dry.to === REGISTRY_VERSION && !fs.existsSync(path.join(roleDir, 'backups')), '预演：只读、不写备份/不写盘');
  ok(dry.entries.length === 6 && dry.entries.find((e) => e.id === 'qq-tools')?.oldLength > 0, '预演列出 6 段旧覆盖及旧长度');
  ok(JSON.parse(fs.readFileSync(promptModulesPath(roleDir), 'utf8')).registryVersion === 39, '预演后文件未改');
  const applied = migrateRolePrompt({ roleDir, backupDir: external, apply: true });
  ok(applied.ok && !applied.dryRun && applied.from === 39 && applied.to === REGISTRY_VERSION, '应用迁移：39 → 最新');
  ok(applied.backups.roleBackup && fs.existsSync(applied.backups.roleBackup) && applied.backups.externalBackup && fs.existsSync(applied.backups.externalBackup), '角色内 + 外部双备份存在');
  ok(JSON.stringify(JSON.parse(fs.readFileSync(applied.backups.roleBackup, 'utf8'))) === JSON.stringify(oldStore), '角色内备份是写前原文（逐字同）');
  ok(fs.existsSync(path.join(roleDir, 'prompt-modules.v39.bak')), '原有写前 prompt-modules.v39.bak 保留');
  const migrated = readPromptModules(roleDir);
  eq(migrated.registryVersion, REGISTRY_VERSION, '写回 registry 最新');
  ok(migrated.layout.wechat.length > 20 && migrated.layout.wechat.includes('wechat-tools'), '补微信默认布局');
  for (const id of ['main-head', 'qq-tools', 'qq-checklist', 'main-checklist', 'spine-address-book', 'bili-materials']) ok(!migrated.segments[id], `核心覆盖 ${id} 已换新默认（不残留旧 body）`);
  ok(migrated.segments['other-custom']?.body === '不该被动的自定义段', '其它自定义段原样保留');
  ok(migrated.segments['p74-keep-qq-mailbox']?.body === '4) 我留意我的主循环给我的信。', 'QQ 个人补充原样移到非核心自定义段');
  ok(migrated.segments['p74-keep-main-json-args']?.body === '10) 调工具参数必须是合法 JSON；长中文先简化。', '主循环 JSON 参数个人补充原样保留');
  ok(migrated.segments['p74-keep-thought-loop']?.body === '【思维循环】\n我的个人阅读顺序 {{cardUri}} 原文。', '思维循环个人补充原样保留（含旧占位符不渲染进核心）');
  ok(migrated.layout.qq.includes('p74-keep-qq-mailbox') && migrated.layout.main.includes('p74-keep-main-json-args') && migrated.layout.wechat.includes('p74-keep-thought-loop'), '个人补充段挂在非核心指针位置（各面对应布局末尾）');
  ok(migrated.segments['qq-tools'] === undefined && migrated.segments['main-checklist'] === undefined, '旧核心口径不再留在提示词注入层');
  const afterOnce = fs.readFileSync(promptModulesPath(roleDir), 'utf8');
  const again = migrateRolePrompt({ roleDir, backupDir: external, apply: true });
  ok(again.ok && again.alreadyCurrent === true && fs.readFileSync(promptModulesPath(roleDir), 'utf8') === afterOnce, '再次运行幂等：alreadyCurrent，文件不再变');
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}
console.log(`\n${failures ? '❌' : '✅'} test-prompt-p74: ${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
