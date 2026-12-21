/**
 * @file src/owner-delivery-store.js
 * @role QQ 交付 · IO 层（P41-R3）：扫命令产物、校验真实文件、读写 delivery.json、限频与失败补发
 * @exports deliveryFilePath, deliveryRoots, readDeliveryState, emptyDeliveryState,
 *          inspectItem, listPending, resolvePendingItem, recordDelivery, recordFailure,
 *          rateCheck, commitSendTime, recentRecords, fetchWebImage, deleteTempFile,
 *          flushFailedDeliveries, DEFAULT_PAINT_OUTPUT_DIR
 * @depends ./owner-delivery.js（纯规则）, ./subsystems/commands.js, ./safe-fetch.js
 * @note 只由桥接调用；不做鉴权（鉴权在 routes/owner-delivery.js）。
 *       待发清单仍是命令结果的投影，这里只补“文件还在不在、合不合法”。
 * @ai 放宽 roots / 去掉 realpath / 去掉魔数检查都要先问主人（P41-PLAN §3.3 四道锁）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readCommands } from './subsystems/commands.js';
import { subsystemsDir } from './subsystems/state.js';
import { DEFAULT_PAINT_OUTPUT_DIR } from './paint-defaults.js';
import { safeFetchBuffer } from './safe-fetch.js';
import {
  DEFAULT_DELIVERY, normalizeDeliveryConfig, derivePending, checkType, checkSize,
  checkPathAllowed, checkMagic, hasSensitiveName, isSensitivePath, looksLikeImageHead,
  deliveryError, rateLimit, pushSendTime, recentDeliveries, parseItemRef,
} from './owner-delivery.js';

const HOUR = 60 * 60 * 1000;

/** `data/characters/<角色>/subsystems/delivery.json` */
export function deliveryFilePath(characterDir) {
  return path.join(subsystemsDir(characterDir), 'delivery.json');
}

export function emptyDeliveryState() {
  return { version: 1, delivered: [], failures: {}, sendTimes: [], updatedAt: '' };
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function atomicWriteJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

function normalizeState(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const delivered = (Array.isArray(src.delivered) ? src.delivered : [])
    .filter((item) => item && typeof item === 'object' && item.itemId)
    .map((item) => ({
      itemId: String(item.itemId).slice(0, 120),
      path: String(item.path ?? '').slice(0, 1000),
      name: String(item.name ?? '').slice(0, 200),
      kind: String(item.kind ?? '').slice(0, 20),
      bytes: Math.max(0, Number(item.bytes) || 0),
      source: String(item.source ?? '').slice(0, 20),
      commandId: String(item.commandId ?? '').slice(0, 60),
      messageId: String(item.messageId ?? '').slice(0, 80),
      via: String(item.via ?? '').slice(0, 20),
      by: String(item.by ?? '').slice(0, 20),
      sentAt: Number(item.sentAt) || 0,
    }))
    .slice(-200);
  const failures = {};
  for (const [key, value] of Object.entries(src.failures && typeof src.failures === 'object' ? src.failures : {})) {
    if (!key || !value || typeof value !== 'object') continue;
    failures[String(key).slice(0, 120)] = {
      tries: Math.max(0, Math.min(9, Number(value.tries) || 0)),
      lastError: String(value.lastError ?? '').slice(0, 300),
      at: Number(value.at) || 0,
    };
  }
  const now = Date.now();
  const sendTimes = (Array.isArray(src.sendTimes) ? src.sendTimes : [])
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v) && v > 0 && now - v < HOUR)
    .sort((a, b) => a - b)
    .slice(-200);
  return { version: 1, delivered, failures, sendTimes, updatedAt: String(src.updatedAt ?? '').slice(0, 40) };
}

export function readDeliveryState(characterDir) {
  return normalizeState(readJson(deliveryFilePath(characterDir), null) ?? {});
}

function saveState(characterDir, state) {
  const next = normalizeState({ ...state, updatedAt: new Date().toISOString() });
  atomicWriteJson(deliveryFilePath(characterDir), next);
  return next;
}

/**
 * 允许根：画画成片目录 + 工作根 `_work`。
 * 注意：只用于“从清单发”；控制台手动发可以选任意位置（仍需类型/大小/敏感校验）。
 */
export function deliveryRoots({ cfg = {}, workspaceRoot = process.cwd() } = {}) {
  const paintOutput = path.resolve(String(cfg?.subsystems?.paint?.outputDir || DEFAULT_PAINT_OUTPUT_DIR));
  const workRoot = path.resolve(String(process.env.GENZAI_WORKSPACE_ROOT || workspaceRoot || process.cwd()), '_work');
  return { roots: [paintOutput, workRoot], paintOutput, workRoot };
}

/**
 * 校验一件待发文件（存在/realpath/类型/大小/魔数/敏感名/允许根）。
 * @param {{characterDir:string, cfg:object, item:object, workspaceRoot?:string, allowAnyRoot?:boolean}} args
 */
export function inspectItem({ characterDir, cfg = {}, item = {}, workspaceRoot = process.cwd(), allowAnyRoot = false } = {}) {
  const rawPath = String(item.path ?? '').trim();
  if (!rawPath) return deliveryError('DELIVERY_FILE_MISSING', '这条没有可用文件路径');
  let real = '';
  let stat = null;
  try {
    stat = fs.statSync(rawPath);
    if (!stat.isFile()) return deliveryError('DELIVERY_FILE_MISSING', '这个路径不是文件');
    real = fs.realpathSync(rawPath);
  } catch {
    return deliveryError('DELIVERY_FILE_MISSING', '文件已不存在（可能被移动/删除）');
  }
  if (!stat.size) return deliveryError('DELIVERY_FILE_MISSING', '文件是空的');
  // 配置/凭据位置：无论哪条通道（清单 / 控制台手动）都不发。
  if (isSensitivePath(real)) {
    return deliveryError('DELIVERY_PATH_DENIED', '这个位置属于配置/凭据，不允许发送');
  }
  if (!allowAnyRoot) {
    const { roots } = deliveryRoots({ cfg, workspaceRoot });
    const allowed = checkPathAllowed(real, { roots, base: workspaceRoot });
    if (!allowed.ok) return allowed;
  }
  const name = path.basename(real);
  if (hasSensitiveName(name)) {
    return deliveryError('DELIVERY_SENSITIVE', '文件名疑似包含令牌/凭据');
  }
  const type = checkType(name);
  if (!type.ok) return type;
  const size = checkSize(stat.size, type.kind, cfg.socialV2?.delivery ?? DEFAULT_DELIVERY);
  if (!size.ok) return size;
  let head = Buffer.alloc(0);
  try {
    const fd = fs.openSync(real, 'r');
    try {
      head = Buffer.alloc(16);
      const read = fs.readSync(fd, head, 0, 16, 0);
      head = head.subarray(0, read);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // 读不到文件头就交给桥接发送阶段报错；这里不拦（部分网络盘可能短暂失败）。
  }
  if (head.length) {
    const magic = checkMagic(head, type.kind, type.ext);
    if (!magic.ok) return magic;
  }
  return {
    ok: true,
    record: {
      itemId: String(item.itemId ?? '').trim(),
      path: real,
      name,
      kind: type.kind,
      bytes: stat.size,
      source: String(item.source ?? '').slice(0, 20),
      commandId: String(item.commandId ?? '').slice(0, 60),
      at: Number(item.at) || 0,
    },
  };
}

/**
 * 待发清单：命令投影 → 真实文件校验。
 * @returns {{items:Array, skipped:object, state:object}}
 */
export function listPending({ characterDir, cfg = {}, now = Date.now(), workspaceRoot = process.cwd(), maxItems = 50 } = {}) {
  const deliveryCfg = normalizeDeliveryConfig(cfg.socialV2?.delivery ?? {});
  const state = readDeliveryState(characterDir);
  const commands = readCommands(characterDir).items;
  const derived = derivePending({
    commands,
    delivered: state.delivered,
    now,
    ttlDays: deliveryCfg.pendingTtlDays,
    baseDir: workspaceRoot,
    maxItems,
  });
  const items = [];
  const skipped = { ...derived.skipped, invalid: 0, reasons: {} };
  for (const item of derived.items) {
    const checked = inspectItem({ characterDir, cfg, item, workspaceRoot });
    if (!checked.ok) {
      skipped.invalid += 1;
      const key = String(checked.code || 'DELIVERY_FILE_MISSING');
      skipped.reasons[key] = (skipped.reasons[key] || 0) + 1;
      continue;
    }
    items.push(checked.record);
  }
  return { items, skipped, total: items.length, state };
}

/** 按编号或条目 id 取一件待发文件（重新校验）。 */
export function resolvePendingItem({ characterDir, cfg = {}, ref, now = Date.now(), workspaceRoot = process.cwd() } = {}) {
  const pending = listPending({ characterDir, cfg, now, workspaceRoot });
  const parsed = parseItemRef(ref, pending.items);
  if (!parsed.ok) return parsed;
  return { ok: true, item: parsed.item, items: pending.items, skipped: pending.skipped };
}

/** 记一次成功发送（去重用 itemId）。 */
export function recordDelivery(characterDir, record = {}) {
  const state = readDeliveryState(characterDir);
  const entry = {
    itemId: String(record.itemId ?? '').trim() || `web:${Date.now()}`,
    path: String(record.path ?? '').slice(0, 1000),
    name: String(record.name ?? '').slice(0, 200),
    kind: String(record.kind ?? '').slice(0, 20),
    bytes: Math.max(0, Number(record.bytes) || 0),
    source: String(record.source ?? '').slice(0, 20),
    commandId: String(record.commandId ?? '').slice(0, 60),
    messageId: String(record.messageId ?? '').slice(0, 80),
    via: String(record.via ?? '').slice(0, 20),
    by: String(record.by ?? 'qq').slice(0, 20),
    sentAt: Number(record.sentAt) || Date.now(),
  };
  state.delivered = [...state.delivered.filter((item) => item.itemId !== entry.itemId), entry].slice(-200);
  delete state.failures[entry.itemId];
  return saveState(characterDir, state);
}

/** 在已发记录里找一条（重发用）。 */
export function findDelivered(characterDir, itemId) {
  const wanted = String(itemId ?? '').trim();
  if (!wanted) return null;
  const state = readDeliveryState(characterDir);
  return state.delivered.find((item) => item.itemId === wanted) ?? null;
}

/** 记一次发送失败（连接类错误用于启动补发）。 */
export function recordFailure(characterDir, itemId, message = '') {
  const state = readDeliveryState(characterDir);
  const key = String(itemId ?? '').trim() || `unknown:${Date.now()}`;
  const prev = state.failures[key] ?? { tries: 0 };
  state.failures[key] = {
    tries: Math.min(9, (Number(prev.tries) || 0) + 1),
    lastError: String(message ?? '').slice(0, 300),
    at: Date.now(),
  };
  return saveState(characterDir, state);
}

/** 发送前的滑动窗口检查（读 persisted sendTimes）。 */
export function rateCheck(characterDir, cfg = {}, now = Date.now()) {
  const state = readDeliveryState(characterDir);
  return rateLimit(state.sendTimes, now, cfg.socialV2?.delivery ?? DEFAULT_DELIVERY);
}

/** 发送成功后把时间点写入窗口。 */
export function commitSendTime(characterDir, now = Date.now()) {
  const state = readDeliveryState(characterDir);
  state.sendTimes = pushSendTime(state.sendTimes, now);
  return saveState(characterDir, state);
}

/** 最近发送记录（展示用）；keep 来自配置。 */
export function recentRecords(characterDir, cfg = {}) {
  const deliveryCfg = normalizeDeliveryConfig(cfg.socialV2?.delivery ?? {});
  const state = readDeliveryState(characterDir);
  return recentDeliveries(state.delivered, deliveryCfg.keepRecent);
}

/**
 * 抓一张网图到临时文件（https + 公网 + 大小闸 + 图片魔数都由 safeFetchBuffer 负责）。
 * @returns {{ok:true, path:string, bytes:number, ext:string}|object}
 */
export async function fetchWebImage(url, { maxBytes = DEFAULT_DELIVERY.maxImageBytes, tmpDir = '' } = {}) {
  const target = String(url ?? '').trim();
  if (!/^https:\/\//i.test(target)) {
    return deliveryError('DELIVERY_URL_DENIED', '网图只接受 https 地址');
  }
  let fetched = null;
  try {
    fetched = await safeFetchBuffer(target, Math.max(64 * 1024, Math.min(512 * 1024 * 1024, Number(maxBytes) || DEFAULT_DELIVERY.maxImageBytes)));
  } catch (error) {
    const message = String(error?.message ?? error);
    const code = /不是有效图片|not.*image/i.test(message) ? 'DELIVERY_NOT_IMAGE' : 'DELIVERY_URL_DENIED';
    return deliveryError(code, message);
  }
  const buffer = fetched?.buffer;
  if (!buffer || !buffer.length) return deliveryError('DELIVERY_NOT_IMAGE', '抓到的图片是空的');
  const ext = looksLikeImageHead(buffer)
    ? (buffer[0] === 0x89 ? '.png' : buffer[0] === 0xff ? '.jpg' : buffer.subarray(0, 4).toString() === 'GIF8' ? '.gif' : '.webp')
    : '';
  if (!ext) return deliveryError('DELIVERY_NOT_IMAGE', '抓到的内容不是图片');
  const dir = String(tmpDir || '').trim() || fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-delivery-'));
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  const file = path.join(dir, `web-${Date.now()}-${Math.random().toString(16).slice(2, 8)}${ext}`);
  fs.writeFileSync(file, buffer, { mode: 0o600 });
  return { ok: true, path: file, bytes: buffer.length, ext };
}

export function deleteTempFile(file) {
  const target = String(file ?? '').trim();
  if (!target) return;
  try { fs.unlinkSync(target); } catch {}
}

/**
 * 启动补发：只补“曾经连接失败”的条目，每条最多试一次本轮，总次数 ≤ 3。
 * @param {{characterDir:string, cfg:object, now?:number, workspaceRoot?:string, send:Function, maxItems?:number}} args
 */
export async function flushFailedDeliveries({
  characterDir, cfg = {}, now = Date.now(), workspaceRoot = process.cwd(), send, maxItems = 5,
} = {}) {
  if (typeof send !== 'function') return { ok: false, attempted: 0, sent: 0 };
  const state = readDeliveryState(characterDir);
  const failedIds = Object.keys(state.failures).filter((id) => Number(state.failures[id]?.tries) < 3);
  if (!failedIds.length) return { ok: true, attempted: 0, sent: 0 };
  const pending = listPending({ characterDir, cfg, now, workspaceRoot });
  const byId = new Map(pending.items.map((item) => [item.itemId, item]));
  let attempted = 0;
  let sent = 0;
  for (const id of failedIds.slice(0, maxItems)) {
    const item = byId.get(id);
    if (!item) continue;
    attempted += 1;
    try {
      const result = await send(item);
      recordDelivery(characterDir, {
        ...item,
        messageId: result?.messageId ?? '',
        via: result?.via ?? 'file',
        by: 'startup',
      });
      sent += 1;
    } catch (error) {
      recordFailure(characterDir, id, String(error?.message ?? error).slice(0, 300));
    }
  }
  return { ok: true, attempted, sent };
}
