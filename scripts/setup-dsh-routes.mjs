#!/usr/bin/env node
/**
 * P76-FIX-S1：DSH 分系统文字路由 —— 已退役为「只读识别」。
 *
 * DeepSeek 统一走当前可用的 `deepseek-official`，项目不再生成/写入/移除 `genzai-*` 分系统路由；
 * DSH profile 里的旧路由/旧密钥由主人自行清理，本脚本不删除、不改写、不备份任何 profile 文件。
 *
 * 用法：
 *   node scripts/setup-dsh-routes.mjs --check [--profile <name>] [--dsh-home <dir>] [--json]
 *       只读：报告 profile 里是否还残留旧 genzai-* 分系统路由（残留只作提示，不影响退出码 0）。
 *   --apply / --revert / --ollama ... 一律拒绝（PROVIDER_ROUTES_RETIRED），零写入。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hasRouteBlock, inspectRouteBlock, ROUTE_ENTRY_ID } from '../src/dsh-provider-routes.js';
import { load as loadYaml } from 'js-yaml';

const args = process.argv.slice(2);
const has = (flag) => args.includes(flag);
const valueOf = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? String(args[i + 1] ?? '') : '';
};

const RETIRED_HINT = 'GENZAI 的文字已统一使用 deepseek-official（DSH 实时目录为准）；DSH profile 里旧的 genzai-* 路由/密钥由主人自行清理。本脚本不再写或删任何 profile 文件。';

function usage() {
  console.log(`DSH 分系统文字路由（P76-FIX-S1 起只读）

用法：
  node scripts/setup-dsh-routes.mjs --check [--profile <name>] [--dsh-home <dir>] [--json]

说明：
  --check   只读报告：profile 是否还残留旧 genzai-* 分系统路由（残留只提示，不改文件，exit 0）
  --apply / --revert / --ollama / --models-json / --without-ollama 已退役：输出 PROVIDER_ROUTES_RETIRED，exit 1，零写入
  --profile / --dsh-home / --json 与旧版一致`);
}

function dshHomePath() {
  const custom = valueOf('--dsh-home');
  if (custom) return path.resolve(custom);
  if (process.env.DSH_HOME) return path.resolve(process.env.DSH_HOME);
  return path.join(os.homedir(), '.dsh');
}

function readJsonSafe(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    return raw.trim() ? JSON.parse(raw) : null;
  } catch { return null; }
}

function listProfiles(dshHome) {
  const root = path.join(dshHome, 'profiles');
  let names = [];
  try { names = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name); }
  catch { return []; }
  return names.map((name) => {
    const dir = path.join(root, name);
    const patchFile = path.join(dir, 'cordis.patch.yml');
    const pkg = readJsonSafe(path.join(dir, 'package.json')) ?? {};
    const bundles = Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : [];
    let patch = '';
    try { patch = fs.readFileSync(patchFile, 'utf8'); } catch {}
    const hasGenzai = bundles.includes('dsh-genzai-sim-agi') || bundles.includes('surfcore')
      || /dsh-genzai-sim-agi|mcp-genzai|mcp-snowluma|surfcore/.test(patch);
    return { name, dir, patchFile, exists: Boolean(patch), hasGenzai };
  });
}

function pickProfile(profiles) {
  const wanted = String(valueOf('--profile') || process.env.DSH_PROFILE || '').trim();
  if (wanted) return profiles.find((p) => p.name === wanted) ?? null;
  return profiles.find((p) => p.hasGenzai && p.exists) ?? profiles.find((p) => p.exists) ?? null;
}

function emit(payload, { json = false } = {}) {
  if (json) { process.stdout.write(`${JSON.stringify(payload)}\n`); return; }
  if (!payload.ok) {
    console.error(`❌ ${payload.error ?? '失败'}`);
    if (payload.hint) console.error(`   ${payload.hint}`);
    return;
  }
  console.log(`ℹ️ ${payload.message || '只读检查完成'}：${payload.file}`);
  console.log(`   旧分系统路由块：${payload.hasBlock ? '仍在（只读识别，不改动）' : '无'}；旧 genzai-* 提供方：${(payload.legacyProviderIds || []).join(', ') || '无'}`);
  console.log('   本脚本只读，不写任何文件。');
}

const action = has('--apply') ? 'apply' : has('--revert') ? 'revert' : 'check';
const json = has('--json');
let code = 0;
try {
  if (has('--help') || has('-h')) { usage(); process.exit(0); }
  if (action !== 'check') {
    code = 1;
    emit({ ok: false, action, code: 'PROVIDER_ROUTES_RETIRED', error: 'GENZAI 不再写入/移除 genzai-* 分系统路由', hint: RETIRED_HINT }, { json });
    process.exit(code);
  }
  const dshHome = dshHomePath();
  const profiles = listProfiles(dshHome);
  if (!profiles.length) throw Object.assign(new Error(`没有找到 DSH profile：${path.join(dshHome, 'profiles')}`), { code: 'PROFILE_MISSING' });
  const profile = pickProfile(profiles);
  if (!profile) throw Object.assign(new Error('没有可用的 profile（带 cordis.patch.yml 的）'), { code: 'PROFILE_MISSING' });
  let text = '';
  try { text = fs.readFileSync(profile.patchFile, 'utf8'); }
  catch (error) { throw Object.assign(new Error(`读不到 ${profile.patchFile}`), { code: 'PATCH_UNREADABLE', cause: error }); }
  const inspected = inspectRouteBlock(text);
  let providers = inspected.providerIds;
  if (!providers.length) {
    // 旧版标记块之外手工配置的 llm-pi-ai 也做只读识别。
    try {
      const parsed = loadYaml(text);
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (entry?.id !== ROUTE_ENTRY_ID) continue;
          if (entry?.config?.providers && typeof entry.config.providers === 'object') providers = [...new Set([...providers, ...Object.keys(entry.config.providers)])];
        }
      }
    } catch {}
  }
  const legacyProviderIds = providers.filter((id) => /^genzai-/.test(id));
  emit({
    ok: true, action, readOnly: true, retired: true, profile: profile.name, file: profile.patchFile,
    hasBlock: hasRouteBlock(text), legacyProviderIds,
    message: legacyProviderIds.length ? '仍残留旧 genzai-* 分系统路由（只读识别；由主人自行清理）' : '没有旧 genzai-* 分系统路由残留',
  }, { json });
} catch (error) {
  code = 1;
  emit({ ok: false, action, code: error?.code ?? 'ROUTES_FAILED', error: String(error?.message ?? error), hint: error?.hint ?? '确认 DSH profile 可读；失败时没有写入任何文件。' }, { json });
}
process.exit(code);
