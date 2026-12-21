#!/usr/bin/env node
/** 第三十四刀：media 纯函数（mime/尺寸/base64/安全路径/表情候选/兜底）。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMediaService } from '../src/bridge/media.js';
import { looksLikeImageBuffer } from '../src/safe-fetch.js';
import { truncateText } from '../src/md-to-plain.js';
import { forwardIdFromData } from '../src/forward.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-media-'));
const home = path.join(tmp, 'snowluma');
fs.mkdirSync(home, { recursive: true });
const localFile = path.join(home, 'a.png');
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
fs.writeFileSync(localFile, png);

const service = createMediaService({
  getCfg: () => ({ socialV2: { media: { maxBytes: 1024 * 1024, maxCount: 3, maxPixels: 4_000_000 } }, snowluma: { homeDir: home } }),
  getBot: () => ({}),
  getImageInputSupport: () => true,
  getStickerEntries: () => [{ id: 'abc', desc: '猫猫' }],
  getMessageMediaStore: () => new Map(),
  getSocialV2: () => ({ conversations: new Map() }),
  getSocialV2State: () => null,
  getCurrentMode: () => 'reserved2',
  fs, path, log: () => {},
  safeFetchBuffer: async () => { throw new Error('unused'); },
  looksLikeImageBuffer,
  truncateText, forwardIdFromData,
});

assert.throws(() => createMediaService({}), /缺少依赖/);

assert.equal(service.mimeFromBuffer(png), 'image/png');
assert.equal(service.mimeFromBuffer(Buffer.from([0xff, 0xd8, 0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0])), 'image/jpeg');
assert.equal(service.mimeFromBuffer(Buffer.from('GIF89a------')), 'image/gif');
assert.equal(service.mimeFromUrl('https://x/a.webp?x=1'), 'image/webp');
assert.deepEqual(service.getImageDimensions(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 3])), { width: 2, height: 3 });

assert.equal(service.base64FromMaybe('base64://YWJj'), 'YWJj');
assert.equal(service.base64FromMaybe('data:image/png;base64, YWJj'), 'YWJj');
assert.equal(service.base64FromMaybe('not base64 !'), null);

assert.equal(service.isProbablySafeImageFileRef('abc.png'), true);
assert.equal(service.isProbablySafeImageFileRef('../etc/passwd'), false);
assert.equal(service.isProbablySafeImageFileRef('https://x/a.png'), false);
assert.equal(service.isProbablySafeImageFileRef('C:\\\\a.png'), false);
assert.equal(service.isSafeLocalMediaPath(localFile), true);
assert.equal(service.isSafeLocalMediaPath(path.join(tmp, 'outside.png')), false);

const candidates = service.emojiCdnCandidates({ emojiId: 'a'.repeat(32), uin: '10001', resId: 'r_1' });
assert.ok(candidates.some((u) => u.includes('p.qpic.cn/qq_expression/10001/')));
assert.ok(candidates.some((u) => u.includes('gxh.vip.qq.com')));
assert.equal(service.emojiIdFromFileName('f9-' + 'b'.repeat(32) + '.gif'), 'b'.repeat(32));

assert.ok(service.acceptImageBuffer(png));
const bomb = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(28)]);
bomb.writeUInt32BE(100000, 16);
bomb.writeUInt32BE(100000, 20);
assert.equal(service.acceptImageBuffer(bomb), null);
assert.equal(service.acceptImageBuffer(Buffer.from('not an image')), null);

assert.equal(service.stickerMetaFor({ emojiId: 'abc' }), '猫猫');
assert.equal(service.mediaFallbackText({ emojiId: 'abc' }, '表情'), '【表情：猫猫】（原图没取到，仅知标签）');
assert.equal(service.mediaFallbackText({}, '图片', { textOnly: true }), '（图片：当前模型不支持图片输入，原图未展示）');
assert.equal(service.sanitizeMediaSummary('a\nb\u0000c'.repeat(10), 6).includes('\n'), false);

fs.rmSync(tmp, { recursive: true, force: true });
console.log('✓ test-bridge-media-helpers');
