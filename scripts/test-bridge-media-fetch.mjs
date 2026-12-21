#!/usr/bin/env node
/** 第三十四刀：media 读取/查找/兜底（segments、gen1/gen2 媒体、取图）。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMediaService } from '../src/bridge/media.js';
import { looksLikeImageBuffer } from '../src/safe-fetch.js';
import { truncateText } from '../src/md-to-plain.js';
import { forwardIdFromData } from '../src/forward.js';

const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-media-fetch-'));

function make(overrides = {}) {
  const state = { mode: 'reserved2', imageSupport: true, st: { recentMessages: [], unread: [] } };
  const mediaStore = new Map();
  const calls = [];
  const service = createMediaService({
    getCfg: () => ({ socialV2: { media: {} }, snowluma: { homeDir: tmp } }),
    getBot: () => ({ getImage: async () => ({ data: png.toString('base64') }), fetchFaceEntity: async () => ({ url: 'https://x/face.png' }) }),
    getImageInputSupport: () => state.imageSupport,
    getStickerEntries: () => [{ id: 'abc', desc: '猫猫' }],
    getMessageMediaStore: () => mediaStore,
    getSocialV2: () => ({ conversations: new Map([['group:1', state.st]]) }),
    getSocialV2State: () => state.st,
    getCurrentMode: () => state.mode,
    fs, path, log: (...a) => calls.push(['log', ...a]),
    safeFetchBuffer: async (url) => { calls.push(['fetch', url]); return { buffer: png }; },
    looksLikeImageBuffer, truncateText, forwardIdFromData,
    ...overrides,
  });
  return { service, state, mediaStore, calls };
}

// segmentsToText
{
  const { service } = make();
  assert.equal(await service.segmentsToText([{ type: 'text', data: { text: 'hi' } }]), 'hi');
  assert.equal(await service.segmentsToText([{ type: 'mface', data: { summary: '糖' } }]), '[表情:糖]');
  assert.equal(await service.segmentsToText([{ type: 'markdown', data: { content: '**x**' } }]), '**x**');
  assert.equal(await service.segmentsToText([{ type: 'forward', data: { id: '123' } }]), '[转发消息 id=123]');
  const reply = await service.segmentsToText([{ type: 'reply', data: { id: '9' } }], { resolveReply: async () => ({ sender: '甲', text: '原文' }) });
  assert.equal(reply, '[引用 甲：原文]');
  const plain = await service.segmentsToText([{ type: 'reply', data: { id: '9' } }, { type: 'text', data: { text: '好' } }], { includeReply: false });
  assert.equal(plain, '好');
}

// extractMediaFromSegments
{
  const { service } = make();
  const media = service.extractMediaFromSegments([
    { type: 'image', data: { file: 'f', url: 'u', sub_type: 1, emoji_id: 'e', key: 'k' } },
    { type: 'mface', data: { summary: '糖', emoji_id: 'm' } },
    { type: 'face', data: { id: 14, summary: '笑' } },
  ]);
  assert.equal(media[0].kind, 'image');
  assert.equal(media[0].emojiId, 'e');
  assert.equal(media[0].subType, '1');
  assert.equal(media[1].kind, 'sticker');
  assert.equal(media[1].summary, '糖');
  assert.equal(media[2].kind, 'face');
  assert.equal(media[2].faceId, '14');
}

// findMessageMedia：gen2 recent/unread + gen1 store
{
  const { service, state, mediaStore } = make();
  state.st.recentMessages = [{ messageId: '1', media: [{ kind: 'image' }] }];
  state.st.unread = [{ seq: 2, media: [{ kind: 'sticker' }] }];
  assert.deepEqual(await service.findMessageMedia('group:1', '1'), [{ kind: 'image' }]);
  assert.deepEqual(await service.findMessageMedia('group:1', '2'), [{ kind: 'sticker' }]);
  state.mode = 'chat';
  mediaStore.set('group:2', new Map([['3', [{ kind: 'image' }]]]));
  assert.deepEqual(await service.findMessageMedia('group:2', '3'), [{ kind: 'image' }]);
  assert.deepEqual(await service.findMessageMedia('group:2', '404'), []);
}

// mediaHintFor
{
  const { service, state } = make();
  assert.match(service.mediaHintFor('group:1', '9', [{}, {}]), /qq_get_message_images/);
  state.mode = 'chat';
  assert.doesNotMatch(service.mediaHintFor('group:1', '9', [{}]), /qq_get_message_images/);
}

// resolveMediaList / fetchMediaData：非多模态 + 成功取图 + 上限
{
  const { service, state } = make();
  state.imageSupport = false;
  const list = await service.resolveMediaList([{ kind: 'image', file: 'f' }]);
  assert.equal(list[0].type, 'text');
  assert.match(list[0].text, /当前模型不支持图片输入/);
  state.imageSupport = true;
  const ok = await service.resolveMediaList([{ kind: 'image', url: 'https://x/a.png' }]);
  assert.equal(ok.some((p) => p.type === 'image'), true);
  const data = await service.fetchMediaData([{ kind: 'sticker', url: 'https://x/a.png', emojiId: 'abc' }]);
  assert.equal(data[0].kind, 'sticker');
  assert.equal(typeof data[0].data, 'string');
  const many = await service.resolveMediaList(Array.from({ length: 6 }, () => ({ kind: 'image', url: 'https://x/a.png' })));
  assert.equal(many.some((p) => p.type === 'text' && p.text.includes('超过单条上限')), true);
}

// H-1：取图返回 null 时必须有文字兜底，且不能抛 ReferenceError（noun 未定义）。
// 旧代码在这条路径上抛错，被上层 catch 吞成一行日志 → 图片没取到的消息永远不会有人回。
{
  const notImage = Buffer.from('not-an-image');
  const broken = make({
    getBot: () => ({ getImage: async () => ({ data: notImage.toString('base64') }), fetchFaceEntity: async () => null }),
    safeFetchBuffer: async () => ({ buffer: notImage }),
  });
  const image = await broken.service.resolveMediaList([{ kind: 'image', file: 'x.png' }]);
  assert.equal(image.length, 1, '取图失败只应产生一条文字兜底');
  assert.equal(image[0].type, 'text');
  assert.match(image[0].text, /图片获取失败/, '取图失败必须给文字兜底（不能 ReferenceError）');

  const sticker = await broken.service.resolveMediaList([{ kind: 'sticker', file: 'x.gif', summary: '猫猫' }]);
  assert.equal(sticker[0].type, 'text');
  assert.match(sticker[0].text, /表情：猫猫/, '表情兜底必须用「表情」名词并带已知摘要');

  const data = await broken.service.fetchMediaData([{ kind: 'image', file: 'x.png' }]);
  assert.equal(data[0].imageOmitted, undefined, '多模态取图失败走 text 字段，不是 imageOmitted');
  assert.match(data[0].text, /图片获取失败/);

  const off = make();
  off.state.imageSupport = false;
  const omitted = await off.service.fetchMediaData([{ kind: 'image', file: 'f' }]);
  assert.equal(omitted[0].imageOmitted, true, '非多模态分支必须保留 imageOmitted 契约');
  assert.match(omitted[0].text, /当前模型不支持图片输入/);
}

// fetchOneBotImage：URL 兜底 + get_image base64
{
  const { service, calls } = make();
  const byUrl = await service.fetchOneBotImage({ kind: 'image', url: 'https://x/a.png' });
  assert.equal(byUrl.mimeType, 'image/png');
  assert.equal(calls.some((c) => c[0] === 'fetch'), true);
  const byBot = await service.fetchOneBotImage({ kind: 'image', file: 'safe.png' });
  assert.ok(byBot.buffer.length > 0);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log('✓ test-bridge-media-fetch');
