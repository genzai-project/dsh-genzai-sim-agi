#!/usr/bin/env node
// @domain work
// @fast
/**
 * test-work-ledger-reuse.mjs —— P75-R6 / D5-BP74-07：工作台账复用已有条目不误改 kind，done→open 标 reopened。
 * 临时角色目录；不碰真实 data/。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  LEDGER_KINDS, parseCheckpointChanges, mutateWorkLedger, readWorkLedger, renderWorkLedgerBlock, ledgerPath,
} from '../src/work-ledger.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-r6-work-ledger-'));
const t0 = 1_800_000_000_000;

try {
  // 1) parseCheckpointChanges：只有显式合法 kind 才标 kindExplicit；缺省/非法仍给新条目默认 todo
  for (const missing of [undefined, null, '', '   ']) {
    const parsed = parseCheckpointChanges({ op: 'add', text: 'x', kind: missing });
    assert.equal(parsed.kind, 'todo', '缺省/空 kind 对新条目仍默认 todo');
    assert.equal(parsed.kindExplicit, false, `缺省/空 kind 不算显式（${JSON.stringify(missing)}）`);
  }
  for (const bad of ['bogus', 'todos', 'agreement2', 123, {}, 'todo-ish']) {
    const parsed = parseCheckpointChanges({ op: 'add', text: 'x', kind: bad });
    assert.equal(parsed.kind, 'todo');
    assert.equal(parsed.kindExplicit, false, `非法 kind 不算显式：${JSON.stringify(bad)}`);
  }
  for (const kind of LEDGER_KINDS) {
    const parsed = parseCheckpointChanges({ op: 'add', text: 'x', kind });
    assert.equal(parsed.kind, kind);
    assert.equal(parsed.kindExplicit, true, `合法 kind 显式：${kind}`);
  }
  assert.equal(parseCheckpointChanges({ op: 'add', text: 'x', kind: '  AGREEMENT ' }).kind, 'agreement', '合法 kind 大小写/空白归一');

  // 2) 新建条目：有/无 kind 的行为不变
  const fresh = mutateWorkLedger(root, { op: 'add', text: '新待办，不带 kind' }, { now: t0 });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.reopened, false, '新建条目标 reopened:false');
  assert.equal(fresh.items.find((it) => it.text === '新待办，不带 kind').kind, 'todo');
  const created = mutateWorkLedger(root, { op: 'add', text: '约定：先备份再改', kind: 'agreement' }, { now: t0 + 1 });
  assert.equal(created.ok, true);
  assert.equal(created.items.find((it) => it.text === '约定：先备份再改').kind, 'agreement');
  mutateWorkLedger(root, { op: 'add', text: '承诺：今晚给答复', kind: 'promise' }, { now: t0 + 2 });
  mutateWorkLedger(root, { op: 'add', text: '未决：要不要换图', kind: 'note' }, { now: t0 + 3 });

  // 3) 复用已有条目：不传/传空/传非法 kind 不覆盖 agreement/promise/note
  for (const missing of [undefined, '', 'bogus', 0]) {
    const again = mutateWorkLedger(root, { op: 'add', text: '约定：先备份再改', ...(missing === undefined ? {} : { kind: missing }) }, { now: t0 + 10 });
    assert.equal(again.ok, true);
    assert.equal(again.reopened, false, 'open 条目复用不标 reopened');
    assert.equal(again.items.find((it) => it.text === '约定：先备份再改').kind, 'agreement', `复用不带/非法 kind（${JSON.stringify(missing)}）保留 agreement`);
    assert.equal(again.items.find((it) => it.text === '约定：先备份再改').updatedAt, new Date(t0 + 10).toISOString(), '复用仍刷新 updatedAt');
  }
  const promiseAgain = mutateWorkLedger(root, { op: 'add', text: '承诺：今晚给答复' }, { now: t0 + 11 });
  assert.equal(promiseAgain.items.find((it) => it.text === '承诺：今晚给答复').kind, 'promise', '不传 kind 保留 promise');
  const noteAgain = mutateWorkLedger(root, { op: 'add', text: '未决：要不要换图', kind: 'TODO' }, { now: t0 + 12 });
  assert.equal(noteAgain.items.find((it) => it.text === '未决：要不要换图').kind, 'todo', '显式合法 kind 才覆盖（note→todo）');
  assert.equal(readWorkLedger(root).items.find((it) => it.text === '约定：先备份再改').kind, 'agreement', '未误改的 agreement 已落盘');

  // 4) 显式合法 kind 可更新已有条目
  const changed = mutateWorkLedger(root, { op: 'add', text: '约定：先备份再改', kind: 'promise' }, { now: t0 + 20 });
  assert.equal(changed.ok, true);
  assert.equal(changed.items.find((it) => it.text === '约定：先备份再改').kind, 'promise', '显式合法 kind 更新已有条目 agreement→promise');
  assert.equal(readWorkLedger(root).items.find((it) => it.text === '约定：先备份再改').kind, 'promise');

  // 5) done → 复用(add)：恢复 open、清 doneAt、保留 kind、返回 reopened:true
  const done = mutateWorkLedger(root, { op: 'done', text: '约定：先备份再改', key: 'main' }, { now: t0 + 30 });
  assert.equal(done.ok, true);
  assert.equal(readWorkLedger(root).items.find((it) => it.text === '约定：先备份再改').state, 'done');
  const reopened = mutateWorkLedger(root, { op: 'add', text: '约定：先备份再改', key: 'main' }, { now: t0 + 40 });
  assert.equal(reopened.ok, true);
  assert.equal(reopened.reopened, true, 'done→open 返回 reopened:true');
  const reopenedItem = reopened.items.find((it) => it.text === '约定：先备份再改');
  assert.equal(reopenedItem.state, 'open', '重开后 state=open');
  assert.equal(reopenedItem.doneAt, '', '重开后清 doneAt');
  assert.equal(reopenedItem.kind, 'promise', '重开且不传 kind 不误改原 kind');
  assert.equal(reopened.count, fresh.count + 3, '重开不新增条目');
  assert.equal(readWorkLedger(root).items.find((it) => it.text === '约定：先备份再改').state, 'open');
  assert.equal(renderWorkLedgerBlock(root, 'main').includes('约定：先备份再改'), true, '重开后重新进入未完成块');
  const againOpen = mutateWorkLedger(root, { op: 'add', text: '约定：先备份再改', kind: 'agreement' }, { now: t0 + 50 });
  assert.equal(againOpen.reopened, false, 'open 条目再次复用 reopened:false');
  assert.equal(againOpen.items.find((it) => it.text === '约定：先备份再改').kind, 'agreement', '重开后的条目仍可显式改合法 kind');

  // 6) 重开时显式带合法 kind：kind 更新 + reopened:true 同时生效
  mutateWorkLedger(root, { op: 'done', text: '承诺：今晚给答复' }, { now: t0 + 60 });
  const reopenedWithKind = mutateWorkLedger(root, { op: 'add', text: '承诺：今晚给答复', kind: 'agreement' }, { now: t0 + 70 });
  assert.equal(reopenedWithKind.reopened, true);
  assert.equal(reopenedWithKind.items.find((it) => it.text === '承诺：今晚给答复').kind, 'agreement');
  assert.equal(readWorkLedger(root).items.find((it) => it.text === '承诺：今晚给答复').state, 'open');

  // 7) 其它会话 key 的同文本条目不受影响（隔离仍在）
  mutateWorkLedger(root, { op: 'add', text: '约定：先备份再改', key: 'group:9', kind: 'note' }, { now: t0 + 80 });
  mutateWorkLedger(root, { op: 'add', text: '约定：先备份再改', key: 'main' }, { now: t0 + 81 });
  assert.equal(readWorkLedger(root).items.find((it) => it.key === 'group:9' && it.text === '约定：先备份再改').kind, 'note', '主循环复用不误改群 key 的同文本条目');
  assert.equal(fs.existsSync(ledgerPath(root)), true);

  console.log('✓ test-work-ledger-reuse');
} finally {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}
