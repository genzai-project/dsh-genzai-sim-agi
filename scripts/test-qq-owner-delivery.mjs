// P41-R2：QQ 交付 · 纯规则（类型/大小/路径/敏感/artifacts/清单/限频）。
// 只测纯函数，不读磁盘、不碰真实 QQ/桥接。
import {
  DELIVERY_KIND_EXTENSIONS, DEFAULT_DELIVERY,
  deliveryError, errorHint, normalizeDeliveryConfig,
  extensionOf, kindOfFileName, checkType, sizeLimitFor, checkSize, formatBytes,
  isSensitivePath, hasSensitiveName, isInsideRoot, checkPathAllowed,
  looksLikeImageHead, checkMagic,
  collectArtifactPaths, artifactCandidates, itemIdOf, resolveArtifactPath,
  derivePending, parseItemRef, rateLimit, pushSendTime, recentDeliveries,
  formatPendingList, formatReceipt,
} from '../src/owner-delivery.js';
import path from 'node:path';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const base = process.cwd();

// 1) 扩展名 → 类型
ok(kindOfFileName('a.png') === 'image' && kindOfFileName('b.JPEG') === 'image' && kindOfFileName('c.webp') === 'image' && kindOfFileName('d.gif') === 'image', '图片扩展名（含大写）');
ok(kindOfFileName('x.mp3') === 'audio' && kindOfFileName('y.WAV') === 'audio' && kindOfFileName('z.flac') === 'audio', '音频扩展名');
ok(kindOfFileName('v.mp4') === 'video' && kindOfFileName('w.MOV') === 'video' && kindOfFileName('m.mkv') === 'video', '视频扩展名');
ok(kindOfFileName('r.docx') === 'doc' && kindOfFileName('p.pptx') === 'doc' && kindOfFileName('e.xlsx') === 'doc' && kindOfFileName('f.pdf') === 'doc' && kindOfFileName('c.csv') === 'doc', '文档扩展名');
ok(kindOfFileName('a.zip') === 'archive' && kindOfFileName('b.7z') === 'archive' && kindOfFileName('c.rar') === 'archive', '压缩包扩展名');
ok(kindOfFileName('a.exe') === '' && kindOfFileName('a.js') === '' && kindOfFileName('a.json') === '' && kindOfFileName('a.log') === '' && kindOfFileName('a.md') === '' && kindOfFileName('a.txt') === '' && kindOfFileName('a') === '', '禁发类型/无扩展名');
ok(extensionOf('') === '' && extensionOf('   ') === '' && extensionOf('a.PNG') === '.png', 'extensionOf 边界');
ok(Object.keys(DELIVERY_KIND_EXTENSIONS).length === 5, '类型白名单 5 类');

// 2) checkType
const t1 = checkType('小鲸鱼_001.png');
ok(t1.ok === true && t1.kind === 'image' && t1.label === '图片' && t1.name === '小鲸鱼_001.png', 'checkType 放行图片');
const t2 = checkType('run.exe');
ok(t2.ok === false && t2.code === 'DELIVERY_TYPE_DENIED' && t2.hint.length > 0, 'checkType 拒绝 exe 并带 hint');
ok(checkType('config.json').code === 'DELIVERY_TYPE_DENIED', 'checkType 拒绝 json');
ok(checkType('D:\\a\\b\\c.docx').ok === true && checkType('D:\\a\\b\\c.docx').name === 'c.docx', 'checkType 只看文件名');

// 3) 配置归一化
const cfg0 = normalizeDeliveryConfig();
ok(cfg0.enabled === true && cfg0.maxImageBytes === DEFAULT_DELIVERY.maxImageBytes && cfg0.keepRecent === 20 && cfg0.pendingTtlDays === 7, '默认配置');
ok(normalizeDeliveryConfig({ enabled: false }).enabled === false, 'enabled=false 生效');
ok(normalizeDeliveryConfig({ enabled: 'no' }).enabled === true, '非 false 的 enabled 视为开');
ok(normalizeDeliveryConfig({ maxImageBytes: 1 }).maxImageBytes === 64 * 1024, '字节下限夹紧');
ok(normalizeDeliveryConfig({ maxImageBytes: 999 * 1024 * 1024 * 1024 }).maxImageBytes === 512 * 1024 * 1024, '字节上限夹紧');
ok(normalizeDeliveryConfig({ maxPer10Min: -3 }).maxPer10Min === 0 && normalizeDeliveryConfig({ maxPer10Min: 0 }).maxPer10Min === 0, '频率 0 = 不限（下限 0）');
ok(normalizeDeliveryConfig({ maxPerHour: 999 }).maxPerHour === 100, '每小时上限夹紧');
ok(normalizeDeliveryConfig({ keepRecent: 1 }).keepRecent === 5 && normalizeDeliveryConfig({ keepRecent: 999 }).keepRecent === 200, 'keepRecent 夹紧');
ok(normalizeDeliveryConfig({ pendingTtlDays: 0 }).pendingTtlDays === 1 && normalizeDeliveryConfig({ pendingTtlDays: 99 }).pendingTtlDays === 30, 'TTL 夹紧');
ok(normalizeDeliveryConfig({ webImageEnabled: false }).webImageEnabled === false, '网图开关关闭');
ok(normalizeDeliveryConfig(null).maxFileBytes === DEFAULT_DELIVERY.maxFileBytes, '非对象输入回落默认');

// 4) 大小闸
ok(sizeLimitFor('image', cfg0) === cfg0.maxImageBytes && sizeLimitFor('video', cfg0) === cfg0.maxVideoBytes && sizeLimitFor('doc', cfg0) === cfg0.maxFileBytes, '按类型取上限');
ok(checkSize(cfg0.maxImageBytes, 'image', cfg0).ok === true, '正好等于上限放行');
const big = checkSize(cfg0.maxImageBytes + 1, 'image', cfg0);
ok(big.ok === false && big.code === 'DELIVERY_TOO_LARGE' && big.hint.length > 0, '超上限拒绝');
ok(checkSize(0, 'image', cfg0).code === 'DELIVERY_FILE_MISSING' && checkSize(-5, 'image', cfg0).code === 'DELIVERY_FILE_MISSING', '空文件/负字节');
ok(formatBytes(512) === '512B' && formatBytes(2048) === '2.0KB' && formatBytes(3 * 1024 * 1024) === '3.0MB', 'formatBytes');

// 5) 敏感路径
ok(isSensitivePath('<本机路径>') === true, 'config.json 敏感');
ok(isSensitivePath('<本机路径>') === true, 'bridge.json 敏感');
ok(isSensitivePath('<本机路径>') === true, 'data/state 敏感');
ok(isSensitivePath('C:\\Users\\someone\\.dsh\\surfcore\\config.json') === true, '.dsh/surfcore 敏感');
ok(isSensitivePath('D:\\secret\\a.key') === true && isSensitivePath('D:\\secret\\.env') === true, '密钥/环境文件敏感');
ok(isSensitivePath('D:\\work\\repo\\.git\\config') === true, '.git 敏感');
ok(isSensitivePath('<本机路径>') === false, '画画成片不敏感');
ok(isSensitivePath('<本机路径>') === false, '工作区文件不敏感');

// 6) 敏感文件名
ok(hasSensitiveName('sk-abcdefghijklmnopqrstuvwx.png') === true, 'sk- 令牌名拒绝');
ok(hasSensitiveName('github_pat_abcdefghijklmnopqrstuvwx.docx') === true, 'PAT 令牌名拒绝');
ok(hasSensitiveName('小鲸鱼_001.png') === false && hasSensitiveName('周报 11月.docx') === false, '正常中文名放行');
ok(hasSensitiveName('') === false, '空名不算敏感');

// 7) 路径包含
ok(isInsideRoot('<本机路径>', '<本机路径>') === true, '同根本身/子路径');
ok(isInsideRoot('<本机路径>', '<本机路径>') === true, '根自身');
ok(isInsideRoot('<本机路径>', '<本机路径>') === false, '前缀相同但不是子目录');
ok(isInsideRoot('d:\\ai\\OUT\\A.PNG', '<本机路径>') === true, '大小写不敏感');
ok(isInsideRoot('<本机路径>', '<本机路径>') === false, '.. 上跳后不在根内');

// 8) checkPathAllowed
const roots = ['<本机路径>', '<本机路径>'];
ok(checkPathAllowed('<本机路径>', { roots }).ok === true, '成片在允许根内');
const outside = checkPathAllowed('D:\\Windows\\System32\\cmd.exe', { roots });
ok(outside.ok === false && outside.code === 'DELIVERY_PATH_DENIED' && outside.hint.length > 0, '根外拒绝');
ok(checkPathAllowed('<本机路径>', { roots }).code === 'DELIVERY_PATH_DENIED', '敏感路径即使能在根内也拒（config 不在根内同理）');
ok(checkPathAllowed('<本机路径>', { roots: [] }).code === 'DELIVERY_PATH_DENIED', '没有允许根 fail-closed');
const rel = checkPathAllowed('out\\a.png', { roots: ['<本机路径>'], base: '<本机路径>' });
ok(rel.ok === true && rel.path.toLowerCase() === path.resolve('<本机路径>').toLowerCase(), '相对路径按 base 解析');
ok(checkPathAllowed('..\\..\\secret\\a.png', { roots: ['<本机路径>'], base: '<本机路径>' }).code === 'DELIVERY_PATH_DENIED', '相对路径上跳拒绝');

// 9) 魔数
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
const GIF = Buffer.from('GIF89a', 'latin1');
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]);
const TEXT = Buffer.from('hello world, not an image');
ok(looksLikeImageHead(PNG) && looksLikeImageHead(JPG) && looksLikeImageHead(GIF) && looksLikeImageHead(WEBP), '四种图片魔数');
ok(looksLikeImageHead(TEXT) === false && looksLikeImageHead(Buffer.alloc(0)) === false, '非图片魔数');
ok(checkMagic(PNG, 'image', '.png').ok === true, 'PNG 扩展名 + PNG 头');
ok(checkMagic(TEXT, 'image', '.png').code === 'DELIVERY_TYPE_DENIED', '改扩展名伪装图片被拒');
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const OLE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
ok(checkMagic(ZIP, 'doc', '.docx').ok === true && checkMagic(TEXT, 'doc', '.docx').code === 'DELIVERY_TYPE_DENIED', 'docx 必须 ZIP 头');
ok(checkMagic(OLE, 'doc', '.doc').ok === true && checkMagic(TEXT, 'doc', '.doc').code === 'DELIVERY_TYPE_DENIED', 'doc 必须 OLE 头');
ok(checkMagic(Buffer.from('%PDF-1.7'), 'doc', '.pdf').ok === true && checkMagic(TEXT, 'doc', '.pdf').code === 'DELIVERY_TYPE_DENIED', 'pdf 必须 %PDF');
ok(checkMagic(ZIP, 'archive', '.zip').ok === true && checkMagic(TEXT, 'archive', '.zip').code === 'DELIVERY_TYPE_DENIED', 'zip 必须 PK');
ok(checkMagic(Buffer.from('Rar!'), 'archive', '.rar').ok === true, 'rar 头');
ok(checkMagic(Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]), 'archive', '.7z').ok === true, '7z 头');
ok(checkMagic(TEXT, 'video', '.mp4').ok === true && checkMagic(TEXT, 'audio', '.mp3').ok === true && checkMagic(TEXT, 'doc', '.csv').ok === true, '音视频/csv 不做魔数');

// 10) artifacts 归一化
ok(JSON.stringify(collectArtifactPaths('D:\\a\\b.png')) === JSON.stringify(['D:\\a\\b.png']), '单个字符串');
ok(JSON.stringify(collectArtifactPaths(['D:\\a\\b.png', '_[object Object]_'])) === JSON.stringify(['D:\\a\\b.png']), '数组里混脏数据');
ok(collectArtifactPaths(['[object Object]', '[object object]', '', null, undefined, '   ']).length === 0, '全脏数据清空');
ok(JSON.stringify(collectArtifactPaths([{ path: 'D:\\a\\c.pdf' }, { file: 'D:\\a\\d.zip' }])) === JSON.stringify(['D:\\a\\c.pdf', 'D:\\a\\d.zip']), '对象 path/file');
ok(JSON.stringify(collectArtifactPaths({ files: ['D:\\a\\e.mp4', { path: 'D:\\a\\f.docx' }] })) === JSON.stringify(['D:\\a\\e.mp4', 'D:\\a\\f.docx']), '嵌套 files');
ok(collectArtifactPaths(['D:\\a\\X.png', 'd:\\a\\x.PNG']).length === 1, '大小写去重');
ok(collectArtifactPaths(['http://example.com/a.png', 'https://x/y.jpg']).length === 0, '不收远程 URL');
ok(collectArtifactPaths('<path>').length === 0, '不收占位符');
ok(resolveArtifactPath('out\\a.png', '<本机路径>').toLowerCase() === path.resolve('<本机路径>').toLowerCase(), '相对路径解析');
ok(resolveArtifactPath('<本机路径>', '<本机路径>') === '<本机路径>', '绝对路径原样');

// 11) 命令候选
const now = Date.now();
const cmd = (over = {}) => ({
  id: 'cmd-20261129-0067', target: 'paint', state: 'done', updatedAt: new Date(now - 60000).toISOString(),
  result: { ok: true, artifacts: ['<本机路径>'] }, ...over,
});
const cand = artifactCandidates(cmd());
ok(cand && cand.commandId === 'cmd-20261129-0067' && cand.source === 'paint' && cand.paths.length === 1, '正常命令候选');
ok(artifactCandidates(cmd({ state: 'failed' })) === null, 'failed 不算成品');
ok(artifactCandidates(cmd({ target: 'qq' })) === null, 'qq 命令不算');
ok(artifactCandidates(cmd({ result: { artifacts: [] } })) === null && artifactCandidates(cmd({ result: {} })) === null, '空 artifacts');
ok(itemIdOf('cmd-20261129-0067', 0) === 'cmd-20261129-0067#1' && itemIdOf('cmd-20261129-0067', 2) === 'cmd-20261129-0067#3', '条目 id 编号');

// 12) derivePending
const baseDir = '<本机路径>';
const commands = [
  cmd({ id: 'cmd-a', updatedAt: new Date(now - 1000).toISOString(), result: { artifacts: ['D:\\out\\a.png', 'D:\\out\\b.png'] } }),
  cmd({ id: 'cmd-b', target: 'work', updatedAt: new Date(now - 5000).toISOString(), result: { artifacts: ['_work\\c.docx', '[object Object]'] } }),
  cmd({ id: 'cmd-c', updatedAt: new Date(now - 40 * 86400000).toISOString(), result: { artifacts: ['D:\\out\\old.png'] } }),
];
const d1 = derivePending({ commands, delivered: [], now, ttlDays: 7, baseDir });
ok(d1.items.length === 3, '待发 3 件（过期 1 条被跳过）', JSON.stringify(d1.skipped));
ok(d1.items[0].itemId === 'cmd-a#1' && d1.items[1].itemId === 'cmd-a#2', '同命令按顺序编号');
ok(d1.items[2].commandId === 'cmd-b' && d1.items[2].path.toLowerCase() === path.resolve(baseDir, '_work\\c.docx').toLowerCase(), '相对路径按工作区解析');
ok(d1.items[2].kind === 'doc', '类型识别');
ok(d1.skipped.expired === 1 && d1.skipped.junk === 1, '跳过计数（过期/脏）');
const d2 = derivePending({ commands, delivered: [{ itemId: 'cmd-a#1' }], now, ttlDays: 7, baseDir });
ok(d2.items.length === 2 && !d2.items.some((i) => i.itemId === 'cmd-a#1'), '已发条目不出现');
const dMedia = derivePending({ commands: [
  cmd({ id: 'cmd-media', result: { artifacts: ['D:\\out\\v.mp4', 'D:\\out\\m.flac'] } }),
], now, baseDir });
ok(dMedia.items.length === 2 && dMedia.items[0].kind === 'video' && dMedia.items[1].kind === 'audio',
  '视频/音频 artifacts 进待发清单');
const d3 = derivePending({ commands: [cmd({ id: 'cmd-d', result: { artifacts: ['D:\\out\\same.png', 'd:\\out\\SAME.PNG'] } })], now, baseDir });
ok(d3.items.length === 1 && d3.skipped.duplicate === 1, '同命令重复路径去重');
const d4 = derivePending({ commands: [
  cmd({ id: 'cmd-e', result: { artifacts: ['D:\\out\\x1.png', 'D:\\out\\x2.png', 'D:\\out\\x3.png'] } }),
], now, baseDir, maxPerCommand: 2 });
ok(d4.items.length === 2 && d4.skipped.overCommandLimit === 1, '单命令最多件数');
const many = Array.from({ length: 60 }, (_, i) => cmd({ id: `cmd-m${i}`, result: { artifacts: [`D:\\out\\m${i}.png`] } }));
const d5 = derivePending({ commands: many, now, baseDir, maxItems: 50 });
ok(d5.items.length === 50 && d5.total === 60 && d5.skipped.overTotal === 10, '总条数上限');

// 13) parseItemRef
const items = d1.items;
ok(parseItemRef('1', items).ok === true && parseItemRef('1', items).item.itemId === 'cmd-a#1', '编号解析');
ok(parseItemRef('cmd-b#1', items).ok === true, '条目 id 解析');
ok(parseItemRef('9', items).code === 'DELIVERY_ITEM_NOT_FOUND', '编号越界');
ok(parseItemRef('', items).code === 'DELIVERY_ITEM_REQUIRED', '空 item');
ok(parseItemRef('cmd-zzz#1', items).code === 'DELIVERY_ITEM_NOT_FOUND', '未知条目 id');

// 14) 限频
const t0 = now;
const r1 = rateLimit([], t0, { maxPer10Min: 3, maxPerHour: 10 });
ok(r1.ok === true, '没发过可以发');
const r2 = rateLimit([t0 - 1000, t0 - 2000, t0 - 3000], t0, { maxPer10Min: 3, maxPerHour: 10 });
ok(r2.ok === false && r2.code === 'DELIVERY_RATE_LIMITED' && r2.retryAfterMs > 0, '10 分钟超限');
const r3 = rateLimit(Array.from({ length: 10 }, (_, i) => t0 - (i + 1) * 5 * 60 * 1000), t0, { maxPer10Min: 3, maxPerHour: 10 });
ok(r3.ok === false && r3.retryAfterMs > 0, '1 小时超限');
ok(rateLimit(Array.from({ length: 20 }, () => t0 - 1000), t0, { maxPer10Min: 0, maxPerHour: 0 }).ok === true, '0 = 不限');
const old = rateLimit([t0 - 2 * 60 * 60 * 1000], t0, { maxPer10Min: 1, maxPerHour: 1 });
ok(old.ok === true, '两小时前的记录不占窗口');
const pushed = pushSendTime([t0 - 100, t0 - 50], t0);
ok(pushed.length === 3 && pushed[2] === t0 && pushed[0] < pushed[1], 'sendTimes 追加并排序');
ok(pushSendTime(Array.from({ length: 300 }, (_, i) => i + 1), t0, 200).length === 200, 'sendTimes 上限');

// 15) 历史与展示
const delivered = Array.from({ length: 25 }, (_, i) => ({ itemId: `cmd-h${i}#1`, name: `f${i}.png`, kind: 'image', at: t0 - i * 1000 }));
const recent = recentDeliveries(delivered, 20);
ok(recent.length === 20 && recent[0].itemId === 'cmd-h24#1', '最近记录倒序 + 截断');
const listText = formatPendingList(d1.items, { maxPer10Min: 3, maxPerHour: 10 });
ok(listText.includes('交付清单') && listText.includes('小鲸鱼') === false && listText.includes('qq_send_file'), '清单含用法提示');
ok(formatPendingList([]).includes('没有可发'), '空清单提示');
const longList = formatPendingList(Array.from({ length: 80 }, (_, i) => ({
  itemId: `cmd-l${i}#1`, name: `very-long-name-${i}-picture.png`, kind: 'image', at: t0, source: 'paint',
})), DEFAULT_DELIVERY);
ok(longList.length <= 2000, `长清单截断到 ≤2000 字（实际 ${longList.length}）`);
ok(formatReceipt({ kind: 'image', name: 'a.png', bytes: 2048, messageId: '123' }).includes('已发给主人') && formatReceipt({ kind: 'doc', name: 'b.docx' }).includes('文档'), '回执文本');
ok(deliveryError('DELIVERY_TYPE_DENIED', 'x').hint === errorHint('DELIVERY_TYPE_DENIED'), '错误形状带 hint');

if (failures) {
  console.error(`\n❌ test-qq-owner-delivery：${failures} 项失败`);
  process.exit(1);
}
console.log('\n✅ test-qq-owner-delivery 通过');
