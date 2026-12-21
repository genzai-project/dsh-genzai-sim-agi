// 语音包「装没装」的唯一判定规则：桥接与插件共用，避免两套规则各自漂移。
//
// 背景（2026-11-12）：本地语音包明明在磁盘上（桥接自己也报 installed=true），
// 但「开关」/「语音」页在 QQ 桥接没启动时把它显示成「未安装」——因为插件侧
// 只拿桥接返回值，桥接不在就当成空。这里把「目录解析 + 安装标记」抽成纯逻辑，
// 让插件在桥接停止时也能读本机文件，页面才有资格说「已安装 / 未安装 / 状态未知」。
//
// 规则与旧实现保持一致（不要改语义）：
// - 配置的安装位置若误填到包目录本身（.../voice-local），自动退到父目录；
// - 安装标记：config.toml / config.example.toml / models.json 任一存在；
// - 配置目录里没有时，再去旧的候选目录找（仓库 state、cwd、Documents、home）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 判定「这个目录里是一份已经落地的语音包」的文件标记。 */
export const PACK_MARKERS = Object.freeze(['config.toml', 'config.example.toml', 'models.json']);

/** 解析安装根目录；base 指向 voice-local/voice-cloud 本身时退到父目录。 */
export function resolvePacksDir(base, fallback = '') {
  const raw = String(base ?? '').trim() || String(fallback ?? '').trim();
  let resolved = path.resolve(raw || '.');
  const leaf = path.basename(resolved).toLowerCase();
  if (leaf === 'voice-local' || leaf === 'voice-cloud') resolved = path.dirname(resolved);
  return resolved;
}

/** 返回该目录里实际存在的安装标记（空数组 = 不是包目录）。 */
export function packMarkers(dir) {
  const found = [];
  for (const name of PACK_MARKERS) {
    try {
      if (fs.existsSync(path.join(dir, name))) found.push(name);
    } catch {}
  }
  return found;
}

export function hasPackMarkers(dir) {
  return packMarkers(dir).length > 0;
}

/**
 * 已知会放语音包的目录（按可信度）：配置目录、调用方补充的旧目录、cwd、用户目录常见位置。
 * @param {{packsDir?: string, id: string, extra?: string[], cwd?: string, home?: string}} opts
 */
export function packDirCandidates({ packsDir, id, extra = [], cwd = process.cwd(), home = os.homedir() } = {}) {
  const list = [];
  const push = (base) => {
    if (!base) return;
    const dir = path.join(path.resolve(base), String(id));
    if (!list.includes(dir)) list.push(dir);
  };
  if (packsDir) push(packsDir);
  for (const base of Array.isArray(extra) ? extra : []) push(base);
  push(path.join(cwd, 'state', 'voice-packs'));
  push(path.join(home, 'Documents', 'surfcore', 'state', 'voice-packs'));
  push(path.join(home, 'surfcore', 'state', 'voice-packs'));
  return list;
}

/** 在候选目录里找真正有安装标记的那一份；找不到返回 ''。 */
export function findPackDir({ packsDir, id, extra = [], cwd, home } = {}) {
  for (const dir of packDirCandidates({ packsDir, id, extra, cwd, home })) {
    if (hasPackMarkers(dir)) return dir;
  }
  return '';
}

/**
 * 读本机语音包状态（不需要桥接）。
 * @returns {{packsDir: string, installed: boolean, dir: string, external: boolean}}
 */
export function detectLocalPack({ baseDir = '', fallbackDir = '', id = 'voice-local', extra = [], cwd, home } = {}) {
  const packsDir = resolvePacksDir(baseDir, fallbackDir);
  const expected = path.join(packsDir, id);
  const dir = hasPackMarkers(expected)
    ? expected
    : findPackDir({ packsDir, id, extra, cwd, home });
  return {
    packsDir,
    installed: Boolean(dir),
    dir: dir || '',
    external: Boolean(dir) && path.resolve(dir) !== path.resolve(expected),
  };
}
