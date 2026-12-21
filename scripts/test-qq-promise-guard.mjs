#!/usr/bin/env node
/**
 * P52-R5：QQ 口头承诺守卫。
 *
 * 钉住：detectPromise 5 个固定夹具 + 动作型“我让/派/叫…去看/查/弄/写/做” + 排除
 *       （寒暄/去睡/吃饭/纯问句/引用/道别/“我让你/您去看”）；
 *       close 拦截只对 QQ 主人私聊；promiseGuard:false / 群聊 / 已 ask/信箱 / 第二次 close 放行；
 *       两处检测（记录 self 消息 + close）共用同一 helper；信箱同文本/refs 去重；
 *       配置默认开、schema 可关、路由把 hint 回给模型。
 * 运行：node scripts/test-qq-promise-guard.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  detectPromise, promiseGuardMailText, promiseGuardRef, isPromiseGuardMail,
  promiseGuardSignature, shouldBlockPromiseClose,
} from '../src/qq-promise.js';
import { sendMailbox, listMailbox } from '../src/subsystems/mailbox.js';
import { DEFAULT_CONFIG } from '../src/config-defaults.js';
import { readBridgeSource } from './lib/bridge-src.mjs';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const root = path.resolve('.');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

// ── 1. 5 个固定夹具 + 常用承诺 ─────────────────────────────────────────────
const HITS = [
  ['等我看完这条跟你说', '等我看完'],
  ['回头我弄', '回头'],
  ['稍后告诉你', '稍后'],
  ['我去查一下', '我去查'],
  ['待会儿说', '待会儿'],
  ['一会儿我给你发', '一会儿'],
  ['看完跟你讲', '看完跟你讲'],
  ['我弄完就去', '我弄完'],
  ['弄好了叫你', '弄好了'],
  ['等我弄完就去', '等我弄'],
  ['等我查一下再回你', '我查一下'],
  // P52-F2：动作型承诺（我让/派/叫 + 16 字内动作）。
  ['我让 B站 去看看', '让B站去看看'],
  ['得让 B站 那边去看', '让B站那边去看'],
  ['派 B站 去看', '派B站去看'],
  ['叫 B站 去查一下', '叫B站去查'],
];
for (const [text, phrase] of HITS) {
  const r = detectPromise(text);
  ok(r.hit === true && r.phrase === phrase, `命中：${text} → ${phrase}（${r.phrase}）`);
  ok(r.phrase.length <= 20, `短语 ≤20 字：${r.phrase}`);
}

// ── 2. 排除：寒暄/去睡/去吃饭/纯问句/引用/道别 ────────────────────────────
const MISSES = [
  '早安',
  '晚安，去睡了',
  '我去吃饭了',
  '我先去忙了',
  '你一会儿有空吗？',
  '一会儿有空吗？',
  '他说“等我一下”',
  '「回头我弄」是引用的',
  '> 等我一下',
  '等我一下',
  '等我一会儿',
  '等我一下，我去拿',
  // P52-F2：让对方做 / 引用 / 纯问句 / 只有“我让”没动作，都不算。
  '我让你去看看',
  '让你去看',
  '他说‘我让 B站 去看’',
  '> 我让 B站 去看看',
  '我让 B站 去看看？',
  '我让 B站 那边处理一下',
  '回头见',
  '哈哈',
  '好的',
  '在吗',
  '',
];
for (const text of MISSES) {
  const r = detectPromise(text);
  ok(r.hit === false, `排除：${text || '（空）'}`, r.phrase);
}
ok(detectPromise('早安，等我弄完就去').hit === true, '寒暄 + 承诺仍命中');
ok(detectPromise('等我看完再跟你说，好吗？').hit === true, '承诺 + 反问仍命中');
ok(detectPromise('我让 B站 去看看，好吗？').hit === true, '动作型承诺 + 承接问句仍命中');
ok(detectPromise('我让 B站 去看看？').hit === false, '动作型纯问句不命中');

// ── 3. close 拦截判定（只 QQ 主人私聊；开关/群聊/已上报/第二次放行）──────
const lastSelf = { text: '等我看完这条跟你说', time: Date.now() };
const base = { enabled: true, key: 'private:10001', ownerQQ: '10001', lastSelf };
const hit = shouldBlockPromiseClose(base);
ok(hit.block === true && hit.code === 'QQ_PROMISE_UNREPORTED', '主人私聊命中 → 拦');
ok(hit.phrase === '等我看完', '拦截带短语');
ok(hit.hint.includes('等我看完') && hit.hint.includes('home_command') && hit.hint.includes('ask'), 'hint 是大白话且给 ask 出口');
ok(hit.error.includes('先 home_command(ask)') || hit.error.includes('先 home_command'), 'error 说明先问主循环');
ok(shouldBlockPromiseClose({ ...base, enabled: false }).block === false, 'promiseGuard:false 不拦');
ok(shouldBlockPromiseClose({ ...base, key: 'group:9' }).block === false, '群聊不拦');
ok(shouldBlockPromiseClose({ ...base, key: 'private:20002' }).block === false, '普通私聊不拦');
ok(shouldBlockPromiseClose({ ...base, hasAskOrMail: true }).block === false, '本轮已 ask/发过信箱 → 放行');
ok(shouldBlockPromiseClose({ ...base, skipped: true }).block === false, '同一 messageId 第二次 close → 放行');
ok(shouldBlockPromiseClose({ ...base, lastSelf: { text: '今天风大' } }).block === false, '没有承诺不拦');
ok(shouldBlockPromiseClose({ ...base, lastSelf: null }).block === false, '没有 self 消息不拦');
ok(shouldBlockPromiseClose({ ...base, ownerQQ: '' }).block === false, '没有 ownerQQ 不拦');

// 签名：messageId 优先；self 消息无 messageId 时用文本哈希，稳定可比。
const sigA = promiseGuardSignature({ messageId: '123', text: 'x' });
const sigB = promiseGuardSignature({ seq: 7, text: 'x' });
const sigC = promiseGuardSignature({ text: '等我看完' });
const sigD = promiseGuardSignature({ text: '等我看完' });
ok(sigA === 'mid:123', 'messageId 签名');
ok(sigB === 'seq:7', 'seq 签名');
ok(sigC === sigD && sigC.startsWith('txt:'), '文本签名稳定');

// ── 4. 信箱：两处检测同文本只留一封，refs 去重 ──────────────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-qq-promise-'));
try {
  const key = 'private:10001';
  const phrase = '等我看完';
  const text = promiseGuardMailText(phrase, key);
  ok(text.includes('承诺未报') && text.includes(key) && text.includes(phrase), '守卫短信带短语/key');
  const ref = promiseGuardRef({ key, phrase });
  ok(ref.startsWith('promise-guard:') && ref.includes(key) && ref.includes(phrase), '守卫 ref 可识别');
  const first = sendMailbox(tmp, { from: 'qq', to: 'main', kind: 'note', text, refs: [ref] });
  const second = sendMailbox(tmp, { from: 'qq', to: 'main', kind: 'note', text, refs: [ref, 'mid:123'] });
  ok(first.ok === true && first.merged === false, '第一次留信');
  ok(second.ok === true && second.merged === true, '第二次同文本合并（不新增一封）');
  const items = listMailbox(tmp, { to: 'main', scope: 'all' }).items.filter((item) => item.text === text);
  ok(items.length === 1, '信箱里只有一封');
  ok(items[0].mergedCount === 1, '合并计数 +1');
  ok(isPromiseGuardMail(items[0]) === true, '守卫信可被识别');
  ok(items[0].refs.filter((r) => r === ref).length === 1, 'refs 不重复');
  ok(items[0].refs.includes('mid:123'), 'refs 合并 messageId');
  const normal = sendMailbox(tmp, { from: 'qq', to: 'main', text: '普通留言' });
  ok(isPromiseGuardMail(normal.message) === false, '普通留言不算守卫信');
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

// ── 5. 两处检测接线：记录 self 消息 + close 共用 detectPromise/守卫 ──────
const bridge = readBridgeSource();
const recordChunk = bridge.slice(bridge.indexOf('function recordShortTermEvent'), bridge.indexOf('function recordMemoryInboxEvent'));
ok(recordChunk.includes('detectPromise(text)'), '记录 self 消息时检测承诺');
ok(recordChunk.includes('notePromiseUnreported'), '记录钩子用现有信箱留信');
ok(recordChunk.includes('hasAskOrMailThisTurn'), '记录钩子先查本轮是否已 ask/信箱');
const closeChunk = bridge.slice(bridge.indexOf('function closeConversationV2'), bridge.indexOf('function noteClosureReopenV2'));
ok(closeChunk.includes('shouldBlockPromiseClose'), 'close 用同一守卫');
ok(closeChunk.includes('promiseGuardSkipMessageId'), '第二次 close 用 skip 放行');
ok(closeChunk.includes('notePromiseUnreported'), 'close 同时留信');
ok(DEFAULT_CONFIG.socialV2.promiseGuard === true, '默认树 promiseGuard 开');
ok(bridge.includes('cfg.socialV2.promiseGuard = cfg.socialV2.promiseGuard !== false'), '桥接归一默认开');
ok(bridge.includes('isPromiseGuardMail(item)'), '已上报检测排除守卫自己留的信');
ok(bridge.includes("action === 'ask'") === false || read('src/bridge/routes/subsystems.js').includes('state.lastAskAt'), 'ask 成功记 lastAskAt');
const route = read('src/bridge/routes/subsystems.js');
ok(route.includes('state.lastAskAt = Date.now()') && route.includes('state.lastAskKey'), 'home_command(ask) 写 lastAskAt/lastAskKey');
const closeRoute = read('src/bridge/routes/social-v2-read.js');
ok(closeRoute.includes('hint: error?.hint') && closeRoute.includes('nextStep: error?.nextStep'), 'close 路由把 hint/nextStep 回给模型');

// 配置/模板/schema
const example = JSON.parse(read('config.example.json'));
ok(example.socialV2?.promiseGuard === true, 'config.example 默认开');
ok(read('plugins/dsh-genzai-sim-agi/src-ui/05-schema.js').includes('socialV2.promiseGuard'), 'schema 有开关');
ok(read('scripts/test-config-keys.mjs').includes("'socialV2.promiseGuard'"), '配置键白名单已覆盖');

if (failures) {
  console.error(`\n❌ test-qq-promise-guard 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-qq-promise-guard 通过');
