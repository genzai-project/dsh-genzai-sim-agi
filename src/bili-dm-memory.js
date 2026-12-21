/**
 * @file src/bili-dm-memory.js
 * @role B站私信写入短时记忆：key=bili-dm，主人私信 isOwner=true
 * @exports recordBiliDmEvents
 * @depends node:crypto, node:fs, ./memory-write-service.js, ./bili-lists.js, ./data-home.js
 * @note 只写 B站 自己的短时桶；QQ 看不到（scope/key 隔离）。同一条私信用 mid|ts|hash(text) 幂等。
 * @note P77-S8：函数内再过一次 B站名单（防绕过）—— 黑名单 / 非白名单的私信不写入短时记忆；
 *       旧记录不删，渲染前由 src/memory-digest.js 对可识别 speakerId 再过滤。
 * @ai 改这个文件前：① 不要把私信写进 QQ 的 key；② 不要在这里发 QQ；③ 失败静默，不阻塞 B站 唤醒。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { appendShortMemory } from './memory-write-service.js';
import { createBiliAccessPolicy, createBiliAccessPolicyFromConfigs } from './bili-lists.js';
import { resolveDataHome, dataPaths } from './data-home.js';

function readJsonFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
}

/** 未显式注入名单时，读当前数据根里同一份 bili.config.json + 合体层 admin（不另存第二份）。 */
function defaultAccessPolicy(ownerMid) {
  try {
    const paths = dataPaths(resolveDataHome());
    const bili = readJsonFile(paths.biliConfig);
    const unified = readJsonFile(paths.pluginConfig);
    const mergedBili = {
      ...(bili && typeof bili === 'object' ? bili : {}),
      owner: { ...(bili?.owner ?? {}), mid: bili?.owner?.mid || ownerMid },
    };
    return createBiliAccessPolicyFromConfigs({ bili: mergedBili, unified: unified && typeof unified === 'object' ? unified : {} });
  } catch {
    return createBiliAccessPolicy({ ownerMid });
  }
}

function hash(text) {
  return crypto.createHash('sha1').update(String(text)).digest('hex').slice(0, 20);
}

function atOf(item, now) {
  const raw = item?.ts;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) {
    const ms = n < 1e12 ? n * 1000 : n;
    return new Date(ms).toISOString();
  }
  const parsed = Date.parse(String(raw ?? ''));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date(now).toISOString();
}

/**
 * @param {string} characterDir
 * @param {Array<{mid?:string|number,name?:string,text?:string,ts?:string|number}>} items
 * @param {{ownerMid?:string, now?:number, access?:object, adminMids?:string[], policy?:object}} [options]
 *   access/adminMids/policy 可注入（测试或调用方已建策略）；都不传时读当前数据根配置，默认拒绝陌生人。
 */
export function recordBiliDmEvents(characterDir, items = [], { ownerMid = '', now = Date.now(), access, adminMids, policy } = {}) {
  if (!characterDir) return { ok: false, code: 'BILI_DM_NO_CHARACTER', recorded: 0, duplicates: 0, skipped: 0 };
  const activePolicy = policy && typeof policy.canDmReply === 'function'
    ? policy
    : (access !== undefined || adminMids !== undefined)
      ? createBiliAccessPolicy({ access, ownerMid, adminMids: adminMids ?? [] })
      : defaultAccessPolicy(ownerMid);
  let recorded = 0;
  let duplicates = 0;
  let skipped = 0;
  let blocked = 0;
  for (const item of Array.isArray(items) ? items : []) {
    const mid = String(item?.mid ?? '').trim();
    // P77-S8 入站硬闸：只有「可回复」的私信（主人/管理员/白名单，且不在黑名单）才进短时记忆。
    // 缺失/非数字 MID 不能确认身份 → canDmReply=false → 不落盘（默认拒绝，只对私信）。
    if (!activePolicy.canDmReply(mid)) { blocked += 1; skipped += 1; continue; }
    const text = String(item?.text ?? '').replace(/\r\n/g, '\n').trim();
    if (!text || text.startsWith('/')) { skipped += 1; continue; }
    const name = String(item?.name ?? '').trim();
    const ts = String(item?.ts ?? '');
    const result = appendShortMemory(characterDir, {
      key: 'bili-dm',
      kind: 'bili',
      source: 'inbound',
      speaker: name || (mid ? `mid ${mid}` : 'B站私信'),
      speakerId: mid,
      isOwner: activePolicy.isOwner(mid),
      isSelf: false,
      text,
      at: atOf(item, now),
    }, {
      source: 'bili',
      idempotencyKey: `bili-dm:${mid}:${ts}:${hash(text)}`,
      now,
    });
    if (!result?.ok) skipped += 1;
    else if (result.duplicate) duplicates += 1;
    else recorded += 1;
  }
  return { ok: true, recorded, duplicates, skipped, blocked };
}
