#!/usr/bin/env node
/**
 * P52-R4 最近记忆派生块（renderRecentMemorySections）—— P74-R3 更新边界。
 *
 * 钉住（P74-R3 后）：
 *   - 主循环默认只注入内围（console / 手机房间 / 内围 long+key）；普通私聊、群、B站、桌宠不自动灌；
 *     主循环现有入口 accessMode='on-demand' 可读全部非真空（用于按需查询，不进默认提示词）。
 *   - 工作只读自己的工作桶（不读任何聊天内围）；B站只读 bili + bili-dm；
 *   - 普通 QQ/微信私聊、群只读本会话；主人本人 QQ 私聊默认也只本会话（不再带 console/B站“别处最近动静”）。
 *   - 上限/轮数/标题 60 字/换行管道转义/路径脱敏/空数据/不写文件保持。
 * 运行：node scripts/test-memory-recent.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderRecentMemorySections, RECENT_MEMORY_DEFAULTS } from '../src/memory-digest.js';
import { appendShortMemory } from '../src/memory-write-service.js';
import { writeShortTermTitle } from '../src/memory-v2.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

function walk(dir) {
  const out = [];
  const visit = (current) => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) visit(full);
      else out.push(`${path.relative(dir, full)}|${stat.size}|${stat.mtimeMs}`);
    }
  };
  try { visit(dir); } catch { return []; }
  return out;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-memory-recent-'));
const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-memory-recent-empty-'));
const t0 = new Date(2026, 11, 4, 12, 0, 0).getTime();
const min = 60_000;
const now = t0 + 90 * min;

function add(key, text, at, extra = {}) {
  const r = appendShortMemory(tmp, {
    key, kind: extra.kind ?? (key.startsWith('private:') ? 'private' : key === 'console' ? 'console' : key.startsWith('bili') ? 'bili' : 'group'),
    source: extra.source ?? 'inbound', speaker: extra.speaker ?? '', isOwner: extra.isOwner === true,
    text, at: new Date(at).toISOString(),
  }, { now: at });
  assert.equal(r.ok, true, `fixture 写入失败：${key} ${r.error ?? ''}`);
  return r.entry.id;
}

try {
  // ── 夹具：不同 key / 标题 / 长句 / 特殊字符 ───────────────────────────
  const ownerId = add('private:10001', '主人的私聊：今天风大', t0 + 0 * min);
  add('console', '主循环里说的话', t0 + 1 * min);
  add('group:9', '群里的闲聊', t0 + 2 * min);
  add('bili', '在 B站 看了《测试片》· 深看', t0 + 3 * min);
  add('bili-dm', 'B站私信：你好', t0 + 4 * min);
  add('private:20002', '别人的私聊', t0 + 5 * min);
  const titledId = add('private:10001', '第二句主人私聊', t0 + 6 * min);
  writeShortTermTitle(tmp, titledId, '看海', { by: 'model' });
  add('bili', '在 B站 看了《A｜B》\nD:\\secret\\a.txt 路径', t0 + 7 * min);
  add('console', `${'长'.repeat(80)}END`, t0 + 8 * min);
  add('bili-dm', 'B站主人私信：看看这个', t0 + 40 * min, { isOwner: true, speaker: '主人' });
  // 手机群（内围特例）：新写入 key=mobile:group:<roomId> + 元数据
  add('mobile:group:room-home', '手机群里说的话', t0 + 9 * min, { kind: 'group' });

  const mainDefault = renderRecentMemorySections(tmp, { mode: 'all', now, maxRounds: 10, limitChars: 2000 });
  const mainOnDemand = renderRecentMemorySections(tmp, { mode: 'all', accessMode: 'on-demand', now, maxRounds: 20, limitChars: 4000 });
  const allDefault = renderRecentMemorySections(tmp, { mode: 'all', now });
  const work = renderRecentMemorySections(tmp, { mode: 'work', now, maxRounds: 10, limitChars: 2000 });
  const owner = renderRecentMemorySections(tmp, { mode: 'qq', platform: 'qq', key: 'private:10001', ownerQQ: '10001', now, limitChars: 500 });
  const qqAlias = renderRecentMemorySections(tmp, { mode: 'qq', platform: 'qq', key: 'private:10001', ownerQQ: '10001', now, limitChars: 500 });
  const group = renderRecentMemorySections(tmp, { mode: 'qq', platform: 'qq', key: 'group:9', ownerQQ: '10001', now, limitChars: 900 });
  const otherPrivate = renderRecentMemorySections(tmp, { mode: 'qq', platform: 'qq', key: 'private:20002', ownerQQ: '10001', now, limitChars: 500 });
  const ownerNoKey = renderRecentMemorySections(tmp, { mode: 'owner', ownerQQ: '10001', now });
  const bili = renderRecentMemorySections(tmp, { mode: 'bili', now, limitChars: 500 });

  // ── 1. 形状 / 头部 / 尾注 / 上限（主循环 on-demand 查看原始全量） ─────
  ok(mainOnDemand.text.startsWith('【最近记忆】'), '主循环块有【最近记忆】头');
  ok(mainOnDemand.text.includes('要全文用 home_memory_deep(layer="short", roundId="…")'), '尾注教用现有工具读全文');
  ok(mainOnDemand.text.includes('不要凭旧上下文'), '尾注提醒不要凭旧上下文');
  ok(mainOnDemand.rounds >= 2 && mainOnDemand.rounds <= 20, `主循环 on-demand 可读多轮（${mainOnDemand.rounds}）`);
  ok(mainOnDemand.chars === mainOnDemand.text.length, 'chars 与 text 一致');
  ok(mainOnDemand.text.length <= 4000, `主循环夹具 ≤4000（${mainOnDemand.text.length}）`);
  ok(allDefault.rounds <= RECENT_MEMORY_DEFAULTS.maxRounds, `默认最多 6 条（${allDefault.rounds}）`);
  ok(allDefault.text.length <= 800, `默认 ≤800（${allDefault.text.length}）`);
  ok((mainOnDemand.text.match(/【最近记忆】/g) ?? []).length === 1, '头只出现一次');
  const lines = mainOnDemand.text.split('\n').filter((line) => line.startsWith('- '));
  ok(lines.length === mainOnDemand.rounds, '每条轮次一行');
  ok(lines.every((line) => /^- \d{2}-\d{2} \d{2}:\d{2}｜/.test(line)), '行格式 MM-DD HH:MM｜场景');
  ok(lines.every((line) => line.includes('｜id=')), '每行带 id=');

  // ── 2. 可见性矩阵 ────────────────────────────────────────────────────
  ok(mainDefault.text.includes('主循环里说的话'), '主循环默认看得到控制台');
  ok(mainDefault.text.includes('手机群里说的话'), '主循环默认看得到手机群（内围·特例）');
  ok(!mainDefault.text.includes('今天风大'), '主循环默认不自动灌普通私聊');
  ok(!mainDefault.text.includes('群里的闲聊'), '主循环默认不自动灌外部 QQ 群');
  ok(!mainDefault.text.includes('在 B站 看了'), '主循环默认不自动灌 B站平台记录');
  ok(mainOnDemand.text.includes('今天风大') && mainOnDemand.text.includes('群里的闲聊') && mainOnDemand.text.includes('在 B站 看了'),
    '主循环现有入口 on-demand 可读全部非真空（按需查询）');
  ok(work.text === '', '工作不读任何聊天内围/私聊/群/控制台');
  ok(bili.text.includes('在 B站 看了《测试片》'), 'B站看得到自己的活动');
  ok(bili.text.includes('B站私信：你好'), 'B站看得到 bili-dm');
  ok(!bili.text.includes('今天风大'), 'B站看不到主人 QQ 私聊');
  ok(!bili.text.includes('主循环里说的话'), 'B站看不到控制台');
  ok(!bili.text.includes('群里的闲聊'), 'B站看不到群聊');
  ok(!bili.text.includes('手机群里说的话'), 'B站看不到手机内围');
  ok(bili.text.length <= 500, `B站 ≤500（${bili.text.length}）`);

  // ── 3. QQ 私聊/群：只本会话；主人 QQ 私聊也不再带别处 ────────────────
  ok(owner.text.includes('今天风大'), '主人私聊看得到自己的私聊');
  ok(owner.text.includes('看海'), '标题缓存命中');
  ok(!owner.text.includes('主循环里说的话'), 'P74-R3：主人 QQ 私聊不再自动读 console');
  ok(!owner.text.includes('群里的闲聊'), '主人私聊看不到群聊');
  ok(!owner.text.includes('别人的私聊'), '主人私聊看不到别人的私聊');
  ok(!owner.text.includes('测试片'), 'P74-R3：主人 QQ 私聊不再自动带 B站“别处最近”');
  ok(!owner.text.includes('B站主人私信：看看这个'), 'P74-R3：主人 QQ 私聊不再自动带 bili-dm');
  ok(!owner.text.includes('手机群里说的话'), '外部 QQ 私聊看不到手机内围');
  ok(owner.text.startsWith('【最近记忆】') && !owner.text.includes('别处最近动静'), '主人私聊头不再标注“含别处最近动静”');
  ok(owner.text.length <= 500, `主人私聊 ≤500（${owner.text.length}）`);
  ok(ownerId.length > 0, '夹具 ownerId 可用');
  ok(owner.text.includes('id='), '主人私聊块带 id');
  ok(ownerNoKey.text === '', 'mode=owner 但没给会话 key 时不注入（fail-closed）');
  ok(qqAlias.text === owner.text, '同 key 渲染稳定');
  ok(group.text.includes('群里的闲聊') && !group.text.includes('今天风大') && !group.text.includes('别人的私聊') && !group.text.includes('主循环里说的话'),
    'QQ 群只看本群');
  ok(otherPrivate.text.includes('别人的私聊') && !otherPrivate.text.includes('今天风大') && !otherPrivate.text.includes('主循环里说的话'),
    '普通 QQ 私聊只看本私聊');
  const mobile = renderRecentMemorySections(tmp, { mode: 'qq', platform: 'qq', key: 'mobile:group:room-home', now, limitChars: 500 });
  ok(mobile.text.includes('手机群里说的话'), '手机群按内围自己的 key 可读');
  ok(!group.text.includes('手机群里说的话'), '外部 QQ 群看不到手机内围');

  // ── 4. 首句 60 字 / 管道换行转义 / 路径脱敏 ─────────────────────────
  ok(mainOnDemand.text.includes('长'.repeat(60)), '无标题取首句前 60 字');
  ok(!mainOnDemand.text.includes('长'.repeat(61)), '首句超过 60 字被截断');
  ok(mainOnDemand.text.includes('A／B'), '标题里的全角管道转成安全字符');
  ok(!mainOnDemand.text.includes('A｜B'), '原始管道不破坏行格式');
  ok(!mainOnDemand.text.includes('D:\\secret'), '本机路径被脱敏');
  ok(!mainOnDemand.text.includes('\n\n- '), '块内没有空行断行');
  ok(!mainOnDemand.text.includes('\r'), '没有 CR');
  ok(!mainOnDemand.text.includes('【短时'), '最近记忆不是清单块');
  ok(!mainOnDemand.text.includes('清晰'), '最近记忆不混清晰度标记');
  ok(lines.every((line) => !line.includes('\\')) || !mainOnDemand.text.includes('secret'), '行内不残留路径片段');

  // ── 5. 上限 / 轮数参数 / 空数据 / 不存在目录 / 未知 mode ─────────────
  const tiny = renderRecentMemorySections(tmp, { mode: 'all', now, limitChars: 80 });
  ok(tiny.text.length <= 80, `limitChars 硬上限（${tiny.text.length}）`);
  const two = renderRecentMemorySections(tmp, { mode: 'all', accessMode: 'on-demand', now, maxRounds: 2 });
  ok(two.rounds <= 2, 'maxRounds 生效');
  const empty = renderRecentMemorySections(emptyDir, { mode: 'all', now });
  ok(empty.text === '' && empty.rounds === 0 && empty.chars === 0, '空数据返回空');
  const missing = renderRecentMemorySections(path.join(emptyDir, 'nope'), { mode: 'all', now });
  ok(missing.text === '', '目录不存在返回空');
  const unknown = renderRecentMemorySections(tmp, { mode: 'nope', ownerQQ: '10001', now });
  ok(unknown.text === '', '未知 mode fail-closed（不泄漏任何会话）');

  // ── 6. 真空：含密钥/令牌的轮次不进最近记忆 ───────────────────────────
  add('console', '这里有一个 token=sk-abcdefghijklmnop123456 不该进提示词', t0 + 10 * min);
  const vacuum = renderRecentMemorySections(tmp, { mode: 'all', now, maxRounds: 20, limitChars: 4000 });
  ok(!vacuum.text.includes('sk-abcdefghijklmnop123456'), '含密钥的轮次被真空过滤');
  ok(!vacuum.text.includes('这里有一个 token='), '含密钥的整轮不进最近记忆');

  // ── 7. 时间顺序与不写文件 ────────────────────────────────────────────
  const ordered = renderRecentMemorySections(tmp, { mode: 'qq', platform: 'qq', key: 'private:10001', ownerQQ: '10001', now });
  const firstAt = ordered.text.indexOf('今天风大');
  const secondAt = ordered.text.indexOf('看海');
  ok(firstAt >= 0 && secondAt > firstAt, '按时间正序排列');
  const before = walk(tmp);
  renderRecentMemorySections(tmp, { mode: 'all', now });
  renderRecentMemorySections(tmp, { mode: 'work', now });
  renderRecentMemorySections(tmp, { mode: 'bili', now });
  renderRecentMemorySections(tmp, { mode: 'qq', platform: 'qq', key: 'private:10001', ownerQQ: '10001', now });
  const after = walk(tmp);
  ok(JSON.stringify(before) === JSON.stringify(after), '渲染不写任何文件');
  ok(before.length >= 2, '夹具文件存在（避免空比较）');
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(emptyDir, { recursive: true, force: true }); } catch {}
}

if (failures) {
  console.error(`\n❌ test-memory-recent 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-memory-recent 通过');
