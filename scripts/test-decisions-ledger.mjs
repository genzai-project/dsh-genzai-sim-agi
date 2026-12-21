#!/usr/bin/env node
/**
 * test-decisions-ledger.mjs —— P61-R2 决策台账门禁。
 *
 * 为什么需要：主人的原话一旦允许「顺手改一行」，台账就会变成事后合理化。
 * 本门禁钉五件事：
 *   1. 条目 id 唯一、格式 `D-001`，必填字段齐全；
 *   2. 状态只能是 现行 / 部分 / 已废 / 已完成 / 待修；
 *   3. 修订 id 指向已存在的条目（`D-001-a` 的父条目 `D-001` 必须存在）；
 *   4. 判定只能是 原话 / 原话（转引）/ 转述 / 推断；转述/推断原话行要显式标注，
 *      原话（转引）原话行要写明「转引」；只有主人自己打的字才算「原话」。
 *   5. 每条原话的 sha256 固定在 `scripts/decisions-hashes.json`，改正文即红。
 *
 * 用法：
 *   node scripts/test-decisions-ledger.mjs               # 门禁（默认）
 *   node scripts/test-decisions-ledger.mjs --print-hashes # 打印当前原话哈希（新增条目前人工核对用）
 *
 * 新增条目流程：写正文 → --print-hashes 取出新哈希 → 人工核对后写进
 * `scripts/decisions-hashes.json` → 再跑本门禁。不要用脚本自动信任正文。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LEDGER = path.join(ROOT, 'docs', 'DECISIONS.md');
const HASHES = path.join(ROOT, 'scripts', 'decisions-hashes.json');
const PRINT = process.argv.includes('--print-hashes');

const STATUSES = Object.freeze(['现行', '部分', '已废', '已完成', '待修']);
const VERDICTS = Object.freeze(['原话', '原话（转引）', '转述', '推断']);
const FIELDS = Object.freeze(['日期', '原话', '判定', '上下文', '当时的理解', '落地', '状态', '修订']);

const sha256 = (text) => createHash('sha256').update(String(text), 'utf8').digest('hex');

function parseLedger(text) {
  const entries = [];
  let current = null;
  for (const line of String(text).split(/\r?\n/)) {
    const heading = /^## (D-\d{3})\s+(.+?)\s*$/.exec(line);
    if (heading) {
      current = { id: heading[1], title: heading[2], fields: {}, quote: '' };
      entries.push(current);
      continue;
    }
    if (!current) continue;
    const field = /^- (日期|原话|判定|上下文|当时的理解|落地|状态|修订)：(.+?)\s*$/.exec(line);
    if (field) {
      current.fields[field[1]] = field[2];
      if (field[1] === '原话') {
        const quote = /^「(.+?)」/.exec(field[2]);
        if (quote) current.quote = quote[1];
      }
    }
  }
  return entries;
}

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
};

ok(fs.existsSync(LEDGER), '存在 docs/DECISIONS.md');
if (!fs.existsSync(LEDGER)) { console.error('\n1 项失败'); process.exit(1); }

const entries = parseLedger(fs.readFileSync(LEDGER, 'utf8'));
const ids = entries.map((entry) => entry.id);
const uniqueIds = new Set(ids);

ok(entries.length >= 30, `台账条目 ≥30（当前 ${entries.length}）`);
ok(uniqueIds.size === ids.length, '条目 id 唯一',
  ids.filter((id, index) => ids.indexOf(id) !== index).join('、'));
ok(entries.length > 0 && entries[0].id === 'D-001', '第一条是 D-001（主循环不下线）');

const byId = new Map(entries.map((entry) => [entry.id, entry]));
for (const entry of entries) {
  const missing = FIELDS.filter((name) => !entry.fields[name]);
  ok(missing.length === 0, `${entry.id} 必填字段齐全`, missing.join('、'));

  ok(STATUSES.includes(entry.fields['状态']), `${entry.id} 状态合法`, String(entry.fields['状态']));
  ok(VERDICTS.includes(entry.fields['判定']), `${entry.id} 判定合法`, String(entry.fields['判定']));
  ok(entry.quote.length > 0, `${entry.id} 原话行是「…」格式`);

  // 转述/推断必须显式标注；原话（转引）必须写明转引来源。
  const verdict = entry.fields['判定'];
  if (verdict === '转述' || verdict === '推断') {
    ok(entry.fields['原话'].includes(verdict), `${entry.id} 判定为${verdict}时原话行必须显式标注${verdict}`);
  } else if (verdict === '原话（转引）') {
    ok(entry.fields['原话'].includes('转引'), `${entry.id} 判定为原话（转引）时原话行必须写明转引`);
  }

  // 修订：无 / 一串 D-xxx 或 D-xxx-a；父条目必须存在。
  const revision = String(entry.fields['修订'] ?? '');
  if (revision !== '无') {
    const refs = [...revision.matchAll(/D-\d{3}(?:-[a-z])?/g)].map((match) => match[0]);
    ok(refs.length > 0, `${entry.id} 修订不是「无」时要写出条目 id`, revision.slice(0, 40));
    const broken = refs.filter((ref) => !byId.has(ref.slice(0, 5)));
    ok(broken.length === 0, `${entry.id} 修订 id 指向已存在条目`, broken.join('、'));
  }
}

// D-001 的落地必须指向 P61-R10（R10 之后仍应保留这个指针）。
ok(String(byId.get('D-001')?.fields['落地'] ?? '').includes('P61-R10'),
  'D-001 的落地指向 P61-R10');

// 原话哈希：文件必须覆盖且只覆盖现有条目。
const currentHashes = Object.fromEntries(entries.map((entry) => [entry.id, sha256(entry.quote)]));
if (PRINT) {
  console.log(JSON.stringify(currentHashes, null, 2));
  process.exit(failures ? 1 : 0);
}
ok(fs.existsSync(HASHES), '存在 scripts/decisions-hashes.json');
if (fs.existsSync(HASHES)) {
  let fixed = {};
  try { fixed = JSON.parse(fs.readFileSync(HASHES, 'utf8')); } catch { fixed = {}; }
  const missing = ids.filter((id) => typeof fixed[id] !== 'string');
  const extra = Object.keys(fixed).filter((id) => !uniqueIds.has(id));
  ok(missing.length === 0, '哈希表覆盖所有条目', missing.slice(0, 8).join('、'));
  ok(extra.length === 0, '哈希表没有已删除条目的残留', extra.slice(0, 8).join('、'));
  const changed = ids.filter((id) => typeof fixed[id] === 'string' && fixed[id] !== currentHashes[id]);
  ok(changed.length === 0, '原话正文未被改动（sha256 一致）', changed.slice(0, 8).join('、'));
  if (changed.length) {
    console.error('   要改原话：先追加「修订」条目；确需改正文，人工核对后更新 scripts/decisions-hashes.json。');
    for (const id of changed) console.error(`   ${id}: 固定 ${fixed[id]} / 当前 ${currentHashes[id]}`);
  }
}

if (failures) { console.error(`\n${failures} 项失败`); process.exit(1); }
console.log(`\n✅ test-decisions-ledger：${entries.length} 条，状态合法、修订可追溯、原话未被改动。`);
