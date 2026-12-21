/**
 * @file src/model-visibility.js
 * @role 模型可见性投影：只把当前 audience 允许的字段交给模型
 * @exports projectCardValues, filterFieldMeta
 * @depends ./character-card.js
 * @note 宿主角色卡页需要看全量字段（含 private），所以不能把这个过滤塞进 readCharacterCard；
 *       它只用于桥接的 home_character_card(read) 以及将来的其他“模型读”接口。
 * @ai 改这个文件前：① 可见性规则只在 character-card.js#audienceAllows；
 *     ② 不要在这里读文件/写文件；③ 空值字段要保留，模型需要字段 id 才能 patch。
 */
import { activeFieldList, audienceAllows, getFieldValue } from './character-card.js';

/** 当前 audience 可见的 values（嵌套 dimension/group/id；空值也保留）。 */
export function projectCardValues(card, audience) {
  const values = {};
  for (const field of activeFieldList(card)) {
    if (!audienceAllows(field, audience)) continue;
    if (!values[field.dimension]) values[field.dimension] = {};
    if (!values[field.dimension][field.group]) values[field.dimension][field.group] = {};
    values[field.dimension][field.group][field.id] = getFieldValue(card, field.path);
  }
  return values;
}

/** 当前 audience 可见字段的 fieldMeta；不可见字段连来源/时间也不返回。 */
export function filterFieldMeta(card, audience) {
  const visible = new Set(
    activeFieldList(card)
      .filter((field) => audienceAllows(field, audience))
      .map((field) => field.path),
  );
  const out = {};
  for (const [path, meta] of Object.entries(card?.fieldMeta ?? {})) {
    if (visible.has(path)) out[path] = meta;
  }
  return out;
}
