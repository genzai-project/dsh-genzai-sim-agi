// 媒体兜底回归：表情 CDN 候选、失败标签兜底、非多模态文字路径。
// 2026-11-11 B3：从读源码改成用 bridgeHarness 直接调媒体函数；配置开关/MCP 消费
// 由 test-vision-media / test-mcp-safe 覆盖。
import assert from 'node:assert/strict';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const h = await bridgeHarness({ config: {} });
try {
  const sticker = {
    kind: 'sticker', uin: '12345', emojiId: 'a'.repeat(32), resId: 'res_1', summary: '猫猫',
  };
  const urls = h.emojiCdnCandidates(sticker);
  assert.ok(urls.some((url) => url.includes('p.qpic.cn/qq_expression')), '必须保留/新增收藏表情 p.qpic 候选');
  assert.ok(urls.some((url) => url.includes('gxh.vip.qq.com')), 'gxh 可以保留为最后一跳');

  const fallback = h.mediaFallbackText(sticker);
  assert.ok(fallback.includes('原图没取到，仅知标签'), '兜底必须说明图片没拿到');
  assert.ok(fallback.includes('猫猫'), '兜底必须带已知标签');

  const textOnly = h.mediaFallbackText(sticker, '表情', { textOnly: true });
  assert.ok(textOnly.includes('当前模型不支持图片输入'), '非多模态必须有文字兜底');
  assert.ok(textOnly.includes('仅知标签'), '非多模态也要保留已知标签');

  assert.ok(h.mediaFallbackText({}, '图片').includes('图片获取失败'), '无标签失败要有兜底文案');
  assert.ok(h.mediaFallbackText({}, '图片', { textOnly: true }).includes('当前模型不支持图片输入'), '无标签非多模态要有文字路径');
} finally {
  await h.close();
}
console.log('✅ 媒体兜底测试通过');
