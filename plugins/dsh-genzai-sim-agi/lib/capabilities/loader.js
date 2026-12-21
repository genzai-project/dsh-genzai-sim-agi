/**
 * @file lib/capabilities/loader.js
 * @role P76-S2 受信任发现：只扫描仓库内 `src/capabilities/adapters/<id>/`（直接子目录），校验 manifest 并加载同目录 hooks。
 * @exports discoverBuiltinAdapters, collectHooks
 * @note 不扫描用户可写目录、不按 manifest 里的任意路径执行代码；目录名=id；坏适配器只记 invalid，不拖垮内核。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { validateManifest } from '../../../../src/capabilities/manifest.js';

const HOOK_NAMES = ['health', 'estimate', 'execute', 'poll', 'cancel', 'settle', 'timeoutMs'];

export function collectHooks(mod) {
  const out = {};
  if (!mod || typeof mod !== 'object') return out;
  const sources = [mod.hooks, mod.default, mod];
  for (const name of HOOK_NAMES) {
    if (typeof out[name] === 'function') continue;
    for (const src of sources) {
      if (src && typeof src === 'object' && typeof src[name] === 'function') { out[name] = src[name]; break; }
    }
  }
  return out;
}

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * @param {{repoRoot:string, pluginLog?:Function, importHook?:Function}} options
 * @returns {Promise<{adapters:Array<{manifest:object,hooks:object,source:string}>, rejected:Array<{adapterId:string,errors:Array}>}>}
 */
export async function discoverBuiltinAdapters({ repoRoot, pluginLog = () => {}, importHook } = {}) {
  const adapters = [];
  const rejected = [];
  const root = path.resolve(String(repoRoot || '.'), 'src', 'capabilities', 'adapters');
  let dirs = [];
  try { dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort(); }
  catch { return { adapters, rejected }; }
  const importer = typeof importHook === 'function' ? importHook : (url) => import(url);
  for (const dirName of dirs) {
    const dir = path.join(root, dirName);
    const manifestFile = path.join(dir, 'manifest.json');
    let rawText;
    try { rawText = fs.readFileSync(manifestFile, 'utf8'); }
    catch { rejected.push({ adapterId: dirName, errors: [{ path: '$.manifest.json', message: '缺少/读不到 manifest.json' }] }); continue; }
    let raw;
    try { raw = JSON.parse(rawText); }
    catch { rejected.push({ adapterId: dirName, errors: [{ path: '$.manifest.json', message: 'manifest.json 不是合法 JSON' }] }); continue; }
    const check = validateManifest(raw, { adapterId: dirName });
    if (!check.ok) { rejected.push({ adapterId: dirName, errors: check.errors }); continue; }
    const manifest = check.manifest;
    // tests.offline 路径必须真实存在且在仓库内（契约 §2.5 注：校验路径存在）。
    const badTests = [];
    for (const rel of manifest.tests.offline) {
      const abs = path.resolve(repoRoot, rel);
      if (!isInside(path.resolve(repoRoot), abs) || !fs.existsSync(abs)) badTests.push({ path: '$.tests.offline', message: `离线测试路径不存在或越出仓库：${String(rel).slice(0, 120)}` });
    }
    if (badTests.length) { rejected.push({ adapterId: dirName, errors: badTests }); continue; }
    // hooks：缺省按同目录 index.js；缺入口 = 纯声明型（允许，但无 execute 的适配器不可被调用）。
    const entryName = manifest.hooks?.entry ?? 'index.js';
    const entryFile = path.join(dir, entryName);
    if (!isInside(dir, entryFile)) { rejected.push({ adapterId: dirName, errors: [{ path: '$.hooks.entry', message: '入口必须是同目录相对文件' }] }); continue; }
    let hooks = {};
    if (fs.existsSync(entryFile)) {
      try {
        const mod = await importer(pathToFileURL(entryFile).href);
        hooks = collectHooks(mod);
      } catch {
        rejected.push({ adapterId: dirName, errors: [{ path: '$.hooks.entry', message: '适配器入口加载失败（模块导入出错）' }] });
        continue;
      }
    } else if (manifest.hooks?.entry) {
      rejected.push({ adapterId: dirName, errors: [{ path: '$.hooks.entry', message: 'hooks.entry 指向的文件不存在' }] });
      continue;
    }
    try { pluginLog(`[capabilities] 发现内置适配器 ${manifest.id}@${manifest.version}（kind=${manifest.kind}）`); } catch {}
    adapters.push({ manifest, hooks, source: 'builtin' });
  }
  return { adapters, rejected };
}
