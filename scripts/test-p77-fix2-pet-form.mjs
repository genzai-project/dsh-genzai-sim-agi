#!/usr/bin/env node
// @domain voice-pet
// @fast
/**
 * P77-FIX2 gate：桌宠形态手动选择（自动 / 只用 pro / 只用 flash）。
 *
 * 覆盖：
 *   1. 设置真源归一：默认 auto、非法值回 auto、写入/读回立即生效（data/pet/settings.json，单一份真源）；
 *   2. auto 语义不变（既有 resolveFormRequest：安静 pro、复杂动作 flash、flash 缺失回 pro）；
 *   3. 只用 pro：拦截切 flash；只用 flash：拦截切 pro；flash 不可用 → 回 pro + 原因；
 *   4. 两个入口（电脑端「桌宠」页、桌面右键菜单）都写同一份 /pet/settings 真源，不另造存储；
 *   5. 热应用链路：设置进变更检测、页面保存后桌宠经 settingsRev 立刻重读、不重启进程/DSH。
 *
 * 全程只写临时目录（%TEMP%/genzai-p77f2-*），不碰真实 data/、不启 Electron、不联网。
 * 运行：node scripts/test-p77-fix2-pet-form.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
const require = createRequire(import.meta.url);

const {
  DEFAULT_PET_SETTINGS, PET_FORM_MODES, normalizePetSettings, readPetSettings, writePetSettings, settingsFile,
} = await import(pathToFileURL(path.join(PLUGIN, 'lib', 'pet-config.js')).href);
const formManager = require(path.join(PLUGIN, 'pet-app', 'src', 'form-manager.js'));

let checks = 0;
let failures = 0;
function ok(cond, label, extra = '') {
  checks += 1;
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`✗ ${label}${extra ? `  —— ${extra}` : ''}`); }
}

const tmpDir = path.join(os.tmpdir(), `genzai-p77f2-${Date.now()}-${Math.random().toString(16).slice(2)}`);
if (!tmpDir.startsWith(path.join(os.tmpdir(), 'genzai-p77f2-'))) throw new Error(`临时目录越界：${tmpDir}`);
fs.mkdirSync(tmpDir, { recursive: true });
const stateDir = path.join(tmpDir, 'state');
try {
  // ── 1. 宿主设置真源 ────────────────────────────────────────────────────────
  ok(DEFAULT_PET_SETTINGS.formMode === 'auto', '默认 formMode=auto（旧设置升级后行为不变）');
  ok(PET_FORM_MODES.join(',') === 'auto,pro,flash', 'formMode 词表只有 auto/pro/flash');
  ok(normalizePetSettings({}).formMode === 'auto', '缺省 → auto');
  ok(normalizePetSettings({ formMode: 'flash' }).formMode === 'flash', 'flash 合法保留');
  ok(normalizePetSettings({ formMode: 'pro' }).formMode === 'pro', 'pro 合法保留');
  ok(normalizePetSettings({ formMode: 'PRO' }).formMode === 'auto', '非法大小写 → auto（不猜）');
  ok(normalizePetSettings({ formMode: 'only-flash' }).formMode === 'auto', '任意非法值 → auto');
  ok(normalizePetSettings({ formMode: null }).formMode === 'auto', 'null → auto');
  ok(settingsFile(stateDir).endsWith(path.join('pet', 'settings.json')), '唯一落盘位置是 data/pet/settings.json');

  const norm = normalizePetSettings({ formMode: 'flash', scale: 0.9 });
  ok(norm.formMode === 'flash' && norm.formSizes && norm.formSizes.pro === 0.9, '新增 formMode 不影响既有 formSizes/scale 归一');

  let saved = writePetSettings(stateDir, { formMode: 'flash' });
  ok(saved.formMode === 'flash' && readPetSettings(stateDir).formMode === 'flash', '写入 flash 后立即读回 flash（同一份真源）');
  const rawFile = JSON.parse(fs.readFileSync(settingsFile(stateDir), 'utf8'));
  ok(rawFile.formMode === 'flash', '设置文件里确实写了 formMode');
  saved = writePetSettings(stateDir, { formMode: 'pro' });
  ok(saved.formMode === 'pro' && readPetSettings(stateDir).formMode === 'pro', '再写 pro 立即生效');
  saved = writePetSettings(stateDir, { formMode: 'not-a-mode' });
  ok(saved.formMode === 'auto' && readPetSettings(stateDir).formMode === 'auto', '写入非法值 → 回 auto（不写坏设置）');
  ok(fs.readdirSync(path.join(stateDir, 'pet')).filter((name) => /form/i.test(name)).length === 0, '没有第二份形态存储文件');

  // ── 2. 纯逻辑：auto 语义不变 ──────────────────────────────────────────────
  ok(formManager.normalizeFormMode(undefined) === 'auto' && formManager.normalizeFormMode('FLASH') === 'auto', 'pet-app normalizeFormMode 与宿主同口径');
  const autoFlash = formManager.resolveModeRequest({ mode: 'auto', current: 'pro', flashAvailable: true }, 'flash');
  ok(autoFlash.allow === true && autoFlash.decision === 'allow', 'auto：不拦切 flash（复杂动作照旧）');
  const autoPro = formManager.resolveModeRequest({ mode: 'auto', current: 'flash', flashAvailable: true }, 'pro');
  ok(autoPro.allow === true && autoPro.decision === 'allow', 'auto：不拦回 pro（做完回 pro 照旧）');
  ok(formManager.resolveFormRequest({ current: 'pro', flashAvailable: true }, 'idle').form === 'pro', 'auto 既有语义：安静 → pro');
  ok(formManager.resolveFormRequest({ current: 'pro', flashAvailable: true }, 'task').form === 'flash', 'auto 既有语义：复杂任务 → flash');
  const autoNoFlash = formManager.resolveFormRequest({ current: 'pro', flashAvailable: false }, 'task');
  ok(autoNoFlash.form === 'pro' && autoNoFlash.decision === 'fallback' && autoNoFlash.code === 'PET_FORM_FLASH_UNAVAILABLE', 'auto 既有语义：flash 缺失 → 回 pro + code');

  // ── 3. 只用 pro / 只用 flash ──────────────────────────────────────────────
  const proBlock = formManager.resolveModeRequest({ mode: 'pro', current: 'pro', flashAvailable: true }, 'flash');
  ok(proBlock.allow === false && proBlock.code === 'PET_FORM_MODE_PRO' && proBlock.form === 'pro', '只用 pro：拦下切 flash');
  ok(proBlock.hint.includes('只用 pro') && proBlock.hint.includes('flash'), '只用 pro：给出可执行的下一步');
  const proKeep = formManager.resolveModeRequest({ mode: 'pro', current: 'pro', flashAvailable: true }, 'pro');
  ok(proKeep.allow === true && proKeep.form === 'pro' && proKeep.decision === 'keep', '只用 pro：本来就在 pro → keep');
  const proFromFlash = formManager.resolveModeRequest({ mode: 'pro', current: 'flash', flashAvailable: true }, 'pro');
  ok(proFromFlash.allow === true && proFromFlash.form === 'pro' && proFromFlash.changed === true, '只用 pro：当前 flash → 回 pro');

  const flashBlock = formManager.resolveModeRequest({ mode: 'flash', current: 'flash', flashAvailable: true }, 'pro');
  ok(flashBlock.allow === false && flashBlock.code === 'PET_FORM_MODE_FLASH' && flashBlock.form === 'flash', '只用 flash：拦下回 pro');
  const flashKeep = formManager.resolveModeRequest({ mode: 'flash', current: 'pro', flashAvailable: true }, 'flash');
  ok(flashKeep.allow === true && flashKeep.form === 'flash' && flashKeep.decision === 'switch', '只用 flash：可用时切 flash');
  const flashNo = formManager.resolveModeRequest({ mode: 'flash', current: 'pro', flashAvailable: false, flashReason: 'bad-skin' }, 'flash');
  ok(flashNo.allow === false && flashNo.decision === 'fallback' && flashNo.code === 'PET_FORM_FLASH_UNAVAILABLE', '只用 flash 但不可用 → fallback，不是黑屏/假成功');
  ok(flashNo.form === 'pro' && flashNo.reason === 'bad-skin' && flashNo.fallback === true, 'fallback 落到 pro 且带原因（bad-skin）');
  const flashNoReason = formManager.resolveModeRequest({ mode: 'flash', current: 'pro', flashAvailable: false }, 'flash');
  ok(flashNoReason.reason === 'missing', '不可用且没给原因 → 固定 missing（不空着）');

  // ── 4. 两个入口 + 热应用链路（静态契约） ─────────────────────────────────
  const page = fs.readFileSync(path.join(PLUGIN, 'src-ui', '16p-pet.js'), 'utf8');
  const menu = fs.readFileSync(path.join(PLUGIN, 'pet-app', 'src', 'renderer', 'menu.js'), 'utf8');
  const main = fs.readFileSync(path.join(PLUGIN, 'pet-app', 'src', 'main.js'), 'utf8');
  const petApi = fs.readFileSync(path.join(PLUGIN, 'lib', 'pet-api.js'), 'utf8');
  const routes = fs.readFileSync(path.join(PLUGIN, 'lib', 'routes', 'pet.js'), 'utf8');
  const config = fs.readFileSync(path.join(PLUGIN, 'lib', 'pet-config.js'), 'utf8');
  const runtime = fs.readFileSync(path.join(PLUGIN, 'lib', 'pet-runtime.js'), 'utf8');

  ok(/switchFormMode/.test(page) && /formMode:\s*next/.test(page) && /PET_FORM_MODE_LABELS/.test(page), '电脑端「桌宠」页：形态选择写 formMode');
  ok(/queueSave\(\{\s*formMode:\s*value\s*\}/.test(menu) && /FORM_MODE_OPTIONS/.test(menu), '桌面右键菜单：形态选择写 formMode');
  ok(/formModeFallback/.test(menu) && /想用 flash，但 flash 不可用/.test(menu), '右键菜单：flash 不可用时显示原因并回 pro');
  ok(/保存设置|saveSetting|settings/.test(page) && /saveHostSettings|hostRoute\(host, '\/settings'\)/.test(main), '两个入口都走 /pet/settings');
  ok(/export function writePetSettings\(stateDir, patch/.test(config) && /formMode/.test(config) && /settingsFile/.test(config), '宿主设置归一/落盘仍在 writePetSettings → settings.json');
  ok(/function configure\(patch = \{\}\)[\s\S]{0,120}writePetSettings\(stateDir, patch\)/.test(runtime), '整份设置的唯一写入口是 runtime.configure → writePetSettings');

  ok(/applyFormModePreference/.test(main) && /formMode === 'pro'[\s\S]{0,220}PET_FORM_MODE_PRO/.test(main), 'pet-app 在 setSkinForm 里服从「只用 pro」');
  ok(/formMode === 'flash' && flashAvailable\(\)/.test(main) && /form-mode-flash/.test(main), 'pet-app 在 setSkinForm 里服从「只用 flash」');
  ok(/formModeFallbackReason = flashReasonNow\(\)/.test(main) && /formModeFallbackReason,/.test(main), 'flash 不可用的原因进上报/状态');
  ok(/json = JSON\.stringify\(\{[\s\S]{0,260}formMode: nextFormMode/.test(main), 'formMode 进热应用变更检测');
  ok(/settingsRev/.test(main) && /refreshHostSettings\(true\)/.test(main), '页面保存后桌宠用 settingsRev 立刻重读设置');
  ok(/settingsRev: settingsRevision\(\)/.test(petApi) && /settingsFile\(stateDir\)/.test(petApi), '宿主 /state 下发设置修订号（mtime）');
  ok(/formModeFallbackReason/.test(routes) && /formMode/.test(routes), '页面状态接口带 formMode/回退原因（只读）');

  const noSecondStore = !fs.existsSync(path.join(PLUGIN, 'lib', 'pet-form-mode.json'))
    && !fs.existsSync(path.join(PLUGIN, 'pet-app', 'src', 'form-mode-store.json'));
  ok(noSecondStore, '没有新增第二套设置存储');
} finally {
  console.log(`将删除临时目录：${tmpDir}`);
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
}

if (failures) {
  console.error(`\n✗ test-p77-fix2-pet-form 失败 ${failures} 项（共 ${checks} 项）`);
  process.exit(1);
}
console.log(`\n✅ test-p77-fix2-pet-form 通过 ${checks} 项`);
