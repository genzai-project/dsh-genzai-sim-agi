// 语音包管理器：把语音引擎做成"可选安装包"，surfcore 本体不背这几 GB。
//
// 设计要点：
// - npm 包里只有 manifest（几百字节），模型和运行时都在包内，装的时候才下载/复制。
// - 安装源支持两种：本地目录（开发期）和 http(s) zip（分发期）。zip 用系统自带 tar 解压。
// - 所有路径都限制在 packsDir 下面，卸载前先校验，避免误删用户别的东西。
// - 语音服务挂了绝不影响聊天：这里只负责"启停/状态"，不参与消息主流程。
// - 2026-11-07：安装位置若误填到包目录本身（.../voice-local）自动退父目录；
//   离线包只有 config.example.toml 也算已安装，启动前自动补 config.toml。

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { wavDurationMs } from './voice-tts.js';
import { stripCloudCredentials } from './voice-pack-secrets.js';
import { findPackDir, hasPackMarkers, resolvePacksDir } from './voice-pack-status.js';
import {
  IMPORT_CODES,
  ImportError,
  inspectImportSource,
  rewriteVenvConfig,
  prepareConfig,
  copyTree,
  dirSize,
  missingPackFiles,
  validateConfigText,
  renameWithRetry,
  removeWithRetry,
} from './voice-pack-import.js';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 启动日志可能是 Windows GBK（cmd/Python 控制台），不能一律按 UTF-8 解。 */
function decodeProcessLog(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer ?? ''), 'utf8');
  const utf8 = buf.toString('utf8');
  if (!utf8.includes('\uFFFD')) return utf8;
  try { return new TextDecoder('gbk').decode(buf); } catch { return utf8; }
}

/** 默认两个语音包。当前版本不再提供在线下载/网盘，包必须已经在本机或走「导入离线包」。 */
export const DEFAULT_MANIFESTS = [
  {
    id: 'voice-local',
    name: '本地语音包',
    version: '1.0.0',
    // 2026-10-28 更正：旧值 7.83GB 是开发机整目录（含 .venv 5.1GB + 日志），
    // 公开分发实际下载 ≈ 1.77GB（vendor 1.71 + models 0.05）。
    sizeBytes: 1_900_000_000,
    port: 8765,
    startScript: 'run.bat',
    stopScript: 'stop.bat',
    // 本地音色真正的推理进程：voxd(8765) 只是入口，合成要 GPT-SoVITS(9880)。
    // 2026-10-27：只起 run.bat 时发语音全 503，用户以为"语音坏了"。
    engineScript: 'gsv.bat',
    enginePort: 9880,
    engineWarmupHint: '本地音色引擎加载约 40 秒，期间发语音会失败，稍等再试',
    requires: { gpu: true, network: false },
    voices: [{ id: 'loli12-gsv', label: '小语（本地 · 女童声）' }],
    about: {
      summary: '在你自己的电脑上跑，不联网也能说话。',
      pros: ['完全免费', '断网可用', '延迟 1.0~1.5 秒'],
      cons: ['需要 NVIDIA 显卡（6G 显存以上）', '离线包约 1.8GB，需自备包后导入'],
    },
  },
];

function packsDir(cfg) {
  // 目录解析与「装没装」的判定统一在 src/voice-pack-status.js：
  // 插件在桥接没启动时也要用同一套规则读本机文件，不能各写一份。
  return resolvePacksDir(cfg?.voicePacks?.dir, path.join(REPO_ROOT, 'state', 'voice-packs'));
}

function stateFile(cfg) {
  return path.join(packsDir(cfg), 'installed.json');
}

async function readState(cfg) {
  try {
    return JSON.parse(await fsp.readFile(stateFile(cfg), 'utf8'));
  } catch {
    return { packs: {} };
  }
}

async function writeState(cfg, state) {
  await fsp.mkdir(packsDir(cfg), { recursive: true });
  await fsp.writeFile(stateFile(cfg), JSON.stringify(state, null, 2), 'utf8');
}

function manifests(cfg) {
  const extra = Array.isArray(cfg?.voicePacks?.manifests) ? cfg.voicePacks.manifests : [];
  const byId = new Map(DEFAULT_MANIFESTS.map((m) => [m.id, m]));
  for (const m of extra) byId.set(m.id, { ...byId.get(m.id), ...m });
  return [...byId.values()];
}

/** 按端口找监听进程并强杀（stop.bat 失效时的兜底）。 */
function killListeners(port) {
  return new Promise((resolve) => {
    const ps = spawn('powershell', ['-NoProfile', '-Command',
      `Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique | ForEach-Object { Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue; $_ }`],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    ps.stdout.on('data', (d) => { out += String(d); });
    ps.on('exit', () => resolve(out.trim().length > 0));
    ps.on('error', () => resolve(false));
  });
}

function packDir(cfg, id) {
  const root = packsDir(cfg);
  const dir = path.join(root, id);
  if (!dir.startsWith(root + path.sep)) throw new Error(`非法语音包 id：${id}`);
  // 配置目录里没有，就去候选目录找已经装好的那份（否则"装了却说没装"）。
  // 规则本体在 voice-pack-status.js，插件在本机兜底时用的是同一份。
  return findPackDir({ packsDir: root, id, extra: [path.join(REPO_ROOT, 'state', 'voice-packs')] }) || dir;
}

/** 这个包是否不在「配置的安装目录」里（UI 用来提示"已在别处安装"）。 */
function isExternalDir(cfg, id, dir) {
  return path.resolve(dir) !== path.resolve(path.join(packsDir(cfg), id));
}

/** TCP 探活：给 300ms，够本机服务回应。 */
function probePort(port, timeout = 300) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    const done = (ok) => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeout);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

async function exists(p) {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

// ── 云端凭据边界（2026-10-29）──────────────────────────────────────────────
//
// 实现已抽到 voice-pack-secrets.js：安装、离线导入、测试共用同一份清洗规则；
// 这里保留 re-export，旧调用方/测试不用改 import 路径。
export { stripCloudCredentials } from './voice-pack-secrets.js';

/**
 * 装完后的 `config.toml`：仓库只带 `config.example.toml` 时复制一份；
 * 新装一律清掉云端凭据（见上面的背景）。返回是否新建/是否清过，供进度条显示。
 */
export async function ensurePackConfig(dir, { hadOwnConfig = false } = {}) {
  const file = path.join(dir, 'config.toml');
  let created = false;
  if (!(await exists(file))) {
    const example = path.join(dir, 'config.example.toml');
    if (!(await exists(example))) throw new Error('包里没有 config.toml，可能下载的是错的文件');
    await fsp.copyFile(example, file);
    created = true;
  }
  if (hadOwnConfig) return { created, sanitized: false, file };
  const raw = await fsp.readFile(file, 'utf8');
  const cleaned = stripCloudCredentials(raw);
  if (cleaned !== raw) await fsp.writeFile(file, cleaned, 'utf8');
  return { created, sanitized: cleaned !== raw, file };
}

export function createVoicePacks(cfg) {
  const activeImports = new Map(); // id → 导入进度/错误（离线包复制与切换）

  function importTarget(id) {
    return path.join(packsDir(cfg), id);
  }

  function importSnapshot(rec) {
    if (!rec) return null;
    return {
      progress: rec.progress,
      phase: rec.phase,
      startedAt: rec.startedAt,
      error: rec.error || null,
      code: rec.code || null,
      hint: rec.hint || '',
      missing: Array.isArray(rec.missing) ? rec.missing : [],
      cancelled: Boolean(rec.cancelled),
      sourceDir: rec.sourceDir,
      targetDir: rec.targetDir,
      backupDir: rec.backupDir || null,
      verified: Boolean(rec.verified),
      result: rec.result || null,
    };
  }

  async function inspectImport(id, sourceDir) {
    const m = manifests(cfg).find((x) => x.id === id);
    if (!m) throw new ImportError(IMPORT_CODES.PACK_NOT_FOUND, `未知语音包：${id}`, { hint: '刷新设置页后重试。' });
    return inspectImportSource({ id, sourceDir, targetDir: importTarget(id) });
  }

  async function checkFreeSpace(dir, need) {
    try {
      await fsp.mkdir(dir, { recursive: true });
      const s = await fsp.statfs(dir);
      const free = Number(s.bavail) * Number(s.bsize);
      if (Number.isFinite(free) && free < need + 256 * 1024 * 1024) {
        throw new ImportError(IMPORT_CODES.DISK_FULL, '磁盘空间不足，无法导入离线包', {
          hint: `需要至少 ${(need / 1024 ** 3).toFixed(1)} GB，当前可用 ${(free / 1024 ** 3).toFixed(1)} GB。请清理磁盘，或把语音包安装目录换到空间更大的盘。`,
          detail: { freeBytes: free, needBytes: need },
        });
      }
    } catch (e) {
      if (e instanceof ImportError) throw e;
      // statfs 在个别文件系统上不可用：不阻塞导入，结构性错误仍会在复制时暴露。
    }
  }

  async function startImport(id, { sourceDir, allowUnverified = false } = {}) {
    const m = manifests(cfg).find((x) => x.id === id);
    if (!m) throw new ImportError(IMPORT_CODES.PACK_NOT_FOUND, `未知语音包：${id}`, { hint: '刷新设置页后重试。' });
    const prev = activeImports.get(id);
    if (prev && prev.phase !== '完成' && prev.phase !== '失败') {
      throw new ImportError('IMPORT_BUSY', '这个语音包正在导入中', {
        hint: '等当前导入结束，或先点「取消导入」。',
        status: 409,
      });
    }
    if (prev) activeImports.delete(id);

    const info = await inspectImport(id, sourceDir);
    if (!info.verified && !allowUnverified) {
      throw new ImportError(IMPORT_CODES.UNVERIFIED, '离线包没有完整性清单', {
        hint: '该包未经完整性验证，可能不完整或被替换。确认来源可信后点「仍要导入」。',
        status: 409,
        detail: { warnings: info.warnings || [] },
      });
    }
    const target = importTarget(id);
    if (await probePort(m.port)) {
      throw new ImportError(IMPORT_CODES.TARGET_RUNNING, '目标语音包正在运行，不能覆盖', {
        hint: '先在设置页停止这个语音包，再重新导入。',
        status: 409,
        detail: { port: m.port, targetDir: target },
      });
    }
    if (m.enginePort && await probePort(m.enginePort)) {
      throw new ImportError(IMPORT_CODES.TARGET_RUNNING, '音色引擎仍在运行，不能覆盖', {
        hint: `先停止本地音色引擎（端口 ${m.enginePort}），或点「先停止语音包」后再导入。`,
        status: 409,
        detail: { port: m.enginePort, targetDir: target },
      });
    }
    const source = info.sourceDir;
    const inPlace = path.resolve(source) === path.resolve(target);
    if (!inPlace) await checkFreeSpace(path.dirname(target), info.sizeBytes);
    const targetExists = await exists(target);
    const oldConfigPath = targetExists && (await exists(path.join(target, 'config.toml')))
      ? path.join(target, 'config.toml') : '';
    if (oldConfigPath) {
      let oldText = '';
      try { oldText = await fsp.readFile(oldConfigPath, 'utf8'); } catch (e) {
        throw new ImportError(IMPORT_CODES.CONFIG_INVALID, '读不到旧 config.toml，无法保留用户配置', {
          hint: '先备份旧包并修复/删除旧 config.toml 后再导入；导入不会覆盖它。',
          detail: { file: oldConfigPath, reason: String(e?.message || e) },
        });
      }
      const bad = validateConfigText(oldText);
      if (bad) {
        throw new ImportError(IMPORT_CODES.CONFIG_INVALID, `旧 config.toml 格式不对（${bad}）`, {
          hint: '旧配置不会被覆盖。请先备份并修复/删除旧 config.toml，再重新导入。',
          detail: { file: oldConfigPath },
        });
      }
    }
    const rec = {
      progress: 2,
      phase: '校验通过',
      startedAt: Date.now(),
      error: null,
      code: null,
      hint: '',
      missing: [],
      cancelled: false,
      sourceDir: source,
      targetDir: target,
      backupDir: null,
      verified: info.verified,
      result: null,
    };
    activeImports.set(id, rec);

    (async () => {
      let temp = '';
      let switched = false;
      try {
        if (!inPlace) {
          temp = path.join(packsDir(cfg), `.import-${id}-${Date.now()}`);
          await copyTree(source, temp, {
            onProgress: (pct, phase) => { rec.progress = pct; rec.phase = phase; },
            isCancelled: () => rec.cancelled,
          });
          if (rec.cancelled) throw new ImportError(IMPORT_CODES.CANCELLED, '导入已取消', { hint: '没有改动旧包；可以重新导入。', status: 409 });
          // 源目录若自带 config.toml，先立刻清掉凭据，避免临时目录里长时间留 key；
          // 有旧配置时下一步 prepareConfig 会用用户旧配置覆盖它。
          const tempConfig = path.join(temp, 'config.toml');
          if (await exists(tempConfig)) {
            const raw = await fsp.readFile(tempConfig, 'utf8').catch(() => '');
            if (raw) await fsp.writeFile(tempConfig, stripCloudCredentials(raw), 'utf8');
          }
          rec.phase = '处理配置';
          rec.progress = 78;
          await prepareConfig(temp, oldConfigPath);
          const missing = await missingPackFiles(id, temp);
          if (missing.length) {
            throw new ImportError(IMPORT_CODES.PACK_INCOMPLETE, '复制后的离线包不完整', {
              hint: '重新下载完整离线包后再导入。',
              missing,
            });
          }
          if (rec.cancelled) throw new ImportError(IMPORT_CODES.CANCELLED, '导入已取消', { hint: '没有改动旧包；可以重新导入。', status: 409 });
          rec.phase = '切换安装目录';
          rec.progress = 94;
          if (targetExists) {
            rec.backupDir = `${target}.backup-${Date.now()}`;
            await renameWithRetry(target, rec.backupDir);
          }
          await renameWithRetry(temp, target);
          temp = '';
          switched = true;
          // 必须在 rename 之后改写：pyvenv.cfg 的 home 要指向最终目录，
          // 指向 .import-* 临时目录的话，重命名后解释器直接找不到 runtime。
          rec.phase = '修复 Python 环境';
          rec.progress = 96;
          await rewriteVenvConfig(target, { versions: id === 'voice-local' ? ['313', '312'] : ['313'] });
        } else {
          rec.phase = '修复 Python 环境（就地）';
          rec.progress = 70;
          await rewriteVenvConfig(target, { versions: id === 'voice-local' ? ['313', '312'] : ['313'] });
          if (!oldConfigPath) {
            rec.phase = '处理配置（就地）';
            await prepareConfig(target, '');
          }
          switched = true;
        }

        const state = await readState(cfg);
        state.packs = state.packs || {};
        state.packs[id] = {
          ...(state.packs[id] || {}),
          enabled: true,
          installedAt: new Date().toISOString(),
          importedAt: new Date().toISOString(),
          version: info.version || m.version,
          importSource: inPlace ? null : source,
          backupDir: rec.backupDir || null,
          verified: Boolean(info.verified),
        };
        await writeState(cfg, state);
        rec.phase = '完成';
        rec.progress = 100;
        rec.result = {
          ok: true,
          imported: !inPlace,
          alreadyInPlace: inPlace,
          sourceDir: source,
          targetDir: target,
          backupDir: rec.backupDir || null,
          verified: Boolean(info.verified),
          runtimeVerified: false,
          version: info.version || m.version,
        };
      } catch (e) {
        const err = e instanceof ImportError ? e : new ImportError(IMPORT_CODES.COPY_FAILED, String(e?.message || e), {
          hint: '检查源目录、磁盘空间和文件占用后重试。',
        });
        rec.error = err.message;
        rec.code = err.code;
        rec.hint = err.hint;
        rec.missing = err.missing;
        rec.progress = Math.min(rec.progress, 99);

        if (temp) {
          try { await removeWithRetry(temp); } catch (cleanup) {
            rec.hint = `${rec.hint || ''}\n临时目录清理失败：${temp}（${String(cleanup?.message || cleanup)}）`.trim();
          }
        }
        if (switched) {
          try {
            const failed = `${target}.failed-${Date.now()}`;
            if (await exists(target)) await renameWithRetry(target, failed);
            if (rec.backupDir) {
              await renameWithRetry(rec.backupDir, target);
              rec.backupDir = null;
            }
            rec.hint = `${rec.hint || ''}\n新包已验证失败，已回滚旧包。`.trim();
          } catch (rollback) {
            rec.code = IMPORT_CODES.ROLLBACK_FAILED;
            rec.error = '导入失败，且旧包回滚失败';
            rec.hint = `旧包备份在：${rec.backupDir || '（未知路径）'}。请先不要删除它，手动把备份改回 voice-${id === 'voice-local' ? 'local' : 'cloud'} 目录。原因：${String(rollback?.message || rollback)}`;
          }
        } else if (rec.backupDir) {
          try {
            await renameWithRetry(rec.backupDir, target);
            rec.backupDir = null;
          } catch (rollback) {
            rec.code = IMPORT_CODES.ROLLBACK_FAILED;
            rec.error = '导入失败，且旧包回滚失败';
            rec.hint = `旧包备份在：${rec.backupDir}。请手动恢复，不要删除。原因：${String(rollback?.message || rollback)}`;
          }
        }
        // 等清理/回滚都结束再置“失败”：否则调用方看到失败去读目标目录时，
        // 旧包可能还在 .failed-* / .backup-* 之间（测试与 UI 都会读到瞬时状态）。
        rec.phase = '失败';
      }
    })();

    return { ok: true, import: importSnapshot(rec) };
  }

  function cancelImport(id) {
    const rec = activeImports.get(id);
    if (!rec || rec.phase === '完成' || rec.phase === '失败') {
      return { ok: false, error: '没有进行中的导入', code: 'IMPORT_NOT_RUNNING' };
    }
    rec.cancelled = true;
    rec.phase = '取消中';
    return { ok: true };
  }

  async function deleteImportSource(id, sourceDir) {
    const state = await readState(cfg);
    const recorded = state.packs?.[id]?.importSource || '';
    const target = importTarget(id);
    const source = path.resolve(String(sourceDir || ''));
    if (!recorded || path.resolve(recorded) !== source) {
      throw new ImportError(IMPORT_CODES.SOURCE_DELETE_REFUSED, '这个目录不是本次导入的源目录，已拒绝删除', {
        hint: '只允许删除刚刚导入时使用的原始文件夹；其他目录请手动处理。',
        status: 409,
      });
    }
    if (source === path.resolve(target) || target.startsWith(source + path.sep)) {
      throw new ImportError(IMPORT_CODES.SOURCE_DELETE_REFUSED, '源目录就是安装目录，不能删除', {
        hint: '源目录与标准安装目录相同，不需要删除。',
        status: 409,
      });
    }
    if (!(await exists(target))) {
      throw new ImportError(IMPORT_CODES.SOURCE_DELETE_REFUSED, '标准安装目录不存在，已拒绝删除源目录', {
        hint: '先确认导入成功；旧包/新包异常时不要删除源文件。',
        status: 409,
      });
    }
    const freedBytes = await dirSize(source).catch(() => 0);
    try {
      await fsp.rm(source, { recursive: true, force: true });
    } catch (e) {
      throw new ImportError(IMPORT_CODES.SOURCE_DELETE_REFUSED, '删除源文件夹失败', {
        hint: `关闭占用该文件夹的程序后重试；残留位置：${source}`,
        status: 409,
        detail: { path: source, reason: String(e?.message || e) },
      });
    }
    delete state.packs[id].importSource;
    await writeState(cfg, state);
    return { ok: true, freedBytes };
  }

  async function deleteImportBackup(id, backupDir) {
    const state = await readState(cfg);
    const recorded = state.packs?.[id]?.backupDir || '';
    const target = importTarget(id);
    const backup = path.resolve(String(backupDir || ''));
    if (!recorded || path.resolve(recorded) !== backup) {
      throw new ImportError(IMPORT_CODES.BACKUP_DELETE_REFUSED, '这个路径不是本次导入的旧包备份，已拒绝删除', {
        hint: '只允许删除导入时记录的备份目录。',
        status: 409,
      });
    }
    if (backup === path.resolve(target)) {
      throw new ImportError(IMPORT_CODES.BACKUP_DELETE_REFUSED, '备份路径等于当前安装目录，已拒绝删除', { status: 409 });
    }
    try {
      await fsp.rm(backup, { recursive: true, force: true });
    } catch (e) {
      throw new ImportError(IMPORT_CODES.BACKUP_DELETE_REFUSED, '删除旧包备份失败', {
        hint: `关闭占用该目录的程序后重试；残留位置：${backup}`,
        status: 409,
        detail: { path: backup, reason: String(e?.message || e) },
      });
    }
    delete state.packs[id].backupDir;
    await writeState(cfg, state);
    return { ok: true };
  }


  /**
   * venv 可移植性检查。
   *
   * 离线包在别的机器上打包时，`.venv/pyvenv.cfg` 的 `home` / `executable` 会写成**打包机的绝对路径**
   * （例如旧打包目录 `surfcore-poc/.../voice-local/runtime/python313`）。包被复制到新机器后：
   * 文件都在、状态显示"已安装"，点启动却几秒就退出，日志只有一句
   * `did not find executable at ...` —— 用户完全看不出是路径问题。
   *
   * 判据：包内确实有该 venv、home 必须指向**本包**的 `runtime/pythonXXX`，且该 python.exe 存在。
   * 不自动修（改写用户目录要用户确认）；只给 `envOk/envHint`，由「重新导入离线包…」走
   * rewriteVenvConfig 修。
   */
  async function venvHealth(dir) {
    const issues = [];
    for (const [venv, ver] of [['.venv', '313'], ['.venv-gsv', '312']]) {
      if (!(await exists(path.join(dir, venv, 'Scripts', 'python.exe')))) continue;
      const runtimeDir = path.join(dir, 'runtime', `python${ver}`);
      const runtimePy = path.join(runtimeDir, 'python.exe');
      if (!(await exists(runtimePy))) { issues.push(`${venv} 缺少 runtime/python${ver}`); continue; }
      let text = '';
      try { text = await fsp.readFile(path.join(dir, venv, 'pyvenv.cfg'), 'utf8'); }
      catch { issues.push(`${venv}/pyvenv.cfg 读不到`); continue; }
      const home = (/^\s*home\s*=\s*(.+)$/m.exec(text)?.[1] ?? '').trim().replace(/\\/g, '/');
      if (!home) issues.push(`${venv}/pyvenv.cfg 里没有 home`);
      else if (path.resolve(home).toLowerCase() !== path.resolve(runtimeDir).toLowerCase()) issues.push(`${venv} 指向 ${home}`);
    }
    return {
      ok: issues.length === 0,
      hint: issues.length ? `语音包环境指向了别的位置（${issues.join('；')}），启动会失败。点「重新导入离线包…」可修复。` : '',
    };
  }

  async function statusOne(m) {
    const dir = packDir(cfg, m.id);
    // 2026-11-07：离线包/用户手工安装的包里常常只有 config.example.toml（没有 config.toml），
    // 以前只认 config.toml，导致「明明装了却显示未安装」；有任一安装标记就算已安装。
    const hasFiles = hasPackMarkers(dir);
    const portUp = await probePort(m.port);
    const engineUp = m.enginePort ? await probePort(m.enginePort) : null;
    // 「外部安装」两种：① 文件在别的目录（旧默认目录/cwd，2026-10-28 用户反馈）；② 只有端口在跑。
    const external = hasFiles ? isExternalDir(cfg, m.id, dir) : portUp;
    const installed = hasFiles || portUp;
    const running = portUp;
    const env = hasFiles ? await venvHealth(dir) : { ok: true, hint: '' };
    return {
      id: m.id,
      name: m.name,
      version: m.version,
      sizeBytes: m.sizeBytes,
      port: m.port,
      enginePort: m.enginePort ?? null,
      engineUp,
      requires: m.requires,
      voices: m.voices,
      about: m.about,
      installed,
      running,
      external,
      // 已安装 ≠ 能运行：跨机器复制的包里 pyvenv.cfg 的 home 往往是打包机路径。
      envOk: env.ok,
      envHint: env.hint,
      dir: hasFiles ? dir : null,
      import: importSnapshot(activeImports.get(m.id)),
    };
  }

  async function list() {
    const state = await readState(cfg);
    const packs = await Promise.all(manifests(cfg).map(statusOne));
    return {
      ok: true,
      packsDir: packsDir(cfg),
      packs: packs.map((p) => ({
        ...p,
        enabled: state.packs?.[p.id]?.enabled ?? false,
        installedAt: state.packs?.[p.id]?.installedAt ?? null,
        importSource: state.packs?.[p.id]?.importSource ?? null,
        backupDir: state.packs?.[p.id]?.backupDir ?? null,
        importedAt: state.packs?.[p.id]?.importedAt ?? null,
        verified: state.packs?.[p.id]?.verified ?? null,
      })),
    };
  }

  async function remove(id) {
    const dir = packDir(cfg, id);
    await stop(id).catch(() => {});
    // 端口还在 → 说明有进程占着目录，直接删会 EBUSY；给用户明确提示而不是抛原始错误。
    const m = manifests(cfg).find((x) => x.id === id);
    if (m && await probePort(m.port)) {
      return { ok: false, error: '还有进程占着这个包（端口仍在监听）：先点「停止」，或重启 DSH 后再卸载' };
    }
    try {
      await fsp.rm(dir, { recursive: true, force: true });
    } catch (error) {
      const msg = String(error?.message ?? error);
      if (/EBUSY|EPERM|resource busy/i.test(msg)) {
        return { ok: false, error: '目录被占用（EBUSY）：可能有手动启动的 python/voxd 在跑，结束它再卸载' };
      }
      return { ok: false, error: msg };
    }
    const state = await readState(cfg);
    if (state.packs?.[id]) {
      delete state.packs[id];
      await writeState(cfg, state);
    }
    return { ok: true };
  }

  async function start(id) {
    const m = manifests(cfg).find((x) => x.id === id);
    if (!m) throw new Error(`未知语音包：${id}`);
    const dir = packDir(cfg, id);
    if (!(await exists(path.join(dir, 'config.toml')))) {
      // 离线包通常只带 config.example.toml；先补一份真实配置，否则会误报「还没安装」。
      if (await exists(path.join(dir, 'config.example.toml'))) await ensurePackConfig(dir);
      else throw new Error('还没安装');
    }
    // Python 环境缺失时直接给可操作的提示，别让用户看着"启动超时"猜。
    if (process.platform === 'win32' && !(await exists(path.join(dir, '.venv', 'Scripts', 'python.exe')))) {
      throw new Error('Python 环境还没装好：重新导入完整离线包（含 .venv 与 runtime），不要只覆盖代码');
    }
    if (await probePort(m.port)) return { ok: true, already: true, port: m.port };

    // 本地音色：先把 GPT-SoVITS(9880) 拉起来，否则入口起来了也只能 503。
    let engineStarted = false;
    if (m.engineScript && m.enginePort) {
      const engineUp = await probePort(m.enginePort);
      if (!engineUp) {
        const engineScript = path.join(dir, m.engineScript);
        if (await exists(engineScript)) {
          const engineChild = spawn('cmd', ['/c', engineScript], { cwd: dir, detached: true, stdio: 'ignore', windowsHide: true });
          engineChild.unref();
          engineStarted = true;
        }
      }
    }

    const direct = m.directStart && typeof m.directStart === 'object' ? m.directStart : null;
    const script = path.join(dir, m.startScript || 'run.bat');
    if (!direct && !(await exists(script))) throw new Error(`包内缺少启动脚本：${m.startScript}`);
    const logFile = path.join(dir, 'logs', 'startup.log');
    try { fs.mkdirSync(path.dirname(logFile), { recursive: true }); fs.writeFileSync(logFile, ''); } catch {}
    // 云端包直接拉 python，不经过 run.bat 的 start；否则 Python 的 stderr 不在桥接管道里，
    // 只能看到 cmd 的一小段输出，超时后永远不知道真正原因。
    let child;
    if (direct) {
      const python = path.join(dir, String(direct.python || '.venv/Scripts/python.exe'));
      const args = Array.isArray(direct.args) ? direct.args.map(String) : ['-m', 'voxd', '--config', 'config.toml'];
      child = spawn(python, args, {
        cwd: dir,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      });
    } else {
      child = spawn('cmd', ['/c', script], {
        cwd: dir,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      });
    }
    const chunks = [];
    let chunkBytes = 0;
    let exitCode = null;
    const collect = (d) => {
      const b = Buffer.isBuffer(d) ? d : Buffer.from(String(d));
      if (chunkBytes >= 8000) return;
      const add = b.subarray(0, Math.max(0, 8000 - chunkBytes));
      chunks.push(add);
      chunkBytes += add.length;
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.on('error', (error) => { exitCode = -1; collect(Buffer.from(`spawn error: ${error?.message ?? error}\n`)); });
    child.on('exit', (code) => { exitCode = code; });
    child.unref();

    // 最多等 60 秒（本地包要加载模型）；云端直连通常 1~3 秒。
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      if (await probePort(m.port)) {
        const engineUp = m.enginePort ? await probePort(m.enginePort) : null;
        return {
          ok: true, port: m.port, seconds: i + 1,
          ...(m.enginePort ? { enginePort: m.enginePort, engineUp, engineStarted } : {}),
          ...(m.enginePort && !engineUp ? { warning: m.engineWarmupHint } : {}),
        };
      }
      // 进程已经退出且端口没起来：没必要再傻等，马上把真实报错带回去。
      if (exitCode !== null) break;
    }
    // 超时/早退：把这次拉起的进程树杀掉（cmd + python 子进程），别留占端口的僵尸。
    try {
      if (child.pid) {
        await new Promise((resolve) => {
          const k = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          k.on('exit', resolve); k.on('error', resolve);
        });
      }
    } catch {}
    const logText = decodeProcessLog(Buffer.concat(chunks)).trim();
    const logTail = logText.slice(-1200);
    try { fs.writeFileSync(logFile, `${logText}\n`, 'utf8'); } catch {}
    const timedOut = exitCode === null;
    return {
      ok: false,
      port: m.port,
      code: timedOut ? 'VOICE_START_TIMEOUT' : 'VOICE_START_EXITED',
      error: `${timedOut ? '启动超时（60 秒内端口没起来）' : `启动失败（进程已退出，exit ${exitCode}）`}`
        + `${logTail ? `；脚本输出：${logTail}` : ''}；完整日志：${logFile}`,
      hint: timedOut
        ? '看完整日志里的最后一行；常见原因是端口被占用、.venv 依赖缺失或模型路径不对'
        : '进程已经退出：看完整日志里的 Python traceback，按第一行错误修复；端口被占用时先停止旧进程',
      logFile,
      logTail,
    };
  }

  /** 取消正在进行的安装：杀子进程树，标记失败。 */
  async function stop(id) {
    const m = manifests(cfg).find((x) => x.id === id);
    if (!m) throw new Error(`未知语音包：${id}`);
    const dir = packDir(cfg, id);
    const script = path.join(dir, m.stopScript || 'stop.bat');
    if (await exists(script)) {
      await new Promise((resolve) => {
        const p = spawn('cmd', ['/c', script], { cwd: dir, stdio: 'ignore', windowsHide: true });
        p.on('exit', resolve);
        p.on('error', resolve);
      });
    }
    for (let i = 0; i < 10; i++) {
      if (!(await probePort(m.port))) return { ok: true };
      await new Promise((r) => setTimeout(r, 500));
    }
    // 兜底：脚本没杀掉（老版 stop.bat 依赖 Get-NetTCPConnection 单对象假设，常失效）
    // 就直接按端口找 PID 强杀。只杀监听这个端口的进程，不碰别的。
    try {
      const killed = await killListeners(m.port);
      if (killed) {
        for (let i = 0; i < 6; i++) {
          if (!(await probePort(m.port))) return { ok: true, killedByFallback: true };
          await new Promise((r) => setTimeout(r, 400));
        }
      }
    } catch {}
    return { ok: false, error: '端口还在监听：可能有别的程序占着，或语音包里的进程需要管理员权限才能结束' };
  }

  /** 写云端密钥：只改 config.toml 里那三行，其余原样保留。 */
  async function activate(id) {
    const m = manifests(cfg).find((x) => x.id === id);
    if (!m) throw new Error(`未知语音包：${id}`);
    for (const other of manifests(cfg)) {
      if (other.id === id) continue;
      if (await probePort(other.port)) await stop(other.id).catch(() => {});
    }
    if (!(await probePort(m.port))) {
      const r = await start(id);
      if (r.ok === false) return r;
    }
    // 顺手把路由切过去（写 config.json，宿主热读）
    try {
      const cfgPath = path.join(process.cwd(), 'config.json');
      const disk = JSON.parse(await fsp.readFile(cfgPath, 'utf8'));
      disk.socialV2 = disk.socialV2 || {};
      disk.socialV2.voice = disk.socialV2.voice || {};
      disk.socialV2.voice.tts = disk.socialV2.voice.tts || {};
      disk.socialV2.voice.tts.route = 'local';
      // 只要切路由，不能顺手把开关关掉（曾经因此出现“语音合成还没开启”）
      disk.socialV2.voice.tts.enabled = true;
      await fsp.writeFile(cfgPath, JSON.stringify(disk, null, 2) + '\n', 'utf8');
    } catch {}
    return { ok: true, route: 'local', port: m.port };
  }

  /** 启用/停用（不影响安装状态，只影响宿主是否把它当作可用语音源）。 */
  async function setEnabled(id, enabled) {
    const m = manifests(cfg).find((x) => x.id === id);
    if (!m) throw new Error(`未知语音包：${id}`);
    const state = await readState(cfg);
    state.packs = state.packs || {};
    state.packs[id] = { ...(state.packs[id] || {}), enabled: !!enabled };
    await writeState(cfg, state);
    return { ok: true, enabled: !!enabled };
  }


  /** 读云端配置：AppID / AccessKey（打码）/ 音色 ID，给设置页回显。 */
  async function test(id, { text = '你好呀，语音包已经装好了。' } = {}) {
    const m = manifests(cfg).find((x) => x.id === id);
    if (!m) throw new Error(`未知语音包：${id}`);
    if (!(await probePort(m.port))) throw new Error('服务没在运行，先点「启动」');
    const t0 = Date.now();
    const res = await fetch(`http://127.0.0.1:${m.port}/v1/speak/file`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(120000),
    });
    if (!res.ok) throw new Error(`合成失败：HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    // 用真实 WAV 头算时长：以前 bytes/2/24000 是按 16bit/24k 猜的，遇到 22050/32bit 就报 0 或错值。
    let seconds = 0;
    try { seconds = +(wavDurationMs(buf) / 1000).toFixed(2); } catch { seconds = +(buf.length / 2 / 24000).toFixed(2); }
    return { ok: true, ms: Date.now() - t0, bytes: buf.length, seconds, duration: seconds };
  }

  return { list, remove, start, stop, activate, test, setEnabled, manifests, packsDir, inspectImport, startImport, cancelImport, deleteImportSource, deleteImportBackup };
}
