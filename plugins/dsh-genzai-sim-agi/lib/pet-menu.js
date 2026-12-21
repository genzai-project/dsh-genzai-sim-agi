/**
 * @file lib/pet-menu.js
 * @role P66-S5 功能键/说话/轻工作台的宿主侧纯逻辑（图标/弧位/手势阈值/输入校验/包校验）
 * @exports core 里的纯函数 + workbenchSnapshot / saveWorkbenchDoc / importPackManifest / exportPackManifest
 * @depends pet-app/src/renderer/menu-core.js（UMD，角色窗与主进程共用同一份阈值/弧位）
 * @note 不碰 token、不抓屏、不写用户聊天；设置写入仍只走 pet-config 的原子写。
 * @ai 改图标/阈值先改 menu-core.js，再跑 scripts/test-pet-menu.mjs。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const core = require('../pet-app/src/renderer/menu-core.js');

export const VERSION = core.VERSION;
export const DOUBLE_MS = core.DOUBLE_MS;
export const MAX_MOVE_PX = core.MAX_MOVE_PX;
export const ACTIVATION_COOLDOWN_MS = core.ACTIVATION_COOLDOWN_MS;
export const MENU_AUTO_CLOSE_MS = core.MENU_AUTO_CLOSE_MS;
export const WRENCH_AUTO_CLOSE_MS = core.WRENCH_AUTO_CLOSE_MS;
export const TOOLTIP_DELAY_MS = core.TOOLTIP_DELAY_MS;
export const HOTKEY = core.HOTKEY;
export const ICONS = core.ICONS;
export const MOUSE_PERMISSION = core.MOUSE_PERMISSION;
export const ARC = core.ARC;
export const WORKBENCH_SECTIONS = core.WORKBENCH_SECTIONS;
export const arcLayout = core.arcLayout;
export const wrenchPlacement = core.wrenchPlacement;
export const menuPlacement = core.menuPlacement;
export const createActivationGate = core.createActivationGate;
export const menuShouldAutoClose = core.menuShouldAutoClose;
export const wrenchShouldAutoClose = core.wrenchShouldAutoClose;
export const iconById = core.iconById;
export const iconAction = core.iconAction;
export const validateChatInput = core.validateChatInput;
export const chatErrorCode = core.chatErrorCode;
export const cleanBubbleText = core.cleanBubbleText;
export const trimChatHistory = core.trimChatHistory;
export const publicChatResult = core.publicChatResult;
export const sanitizeModelId = core.sanitizeModelId;
export const validatePackManifest = core.validatePackManifest;
export const validateWorkbenchDoc = core.validateWorkbenchDoc;

/** data/pet 下的小文件读写：只用于 motions/lines/manifest，不碰其他用户数据。 */
function petRoot(stateDir) {
  return path.join(String(stateDir || ''), 'pet');
}

function readJson(file, fallback = null) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch {}
  return file;
}

function mtime(file) {
  try { return fs.statSync(file).mtimeMs; } catch { return 0; }
}

function bytes(file) {
  try { return fs.statSync(file).size; } catch { return 0; }
}

/** 当前保留 pro 逐帧包（data/pet/packs/genzai-v4/manifest.json）的只读摘要；旧 aboutme 已归档。 */
export function readFramePack(stateDir) {
  const file = path.join(petRoot(stateDir), 'packs', 'genzai-v4', 'manifest.json');
  const manifest = readJson(file, null);
  if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.actions)) {
    return { ok: false, reason: 'missing', hint: 'data/pet/packs/genzai-v4/ 没有 manifest.json（当前 pro 运行包未安装）' };
  }
  return {
    ok: true,
    id: String(manifest.id || 'genzai-v4').slice(0, 32),
    name: String(manifest.name || 'genzai-v4-pets').slice(0, 60),
    actions: manifest.actions.map((item) => ({
      id: String(item.id || '').slice(0, 24),
      label: String(item.label || '').slice(0, 24),
      loop: item.loop === true,
      oneShot: item.oneShot === true,
    })),
    phaseActions: manifest.phaseActions && typeof manifest.phaseActions === 'object' ? manifest.phaseActions : {},
    source: manifest.source && typeof manifest.source === 'object' ? manifest.source : null,
    license: manifest.license && typeof manifest.license === 'object' ? manifest.license : null,
    file,
    updatedAt: mtime(file),
  };
}

/** 已装的桌宠包（data/pet/models/<id>/manifest.json）；只读概况。 */
export function listPacks(stateDir) {
  const dir = path.join(petRoot(stateDir), 'models');
  let names = [];
  try { names = fs.readdirSync(dir, { withFileTypes: true }).filter((item) => item.isDirectory()).map((item) => item.name); } catch {}
  const packs = [];
  for (const name of names.slice(0, 50)) {
    const id = sanitizeModelId(name);
    if (!id || id !== name) continue;
    const manifest = readJson(path.join(dir, name, 'manifest.json'), null);
    if (!manifest || typeof manifest !== 'object') continue;
    packs.push({
      id,
      name: String(manifest.name || id).slice(0, 60),
      backend: String(manifest.backend || '').slice(0, 16),
      version: String(manifest.version || '').slice(0, 20),
      builtin: false,
      bytes: bytes(path.join(dir, name, 'manifest.json')),
      updatedAt: mtime(path.join(dir, name, 'manifest.json')),
    });
  }
  return packs;
}

/**
 * 轻工作台快照：形象/动作映射/台词/眼睛/诊断/桌宠包。
 * 只读；写操作走 saveWorkbenchDoc / importPackManifest。
 */
export function workbenchSnapshot({ stateDir = '', modelInfo = null, diagnostics = null } = {}) {
  const framePack = readFramePack(stateDir);
  const motionsFile = path.join(petRoot(stateDir), 'motions.json');
  const linesFile = path.join(petRoot(stateDir), 'lines.json');
  const motions = readJson(motionsFile, null);
  const lines = readJson(linesFile, null);
  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    sections: WORKBENCH_SECTIONS,
    model: modelInfo && typeof modelInfo === 'object' ? modelInfo : null,
    framePack,
    motions: motions && typeof motions === 'object' && !Array.isArray(motions) ? motions : null,
    lines: lines && typeof lines === 'object' && !Array.isArray(lines) ? lines : null,
    motionsSource: motions ? 'data/pet/motions.json' : '默认（未保存）',
    linesSource: lines ? 'data/pet/lines.json' : '默认（未保存）',
    files: {
      motions: { exists: motions !== null, bytes: bytes(motionsFile), updatedAt: mtime(motionsFile) },
      lines: { exists: lines !== null, bytes: bytes(linesFile), updatedAt: mtime(linesFile) },
    },
    packs: listPacks(stateDir),
    diagnostics: diagnostics && typeof diagnostics === 'object' ? diagnostics : null,
    hint: 'S5 只做架子：动作映射/台词可看可存（JSON）；完整时间轴/曲线工作台仍未做（留后续版本）。',
  };
}

/** 保存 data/pet/motions.json 或 lines.json（校验后原子写）。 */
export function saveWorkbenchDoc(stateDir, kind, value) {
  const checked = validateWorkbenchDoc(kind, value);
  if (!checked.ok) return checked;
  const file = path.join(petRoot(stateDir), `${String(kind)}.json`);
  try {
    writeJsonAtomic(file, value);
  } catch (error) {
    return {
      ok: false,
      code: 'PET_WORKBENCH_WRITE_FAILED',
      error: `保存 ${kind}.json 失败`,
      hint: String(error?.message ?? error).slice(0, 160),
    };
  }
  return { ok: true, kind, bytes: checked.bytes, file, settingsHint: '已写入 data/pet/；重载桌宠后生效（热重载仍未做，留后续版本）' };
}

/** 桌宠包导入：校验 manifest 后装到 data/pet/models/<id>/manifest.json。 */
export function importPackManifest(stateDir, manifest, options = {}) {
  const checked = validatePackManifest(manifest);
  if (!checked.ok) return checked;
  const id = checked.manifest.id;
  const dir = path.join(petRoot(stateDir), 'models', id);
  const file = path.join(dir, 'manifest.json');
  const exists = fs.existsSync(file);
  if (exists && options.overwrite !== true) {
    return {
      ok: false, code: 'PET_PACK_EXISTS', status: 409,
      error: `桌宠包 ${id} 已存在`,
      hint: '换一个 id，或带 overwrite:true 覆盖（只覆盖 manifest，不删素材）',
    };
  }
  try {
    writeJsonAtomic(file, checked.manifest);
  } catch (error) {
    return { ok: false, code: 'PET_PACK_WRITE_FAILED', error: '写入桌宠包失败', hint: String(error?.message ?? error).slice(0, 160) };
  }
  return { ok: true, id, file, manifest: checked.manifest, overwritten: exists };
}

/** 桌宠包导出：只导出 manifest（素材随文件夹；完整 zip 打包仍未做，留后续版本）。 */
export function exportPackManifest(stateDir, id) {
  const safe = sanitizeModelId(id || 'genzai-v4');
  if (!safe) return { ok: false, code: 'PET_PACK_BAD_ID', error: '桌宠包 id 不合法' };
  const candidates = [
    { source: 'models', file: path.join(petRoot(stateDir), 'models', safe, 'manifest.json') },
    { source: 'packs', file: path.join(petRoot(stateDir), 'packs', safe, 'manifest.json') },
  ];
  for (const item of candidates) {
    const manifest = readJson(item.file, null);
    if (manifest && typeof manifest === 'object') {
      return {
        ok: true, id: safe, source: item.source, manifest,
        note: 'S5 只导出 manifest；素材仍在原文件夹，完整 zip 打包仍未做（留后续版本）。',
      };
    }
  }
  return { ok: false, code: 'PET_PACK_NOT_FOUND', error: `没有找到桌宠包 ${safe}`, hint: '先导入 manifest，或把素材放进 data/pet/models/<id>/' };
}
