// P38-R2：参考图收件箱（触发词/分类/去重/最近列表/路径守卫）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isPaintReferenceTrigger, paintInboxConfig, paintDateKey, sanitizePaintSegment,
  savePaintReference, listPaintReferences, paintReferenceRoots, isPathInsidePaintRoot,
  resolvePaintReference,
} from '../src/paint-inbox.js';

let pass = 0;
function ok(cond, label) { assert.ok(cond, label); pass += 1; }

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const PNG2 = Buffer.concat([PNG, Buffer.from([0])]);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-paint-inbox-'));
const config = {
  subsystems: {
    paint: {
      inboxDir: path.join(tmp, 'inbox'),
      outputDir: path.join(tmp, 'out'),
      qqAutoSave: true,
      maxPerMessage: 3,
    },
  },
};
const at = new Date(2026, 10, 29, 10, 0, 0).getTime();
const date = paintDateKey(at);

try {
  ok(isPaintReferenceTrigger('存一下这张') === true, '触发词：存一下');
  ok(isPaintReferenceTrigger('参考这张图') === true, '触发词：参考这张');
  ok(isPaintReferenceTrigger('画这个') === true, '触发词：画这个');
  ok(isPaintReferenceTrigger('这张不错') === false, '普通夸图不触发');
  ok(isPaintReferenceTrigger('') === false, '空文本不触发');
  ok(sanitizePaintSegment(' 小明<>  ', '角色') === '小明', '路径段清洗');
  ok(paintInboxConfig(config).root.endsWith('inbox'), '收件箱根目录');

  const first = savePaintReference({
    buffer: PNG, filename: '猫.png', source: 'QQ', character: '小明', caption: '这是猫',
    config, now: at, meta: { sender: 'owner' },
  });
  ok(first.ok === true, '保存第一张');
  ok(first.path.includes(path.join('QQ', date, '小明')), '按来源/日期/角色分类');
  ok(fs.existsSync(first.path), '文件已落盘');
  ok(fs.existsSync(`${first.path}.meta.json`), 'sidecar 已写');
  const meta = JSON.parse(fs.readFileSync(`${first.path}.meta.json`, 'utf8'));
  ok(meta.source === 'QQ' && meta.caption === '这是猫' && meta.sha256 === first.sha256, 'sidecar 字段');

  const dup = savePaintReference({
    buffer: PNG, filename: '另一张.png', source: 'QQ', character: '小明', config, now: at,
  });
  ok(dup.ok === true && dup.duplicate === true && dup.path === first.path, '同图去重');

  const second = savePaintReference({
    buffer: PNG2, filename: '场景.png', source: '页面', character: '小明', config, now: at,
  });
  ok(second.ok === true && second.duplicate === false, '第二张不同图');
  ok(second.path.includes(path.join('页面', date, '小明')), '页面来源分类');

  const recent = listPaintReferences({ config, limit: 5 });
  ok(recent.length === 2, '最近列表 2 条');
  ok(recent.every((item) => fs.existsSync(item.path)), '最近列表文件存在');

  const roots = paintReferenceRoots(config);
  ok(roots.length === 2 && isPathInsidePaintRoot(roots[0], first.path), '路径守卫：收件箱内');
  ok(isPathInsidePaintRoot(roots[0], path.join(tmp, 'outside.png')) === false, '路径守卫：收件箱外');

  const inside = resolvePaintReference({ config, file: first.path });
  ok(inside.ok === true && Buffer.isBuffer(inside.buffer), '可读收件箱图');

  const outsideFile = path.join(tmp, 'outside.png');
  fs.writeFileSync(outsideFile, PNG);
  const outside = resolvePaintReference({ config, file: outsideFile });
  ok(outside.ok === false && outside.code === 'PAINT_REFERENCE_OUTSIDE', '拒绝收件箱外路径');

  const bad = savePaintReference({ buffer: Buffer.from('nope'), filename: 'x.png', config, now: at });
  ok(bad.ok === false && bad.code === 'PAINT_BAD_IMAGE', '非图拒绝');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`✅ test-paint-inbox：${pass} 项通过`);
