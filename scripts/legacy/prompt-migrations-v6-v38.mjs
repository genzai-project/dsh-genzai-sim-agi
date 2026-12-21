/**
 * @file scripts/legacy/prompt-migrations-v6-v38.mjs
 * @role 离线旧链：v6–v38 store → registry 38（运行时不再 import 本文件）。
 * @exports migrateLegacyStore
 * @depends ./prompt-modules-v38.mjs（R9 时的完整旧模块快照）
 * @note 只给 scripts/upgrade-prompt-modules.mjs 和 legacy 测试用；无网络、不写用户目录。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readPromptModules } from './prompt-modules-v38.mjs';

/**
 * 把旧 store 跑完整旧链，返回 registry 38 的安全形状。
 * 不写目标目录；临时目录只在系统 temp 下。
 * @param {object} raw 旧 prompt-modules.json 对象
 * @returns {object} registry 38 store
 */
export function migrateLegacyStore(raw) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-legacy-prompt-'));
  try {
    fs.writeFileSync(path.join(dir, 'prompt-modules.json'), `${JSON.stringify(raw ?? {}, null, 2)}\n`, 'utf8');
    return readPromptModules(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
