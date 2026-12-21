// @domain config-security,bridge
// 微信 `wechat` 块（P73-S1）：默认值逐条对主人拍板、深度冻结、归一（缺省/脏值/越界/未知键）、
// 与唯一真源（src/config-defaults.js → config.example.json）同步；消费共用 config-cases.json。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_WECHAT_CONFIG, normalizeWechatConfig, normalizeWechatIdList, normalizeWechatNameList } from '../src/wechat/config.js';
import { DEFAULT_CONFIG, readDefaultConfig } from '../src/config-defaults.js';
import { flattenLeaves } from './check-config-keys.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = path.join(ROOT, 'scripts', 'fixtures', 'wechat');
let checks = 0;
const ok = (cond, message) => { checks += 1; assert.ok(cond, message); };
const eq = (a, b, message) => { checks += 1; assert.deepEqual(a, b, message); };

// ── 默认值逐条对 §1 ───────────────────────────────────────────────────────
{
  eq(DEFAULT_WECHAT_CONFIG.admin, [], '管理员列表预留多管理员，缺省空（由运行时配置填入主人微信 id）');
  eq(DEFAULT_WECHAT_CONFIG.allow, { private: [], groups: [] }, '白名单缺省空（只服务主人和白名单）');
  eq(DEFAULT_WECHAT_CONFIG.deny, { users: [] }, '黑名单缺省空');
  ok(DEFAULT_WECHAT_CONFIG.group.requireAt === true, '群聊默认必须直接点名（requireAt=true）');
  eq(DEFAULT_WECHAT_CONFIG.group.names, [], '自我昵称缺省空');
  eq(DEFAULT_WECHAT_CONFIG.group.aliases, [], '别名缺省空');
  eq(DEFAULT_WECHAT_CONFIG.group.freeChat, { enabled: false, chance: 0.06, cooldownSec: 30, maxRepliesPerMinute: 10 },
    '自由插话默认关；概率 0.06、冷却 30s、每分钟 10 条');
  ok(DEFAULT_WECHAT_CONFIG.send.backgroundFirst === true, '后台优先默认开');
  ok(DEFAULT_WECHAT_CONFIG.send.splitReplies === true, '分条默认开');
  eq([DEFAULT_WECHAT_CONFIG.send.maxBubbles, DEFAULT_WECHAT_CONFIG.send.maxCharsPerBubble,
    DEFAULT_WECHAT_CONFIG.send.minIntervalMs, DEFAULT_WECHAT_CONFIG.send.maxIntervalMs,
    DEFAULT_WECHAT_CONFIG.send.perChatPerMinute, DEFAULT_WECHAT_CONFIG.send.globalPerMinute],
  [4, 180, 800, 2200, 6, 20], '分条/节奏/限频默认值');
  eq(DEFAULT_WECHAT_CONFIG.send.outbox, { maxAttempts: 3, retryBaseMs: 2000, maxAgeMs: 600000 }, 'outbox 默认重试 3 次');
  eq(DEFAULT_WECHAT_CONFIG.helper, {
    autoStart: true, pythonPath: 'python', startTimeoutMs: 15000, healthIntervalMs: 10000,
    healthTimeoutMs: 1500, restartBackoffMs: 3 * 1000, maxRestarts: 3,
  }, '小助手默认自动启动与超时/健康间隔');
  ok(DEFAULT_WECHAT_CONFIG.moments.read === true && DEFAULT_WECHAT_CONFIG.moments.manualLike === true
    && DEFAULT_WECHAT_CONFIG.moments.manualComment === true, '朋友圈读取/手动点赞/手动评论默认开');
  ok(DEFAULT_WECHAT_CONFIG.moments.manualPublish === false && DEFAULT_WECHAT_CONFIG.moments.publish.enabled === false,
    '手动发布与 publish 总闸默认关');
  eq(DEFAULT_WECHAT_CONFIG.moments.autoLike, { enabled: false, maxPerDay: 3 }, '自动点赞默认关、建议上限 3/天');
  eq(DEFAULT_WECHAT_CONFIG.moments.autoComment, { enabled: false, maxPerDay: 2 }, '自动评论默认关、建议上限 2/天');
  eq(DEFAULT_WECHAT_CONFIG.moments.autoPublish, { enabled: false, maxPerDay: 1 }, '自动发朋友圈默认关、建议上限 1/天');
  eq(DEFAULT_WECHAT_CONFIG.voice.asr, { enabled: false, provider: '', model: '', keyRef: '' }, 'ASR 默认关、配置留空');
  eq(DEFAULT_WECHAT_CONFIG.voice.tts, { enabled: false, provider: '', model: '', voice: '', keyRef: '' }, 'TTS 默认关、配置留空');
  eq(DEFAULT_WECHAT_CONFIG.stickers, { semantic: true, autoCollect: false }, '表情语义选图默认开、自动收藏默认关');
}

// ── 冻结与唯一真源同步 ────────────────────────────────────────────────────
{
  ok(Object.isFrozen(DEFAULT_WECHAT_CONFIG) && Object.isFrozen(DEFAULT_WECHAT_CONFIG.send.outbox)
    && Object.isFrozen(DEFAULT_WECHAT_CONFIG.moments.autoLike) && Object.isFrozen(DEFAULT_WECHAT_CONFIG.group.names),
    '默认值（含嵌套）深度冻结');
  const before = JSON.stringify(DEFAULT_WECHAT_CONFIG);
  const copy = normalizeWechatConfig({});
  copy.group.freeChat.enabled = true;
  copy.admin.push('wxid_evil');
  ok(JSON.stringify(DEFAULT_WECHAT_CONFIG) === before, '归一返回独立对象，改它不会污染默认值');
  const fromTree = readDefaultConfig();
  eq(fromTree.wechat, DEFAULT_WECHAT_CONFIG, 'src/config-defaults.js 的 wechat 段等于 DEFAULT_WECHAT_CONFIG');
  ok(fromTree !== DEFAULT_CONFIG && JSON.stringify(DEFAULT_CONFIG.wechat) === JSON.stringify(DEFAULT_WECHAT_CONFIG),
    'DEFAULT_CONFIG.wechat 同源且 readDefaultConfig 返回副本');
  const example = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8'));
  eq(example.wechat, DEFAULT_WECHAT_CONFIG, 'config.example.json 的 wechat 段与默认值一致（由 gen-config-example 生成）');
  eq(flattenLeaves(example.wechat).sort(), flattenLeaves(DEFAULT_WECHAT_CONFIG).sort(), '示例 wechat 键集与默认值键集完全一致');
  const template = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'config-example.template.json'), 'utf8'));
  ok(template.wechat && typeof template.wechat === 'object' && !('_comment' in example.wechat),
    '模板有 wechat 段与分段说明，产物不含 _comment');
  const wechatKeysInExample = flattenLeaves(example).filter((key) => key.startsWith('wechat.'));
  ok(wechatKeysInExample.length === flattenLeaves(DEFAULT_WECHAT_CONFIG).length
    && wechatKeysInExample.every((key) => key.startsWith('wechat.')), '示例叶子键都挂在 wechat.* 下且数量等于默认值叶子数');
}

// 归一后的固定形状（键集）——递归比较，任何未知键残留都会失败。
function assertSameShape(actual, expected, where = '') {
  const a = Object.keys(actual).sort();
  const b = Object.keys(expected).sort();
  checks += 1;
  assert.deepEqual(a, b, `形状/键集应与默认值一致：${where || '(root)'}`);
  for (const key of b) {
    if (expected[key] && typeof expected[key] === 'object' && !Array.isArray(expected[key])) {
      assertSameShape(actual[key], expected[key], where ? `${where}.${key}` : key);
    }
  }
}
function assertSubset(actual, expected, where = '') {
  for (const [key, value] of Object.entries(expected)) {
    const here = where ? `${where}.${key}` : key;
    checks += 1;
    assert.ok(Object.prototype.hasOwnProperty.call(actual, key), `归一结果缺少 ${here}`);
    if (value && typeof value === 'object' && !Array.isArray(value)) assertSubset(actual[key], value, here);
    else assert.deepEqual(actual[key], value, `${here} 归一无预期`);
  }
}

// ── 共用夹具 config-cases.json ─────────────────────────────────────────────
{
  const cases = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'config-cases.json'), 'utf8'));
  ok(Array.isArray(cases.cases) && cases.cases.length >= 5, 'config-cases 夹具存在');
  for (const item of cases.cases) {
    const actual = normalizeWechatConfig(item.input);
    assertSameShape(actual, DEFAULT_WECHAT_CONFIG);
    if (item.expectDefaults) eq(actual, DEFAULT_WECHAT_CONFIG, `${item.id}：应与默认值深相等`);
    if (item.expectSubset) assertSubset(actual, item.expectSubset);
    // 归一幂等：对归一结果再归一不变。
    eq(normalizeWechatConfig(actual), actual, `${item.id}：归一幂等`);
  }
}

// ── 额外边界（JSON 表达不了的 NaN/Infinity/负数/取整）────────────────────────
{
  for (const dirty of [undefined, null, 0, 'wechat', [], true]) {
    eq(normalizeWechatConfig(dirty), DEFAULT_WECHAT_CONFIG, `脏顶层输入回默认：${String(dirty)}`);
  }
  const r = normalizeWechatConfig({
    admin: 'wxid_a  wxid_b,wxid_a',
    group: { freeChat: { chance: Number.NaN, cooldownSec: Infinity, maxRepliesPerMinute: 'abc' } },
    send: { maxBubbles: 1.4, maxCharsPerBubble: 1e9, minIntervalMs: 2200, maxIntervalMs: 800, outbox: { maxAttempts: 0 } },
  });
  eq(r.admin, ['wxid_a', 'wxid_b'], '字符串名单按空白/逗号拆并去重');
  ok(r.group.freeChat.chance === 0.06 && r.group.freeChat.cooldownSec === 30 && r.group.freeChat.maxRepliesPerMinute === 10,
    'NaN/Infinity/非数字回到默认值');
  ok(r.send.maxBubbles === 1 && r.send.maxCharsPerBubble === 2000 && r.send.minIntervalMs === 2200 && r.send.maxIntervalMs === 2200,
    '取整/夹紧/间隔写反时上限抬到下限');
  ok(r.send.outbox.maxAttempts === 1, 'outbox.maxAttempts 最小 1');
  eq(normalizeWechatIdList(['wxid_ok', 'bad:colon', 'wxid_ok']), ['wxid_ok'], 'normalizeWechatIdList 丢脏项去重');
  eq(normalizeWechatIdList({ bad: true }), [], 'normalizeWechatIdList 非数组/字符串回空');
  eq(normalizeWechatNameList('@阿助，小助手'), ['阿助', '小助手'], 'normalizeWechatNameList 去前导 @、按逗号拆');
  eq(normalizeWechatNameList(['小 助 手', '小助手']), ['小 助 手'], '名字去重忽略空白');
}

console.log(`✅ test-wechat-config 通过（${checks} 项断言）`);
