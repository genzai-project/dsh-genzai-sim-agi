// @domain config-security,bridge
// 微信回复分条（P73-S1）：显式 bubbles[] 优先；自动按句/长度拆且每条 ≤ maxCharsPerBubble、≤ maxBubbles；
// 不丢非空白字符、不改写、不拆坏 URL、不拆断 emoji；空/超限/脏输入带 code/error/hint。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { splitWechatReply } from '../src/wechat/split.js';
import { DEFAULT_WECHAT_CONFIG } from '../src/wechat/config.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = path.join(ROOT, 'scripts', 'fixtures', 'wechat');
let checks = 0;
const ok = (cond, message) => { checks += 1; assert.ok(cond, message); };
const eq = (a, b, message) => { checks += 1; assert.deepEqual(a, b, message); };
const cpLength = (text) => Array.from(text).length;
const stripWs = (text) => text.replace(/\s+/g, '');
const hasLoneSurrogate = (text) => {
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (c >= 0xdc00 && c <= 0xdfff) return true;
  }
  return false;
};
const fails = (result, code, label) => {
  checks += 1;
  assert.equal(result.ok, false, `${label}：应失败`);
  assert.equal(result.code, code, `${label}：code`);
  assert.ok(typeof result.error === 'string' && result.error.length > 0, `${label}：error 非空`);
  assert.ok(typeof result.hint === 'string' && result.hint.length > 0, `${label}：hint 非空`);
};

function textOfInput(input) {
  return typeof input === 'string' ? input : (input && typeof input.text === 'string' ? input.text : '');
}

// ── 共用 split-cases.json ──────────────────────────────────────────────────
{
  const fixture = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'split-cases.json'), 'utf8'));
  ok(Array.isArray(fixture.cases) && fixture.cases.length >= 15, 'split-cases 夹具存在且覆盖边界');
  const D = DEFAULT_WECHAT_CONFIG.send;
  for (const item of fixture.cases) {
    const opts = item.options || {};
    const maxChars = opts.maxCharsPerBubble ?? D.maxCharsPerBubble;
    const maxBubbles = opts.maxBubbles ?? D.maxBubbles;
    const inputBefore = JSON.stringify(item.input);
    const r = splitWechatReply(item.input, opts);
    if (item.expect.ok) {
      ok(r.ok === true, `${item.id}：应成功，实际 ${r.code || ''} ${r.error || ''}`);
      eq(r.bubbles, item.expect.bubbles, `${item.id}：气泡内容`);
      ok(r.source === item.expect.source && r.count === r.bubbles.length, `${item.id}：source/count`);
      ok(r.bubbles.length >= 1 && r.bubbles.length <= maxBubbles, `${item.id}：条数不超过 maxBubbles`);
      for (const b of r.bubbles) {
        ok(typeof b === 'string' && b.length > 0 && b === b.trim(), `${item.id}：每条非空且首尾 trim`);
        ok(cpLength(b) <= maxChars, `${item.id}：每条 ≤ maxCharsPerBubble（${cpLength(b)} ≤ ${maxChars}）`);
      }
      if (item.checkJoin) {
        ok(stripWs(r.bubbles.join('')) === stripWs(textOfInput(item.input)), `${item.id}：去掉边界空白后拼回原文（不丢字、不改写）`);
      }
      for (const url of item.preserveUrls || []) {
        ok(r.bubbles.some((b) => b.includes(url)), `${item.id}：URL 完整保留在某条气泡里`);
        ok(!r.bubbles.some((b) => b !== r.bubbles.find((x) => x.includes(url)) && /^https?:\/\//.test(b)), `${item.id}：没有把 URL 拆成以 http(s):// 开头的碎片`);
      }
    } else {
      fails(r, item.expect.code, item.id);
    }
    ok(JSON.stringify(item.input) === inputBefore, `${item.id}：不修改入参对象/数组`);
  }
}

// ── 默认上限来自配置（不写第二份数字）─────────────────────────────────────
{
  const D = DEFAULT_WECHAT_CONFIG.send;
  ok(D.maxCharsPerBubble === 180 && D.maxBubbles === 4, '默认每条 180 字、最多 4 条');
  const long = '甲'.repeat(D.maxCharsPerBubble + 1);
  const r = splitWechatReply(long);
  ok(r.ok === true && r.bubbles.length === 2 && cpLength(r.bubbles[0]) === D.maxCharsPerBubble && cpLength(r.bubbles[1]) === 1,
    '默认参数：181 字无标点硬切成 180 + 1');
  ok(r.bubbles.join('') === long, '硬切不丢字');
  const five = Array.from({ length: D.maxBubbles + 1 }, (_, i) => String(i).repeat(D.maxCharsPerBubble - 1) + '。').join('');
  fails(splitWechatReply(five), 'WECHAT_TOO_MANY_BUBBLES', '默认上限：5 条 180 字句子超 4 条上限');
  const four = Array.from({ length: D.maxBubbles }, (_, i) => String(i).repeat(D.maxCharsPerBubble - 1) + '。').join('');
  const rf = splitWechatReply(four);
  ok(rf.ok === true && rf.bubbles.length === D.maxBubbles, '恰好 4 条在上限内');
}

// ── 显式气泡：trim/去空/不自动改写 ─────────────────────────────────────────
{
  let r = splitWechatReply({ bubbles: ['  第一句。  ', '第二句！'] });
  ok(r.ok === true && r.source === 'explicit' && r.bubbles.join('|') === '第一句。|第二句！', '显式气泡 trim 后原样采用');
  eq(r, { ok: true, bubbles: ['第一句。', '第二句！'], source: 'explicit', count: 2 }, '显式结果形状固定');
  r = splitWechatReply({ bubbles: ['  ', ''] });
  fails(r, 'WECHAT_EMPTY_REPLY', '显式气泡全是空白');
  r = splitWechatReply({ bubbles: ['一', '二', '三'], text: '备用' }, { maxBubbles: 2 });
  fails(r, 'WECHAT_TOO_MANY_BUBBLES', '显式气泡超上限不回落 text');
  r = splitWechatReply({ bubbles: ['123456789012345'], text: '短备用' }, { maxCharsPerBubble: 10, maxBubbles: 4 });
  fails(r, 'WECHAT_BUBBLE_TOO_LONG', '显式气泡超长不自动改拆、不回落 text');
  r = splitWechatReply({ bubbles: ['一', 2, '三'] }, { maxBubbles: 5 });
  fails(r, 'WECHAT_INVALID_BUBBLES', '显式气泡含非字符串');
  r = splitWechatReply({ bubbles: '不是数组' });
  fails(r, 'WECHAT_INVALID_BUBBLES', 'bubbles 非数组');
  r = splitWechatReply({ bubbles: [], text: ' 只有 text 时自动拆。' }, { maxCharsPerBubble: 20, maxBubbles: 4 });
  ok(r.ok === true && r.source === 'auto' && r.bubbles.length === 1 && r.bubbles[0] === '只有 text 时自动拆。', 'bubbles 全空/空数组时回落到 text 自动拆');
}

// ── 自动拆分：边界与原文保持 ───────────────────────────────────────────────
{
  fails(splitWechatReply(''), 'WECHAT_EMPTY_REPLY', '空字符串');
  fails(splitWechatReply('  \n\r\t  '), 'WECHAT_EMPTY_REPLY', '纯空白');
  fails(splitWechatReply(null), 'WECHAT_INVALID_REPLY', 'null 输入');
  fails(splitWechatReply(['数组']), 'WECHAT_INVALID_REPLY', '数组不是合法回复');
  fails(splitWechatReply({}), 'WECHAT_INVALID_REPLY', '空对象');
  fails(splitWechatReply({ text: 42 }), 'WECHAT_INVALID_REPLY', 'text 非字符串');
  fails(splitWechatReply('你好。', { maxCharsPerBubble: 0 }), 'WECHAT_INVALID_SPLIT_OPTIONS', 'maxCharsPerBubble=0');
  fails(splitWechatReply('你好。', { maxCharsPerBubble: 2001 }), 'WECHAT_INVALID_SPLIT_OPTIONS', 'maxCharsPerBubble 超上限');
  fails(splitWechatReply('你好。', { maxCharsPerBubble: '10' }), 'WECHAT_INVALID_SPLIT_OPTIONS', 'maxCharsPerBubble 字符串');
  fails(splitWechatReply('你好。', { maxBubbles: 0 }), 'WECHAT_INVALID_SPLIT_OPTIONS', 'maxBubbles=0');
  fails(splitWechatReply('你好。', { maxBubbles: 11 }), 'WECHAT_INVALID_SPLIT_OPTIONS', 'maxBubbles 超上限');
  fails(splitWechatReply('你好。', { maxBubbles: 1.5 }), 'WECHAT_INVALID_SPLIT_OPTIONS', 'maxBubbles 非整数');

  // 标点边界：连续问叹、省略号、收尾引号都跟着前一句；英文句点只在句末算断点。
  let r = splitWechatReply('真的吗？！……我不信。”他说。', { maxCharsPerBubble: 8, maxBubbles: 6 });
  ok(r.ok === true && r.bubbles.join('') === '真的吗？！……我不信。”他说。', '连续标点与收尾引号不断在中间');
  ok(r.bubbles.some((b) => b.startsWith('真的吗？！……')) && r.bubbles.some((b) => b.includes('我不信。”')), '句末标点与收尾引号留在本句');
  r = splitWechatReply('Version 3.14 is out. Read more at example.com now!', { maxCharsPerBubble: 18, maxBubbles: 8 });
  ok(r.ok === true && r.bubbles.join(' ').includes('3.14') && !r.bubbles.some((b) => b === '3.' || b === '14'),
    '英文句点不拆小数 3.14');
  ok(stripWs(r.bubbles.join('')) === stripWs('Version 3.14 is out. Read more at example.com now!'), '英文文本不丢词');
  r = splitWechatReply('好呀！！！走起', { maxCharsPerBubble: 4, maxBubbles: 4 });
  ok(r.ok === true && stripWs(r.bubbles.join('')) === '好呀！！！走起', '连续感叹号文本不丢字');
  // 内部空白原样保留（只 trim 气泡首尾）
  r = splitWechatReply('你好  世界。', { maxCharsPerBubble: 30, maxBubbles: 2 });
  ok(r.ok === true && r.bubbles.length === 1 && r.bubbles[0] === '你好  世界。', '内部多空格不改写');
  // 不拆代理对
  r = splitWechatReply('😀😀😀😀😀', { maxCharsPerBubble: 2, maxBubbles: 5 });
  ok(r.ok === true && r.bubbles.every((b) => !hasLoneSurrogate(b) && cpLength(b) <= 2), 'emoji 按码点拆，不产生孤立代理项');
  ok(r.bubbles.join('') === '😀😀😀😀😀', 'emoji 不丢');
}

// ── URL：maxChars 内绝不拆；超过 maxChars 时才退化为硬切并保留全部字符 ──────
{
  const url = 'https://example.com/a?x=1&y=2#frag';
  const text = '前面有很多很多很多很多很多很多很多很多话要讲，然后看 ' + url + ' 后面还有更多更多更多更多更多更多更多更多内容。';
  const r = splitWechatReply(text, { maxCharsPerBubble: 40, maxBubbles: 10 });
  ok(r.ok === true, '带 URL 的长文本可拆');
  ok(r.bubbles.some((b) => b.includes(url)), '完整 URL（含 ? & = #）留在同一条气泡里');
  ok(r.bubbles.filter((b) => b.includes('https://')).length === 1, 'URL 没有被复制或拆成多段');
  ok(r.bubbles.every((b) => cpLength(b) <= 40), '带 URL 时每条仍 ≤ maxChars');
  ok(stripWs(r.bubbles.join('')) === stripWs(text), '带 URL 拆分不丢字');
  ok(r.bubbles.every((b) => b !== url.replace('https://example.com/a?x=1&y=2#frag', 'https://example.com/a?x=1&y=2#fr')), '没有截断 URL 尾部');

  const tiny = splitWechatReply('看 https://example.com/' + 'a'.repeat(50) + ' 吧', { maxCharsPerBubble: 20, maxBubbles: 10 });
  ok(tiny.ok === true && tiny.bubbles.every((b) => cpLength(b) <= 20), '超过每条上限的超长 URL 退化为硬切，仍不超长');
  ok(stripWs(tiny.bubbles.join('')) === stripWs('看 https://example.com/' + 'a'.repeat(50) + ' 吧'), '超长 URL 硬切也不丢字符');

  const normal = splitWechatReply('看看 https://example.com/x 吧', { maxCharsPerBubble: 30, maxBubbles: 4 });
  ok(normal.ok === true && normal.bubbles.join('') === '看看 https://example.com/x 吧', '短文本默认整条保留（含 URL）');
}

// ── 纯函数确定性：重复调用同输入同输出 ────────────────────────────────────
{
  const input = '第一句。第二句！第三句？';
  const a = splitWechatReply(input, { maxCharsPerBubble: 5, maxBubbles: 5 });
  const b = splitWechatReply(input, { maxCharsPerBubble: 5, maxBubbles: 5 });
  eq(a, b, '同输入同参数输出稳定');
}

console.log(`✅ test-wechat-split 通过（${checks} 项断言）`);
