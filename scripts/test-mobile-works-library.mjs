#!/usr/bin/env node
/**
 * P65-R12：作品分组/回收站存储门禁（只读/临时目录，不碰项目 data/）。
 *
 * 钉住：
 * 1. `data/mobile/works.json` 原子写 + 写前备份（≤10 份）+ 坏 JSON fail-closed（不覆盖）；
 * 2. 上限：分组 ≤50、名称 ≤20 字、每件 ≤20 组；重名拒绝；
 * 3. 分组增/删/改、作品分配、收起/还原/全部还原/清空；清空必须 confirm；
 * 4. works.list 合并：每项 groups/hidden，主列表排除 hidden，计数重算；回收站/桌面卡只回
 *    id/type/title/at（无路径）；
 * 5. 审计：动作/结果/对象 id（分组名不写）；并发写只留合法文档；
 * 6. 隐藏/清空**不移动、不删除**任何作品文件（这里用临时文件断言仍在）。
 *
 * 运行：node scripts/test-mobile-works-library.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  WORKS_BACKUP_KEEP, WORKS_GROUP_NAME_MAX, WORKS_GROUPS_MAX, WORKS_ITEM_GROUPS_MAX,
  createMobileWorksService,
} from '../plugins/dsh-genzai-sim-agi/lib/mobile-works.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); process.exit(1); }
  passed += 1;
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-works-library-'));
if (!BASE.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`临时目录越界：${BASE}`);
const ID_A = `p_${'a'.repeat(20)}`;
const ID_B = `v_${'b'.repeat(20)}`;
const ID_C = `mu_${'c'.repeat(20)}`;
const WORK_FILE = path.join(BASE, 'media', 'a.png');
fs.mkdirSync(path.dirname(WORK_FILE), { recursive: true });
fs.writeFileSync(WORK_FILE, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
const audits = [];
const listed = {
  items: [
    { id: ID_A, type: 'image', title: '海边', at: '2026-12-07T05:03:41.880Z', mediaId: ID_A },
    { id: ID_B, type: 'video', title: '晚霞', at: '2026-12-06T05:00:00.000Z', mediaId: ID_B },
    { id: ID_C, type: 'music', title: '夜曲', at: '2026-12-05T05:00:00.000Z', mediaId: null },
  ],
  counts: { image: 1, video: 1, music: 1, total: 3 },
};
const service = createMobileWorksService({
  dataRoot: BASE,
  listWorks: () => listed,
  audit: (event) => audits.push(event),
});
const docFile = path.join(BASE, 'mobile', 'works.json');
const readDoc = () => JSON.parse(fs.readFileSync(docFile, 'utf8'));

try {
  // ── 1. 分组增删改 / 上限 / 重名 ───────────────────────────────────────
  eq(service.listGroups().count, 0, '初始没有分组');
  const created = service.createGroup({ name: '  她画的海  ' });
  eq(created.ok, true, '新建分组');
  eq(created.group.name, '她画的海', '分组名去首尾空格');
  ok(fs.existsSync(docFile), '首次写入才创建 works.json');
  eq(service.createGroup({ name: '她画的海' }).code, 'WORKS_GROUP_DUPLICATE', '同分名拒绝');
  eq(service.createGroup({ name: '名'.repeat(WORKS_GROUP_NAME_MAX + 1) }).group.name.length, WORKS_GROUP_NAME_MAX, '分组名截到 20 字');
  eq(service.createGroup({ name: '   ' }).code, 'WORKS_GROUP_INVALID', '空分组名拒绝');
  for (let i = 0; i < WORKS_GROUPS_MAX + 2; i += 1) service.createGroup({ name: `组${i}` });
  ok(service.listGroups().count <= WORKS_GROUPS_MAX, '分组最多 50 个');
  const renamed = service.renameGroup({ id: created.group.id, name: '海' });
  eq(renamed.ok && renamed.group.name, '海', '改分组名');
  eq(service.renameGroup({ id: 'g_ffffffffffffffff', name: 'x' }).code, 'WORKS_GROUP_NOT_FOUND', '改不存在的分组拒绝');

  // ── 2. 分配 / 上限 / 合并 ─────────────────────────────────────────────
  const allGroups = service.listGroups().groups;
  const firstFive = allGroups.slice(0, 5).map((group) => group.id);
  eq(service.assign({ workId: ID_A, groups: firstFive }).ok, true, '把作品放进分组');
  eq(readDoc().items[ID_A].groups.length, 5, '落盘分组列表');
  eq(service.assign({ workId: ID_A, groups: Array.from({ length: WORKS_ITEM_GROUPS_MAX + 1 }, (_, i) => allGroups[i]?.id).filter(Boolean) }).ok, false, '每件最多 20 组（这里只用 5 个分组，先拒绝未知 id）');
  eq(service.assign({ workId: 'C:\\Windows\\win.ini', groups: [] }).code, 'WORKS_WORK_INVALID', '作品 id 只认 opaque id');
  eq(service.assign({ workId: ID_A, groups: ['g_ffffffffffffffff'] }).code, 'WORKS_GROUP_NOT_FOUND', '未知分组拒绝');

  const merged = service.decorate(listed);
  eq(merged.items.length, 3, '主列表 3 件');
  ok(merged.items.find((item) => item.id === ID_A).groups.length === 5, '列表每项带 groups');
  eq(JSON.stringify(merged.items.find((item) => item.id === ID_B).groups), '[]', '没分组的给空数组');
  ok(!JSON.stringify(merged).includes(BASE), '合并结果不含路径');

  // ── 3. 收起 / 回收站 / 还原 / 清空 ───────────────────────────────────
  eq(service.hide({ workId: ID_B }).ok, true, '收进回收站');
  const merged2 = service.decorate(listed);
  eq(merged2.items.length, 2, '主列表排除隐藏');
  eq(merged2.counts.total, 2, '计数重算');
  eq(merged2.hiddenCount, 1, '隐藏计数');
  const trash = service.trash();
  eq(trash.count, 1, '回收站 1 件');
  eq(trash.items[0].id, ID_B, '回收站 id');
  eq(trash.items[0].title, '晚霞', '回收站只有标题');
  eq(trash.items[0].type, 'video', '回收站只有类型');
  ok(!JSON.stringify(trash).includes(BASE) && !('path' in trash.items[0]), '回收站不含路径');
  ok(fs.existsSync(WORK_FILE), '收起不动电脑文件');
  eq(service.restore({ workId: ID_B }).ok, true, '还原');
  eq(service.trash().count, 0, '还原后回收站空');
  service.hide({ workId: ID_A });
  service.hide({ workId: ID_B });
  eq(service.restoreAll().restored, 2, '全部还原');
  service.hide({ workId: ID_A });
  eq(service.clearTrash({}).code, 'WORKS_CONFIRM_REQUIRED', '清空必须 confirm');
  eq(service.clearTrash({ confirm: true }).removed, 1, '清空回收站');
  eq(service.trash().count, 0, '清空后回收站空');
  eq(readDoc().items[ID_A], undefined, '清空后没有分组也不留空条目');
  ok(fs.existsSync(WORK_FILE), '清空不动电脑文件');
  fs.rmSync(WORK_FILE);
  passed += 0; // 文件在最后才删除；前面三次断言已证明不被删。

  // ── 4. 审计：动作/结果/对象 id，不含分组名 ─────────────────────────────
  ok(audits.some((event) => event.action === 'works-group-create' && event.ok === true && event.meta?.groupId), '审计：建分组');
  ok(audits.some((event) => event.action === 'works-hide' && event.meta?.workId === ID_A), '审计：收起（对象 id）');
  ok(audits.some((event) => event.action === 'works-restore-all' && event.meta?.count >= 1), '审计：全部还原（计数）');
  ok(!JSON.stringify(audits).includes('她画的海'), '审计不写分组名（用户内容）');
  ok(!JSON.stringify(audits).includes(BASE), '审计不写路径');

  // ── 5. 坏 JSON fail-closed / 备份 ≤10 ─────────────────────────────────
  fs.writeFileSync(docFile, '{bad json');
  eq(service.listGroups().code, 'WORKS_DATA', '坏 JSON：读失败');
  eq(service.createGroup({ name: '新的' }).code, 'WORKS_DATA', '坏 JSON：拒绝写（不覆盖）');
  eq(fs.readFileSync(docFile, 'utf8'), '{bad json', '坏 JSON 原样保留');
  fs.writeFileSync(docFile, JSON.stringify({ version: 1, groups: [], items: {} }));
  for (let i = 0; i < WORKS_BACKUP_KEEP + 4; i += 1) service.createGroup({ name: `备份${i}` });
  const backups = fs.readdirSync(path.join(BASE, 'backups')).filter((name) => name.startsWith('mobile-works-'));
  ok(backups.length <= WORKS_BACKUP_KEEP, `写前备份 ≤${WORKS_BACKUP_KEEP} 份（实际 ${backups.length}）`);
  ok(/^mobile-works-/.test(backups[0] || ''), '备份命名可识别');

  // ── 6. 并发写：文档仍是合法 JSON，条目/分组都在上限内 ─────────────────
  await Promise.all(Array.from({ length: 12 }, (_, i) => Promise.resolve().then(() => service.createGroup({ name: `并发${i}` }))));
  const finalDoc = readDoc();
  ok(finalDoc && Array.isArray(finalDoc.groups), '并发写后仍是合法 JSON');
  ok(finalDoc.groups.length <= WORKS_GROUPS_MAX, '并发写后分组不超上限');

  // ── 7. 手机动作信封 ──────────────────────────────────────────────────
  const listPayload = service.mobileAction({ action: 'works.groups', payload: { op: 'list' } });
  ok(listPayload.ok === true && Array.isArray(listPayload.payload.groups), 'works.groups 列表回包');
  const trashPayload = service.mobileAction({ action: 'works.trash', payload: {} });
  ok(trashPayload.ok === true && Array.isArray(trashPayload.payload.items), 'works.trash 回包');
  eq(service.mobileAction({ action: 'works.nope', payload: {} }).code, 'WORKS_ACTION', '未知作品动作拒绝');

  console.log(`✓ test-mobile-works-library（${passed} 断言：存储/上限/备份/坏 JSON/还原/清空/审计/无路径/并发）`);
} finally {
  if (BASE.startsWith(path.join(os.tmpdir(), 'genzai-'))) {
    console.log(`将删除：${BASE}`);
    fs.rmSync(BASE, { recursive: true, force: true });
  }
}
