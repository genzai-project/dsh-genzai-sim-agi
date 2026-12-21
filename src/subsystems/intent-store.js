/**
 * @file src/subsystems/intent-store.js
 * @role P63-R4：自主意图文档的读写（`<角色>/subsystems/intent.json`）
 * @exports intentPath, readIntent, patchIntent, writeIntent
 * @depends ./intent.js, ./state.js, ../config-lock.js
 * @note 默认关时**不建目录、不写盘**：read 只读（文件不存在回空文档）。
 *       写都在每角色子系统锁里做（宿主/桥接两个进程共用），原子写 + 写前备份一份 `.bak`。
 *       只写 day/text/status/attempts/announcedAt/acceptedAt/updatedAt/history，
 *       不写绝对路径/令牌。
 * @ai 改这个文件前：① 坏 JSON 当空文档，绝不整份删（用户数据）；② 写前备份只留最近一份；
 *     ③ 不要把日志逻辑塞进来（意图只有一份文档，没有 jsonl）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { withConfigLock } from '../config-lock.js';
import { ensureSubsystemDirs, subsystemsDir } from './state.js';
import { emptyIntentDoc, normalizeIntentDoc, DEFAULT_INTENT_CONFIG } from './intent.js';

export function intentPath(characterDir) {
  return path.join(subsystemsDir(characterDir), 'intent.json');
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch {}
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

/** 写前备份最近一份（只留 intent.json.bak，失败不影响写入）。 */
function backupBeforeWrite(file) {
  try {
    if (!fs.existsSync(file)) return;
    if (fs.statSync(file).size <= 0) return;
    fs.copyFileSync(file, `${file}.bak`);
  } catch {}
}

/** 只读；文件不存在/坏 JSON → 空文档（不创建目录）。 */
export function readIntent(characterDir, { characterId = '' } = {}) {
  if (!characterDir) return emptyIntentDoc(characterId);
  const raw = readJson(intentPath(characterDir), null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyIntentDoc(characterId);
  return normalizeIntentDoc(raw, {
    characterId: characterId || raw.characterId || '',
    textMaxChars: DEFAULT_INTENT_CONFIG.textMaxChars,
  });
}

/**
 * 锁内读-改-写。mutator 返回新文档或 undefined（只改传入对象）。
 * options.now 可注入"当前时间"（换日裁剪 history 用；测试/确定性回放用；不传则用真实时钟）。
 * @returns {object} 新文档（读失败/锁失败时回退到当前文档）
 */
export function patchIntent(characterDir, characterId, mutator, options = {}) {
  if (!characterDir || typeof mutator !== 'function') return readIntent(characterDir, { characterId });
  const file = intentPath(characterDir);
  try {
    ensureSubsystemDirs(characterDir);
    return withConfigLock(file, () => {
      const current = readIntent(characterDir, { characterId });
      const next = mutator(current) ?? current;
      const value = {
        ...normalizeIntentDoc(next, { characterId, ...(options?.now !== undefined ? { now: options.now } : {}) }),
        version: 1,
        updatedAt: Date.now(),
      };
      backupBeforeWrite(file);
      atomicWrite(file, `${JSON.stringify(value, null, 2)}\n`);
      return value;
    });
  } catch {
    return readIntent(characterDir, { characterId });
  }
}

/** 整份写（调用方已经算好新文档；仍走锁 + 原子写 + 备份）。 */
export function writeIntent(characterDir, characterId, doc) {
  return patchIntent(characterDir, characterId, () => doc);
}
