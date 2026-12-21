// 工具层名单适配（P77-S8）：读同一个 data/bili.config.json 的 access + owner.mid，
// 和合体层 data/config.json 的 admin.biliMid，交给 src/bili-lists.js 的唯一判定。
//
// 为什么这里直接读原始文件、而不是 import ./config.mjs：
//   fish-guard.mjs 被 config.mjs import（DEFAULT_BILI_FISH_GUARD），如果它再 import 本文件、
//   本文件又 import config.mjs 就成环。access / owner.mid / admin.biliMid 都在用户文件里，
//   不依赖 DEFAULTS 合并，直接读反而更简单；路径解析仍与 state-paths / config.mjs 同源。
//
// 工具进程都是短命进程；调度器每轮调用一次也会拿到最新保存的配置（文件改了下一轮生效）。
import fs from 'node:fs';
import path from 'node:path';
import { BILI_CONFIG, SURFCORE_DIR } from './state-paths.mjs';
import {
  createBiliAccessPolicyFromConfigs,
  normalizeBiliMid,
} from '../../../../src/bili-lists.js';

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

/** 当前生效的名单信息源（原始文件）。 */
export function currentBiliAccessSources() {
  const bili = readJson(BILI_CONFIG, {});
  const unified = readJson(path.join(SURFCORE_DIR, 'config.json'), {});
  return { bili: bili && typeof bili === 'object' ? bili : {}, unified: unified && typeof unified === 'object' ? unified : {} };
}

/** 每次调用都按当前文件建策略（改完配置下一轮/下一条命令即生效，无需重启）。 */
export function currentBiliAccessPolicy() {
  const { bili, unified } = currentBiliAccessSources();
  return createBiliAccessPolicyFromConfigs({ bili, unified });
}

/**
 * 正文 @ 白名单里的「身份名字」：主人/管理员在配置里登记的昵称。
 * 只有这些名字能无条件放行（它们映射到主人/管理员 MID，始终允许 @）；
 * 其它被 @ 的对象必须由工具解析出可靠 MID（resolved），否则 fail-closed。
 */
export function currentBiliIdentityNames() {
  const { bili, unified } = currentBiliAccessSources();
  const names = [];
  const add = (value) => { const s = String(value ?? '').trim().replace(/^[@＠]+/u, ''); if (s) names.push(s); };
  add(bili?.owner?.name);
  add(unified?.admin?.biliName);
  add(unified?.admin?.displayName);
  add(unified?.admin?.name);
  return [...new Set(names)];
}

/** 出站目标守卫：返回 { ok:true } 或 { ok:false, code, error, hint }。不发任何请求。 */
export function guardBiliTarget(mid, action = 'interact') {
  return currentBiliAccessPolicy().assertTarget(mid, action);
}

/** 出站正文 @ 守卫（fail-closed）。见 src/bili-lists.js assertTextMentions。 */
export function guardBiliText(text, options = {}) {
  return currentBiliAccessPolicy().assertTextMentions(text, options);
}

/** 过滤黑名单项（保留缺失 MID 的不可识别项，不修改入参）。 */
export function filterBiliBlacklisted(items, getMid) {
  return currentBiliAccessPolicy().filterItems(items, getMid);
}

/** 统一拒绝输出：清晰 code / error / hint（给模型与日志看，不含密钥/路径）。 */
export function printBiliAccessDenied(result) {
  if (!result || result.ok) return;
  console.error(`✗ [${result.code}] ${result.error}`);
  if (result.hint) console.error(`  建议：${result.hint}`);
}

/** 当前策略下某账号的规范化 MID（诊断/测试用）。 */
export function normalizeBiliTarget(mid) {
  return normalizeBiliMid(mid);
}
