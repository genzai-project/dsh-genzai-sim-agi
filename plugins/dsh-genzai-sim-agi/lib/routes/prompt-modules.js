/**
 * @file lib/routes/prompt-modules.js
 * @role 提示词段 API v3：列表（段/旧模块/门禁/预设层）、保存、恢复、设默认、排序、自定义、初始化、复制、预览
 * @exports createPromptModulesHandler
 * @depends ../../../../src/prompt-modules.js, prompt-compose.js, preset-prompt.js, preset-overrides.js, preset-sections.js
 * @note 预设原文只读；预设层按小节覆盖并追加系统提示词覆盖块；预览动态段用占位并打码令牌/验证码。
 * @ai 改这个文件前：① 不把正文写日志；② 失败带 code/hint；③ 预览绝不能返回真实 token/6/12 位码；
 *     ④ 复制到其他角色前必须确认目标目录存在；⑤ 旧 UI 仍读 modules 字段，不要删。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonObject } from '../plugin-utils.js';
import { HARD_BOUNDARY_FILE } from '../paths.js';
import {
  listPromptModules, listPromptSegments, readPromptModules, saveSegment, savePlatformSegment, resetPlatformSegment,
  resetPromptModule, resetSegmentFactory,
  setSegmentDefault, reorderSegments, addCustomSegment, removeCustomSegment, initPromptModules,
  copyPromptModules, promptModulesVersion, savePromptGates,
  readLanguageModeDefaults, saveLanguageModeDefault,
} from '../../../../src/prompt-modules.js';
import { composePrompt, PREVIEW_SCENE_VARS } from '../../../../src/prompt-compose.js';
import { planFor } from '../../../../src/prompt-plan.js';
import {
  SCENARIOS, SCENARIO_GROUPS, defaultScenarioFor,
} from '../../../../src/prompt-scenarios.js';
import {
  VARIABLE_DEFS, listTemplateVars, findUnresolvedVars, resolvePromptVars,
} from '../../../../src/prompt-vars.js';
import { extractPresetPrefix } from '../../../../src/preset-prompt.js';
import {
  buildPresetView, presetDiff, readPresetOverrides,
  savePresetSection, resetPresetSection, resetPresetPlatform, reorderPresetSections,
  copyPresetOverrides,
} from '../../../../src/preset-overrides.js';
import {
  ensureLanguageModes, readLanguageModes, saveLanguageModeBody, resetLanguageModeBody,
  copyLanguageModes, LANGUAGE_MODE_MAX, LANGUAGE_AUDIENCES, languageModePointer,
} from '../../../../src/language-modes.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const PRESET_DEFS = Object.freeze({
  main: Object.freeze([{ id: 'genzai-main', label: '主循环', file: 'dsh/agent-presets/genzai-main/agent.cordis.yml' }]),
  qq: Object.freeze([{ id: 'qq-chat-v2', label: 'QQ', file: 'dsh/agent-presets/qq-chat-v2/agent.cordis.yml' }]),
  wechat: Object.freeze([{ id: 'genzai-wechat', label: '微信', file: 'dsh/agent-presets/genzai-wechat/agent.cordis.yml' }]),
  bili: Object.freeze([{ id: 'genzai-bili', label: 'B站', file: 'dsh/agent-presets/genzai-bili/agent.cordis.yml' }]),
  work: Object.freeze([
    { id: 'genzai-work', label: '3 级 · 工作区内', file: 'dsh/agent-presets/genzai-work/agent.cordis.yml' },
    { id: 'genzai-work-safe', label: '2 级 · 工作区外安全', file: 'dsh/agent-presets/genzai-work-safe/agent.cordis.yml' },
    { id: 'genzai-work-danger', label: '1 级 · 工作区外危险', file: 'dsh/agent-presets/genzai-work-danger/agent.cordis.yml' },
  ]),
});
const WORK_PRESETS = PRESET_DEFS.work;
const HARD_BOUNDARY_DEFAULT = path.join(REPO_ROOT, 'dsh', 'agent-presets', '_shared', 'hard-boundary.md');
const MAX_HARD_BOUNDARY = 4000;

function readTextFile(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

function hardBoundaryDefault() {
  return readTextFile(HARD_BOUNDARY_DEFAULT).replace(/\r\n/g, '\n').trim().slice(0, MAX_HARD_BOUNDARY);
}

function hardBoundaryPayload(file = HARD_BOUNDARY_FILE) {
  const exists = fs.existsSync(file);
  const own = exists ? readTextFile(file).replace(/\r\n/g, '\n').trim().slice(0, MAX_HARD_BOUNDARY) : '';
  const fallback = hardBoundaryDefault();
  const body = exists ? own : fallback;
  let updatedAt = '';
  try { updatedAt = new Date(fs.statSync(file).mtimeMs).toISOString(); } catch {}
  return {
    body,
    defaultBody: fallback,
    chars: body.length,
    path: file,
    source: exists ? (own ? 'custom' : 'empty') : 'default',
    updatedAt,
    maxChars: MAX_HARD_BOUNDARY,
  };
}

function writeHardBoundaryAtomic(text, file = HARD_BOUNDARY_FILE) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) {
    try { fs.copyFileSync(file, `${file}.bak`); } catch {}
  }
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

function saveHardBoundary(raw, file = HARD_BOUNDARY_FILE) {
  const text = String(raw ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (text.length > MAX_HARD_BOUNDARY) {
    return { ok: false, code: 'HARD_BOUNDARY_TOO_LARGE', error: `硬边界最多 ${MAX_HARD_BOUNDARY} 字`, hint: '删短后再保存' };
  }
  try {
    writeHardBoundaryAtomic(text, file);
    return { ok: true, hardBoundary: hardBoundaryPayload(file) };
  } catch (error) {
    return { ok: false, code: 'HARD_BOUNDARY_WRITE', error: `硬边界保存失败：${String(error?.message ?? error)}`, hint: '检查 data/ 是否可写' };
  }
}

function resetHardBoundary(file = HARD_BOUNDARY_FILE) {
  try {
    if (fs.existsSync(file)) {
      try { fs.copyFileSync(file, `${file}.bak`); } catch {}
      fs.unlinkSync(file);
    }
    return { ok: true, hardBoundary: hardBoundaryPayload(file) };
  } catch (error) {
    return { ok: false, code: 'HARD_BOUNDARY_RESET', error: `恢复默认硬边界失败：${String(error?.message ?? error)}`, hint: '检查 data/ 是否可写' };
  }
}

function presetDefsFor(platform) {
  return PRESET_DEFS[platform] || PRESET_DEFS.qq;
}

function selectPreset(platform, requested) {
  const defs = presetDefsFor(platform);
  const id = String(requested ?? '').trim();
  return defs.find((item) => item.id === id) || defs[0];
}

function readPresetText(rel) {
  try {
    const text = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    return extractPresetPrefix(text) || '';
  } catch {
    return '';
  }
}

function presetPayload(characterDir, platform, def) {
  const factoryText = readPresetText(def.file);
  const store = readPresetOverrides(characterDir);
  const view = buildPresetView(factoryText, store.presets?.[def.id] ?? null, { platform });
  return {
    presetId: def.id,
    presetFile: def.file,
    presetReference: view.factory,
    presetFactory: view.factory,
    presetEffective: view.effective,
    effectivePreset: view.effective,
    presetOverrideBlock: view.overrideBlock,
    presetSections: view.sections,
    presetOrphans: view.orphans,
    presetChanged: view.changed,
    presetPresets: presetDefsFor(platform).map(({ id, label, file }) => ({ id, label, file })),
    ...(platform === 'work'
      ? { presets: WORK_PRESETS.map((item) => ({ ...item, text: readPresetText(item.file) })) }
      : {}),
  };
}

function languagePayload(characterDir, platform) {
  if (platform !== 'qq' && platform !== 'bili') return {};
  try {
    return {
      languageModes: readLanguageModes(characterDir),
      languageModeDefaults: readLanguageModeDefaults(characterDir),
      languageModeMax: LANGUAGE_MODE_MAX,
      languageModeAudiences: LANGUAGE_AUDIENCES,
      languageModePointer: languageModePointer(characterDir, platform),
    };
  } catch (error) {
    return { languageModesError: String(error?.message ?? error) };
  }
}

function noteFor(platform) {
  if (platform === 'bili') {
    return 'B站 的完整唤醒由生物钟动态拼接；segments 是段清单，预设层按小节覆盖。命令优先于生物钟。';
  }
  if (platform === 'main') {
    return '主循环 = 系统预设（可按小节覆盖）+ 注入段（可改/可排/可关/可加自定义）。心念不自动内联。';
  }
  if (platform === 'work') {
    return '工作 = genzai-work / -safe / -danger 三个预设（可分别按小节覆盖）+ 注入段。验证码在预览里打码。';
  }
  return 'QQ = 系统预设（可按小节覆盖）+ 注入段。令牌/消息快照只在运行时填入，预览打码。';
}

function previewBudget(platform) {
  if (platform === 'qq') return 12000;
  if (platform === 'bili') return 16000;
  if (platform === 'work') return 10000;
  return 8000;
}

/** 当前板块正文里出现的变量：来源/当前值/被谁用；owner 可在这里改。 */
function variablesPayload(segments, vars, { ids = null } = {}) {
  const map = new Map();
  const allowed = Array.isArray(ids) ? new Set(ids) : null;
  const ensure = (name) => {
    if (!map.has(name)) {
      const def = VARIABLE_DEFS[name] ?? {};
      map.set(name, {
        name,
        label: def.label || name,
        source: def.source || 'unknown',
        editable: def.editable === true,
        note: def.note || '',
        value: vars?.[name] === undefined || vars?.[name] === null ? '' : String(vars[name]),
        usedBy: [],
      });
    }
    return map.get(name);
  };
  // 主人称呼/角色名是全局变量，即使当前板块正文没直接写 {{owner}} 也要能在变量面板看到。
  ensure('owner');
  ensure('characterName');
  for (const seg of Array.isArray(segments) ? segments : []) {
    if (allowed && !allowed.has(seg.id)) continue;
    for (const name of listTemplateVars(seg.body)) {
      if (name === 'text') continue; // {{text}} 是运行时整块内容，不作为变量展示
      ensure(name).usedBy.push(seg.id);
    }
  }
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function unresolvedPayload(segments, vars, { ids = null } = {}) {
  const allowed = Array.isArray(ids) ? new Set(ids) : null;
  return (Array.isArray(segments) ? segments : [])
    .filter((seg) => !allowed || allowed.has(seg.id))
    .map((seg) => ({
      id: seg.id,
      title: seg.title,
      vars: findUnresolvedVars(seg.body, vars).filter((name) => name !== 'text'),
    }))
    .filter((item) => item.vars.length);
}

function currentConfig(readUnified) {
  try { return readUnified?.()?.config || {}; } catch { return {}; }
}

export function createPromptModulesHandler({
  json, readBody, readCurrentCharacter, characterPaths, readUnified, characterCardService,
  hardBoundaryFile = HARD_BOUNDARY_FILE,
}) {
  if (!readCurrentCharacter || !characterPaths) throw new Error('createPromptModulesHandler: 缺少角色依赖');
  function currentDir() {
    const cur = readCurrentCharacter();
    if (!cur?.id) return null;
    return { id: cur.id, dir: cur.dir || characterPaths(cur.id).dir };
  }
  async function readBodySafe(req) {
    try {
      return await readJsonObject(readBody, req);
    } catch {
      return null;
    }
  }

  return async function handlePromptModules(req, res, url) {
    const current = currentDir();
    if (!current) {
      json(res, 409, { ok: false, code: 'PROMPT_NO_CHARACTER', error: '还没有当前角色', hint: '先在「角色卡」页新建一个角色' });
      return;
    }
    if (req.method === 'GET') {
      const platform = String(url.searchParams.get('platform') || 'qq').trim();
      const full = listPromptSegments(current.dir, platform);
      if (full.ok === false) { json(res, 400, full); return; }
      const legacy = listPromptModules(current.dir, platform);
      const def = selectPreset(platform, url.searchParams.get('preset'));
      const preset = presetPayload(current.dir, platform, def);
      const config = currentConfig(readUnified);
      const vars = resolvePromptVars({
        characterDir: current.dir,
        platform,
        config,
        extra: { characterName: readCurrentCharacter()?.name || '' },
      });
      // P55-R8：页面传场景；旧 UI 仍可传 stage/event；都不传就按这一面的默认场景算变量/段计划。
      const requestedScenario = String(url.searchParams.get('scenario') || '').trim();
      const requestedStage = String(url.searchParams.get('stage') || '').trim();
      const requestedEvent = String(url.searchParams.get('event') || '').trim();
      const requestedTurn = String(url.searchParams.get('turn') || '').trim();
      const scenarioId = requestedScenario
        || ((requestedStage || requestedEvent) ? '' : (defaultScenarioFor(platform)?.id || ''));
      const variablePlan = scenarioId
        ? planFor({ characterDir: current.dir, platform, scenario: scenarioId, turn: requestedTurn })
        : planFor({ characterDir: current.dir, platform, stage: requestedStage, event: requestedEvent, turn: requestedTurn });
      if (requestedScenario && variablePlan.ok === false) { json(res, 400, variablePlan); return; }
      const variableIds = variablePlan.ok ? variablePlan.ids : null;
      const events = [...new Set((full.segments ?? []).flatMap((item) => (Array.isArray(item.events) ? item.events : [])))].sort();
      json(res, 200, {
        ...full,
        ...preset,
        ...languagePayload(current.dir, platform),
        hardBoundary: hardBoundaryPayload(hardBoundaryFile),
        modules: legacy.modules ?? [],
        gate: full.gate,
        scenarios: SCENARIOS,
        scenarioGroups: SCENARIO_GROUPS,
        scenario: variablePlan.scenario || scenarioId,
        scenarioLabel: variablePlan.scenarioLabel || defaultScenarioFor(platform)?.label || '',
        stage: variablePlan.stage || '',
        event: variablePlan.event || '',
        turn: variablePlan.turn || '',
        defaultScenario: defaultScenarioFor(platform)?.id || '',
        variables: variablesPayload(full.segments, vars, { ids: variableIds }),
        unresolved: unresolvedPayload(full.segments, vars, { ids: variableIds }),
        events,
        version: promptModulesVersion(current.dir, platform),
        note: noteFor(platform),
        character: { id: current.id },
      });
      return;
    }

    const body = await readBodySafe(req);
    if (!body || typeof body !== 'object') {
      json(res, 400, { ok: false, code: 'PROMPT_JSON', error: '请求体不是合法 JSON' });
      return;
    }
    const platform = String(body.platform || 'qq').trim();
    const action = String(body.action || 'save').trim();
    if (readPromptModules(current.dir).upgradeRequired === true) {
      json(res, 409, {
        ok: false,
        code: 'PROMPT_UPGRADE_REQUIRED',
        error: '提示词数据版本过旧（registry < 30），不能预览/保存',
        hint: '先运行 node scripts/upgrade-prompt-modules.mjs --dir <角色目录> --apply',
      });
      return;
    }
    const def = selectPreset(platform, body.preset || url.searchParams.get('preset'));
    const factoryText = readPresetText(def.file);
    let result;
    if (action === 'preview') {
      // 运行时和预览共用 planFor：顺序/阶段/事件/指针模式过滤都一致。
      // P55-R8：预览按场景走；不传场景就用这一面的默认场景（页面自己不用抄一份默认表）。
      const requestedScenario = String(body.scenario || '').trim();
      const requestedStage = String(body.stage || body.variant || '').trim();
      const requestedEvent = String(body.event || '').trim();
      const requestedTurn = String(body.turn || '').trim();
      const scenarioId = requestedScenario
        || ((requestedStage || requestedEvent) ? '' : (defaultScenarioFor(platform)?.id || ''));
      const requestedScene = platform === 'qq'
        ? (String(body.scene || '').trim() === 'private' ? 'private' : 'group')
        : '';
      const plan = scenarioId
        ? planFor({ characterDir: current.dir, platform, scenario: scenarioId, turn: requestedTurn })
        : planFor({
          characterDir: current.dir,
          platform,
          stage: requestedStage,
          event: requestedEvent,
          turn: requestedTurn,
        });
      if (plan.ok === false) { json(res, 400, plan); return; }
      const config = currentConfig(readUnified);
      const vars = resolvePromptVars({
        characterDir: current.dir,
        platform,
        config,
        extra: { characterName: readCurrentCharacter()?.name || '' },
      });
      const preview = composePrompt({
        characterDir: current.dir,
        scope: platform,
        variant: plan.stage || requestedStage,
        turn: plan.turn || requestedTurn,
        preview: true,
        includeText: true,
        budget: { maxChars: previewBudget(platform) },
        ids: plan.ok ? plan.ids : null,
        ctx: { ...vars, ...(requestedScene ? PREVIEW_SCENE_VARS[requestedScene] : {}) },
      });
      if (preview.ok === false) { json(res, 400, preview); return; }
      const listed = listPromptSegments(current.dir, platform);
      const segById = new Map(listed.segments.map((item) => [item.id, item]));
      const stepById = new Map((listed.layout ?? []).map((id, index) => [id, index + 1]));
      const partById = new Map(preview.parts.map((part) => [part.id, part]));
      const trimmedSet = new Set(preview.trimmed);
      const ids = plan.ok ? plan.ids : preview.parts.map((part) => part.id);
      const entries = ids.map((id, index) => {
        const part = partById.get(id);
        const seg = segById.get(id);
        return {
          id,
          title: seg?.title ?? part?.title ?? id,
          // 序号 = 清单里的位置（不是“第几个注入段”），这样左右完全同号、规则也有号。
          step: stepById.get(id) ?? index + 1,
          chars: part?.chars ?? 0,
          status: trimmedSet.has(id) ? 'trimmed' : (part ? 'injected' : 'empty'),
          ...(part?.address ? { address: true } : {}),
        };
      });
      const presetStore = readPresetOverrides(current.dir);
      const presetView = buildPresetView(factoryText, presetStore.presets?.[def.id] ?? null, { platform });
      json(res, 200, {
        ok: true,
        platform,
        variant: plan.stage || preview.variant,
        scenario: plan.scenario || scenarioId || '',
        scenarioLabel: plan.scenarioLabel || '',
        defaultScenario: defaultScenarioFor(platform)?.id || '',
        scenarioGroups: SCENARIO_GROUPS,
        stage: plan.stage || preview.variant,
        event: plan.event || requestedEvent,
        turn: plan.turn || '',
        scene: requestedScene || undefined,
        entries,
        skipped: plan.ok ? plan.skipped : [],
        variables: variablesPayload(listed.segments, vars),
        unresolved: unresolvedPayload(listed.segments, vars),
        events: [...new Set((listed.segments ?? []).flatMap((item) => (Array.isArray(item.events) ? item.events : [])))].sort(),
        preview: {
          text: preview.text,
          parts: preview.parts,
          chars: preview.chars,
          trimmed: preview.trimmed,
          missing: preview.missing,
        },
        preset: {
          presetId: def.id,
          presetFile: def.file,
          factory: presetView.factory,
          effective: presetView.effective,
          overrideBlock: presetView.overrideBlock,
          changed: presetView.changed,
        },
        version: promptModulesVersion(current.dir, platform),
      });
      return;
    }
    if (action === 'language-init') {
      result = ensureLanguageModes(current.dir);
    } else if (action === 'language-save') {
      result = saveLanguageModeBody(current.dir, body.mode, body.audience, body.body);
    } else if (action === 'language-reset') {
      result = resetLanguageModeBody(current.dir, body.mode, body.audience);
    } else if (action === 'language-default') {
      result = saveLanguageModeDefault(current.dir, platform, body.mode);
    } else if (action === 'hard-boundary-save') {
      result = saveHardBoundary(body.body, hardBoundaryFile);
    } else if (action === 'hard-boundary-reset') {
      result = resetHardBoundary(hardBoundaryFile);
    } else if (action === 'preset-save') {
      result = savePresetSection(current.dir, {
        presetId: def.id,
        factoryText,
        platform,
        id: body.id,
        body: body.body,
        confirmSafety: body.confirmSafety === true,
      });
    } else if (action === 'preset-reset') {
      result = resetPresetSection(current.dir, { presetId: def.id, id: body.id });
    } else if (action === 'preset-reset-all') {
      result = resetPresetPlatform(current.dir, { presetId: def.id });
    } else if (action === 'preset-reorder') {
      result = reorderPresetSections(current.dir, { presetId: def.id, factoryText, ids: body.ids });
    } else if (action === 'preset-diff') {
      const store = readPresetOverrides(current.dir);
      result = presetDiff(factoryText, store.presets?.[def.id] ?? null, { platform });
    } else if (action === 'gate') {
      result = savePromptGates(current.dir, platform, body.gate ?? body);
    } else if (action === 'platform-save') {
      result = savePlatformSegment(current.dir, {
        platform,
        id: body.id,
        title: body.title,
        body: body.body,
        guide: body.guide,
      });
    } else if (action === 'platform-reset') {
      result = resetPlatformSegment(current.dir, { platform, id: body.id });
    } else if (action === 'variable-save') {
      const name = String(body.name || '').trim();
      if (name !== 'owner') {
        json(res, 400, { ok: false, code: 'PROMPT_VAR_NAME', error: '目前只有 owner 可以在这里改', hint: '其他变量去设置/角色卡改' });
        return;
      }
      if (!characterCardService?.patch) {
        json(res, 409, { ok: false, code: 'PROMPT_VAR_UNAVAILABLE', error: '角色卡服务不可用', hint: '重启 DSH 后重试' });
        return;
      }
      const value = String(body.value ?? '').trim().slice(0, 200);
      const saved = characterCardService.patch(current.id, { patch: { ji: { family: { owner: value } } } });
      if (!saved || saved.ok === false) {
        json(res, saved?.status || 400, { ok: false, code: saved?.code || 'PROMPT_VAR_WRITE', error: saved?.error || '主人称呼写入失败', hint: saved?.hint });
        return;
      }
      result = { ok: true, name, value, card: saved.card ?? null };
    } else if (action === 'save') {
      result = saveSegment(current.dir, {
        platform,
        id: body.id,
        title: body.title,
        body: body.body,
        guide: body.guide,
        enabled: body.enabled,
        inject: body.inject,
      });
    } else if (action === 'reset') {
      result = resetPromptModule(current.dir, { platform, id: body.id });
    } else if (action === 'reset-factory') {
      result = resetSegmentFactory(current.dir, { platform, id: body.id });
    } else if (action === 'set-default') {
      result = setSegmentDefault(current.dir, { platform, id: body.id });
    } else if (action === 'reorder') {
      result = reorderSegments(current.dir, { platform, ids: body.ids });
    } else if (action === 'add-custom') {
      result = addCustomSegment(current.dir, {
        platform,
        title: body.title,
        body: body.body,
        guide: body.guide,
        inject: body.inject,
        scope: body.scope,
      });
    } else if (action === 'remove-custom') {
      result = removeCustomSegment(current.dir, { platform, id: body.id });
    } else if (action === 'init-all') {
      result = initPromptModules(current.dir, { platform });
    } else if (action === 'copy-to') {
      const targetId = String(body.targetId || '').trim();
      if (!targetId || targetId === current.id) {
        json(res, 400, { ok: false, code: 'PROMPT_COPY_TARGET', error: '请选择一个别的角色', hint: '不能复制给自己' });
        return;
      }
      let targetDir = '';
      try { targetDir = characterPaths(targetId).dir; } catch { targetDir = ''; }
      if (!targetDir || !fs.existsSync(targetDir)) {
        json(res, 404, { ok: false, code: 'PROMPT_COPY_TARGET', error: '目标角色目录不存在', hint: '刷新角色列表后重试' });
        return;
      }
      result = copyPromptModules(current.dir, targetDir);
      if (result.ok) {
        const presetCopy = copyPresetOverrides(current.dir, targetDir);
        const languageCopy = copyLanguageModes(current.dir, targetDir);
        result = {
          ...result,
          preset: presetCopy,
          language: languageCopy,
          ...(presetCopy.ok ? {} : { presetError: presetCopy.error, presetHint: presetCopy.hint }),
          ...(languageCopy.ok ? {} : { languageError: languageCopy.error, languageHint: languageCopy.hint }),
        };
      }
    } else {
      json(res, 400, { ok: false, code: 'PROMPT_ACTION', error: `未知操作：${action}`, hint: '支持 save / platform-save / platform-reset / variable-save / reset / reset-factory / set-default / reorder / add-custom / remove-custom / init-all / copy-to / gate / hard-boundary-save / hard-boundary-reset / preset-* / preview' });
      return;
    }
    if (!result.ok) {
      const status = result.code === 'PRESET_SAFETY_CONFIRM' || result.code === 'PRESET_UNSAFE'
        || result.code === 'PRESET_EMPTY' || result.code === 'PRESET_BLOCK_TOO_LARGE' || result.code === 'PROMPT_SEGMENT_READONLY'
        || result.code === 'PROMPT_CUSTOM_LIMIT' || result.code === 'PROMPT_GATE_ID'
        || result.code === 'LANGUAGE_TOO_LARGE' || result.code === 'LANGUAGE_EMPTY'
        || result.code === 'LANGUAGE_EXAMPLES_FORMAT' || result.code === 'LANGUAGE_EXAMPLES_TOO_LARGE'
        || result.code === 'LANGUAGE_NO_CHARACTER' ? 409
        : result.code === 'PRESET_WRITE' || result.code === 'LANGUAGE_WRITE' || result.code === 'LANGUAGE_EXAMPLES_WRITE' ? 500
          : result.code === 'LANGUAGE_NOT_FOUND' ? 404
            : 400;
      json(res, status, result);
      return;
    }
    const savedSegments = listPromptSegments(current.dir, platform).segments ?? [];
    const savedVars = resolvePromptVars({
      characterDir: current.dir,
      platform,
      config: currentConfig(readUnified),
      extra: { characterName: readCurrentCharacter()?.name || '' },
    });
    json(res, 200, {
      ...result,
      ...presetPayload(current.dir, platform, def),
      ...languagePayload(current.dir, platform),
      hardBoundary: hardBoundaryPayload(hardBoundaryFile),
      modules: listPromptModules(current.dir, platform).modules ?? [],
      segments: savedSegments,
      variables: variablesPayload(savedSegments, savedVars),
      unresolved: unresolvedPayload(savedSegments, savedVars),
      version: promptModulesVersion(current.dir, platform),
    });
  };
}
