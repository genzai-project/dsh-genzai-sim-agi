// 角色级预设覆盖：读写/校验/覆盖块/恢复/排序/复制/坏文件。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildPresetView, savePresetSection, resetPresetSection, resetPresetPlatform,
  reorderPresetSections, presetDiff, validatePresetText, copyPresetOverrides,
  readPresetOverrides, presetOverridesPath,
} from '../src/preset-overrides.js';
// 真实 QQ 预设 P18-R4 起只留身份；覆盖/排序逻辑用合成两节文本验证。

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const qq = '【身份】\n你是 QQ 参与者，不是主循环。\n\n【硬边界】\n- 不能发 QQ，也不能改文件。\n';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-preset-overrides-'));
const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-preset-overrides2-'));
try {
  const base = buildPresetView(qq, null, { platform: 'qq' });
  ok(base.sections.length === 2, '无覆盖时切出小节');
  ok(base.effective === qq && base.changed === 0 && base.overrideBlock === '', '无覆盖时生效文本逐字节一致');

  const plain = base.sections.find((section) => !section.safety && section.title === '身份');
  ok(Boolean(plain), '找到非安全小节「身份」');
  const plainBody = `${plain.referenceBody}\n（补充：先认人再开口。）`;
  const saved = savePresetSection(dir, {
    presetId: 'qq-chat-v2', factoryText: qq, platform: 'qq', id: plain.id, body: plainBody,
  });
  ok(saved.ok === true, '非安全节保存成功', saved.error || '');
  ok(saved.effective.includes('（补充：先认人再开口。）'), '生效文本包含覆盖正文');
  ok(saved.overrideBlock.includes('【身份】'), '覆盖块带小节标题');
  ok(readPresetOverrides(dir).presets['qq-chat-v2']?.sections?.[plain.id]?.body.includes('先认人'), '覆盖落盘');

  const safety = base.sections.find((section) => section.safety && section.title === '硬边界');
  ok(Boolean(safety), '找到安全小节');
  const noConfirm = savePresetSection(dir, {
    presetId: 'qq-chat-v2', factoryText: qq, platform: 'qq', id: safety.id, body: `${safety.referenceBody}\n补充`,
  });
  ok(noConfirm.ok === false && noConfirm.code === 'PRESET_SAFETY_CONFIRM', '安全节没有确认 → 拒绝');

  const safetyOk = savePresetSection(dir, {
    presetId: 'qq-chat-v2', factoryText: qq, platform: 'qq', id: safety.id,
    body: `${safety.referenceBody}\n（补充：这句话只是追加。）`, confirmSafety: true,
  });
  ok(safetyOk.ok === true, '安全节带确认 + 保留原文 → 保存成功', safetyOk.error || '');
  ok(readPresetOverrides(dir).presets['qq-chat-v2'].sections[safety.id]?.body.includes('只是追加'), '安全节覆盖落盘');

  const afterTwo = buildPresetView(qq, readPresetOverrides(dir).presets['qq-chat-v2'], { platform: 'qq' });
  ok(afterTwo.changed === 2, '两节被改');

  const diff = presetDiff(qq, readPresetOverrides(dir).presets['qq-chat-v2'], { platform: 'qq' });
  const changedDiff = diff.sections.find((section) => section.id === plain.id);
  ok(changedDiff?.status === 'changed' && changedDiff.diff?.added > 0, 'diff 标出改动与新增行');

  const reordered = reorderPresetSections(dir, {
    presetId: 'qq-chat-v2', factoryText: qq,
    ids: [base.sections[base.sections.length - 1].id, ...base.sections.map((section) => section.id)],
  });
  ok(reordered.ok === true && reordered.order[0] === base.sections[base.sections.length - 1].id, '排序保存');
  const afterReorder = buildPresetView(qq, readPresetOverrides(dir).presets['qq-chat-v2'], { platform: 'qq' });
  ok(afterReorder.sections[0].id === base.sections[base.sections.length - 1].id, '排序影响生效顺序');

  const resetOne = resetPresetSection(dir, { presetId: 'qq-chat-v2', id: plain.id });
  ok(resetOne.ok === true && !readPresetOverrides(dir).presets['qq-chat-v2']?.sections?.[plain.id], '单节恢复');
  const afterResetOne = buildPresetView(qq, readPresetOverrides(dir).presets['qq-chat-v2'], { platform: 'qq' });
  ok(afterResetOne.changed === 1, '单节恢复后只剩一节改动');

  const resetAll = resetPresetPlatform(dir, { presetId: 'qq-chat-v2' });
  ok(resetAll.ok === true && !readPresetOverrides(dir).presets['qq-chat-v2'], '恢复整份');
  ok(buildPresetView(qq, readPresetOverrides(dir).presets['qq-chat-v2'], { platform: 'qq' }).effective === qq, '恢复整份后逐字节回到工厂原文');

  // 失效覆盖：小节 id 不在工厂里 → orphan，不参与生效
  const orphanStore = {
    version: 1, updatedAt: new Date().toISOString(),
    presets: { 'qq-chat-v2': { sections: { 'sec-deadbeef': { title: '旧小节', body: '旧正文' } }, updatedAt: new Date().toISOString() } },
  };
  fs.writeFileSync(presetOverridesPath(dir), `${JSON.stringify(orphanStore, null, 2)}\n`, 'utf8');
  const orphanView = buildPresetView(qq, readPresetOverrides(dir).presets['qq-chat-v2'], { platform: 'qq' });
  ok(orphanView.orphans.length === 1 && orphanView.orphans[0].id === 'sec-deadbeef', '失效覆盖被标 orphan');
  ok(orphanView.effective === qq, 'orphan 不参与生效');

  // 复制到别的角色
  const copied = copyPresetOverrides(dir, dir2);
  ok(copied.ok === true && copied.presets === 1, '复制预设覆盖');
  ok(fs.existsSync(presetOverridesPath(dir2)), '目标文件已写');
  ok(copyPresetOverrides(dir, dir).ok === false, '不能复制给自己');

  // 坏 JSON：读回空；保存前留 .bad 备份
  fs.writeFileSync(presetOverridesPath(dir), '{not json', 'utf8');
  ok(readPresetOverrides(dir).presets && Object.keys(readPresetOverrides(dir).presets).length === 0, '坏 JSON 读回空结构');
  const repaired = savePresetSection(dir, {
    presetId: 'qq-chat-v2', factoryText: qq, platform: 'qq', id: plain.id, body: plainBody,
  });
  ok(repaired.ok === true, '坏文件后仍能保存');
  ok(fs.readdirSync(dir).some((name) => name.includes('.bad-')), '坏文件已留备份');

  // 文本校验
  ok(validatePresetText('qq', qq).ok === true, 'QQ 工厂原文校验通过');
  ok(validatePresetText('qq', '').ok === false, '空预设校验失败');
  ok(validatePresetText('main', 'x'.repeat(200)).ok === true, '主循环非空 200 字通过');
  ok(validatePresetText('main', '短').ok === false, '主循环过短失败');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(dir2, { recursive: true, force: true });
}

try {
  assert.equal(typeof qq, 'string');
} catch (error) {
  ok(false, `预设原文可读：${error.message}`);
}

if (failures) {
  console.error(`\n❌ test-preset-overrides 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-preset-overrides 通过');
