/**
 * @file src/fish-name.js
 * @role P77-S5：同类昵称/群名归一的唯一共享实现（QQ 鱼群保护与微信同类保护共用，避免两套正则漂移）。
 * @exports normalizeFishName, matchesFishName, containsFishKeyword
 * @note 纯函数，无 fs/网络/状态。归一规则与 P55 起的 QQ `normalizeName` 完全一致：
 *       去零宽、去尾部标点/装饰符、去尾部数字、去 emoji、去全部空白、转小写。
 *       前缀/包含/结尾关键词任一命中即算；关键词本身也走同一套归一。
 */

/** 同类昵称归一（QQ/微信/B站同口径）。 */
export function normalizeFishName(value) {
  return String(value ?? '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    // 同类 bot 名字带 2 / _2 / ✨ 仍应认出：去掉尾部数字与装饰符
    .replace(/[\s_\-—·.。,，!！?？~～]+$/g, '')
    .replace(/[0-9０-９]+$/g, '')
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/\s+/g, '')
    .toLowerCase();
}

/** 开头 / 中间包含 / 结尾任一命中即算（关键词归一后比较；空名永远不命中）。 */
export function matchesFishName(name, { namePrefixes = [], nameContains = [], nameSuffixes = [] } = {}) {
  const n = normalizeFishName(name);
  if (!n) return false;
  const hit = (list, test) => (Array.isArray(list) ? list : []).some((keyword) => {
    const k = normalizeFishName(keyword);
    return Boolean(k) && test(n, k);
  });
  return hit(namePrefixes, (text, k) => text.startsWith(k))
    || hit(nameContains, (text, k) => text.includes(k))
    || hit(nameSuffixes, (text, k) => text.endsWith(k));
}

/** 群名/关键词包含命中（群名判断只用“包含”，不把人算成鱼）。 */
export function containsFishKeyword(name, keywords) {
  const n = normalizeFishName(name);
  if (!n) return false;
  return (Array.isArray(keywords) ? keywords : []).some((keyword) => {
    const k = normalizeFishName(keyword);
    return Boolean(k) && n.includes(k);
  });
}
