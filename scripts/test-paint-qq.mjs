// P38-R6：主人 QQ 私聊参考图自动存（只存不通知）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  shouldSavePaintInbound, savePaintInboundReferences,
  countPaintInboundImages, savePaintInboundFromQqMedia,
} from '../src/paint-qq.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-paint-qq-'));
const inbox = path.join(tmp, 'inbox');
const out = path.join(tmp, 'out');
const inbox2 = path.join(tmp, 'inbox2');
const config = {
  subsystems: {
    paint: {
      enabled: true, qqAutoSave: true, inboxDir: inbox, outputDir: out,
      maxPerMessage: 3,
    },
  },
};
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=', 'base64');
const parts = [{ type: 'image', mediaType: 'image/png', data: PNG.toString('base64'), name: 'owner.png' }];
const mediaList = [{ kind: 'image', file: 'owner.png', url: '', summary: '' }];
const config2 = { subsystems: { paint: { ...config.subsystems.paint, inboxDir: inbox2 } } };

try {
  // 1) 判定：主人私聊 + 开着 + 触发词 + 有图
  assert.equal(shouldSavePaintInbound({ kind: 'private', isOwner: true, text: '存一下', images: 1, config }), true);
  assert.equal(shouldSavePaintInbound({ kind: 'private', isOwner: false, text: '存一下', images: 1, config }), false);
  assert.equal(shouldSavePaintInbound({ kind: 'group', isOwner: true, text: '存一下', images: 1, config }), false);
  assert.equal(shouldSavePaintInbound({ kind: 'private', isOwner: true, text: '今天吃什么', images: 1, config }), false);
  assert.equal(shouldSavePaintInbound({ kind: 'private', isOwner: true, text: '存一下', images: 0, config }), false);
  assert.equal(shouldSavePaintInbound({ kind: 'private', isOwner: true, text: '存一下', images: 1, config: { subsystems: { paint: { ...config.subsystems.paint, enabled: false } } } }), false);
  assert.equal(shouldSavePaintInbound({ kind: 'private', isOwner: true, text: '存一下', images: 1, config: { subsystems: { paint: { ...config.subsystems.paint, qqAutoSave: false } } } }), false);

  // 2) 保存：落 inbox/<source>/<date>/<角色>，返回路径
  const saved = savePaintInboundReferences({
    kind: 'private', isOwner: true, text: '参考一下', parts, config, character: '小鲸鱼', caption: '参考一下',
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.saved, 1);
  assert.equal(fs.existsSync(saved.paths[0]), true);
  assert.match(saved.paths[0], /inbox[\\/]QQ私聊[\\/]\d{4}-\d{2}-\d{2}[\\/]小鲸鱼/);
  const index = JSON.parse(fs.readFileSync(path.join(inbox, 'index.json'), 'utf8'));
  assert.equal(index.items.length, 1);
  assert.equal(index.items[0].source, 'QQ私聊');

  // 3) 同一张图重复 → 去重，不再落第二份
  const again = savePaintInboundReferences({
    kind: 'private', isOwner: true, text: '存一下', parts, config, character: '小鲸鱼',
  });
  assert.equal(again.saved, 0);
  assert.equal(again.duplicates, 1);
  assert.equal(fs.readdirSync(path.join(inbox, 'QQ私聊')).length, 1);

  // 4) 非触发词/非主人/关着 → 不存
  for (const args of [
    { kind: 'private', isOwner: true, text: '今天吃什么', parts, config },
    { kind: 'private', isOwner: false, text: '存一下', parts, config },
    { kind: 'group', isOwner: true, text: '存一下', parts, config },
  ]) {
    const r = savePaintInboundReferences({ ...args, character: '小鲸鱼' });
    assert.equal(r.saved, 0);
    assert.equal(r.skipped, true);
  }

  // 5) 单条上限
  const two = [
    { type: 'image', mediaType: 'image/png', data: Buffer.concat([PNG, Buffer.from([0])]).toString('base64'), name: 'a.png' },
    { type: 'image', mediaType: 'image/png', data: Buffer.concat([PNG, Buffer.from([1])]).toString('base64'), name: 'b.png' },
  ];
  const limited = savePaintInboundReferences({
    kind: 'private', isOwner: true, text: '存一下', parts: two,
    config: { subsystems: { paint: { ...config.subsystems.paint, maxPerMessage: 1 } } }, character: '小鲸鱼',
  });
  assert.equal(limited.saved, 1);

  // 6) D5-BE-M1：QQ 入站媒体元数据 → 取一次字节 → 存参考图（helper 级）
  {
    assert.equal(countPaintInboundImages([{ kind: 'image' }, { kind: 'sticker' }, { kind: 'face' }, null, {}]), 2,
      '图片/表情包计数，系统小表情与无效项不算');
    const calls = [];
    const fetchImage = async (media) => { calls.push(media); return { buffer: PNG, mimeType: 'image/png' }; };
    const baseArgs = {
      kind: 'private', isOwner: true, text: '画这个', mediaList, config: config2,
      character: '小鲸鱼', fetchImage,
    };
    const okSaved = await savePaintInboundFromQqMedia(baseArgs);
    assert.equal(okSaved.ok, true);
    assert.equal(okSaved.saved, 1);
    assert.equal(calls.length, 1, '每张候选图只取一次字节');
    assert.equal(fs.existsSync(okSaved.paths[0]), true);
    assert.match(okSaved.paths[0], /inbox2[\\/]QQ私聊[\\/]\d{4}-\d{2}-\d{2}[\\/]小鲸鱼/);

    // 非触发词 / 非主人 / 群 / 画画关 / 自动保存关 / 无图（仅系统表情）→ 不取图、不保存
    const negatives = [
      { ...baseArgs, text: '今天吃什么' },
      { ...baseArgs, isOwner: false },
      { ...baseArgs, kind: 'group' },
      { ...baseArgs, config: { subsystems: { paint: { ...config2.subsystems.paint, enabled: false } } } },
      { ...baseArgs, config: { subsystems: { paint: { ...config2.subsystems.paint, qqAutoSave: false } } } },
      { ...baseArgs, mediaList: [] },
      { ...baseArgs, mediaList: [{ kind: 'face', faceId: '1' }] },
    ];
    const beforeCalls = calls.length;
    for (const args of negatives) {
      const r = await savePaintInboundFromQqMedia(args);
      assert.equal(r.saved, 0);
      assert.equal(r.skipped, true, '不满足条件应 skipped');
    }
    assert.equal(calls.length, beforeCalls, '不满足条件不得取图');

    // 同一张图第二次（另一条消息）→ 取到字节后按 sha256 去重，不再落第二份
    const again2 = await savePaintInboundFromQqMedia(baseArgs);
    assert.equal(again2.ok, true);
    assert.equal(again2.saved, 0);
    assert.equal(again2.duplicates, 1);
    const index2 = JSON.parse(fs.readFileSync(path.join(inbox2, 'index.json'), 'utf8'));
    assert.equal(index2.items.length, 1, '同一张图重复只保留一条');
    const savedFiles = fs.readdirSync(path.dirname(okSaved.paths[0])).filter((f) => !f.endsWith('.meta.json'));
    assert.equal(savedFiles.length, 1);

    // 损坏图：取图返回非图片字节 → 记错误码、不 throw、不落盘
    const bad = await savePaintInboundFromQqMedia({
      ...baseArgs, fetchImage: async () => ({ buffer: Buffer.from('not-an-image'), mimeType: 'image/png' }),
    });
    assert.equal(bad.ok, false);
    assert.equal(bad.saved, 0);
    assert.ok(bad.errors.length >= 1 && bad.errors.every((e) => typeof e.code === 'string' && !e.code.includes('not-an-image')));

    // 取图异常（网络/网关抛错）→ 不 reject，只回安全错误码
    const down = await savePaintInboundFromQqMedia({
      ...baseArgs, fetchImage: async () => { throw new Error('gateway down secret=xyz'); },
    });
    assert.equal(down.ok, false);
    assert.equal(down.saved, 0);
    assert.deepEqual(down.errors.map((e) => e.code), ['PAINT_MEDIA_FETCH_FAILED']);
    assert.ok(!JSON.stringify(down).includes('secret'), '异常结果只回安全错误码');

    // 超限图（>8MB）→ inspectPaintImage 拒绝，不 throw
    const huge = await savePaintInboundFromQqMedia({
      ...baseArgs, fetchImage: async () => ({ buffer: Buffer.alloc(8 * 1024 * 1024 + 1, 1), mimeType: 'image/png' }),
    });
    assert.equal(huge.ok, false);
    assert.equal(huge.saved, 0);
    assert.ok(huge.errors.length >= 1);

    // 未注入取图函数 → 安全错误码，不 throw
    const noFetch = await savePaintInboundFromQqMedia({ ...baseArgs, fetchImage: null });
    assert.equal(noFetch.ok, false);
    assert.equal(noFetch.errors[0].code, 'PAINT_MEDIA_FETCH_UNAVAILABLE');

    // 单条上限：第一张取图失败时继续下一张；有效图达到上限即停止取图
    let fetchCount = 0;
    const limitMedia = [{ kind: 'image', file: 'a.png' }, { kind: 'image', file: 'b.png' }, { kind: 'image', file: 'c.png' }];
    const varied = [PNG, Buffer.concat([PNG, Buffer.from([7])]), Buffer.concat([PNG, Buffer.from([8])])];
    const limited2 = await savePaintInboundFromQqMedia({
      kind: 'private', isOwner: true, text: '存一下', mediaList: limitMedia,
      config: { subsystems: { paint: { ...config2.subsystems.paint, maxPerMessage: 1 } } }, character: '小鲸鱼',
      fetchImage: async () => {
        fetchCount += 1;
        if (fetchCount === 1) return null;
        return { buffer: varied[fetchCount - 1] || varied[1], mimeType: 'image/png' };
      },
    });
    assert.equal(fetchCount, 2, '第一张失败后继续；达到 maxPerMessage=1 即停止取图');
    assert.equal(limited2.saved, 1);
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('✅ test-paint-qq：全部通过');
