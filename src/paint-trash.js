/**
 * @file src/paint-trash.js
 * @role 画画回收站（P43-R6）：只移动不删除；恢复冲突自动加 `-2`；路径守卫
 * @exports PAINT_TRASH_DIR, paintTrashDir, movePaintFileToTrash, restorePaintFile
 * @depends node:fs/node:path、./paint-inbox.js
 * @note 回收站是 `<根>/_trash/<日期>/`，不自动清空；只处理单文件（+ 同名 .json sidecar），
 *       不读任意本地文件；跨盘时退回 copy+unlink（仍是移动语义）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { isPathInsidePaintRoot, paintDateKey } from './paint-inbox.js';

export const PAINT_TRASH_DIR = '_trash';

export function paintTrashDir(root, now = Date.now()) {
  return path.join(String(root || ''), PAINT_TRASH_DIR, paintDateKey(now));
}

function nextAvailable(dir, name) {
  const ext = path.extname(name);
  const base = name.slice(0, -ext.length);
  let candidate = path.join(dir, name);
  let n = 2;
  while (fs.existsSync(candidate) && n < 10_000) {
    candidate = path.join(dir, `${base}-${n}${ext}`);
    n += 1;
  }
  return candidate;
}

function moveFile(from, to) {
  try {
    fs.renameSync(from, to);
  } catch (error) {
    if (String(error?.code || '') !== 'EXDEV') throw error;
    fs.copyFileSync(from, to);
    fs.unlinkSync(from);
  }
}

/**
 * 把一个成片/参考图移入回收站（连同 `<file>.json` sidecar）。
 * @param {{root:string, file:string, now?:number}} input
 * @returns {{ok:true,from:string,to:string,name:string,bytes:number,sidecar:boolean}
 *   | {ok:false,code:string,error:string,hint?:string}}
 */
export function movePaintFileToTrash({ root = '', file = '', now = Date.now() } = {}) {
  const wanted = String(file || '').trim();
  if (!wanted) return { ok: false, code: 'PAINT_TRASH_REQUIRED', error: '缺少要移入回收站的文件' };
  let real = '';
  try { real = fs.realpathSync(wanted); } catch {
    return { ok: false, code: 'PAINT_TRASH_NOT_FOUND', error: '文件不存在或已被移走', hint: '刷新作品库再看' };
  }
  if (!isPathInsidePaintRoot(root, real)) {
    return {
      ok: false, code: 'PAINT_TRASH_OUTSIDE',
      error: '只能移入成片/参考图目录里的文件',
      hint: '画画页只管理自己的成片和参考图，不碰其它本地文件',
    };
  }
  const stat = fs.statSync(real);
  if (!stat.isFile()) return { ok: false, code: 'PAINT_TRASH_NOT_FILE', error: '不是一个文件' };
  const dir = paintTrashDir(root, now);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const dest = nextAvailable(dir, path.basename(real));
    moveFile(real, dest);
    let sidecar = false;
    const fromSidecar = `${real}.json`;
    if (fs.existsSync(fromSidecar)) {
      moveFile(fromSidecar, `${dest}.json`);
      sidecar = true;
    }
    return { ok: true, from: real, to: dest, name: path.basename(dest), bytes: stat.size, sidecar };
  } catch (error) {
    return {
      ok: false, code: 'PAINT_TRASH_MOVE',
      error: `移入回收站失败：${String(error?.message ?? error).slice(0, 200)}`,
      hint: '确认磁盘可写、文件没被占用',
    };
  }
}

/**
 * 从回收站恢复到原路径；原位置已有文件时自动改 `-2`。
 * @param {{trashPath:string, targetPath:string, now?:number}} input
 */
export function restorePaintFile({ trashPath = '', targetPath = '' } = {}) {
  const source = String(trashPath || '').trim();
  const target = String(targetPath || '').trim();
  if (!source || !target) return { ok: false, code: 'PAINT_TRASH_RESTORE_ARGS', error: '缺少回收站文件或恢复目标' };
  let real = '';
  try { real = fs.realpathSync(source); } catch {
    return { ok: false, code: 'PAINT_TRASH_GONE', error: '回收站里没有这个文件', hint: '刷新回收站再看' };
  }
  if (!path.resolve(real).split(path.sep).some((part) => part.toLowerCase() === PAINT_TRASH_DIR)) {
    return { ok: false, code: 'PAINT_TRASH_NOT_IN_TRASH', error: '这个文件不在回收站目录里' };
  }
  const dir = path.dirname(path.resolve(target));
  try {
    fs.mkdirSync(dir, { recursive: true });
    const final = fs.existsSync(target) ? nextAvailable(dir, path.basename(target)) : path.resolve(target);
    moveFile(real, final);
    let sidecar = false;
    const sourceSidecar = `${real}.json`;
    if (fs.existsSync(sourceSidecar)) {
      moveFile(sourceSidecar, `${final}.json`);
      sidecar = true;
    }
    return {
      ok: true, from: real, to: final, name: path.basename(final),
      renamed: final !== path.resolve(target), bytes: fs.statSync(final).size, sidecar,
    };
  } catch (error) {
    return {
      ok: false, code: 'PAINT_TRASH_RESTORE',
      error: `恢复失败：${String(error?.message ?? error).slice(0, 200)}`,
      hint: '确认目标目录可写、文件没被占用',
    };
  }
}
