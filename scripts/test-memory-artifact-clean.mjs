#!/usr/bin/env node
/**
 * test-memory-artifact-clean.mjs —— P58-memory-fix1：记忆正文里的工具包装标签一律剥掉再落盘。
 *
 * 现象（2026-12-07～12-08）：她写长时/关键记忆连着两天失败，报 MEMORY_ARTIFACT「正文里混进了工具调用标签」。
 * 根因：模型偶尔把 `<parameter name="review">…</review>` 这种**传输残留**一起写进参数值，
 *       旧逻辑一律拒绝，于是记忆永远存不进去。
 * 修法：写入前 stripTextArtifacts 剥掉包装标签；隐私扫描照做（密钥/证件/住址仍然拦）。
 *
 * 钉住：
 *  1. stripTextArtifacts 能剥开/闭合/未闭合/多种标签，正常文本一个字不改；
 *  2. 长时、关键、关键评论三条写入路径落盘后都不含 `<parameter`/`</review>`；
 *  3. 只剩下标签的正文 → MEMORY_EMPTY（不是继续存一条空记忆）；
 *  4. 隐私红线不受影响：带密钥的正文仍报 MEMORY_PRIVACY；
 *  5. 普通正文原样保存（不误伤）。
 *
 * 不联网、不写项目 data/；临时根只用 %TEMP%/genzai-*。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendLongMemory, appendKeyMemory } from '../src/memory-write-service.js';
import { readLongTerm, readCritical, readCriticalComments, appendCriticalComment } from '../src/memory-v2.js';
import { scanMemoryText, stripTextArtifacts } from '../src/character-home-guard.js';

let failures = 0;
function ok(condition, label, extra = '') {
  if (condition) console.log(`✓ ${label}`);
  else { failures += 1; console.error(`✗ ${label}${extra ? ` ${extra}` : ''}`); }
}

const roots = [];
function tempRoot(tag = 'artifact') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-${tag}-`));
  if (!dir.startsWith(os.tmpdir())) throw new Error(`临时目录越界：${dir}`);
  roots.push(dir);
  return dir;
}

// ── 1. stripTextArtifacts ──────────────────────────────────────────────────
{
  ok(stripTextArtifacts('<parameter name="review">今天下雨</parameter>') === '今天下雨', '剥开/闭合标签', JSON.stringify(stripTextArtifacts('<parameter name="review">今天下雨</parameter>')));
  ok(stripTextArtifacts('今天下雨</review>') === '今天下雨', '剥未闭合的尾巴标签');
  ok(stripTextArtifacts('<function_calls><antml:parameter name="x">正文</antml:parameter></function_calls>') === '正文', '剥 function_calls/antml 包装');
  const multi = stripTextArtifacts('第一行\n</parameter>\n第二行');
  ok(!/<parameter|<\/parameter>/.test(multi) && multi.includes('第一行') && multi.includes('第二行'), '多行里夹的标签剥掉、两行正文都在', JSON.stringify(multi));
  const plain = '她说话短、软，不像汇报。';
  ok(stripTextArtifacts(plain) === plain, '正常中文一个字不改');
  ok(stripTextArtifacts('3 < 5 且 7 > 6') === '3 < 5 且 7 > 6', '普通小于/大于号不误伤');
  ok(stripTextArtifacts('') === '', '空串返回空串');
}

// ── 2. 三条写入路径都不留标签 ──────────────────────────────────────────────
{
  const dir = tempRoot('long');
  const dirty = '<parameter name="review">今天她第一次自己把白饭吃完</parameter><parameter name="thought">我有点想笑</parameter>';
  const long = appendLongMemory(dir, { title: '吃饭', review: dirty, thought: '想笑</thought>' }, { source: 'model' });
  ok(long.ok === true, '长时记忆能写进去（不再报 MEMORY_ARTIFACT）', JSON.stringify(long).slice(0, 160));
  const list = readLongTerm(dir, { limit: 5 });
  const saved = list.find((item) => item.id === long.entry?.id) || list[0];
  const body = `${saved?.review || ''}\n${saved?.thought || ''}`;
  ok(!/<parameter|<\/review>|<\/thought>|antml:/i.test(body), '长时落盘后不含包装标签', body);
  ok(body.includes('白饭') && body.includes('想笑'), '标签里的正文被保留', body);

  const key = appendKeyMemory(dir, {
    category: 'highlights', title: '第一碗白饭',
    summary: '<parameter name="summary">她把饭吃完了</parameter>',
    story: '我站在门口看</parameter>',
  }, { source: 'model' });
  ok(key.ok === true, '关键记忆能写进去', JSON.stringify(key).slice(0, 160));
  const entry = readCritical(dir, key.entry?.id);
  const keyText = `${entry?.summary || ''}\n${entry?.story || ''}`;
  ok(!/<parameter|<\/review>|antml:/i.test(keyText), '关键落盘后不含包装标签', keyText);
  ok(keyText.includes('饭吃完了') && keyText.includes('站在门口'), '关键正文被保留', keyText);

  const comment = appendCriticalComment(dir, { id: key.entry?.id, text: '补一句</parameter>', author: '她' });
  ok(Boolean(comment), '关键评论能写进去');
  const comments = readCriticalComments(dir)[key.entry?.id] || [];
  ok(comments.every((item) => !/<parameter|<\/parameter>|<\/review>/i.test(item.text)), '关键评论不含包装标签', JSON.stringify(comments));
  ok(comments.some((item) => item.text.includes('补一句')), '评论正文被保留');
}

// ── 3. 只剩标签 → MEMORY_EMPTY；隐私仍拦 ────────────────────────────────────
{
  const onlyTags = scanMemoryText('<parameter name="review"></parameter>');
  ok(onlyTags && onlyTags.code === 'MEMORY_EMPTY', '只剩标签 → MEMORY_EMPTY（不存空记忆）', JSON.stringify(onlyTags));
  const secret = scanMemoryText('正文 <parameter name="review">我的 key 是 sk-1234567890abcdef1234567890abcdef</parameter>');
  ok(secret && secret.code === 'MEMORY_PRIVACY', '剥标签后隐私扫描仍然拦密钥', JSON.stringify(secret).slice(0, 160));
  const normal = scanMemoryText('今天她学会了先看台账再说话。');
  ok(normal === null, '正常正文通过扫描');
}

for (const dir of roots) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

if (failures) {
  console.error(`\n✗ test-memory-artifact-clean 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✓ test-memory-artifact-clean 通过（剥包装标签 / 三条写入路径 / 隐私不放松）');
