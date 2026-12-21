// R19：留言信箱（主循环可读全部、工作排除、5 条上限、重复合并）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  sendMailbox, listMailbox, markMailboxRead, archiveMailboxEntry,
  mailboxUnreadCount, readMailbox,
} from '../src/subsystems/mailbox.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-mailbox-'));
const chDir = path.join(tmp, 'character');
fs.mkdirSync(chDir, { recursive: true });

try {
  const sent = sendMailbox(chDir, { from: 'qq', to: 'bili', kind: 'note', text: 'B站帮我看下这个视频' });
  ok(sent.ok === true && sent.message.status === 'unread', 'QQ → B站 留言');
  ok(listMailbox(chDir, { to: 'bili', scope: 'to' }).items.length === 1, 'B站 能读自己的');
  ok(listMailbox(chDir, { to: 'qq', scope: 'to' }).items.length === 0, 'QQ 看不到发给 B站 的');
  ok(listMailbox(chDir, { scope: 'all' }).items.length === 1, '主循环能读全部');

  const dup = sendMailbox(chDir, { from: 'qq', to: 'bili', kind: 'note', text: 'B站帮我看下这个视频' });
  ok(dup.ok === true && dup.merged === true, '重复留言合并');
  ok(readMailbox(chDir).items.length === 1 && readMailbox(chDir).items[0].mergedCount === 1, '合并后只有一条');
  ok(mailboxUnreadCount(chDir, 'bili') === 1, '未读数不重复');

  const read = markMailboxRead(chDir, sent.message.id, { reader: 'bili' });
  ok(read.ok === true && read.message.status === 'read', 'B站 标记已读');
  ok(mailboxUnreadCount(chDir, 'bili') === 0, '已读后未读归零');
  const notYours = markMailboxRead(chDir, sent.message.id, { reader: 'qq' });
  ok(notYours.ok === false && notYours.code === 'MAILBOX_NOT_YOURS', '不能读别人的留言');

  const archived = archiveMailboxEntry(chDir, sent.message.id, { reader: 'main' });
  ok(archived.ok === true && archived.message.status === 'archived', '主循环可归档');

  const workSend = sendMailbox(chDir, { from: 'work', to: 'qq', text: 'x' });
  ok(workSend.ok === false && workSend.code === 'MAILBOX_WORK_EXCLUDED', '工作不能发留言');
  const toWork = sendMailbox(chDir, { from: 'qq', to: 'work', text: 'x' });
  ok(toWork.ok === false && toWork.code === 'MAILBOX_WORK_EXCLUDED', '不能发给工作');

  // 每收件人 5 条 unread 上限；不同内容第 6 条拒绝
  for (let i = 0; i < 5; i += 1) {
    const r = sendMailbox(chDir, { from: 'qq', to: 'bili', text: `第 ${i} 条` });
    assert.equal(r.ok, true, r.error);
  }
  const full = sendMailbox(chDir, { from: 'qq', to: 'bili', text: '第 6 条' });
  ok(full.ok === false && full.code === 'MAILBOX_FULL', '第 6 条未读被拒绝');
  ok(mailboxUnreadCount(chDir, 'bili') === 5, '上限保持 5 条');

  const badKind = sendMailbox(chDir, { from: 'bili', to: 'qq', kind: 'nope', text: 'x' });
  ok(badKind.ok === true && badKind.message.kind === 'note', '未知 kind 回退 note');

  // P52-R5：同文本 + refs 去重（承诺守卫和 close 可能各留一次，不能变两封）。
  const guardText = '【承诺未报】我说过「等我看完」（private:10001）。先 home_command(ask) 交给主循环，再收尾。';
  const firstMail = sendMailbox(chDir, {
    from: 'qq', to: 'main', kind: 'note', text: guardText, refs: ['promise-guard:private:10001:等我看完'],
  });
  ok(firstMail.ok === true && firstMail.merged === false, '守卫信第一封');
  const secondMail = sendMailbox(chDir, {
    from: 'qq', to: 'main', kind: 'note', text: guardText,
    refs: ['promise-guard:private:10001:等我看完', 'mid:123'],
  });
  ok(secondMail.ok === true && secondMail.merged === true, '同文本第二封合并');
  const mergedMail = listMailbox(chDir, { to: 'main', scope: 'all' }).items.filter((item) => item.text === guardText);
  ok(mergedMail.length === 1, '同文本/refs 只有一封');
  ok(mergedMail[0].mergedCount === 1, '合并计数 +1');
  const refs = mergedMail[0].refs;
  ok(refs.filter((ref) => ref === 'promise-guard:private:10001:等我看完').length === 1, 'refs 去重');
  ok(refs.includes('mid:123'), 'refs 合并新引用');
  ok(mailboxUnreadCount(chDir, 'main') === 1, '主循环未读数只算一封');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-mailbox 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-mailbox 通过');
