/**
 * @file lib/capabilities/text-center.js
 * @role P76-FIX-S1 「文字」页数据面：DSH 真源目录（只展示 live/有真实模型的提供方，隐藏未激活/旧别名/重复）+ 适配器健康 + 文字分配 + 主人显式测试/重新检测/Qwen4 启动管理。
 * @exports createTextCenter, TEXT_BACKGROUND_LABELS, TEXT_ROLE_LABELS
 * @note 只读展示 DSH 目录；不保存第二份模型目录/价格；不发起收费请求；付费测试必须主人显式确认且过 S2 账本。
 *       P76-FIX-S1：旧 genzai-* 路由别名不出现在提供方列表/下拉；读取/写入分配时归一为 deepseek-official；Ollama 为本地免费可分配项；
 *       Qwen4 由项目自己的受控启动器按需拉起（健康探测本身不触发启动）。
 */
import {
  QWEN4_PROVIDER, QWEN4_MODEL, QWEN4_ADAPTER_ID, OLLAMA_PROVIDER, OLLAMA_ADAPTER_ID, TEXT_ASSIGNMENT_ROLES, TEXT_BACKGROUND_TASKS,
  resolveAssignment, providerKind, adapterIdForDshModel,
} from './text-dsh.js';
import { DEFAULT_LAUNCHER_CONFIG, normalizeLauncherConfig, validateLauncherConfig } from './text-launcher.js';
import {
  DEFAULT_TEXT_PROVIDER, canonicalTextProvider, rewriteLegacyAssignments, isHiddenTextProvider,
} from '../../../../src/capabilities/text-providers.js';

export const TEXT_ROLE_LABELS = Object.freeze({
  main: '主循环', work: '工作', qq: 'QQ', wechat: '微信', bili: 'B站', paint: '画画', pet: '桌宠',
});
export const TEXT_BACKGROUND_LABELS = Object.freeze({
  title: '记忆标题 / 起标题', card: '角色卡总结', cardExtract: '旧卡提取', persona: '人格拆分',
  petChat: '桌宠闲聊 / 看图', consolidation: '记忆整理',
});

function reasonOf(health) {
  const r = Array.isArray(health?.reasons) ? health.reasons[0] : null;
  return r ? { code: String(r.code || 'UNAVAILABLE'), hint: String(r.hint || '') } : null;
}

function labelFor({ kind, state, reason, enabled, billable }) {
  if (state === 'ready') {
    if (billable && enabled === false) return '未启用（需主人设额度并启用）';
    return '就绪';
  }
  if (state === 'unavailable') return kind === 'local' ? '未连接' : '不可用';
  if (reason?.code === 'PRICE_UNKNOWN') return '价格未核实 · 未接入受控调用';
  if (reason?.code === 'MODEL_NOT_IN_DSH') return '未配置';
  if (reason?.code === 'DSH_PROVIDER_CONFIG_ERROR' || reason?.code === 'DSH_MODEL_CATALOG_FAILED') return '目录异常';
  return '未配置';
}

/** 页面只拿启动器的非敏感配置：不含本机路径/命令。 */
export function publicLauncherConfig(raw) {
  const checked = validateLauncherConfig({ ...DEFAULT_LAUNCHER_CONFIG, ...(raw && typeof raw === 'object' ? raw : {}) });
  const c = checked.config;
  return {
    schemaVersion: 2, autoStart: c.autoStart === true, keepAlive: c.keepAlive === true,
    timeoutMs: c.timeoutMs, cooldownMs: c.cooldownMs, minFreeVramMiB: c.minFreeVramMiB, minFreeRamMiB: c.minFreeRamMiB,
    customized: { backendScript: Boolean(c.backendScript), modelPath: Boolean(c.modelPath), mmprojPath: Boolean(c.mmprojPath) },
  };
}

export function createTextCenter({
  textSource, capabilityService, launcher = null, readLegacy = () => ({}), pluginLog = () => {}, now = () => Date.now(),
} = {}) {
  if (!textSource || !capabilityService) throw new Error('createTextCenter: 缺少 textSource/capabilityService');

  async function rawState(forceCatalog = false) {
    const [rawCatalog, report, prefsView, launcherRead] = await Promise.all([
      textSource.readCatalog({ force: forceCatalog }),
      capabilityService.statusReport(),
      capabilityService.getPreferencesView(),
      capabilityService.getTextLauncher(),
    ]);
    return { rawCatalog, report, prefsView, launcherRead };
  }

  function sanitizeLauncherConfig(raw) {
    // updateTextLauncher 保存的是合法配置；getTextLauncher().config 可能是旧 schema；用规范化后的可公开字段。
    return publicLauncherConfig(raw || {});
  }

  async function getPageState({ forceCatalog = false } = {}) {
    const { rawCatalog, report, prefsView, launcherRead } = await rawState(forceCatalog);
    const adapters = Array.isArray(report.adapters) ? report.adapters : [];
    const textAdapters = adapters.filter((a) => (a.capabilities || []).some((c) => c.id === 'text'));
    const adapterById = new Map(textAdapters.map((a) => [a.id, a]));
    const rawModels = Array.isArray(rawCatalog.models) ? rawCatalog.models : [];
    const hidden = { dormantProviders: 0, legacyAliases: 0, duplicateProviders: 0, emptyProviders: 0 };
    const outModels = [];
    const registry = capabilityService.registry || null;

    for (const m of rawModels) {
      const kind = providerKind(m.provider);
      if (kind === 'legacy-alias' || isHiddenTextProvider(m.provider)) continue; // 旧内部别名：不进页面列表/下拉
      let state = 'unconfigured';
      let reason = null;
      let adapterId = null;
      let billable = kind !== 'local';
      let enabled = true;
      let callable = false;
      const matchedId = registry ? adapterIdForDshModel(registry, m.provider, m.id) : null;
      const adapter = matchedId ? adapterById.get(matchedId) : null;
      if (adapter) {
        adapterId = adapter.id;
        billable = adapter.billable === true;
        enabled = adapter.enabled !== false;
        state = adapter.health?.state || 'unconfigured';
        reason = reasonOf(adapter.health);
        if (billable && enabled === false) { callable = false; if (!reason) reason = { code: 'ADAPTER_DISABLED', hint: '付费适配器默认未启用；请主人在额度设置里设三档上限并显式启用' }; }
        else callable = state === 'ready';
        // Ollama：适配器健康是服务级（11434 可达），单个模型还要看 Ollama 自己是否真的列出它；没列出就如实不可用，不冒充 ready。
        if (m.provider === OLLAMA_PROVIDER && state === 'ready') {
          let probe = null;
          try { probe = typeof textSource.probeOllama === 'function' ? await textSource.probeOllama() : null; } catch { probe = null; }
          if (!probe || probe.ok !== true) {
            state = 'unavailable'; callable = false;
            reason = { code: probe?.reasonCode || 'OLLAMA_NOT_CONNECTED', hint: probe?.hint || '本机 Ollama 服务未连接（127.0.0.1:11434）；请主人启动 Ollama 后点“重新检测”，或切回其它可用模型；不会自动改用付费云' };
          } else if (Array.isArray(probe.models) && probe.models.length > 0 && !probe.models.includes(m.id)) {
            state = 'unavailable'; callable = false;
            reason = { code: 'OLLAMA_MODEL_MISSING', hint: 'Ollama 已连接，但本机没有这个模型；请先在 Ollama 里准备该模型，或换一个本地模型' };
          }
        }
      } else if (kind === 'local') {
        reason = { code: 'ADAPTER_NOT_REGISTERED', hint: m.provider === OLLAMA_PROVIDER ? '本地 Ollama 文字适配器未注册；请检查插件是否加载了 local.dsh.ollama' : '本地文字适配器未注册；请检查插件是否加载了 local.dsh.qwen4' };
      } else {
        // 云端模型只从 DSH 目录展示；没有已核价的受控适配器就不进入调用路径。
        reason = { code: 'PRICE_UNKNOWN', hint: '云端文字价格尚未核实并接入受控账本；页面仅展示为 DSH 备选，不会自动调用，也不会自动转付费' };
        billable = true; enabled = false; callable = false;
      }
      const label = labelFor({ kind, state, reason, enabled, billable });
      outModels.push({
        provider: m.provider, id: m.id, name: m.name || m.id, description: m.description || '',
        inputModalities: m.inputModalities || null, contextWindow: m.contextWindow ?? null, maxTokens: m.maxTokens ?? null,
        reasoningEfforts: m.reasoningEfforts || [], defaultEffort: m.defaultEffort || null,
        kind, state, stateLabel: label, reason, hint: reason?.hint || '', callable, billable, enabled, adapterId,
        selectable: kind === 'local' ? Boolean(adapterId) : true,
        key: `${m.provider}::${m.id}`,
      });
    }

    // 提供方列表：只给 live 且有真实模型的；隐藏未激活/旧别名/重复（如 deepseek-account 与 deepseek-official 同模型只留 deepseek-official）。
    const rawProviders = Array.isArray(rawCatalog.providers) ? rawCatalog.providers : [];
    const candidateProviders = [];
    for (const p of rawProviders) {
      const id = String(p.id || '').trim();
      if (!id) continue;
      const kind = providerKind(id);
      if (kind === 'legacy-alias' || isHiddenTextProvider(id)) { hidden.legacyAliases += 1; continue; }
      if (p.live !== true) { hidden.dormantProviders += 1; continue; }
      const models = outModels.filter((m) => m.provider === id);
      if (!models.length) { hidden.emptyProviders += 1; continue; }
      candidateProviders.push({
        id, name: p.name || p.displayName || id, kind, live: true, configurable: p.configurable === true,
        state: 'live', reason: null, models,
      });
    }
    // 去重：优先保留 deepseek-official；任何与已保留提供方「模型集合完全相同」的提供方视为重复入口。
    const orderedCandidates = [
      ...candidateProviders.filter((p) => p.id === DEFAULT_TEXT_PROVIDER),
      ...candidateProviders.filter((p) => p.id !== DEFAULT_TEXT_PROVIDER),
    ];
    const sigSeen = new Map();
    const keptIds = new Set();
    for (const p of orderedCandidates) {
      const sig = p.models.map((m) => m.id).sort().join('|');
      if (sigSeen.has(sig)) { hidden.duplicateProviders += 1; continue; }
      sigSeen.set(sig, p.id);
      keptIds.add(p.id);
    }
    const providerOrder = new Map(rawProviders.map((p, i) => [String(p.id || ''), i]));
    const providers = candidateProviders
      .filter((p) => keptIds.has(p.id))
      .sort((a, b) => (providerOrder.get(a.id) ?? 0) - (providerOrder.get(b.id) ?? 0))
      .map((p) => ({
        ...p,
        stateLabel: p.kind === 'local' ? '本机 · 本地免费' : 'DSH 已加载',
        free: p.models.every((m) => m.billable === false),
      }));
    const shownModelKeys = new Set(providers.flatMap((p) => p.models.map((m) => m.key)));
    const visibleModels = outModels.filter((m) => shownModelKeys.has(m.key));

    const rawDefault = rawCatalog.default && typeof rawCatalog.default === 'object' ? rawCatalog.default : null;
    const defaultSelection = rawDefault ? { ...rawDefault, provider: canonicalTextProvider(rawDefault.provider) } : null;

    const qwen4Model = visibleModels.find((m) => m.provider === QWEN4_PROVIDER && m.id === QWEN4_MODEL) || null;
    const qwen4 = {
      configured: Boolean(qwen4Model), provider: QWEN4_PROVIDER, model: QWEN4_MODEL,
      state: qwen4Model ? qwen4Model.state : 'unconfigured',
      label: qwen4Model ? qwen4Model.stateLabel : 'DSH 目录里未找到',
      hint: qwen4Model ? qwen4Model.hint : 'DSH 当前模型目录没有 qwen4-kvmem / kvmem-polystrata-qwen4；不会伪造可用',
      callable: Boolean(qwen4Model?.callable), adapterId: qwen4Model?.adapterId || null,
    };
    const catalog = {
      ok: rawCatalog.ok === true,
      ...(rawCatalog.ok ? {} : { code: rawCatalog.code || 'DSH_TEXT_UNAVAILABLE', error: rawCatalog.error || 'DSH 模型服务不可用', hint: rawCatalog.hint || '' }),
      providers, models: visibleModels, default: defaultSelection, checkedAt: rawCatalog.checkedAt || '',
      qwen4, hidden,
    };
    const prefs = prefsView.preferences || {};
    const assignedRaw = prefs.textAssignments && typeof prefs.textAssignments === 'object' ? prefs.textAssignments : {};
    const { assignments: assigned } = rewriteLegacyAssignments(assignedRaw);
    const findModel = (target) => {
      if (!target) return null;
      const provider = canonicalTextProvider(target.provider);
      return visibleModels.find((m) => m.provider === provider && m.id === target.model) || null;
    };
    const roles = TEXT_ASSIGNMENT_ROLES.map((id) => {
      const raw = assigned[id];
      const stored = raw && typeof raw === 'object' ? raw : null;
      const effective = resolveAssignment(prefs, { role: id, catalog: { ...rawCatalog, default: defaultSelection } });
      const model = findModel(effective);
      return {
        id, label: TEXT_ROLE_LABELS[id] || id, stored, value: stored ? `${stored.provider}::${stored.model}` : 'default',
        effective, effectiveModel: model, effectiveState: model?.state || 'unconfigured', effectiveLabel: model?.stateLabel || (effective ? '不在 DSH 目录' : '未设置'),
        canFallbackDefault: id === 'main' || id === 'work',
      };
    });
    const storedBg = assigned.background && typeof assigned.background === 'object' ? assigned.background : {};
    const background = TEXT_BACKGROUND_TASKS.map((task) => {
      const raw = storedBg[task];
      const stored = raw && typeof raw === 'object' ? raw : null;
      const effective = resolveAssignment(prefs, { task, catalog: { ...rawCatalog, default: defaultSelection } });
      const model = findModel(effective);
      return {
        id: task, label: TEXT_BACKGROUND_LABELS[task] || task, stored, value: stored ? `${stored.provider}::${stored.model}` : 'default',
        effective, effectiveModel: model, effectiveState: model?.state || 'unconfigured', effectiveLabel: model?.stateLabel || (effective ? '不在 DSH 目录' : '未设置'),
      };
    });
    const options = visibleModels.filter((m) => m.selectable).map((m) => ({
      key: m.key, label: `${m.name}（${m.provider} · ${m.stateLabel}）`, provider: m.provider, model: m.id, state: m.state,
      ...(m.kind === 'local' ? { local: true, free: true } : {}),
    }));
    const legacy = readLegacy() || {};
    let launcherState = null;
    let launcherDiagnose = null;
    try { launcherState = launcher?.status?.() || null; launcherDiagnose = launcher?.diagnose?.() || null; } catch { launcherState = null; }
    const launcherIssues = Array.isArray(launcherRead.issues) ? launcherRead.issues.map((e) => ({ path: String(e?.path || ''), message: String(e?.message || '') })) : [];
    return {
      ok: true, source: 'dsh', checkedAt: new Date(now()).toISOString(),
      catalog, assignments: assigned, roles, background, options,
      budget: { view: report.budgetView || null, capsSet: report.budgetView?.capsSet === true },
      adapters: textAdapters.map((a) => ({ id: a.id, displayName: a.displayName, billable: a.billable === true, enabled: a.enabled === true, health: a.health || null })),
      invalidAdapters: Array.isArray(report.invalidAdapters) ? report.invalidAdapters : [],
      launcher: {
        config: sanitizeLauncherConfig(launcherRead.config || {}), valid: launcherRead.valid !== false, issues: launcherIssues,
        runtime: launcherState, diagnose: launcherDiagnose,
      },
      legacy: {
        readonly: true, migrated: true,
        note: '旧 Ollama 配置与今日用量只读兼容；文字页不再从这里同步路由，也不再自动拉起 Ollama。',
        config: legacy.config || null, usage: legacy.usage || null,
      },
    };
  }

  async function assign(body = {}) {
    const input = body && typeof body === 'object' ? body.textAssignments : null;
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: 'textAssignments 必须是对象', hint: '请刷新页面后重试' };
    }
    // 旧 genzai-* 提供方名在这里自动改写为 deepseek-official 再校验/保存（新写入不再出现旧名）。
    const { assignments } = rewriteLegacyAssignments(input);
    return capabilityService.updatePreferences({ textAssignments: assignments });
  }

  async function test(body = {}) {
    const provider = canonicalTextProvider(body?.provider);
    const model = String(body?.model || '').trim();
    if (!provider || !model) return { ok: false, code: 'CAPABILITY_INVALID_ARGS', error: '请指定要测试的 DSH 模型', hint: '刷新模型列表后重试' };
    const started = now();
    const { rawCatalog, report } = await rawState(false);
    const found = (rawCatalog.models || []).find((m) => canonicalTextProvider(m.provider) === provider && m.id === model);
    if (!found || rawCatalog.ok !== true) return { ok: false, code: 'CAPABILITY_NOT_CONFIGURED', error: `DSH 当前模型目录里没有 ${provider}/${model}`, hint: '点“重新检测”读取 DSH 真源后再选；不会用旧目录替代' };
    const adapterId = adapterIdForDshModel(capabilityService.registry, provider, model);
    const adapter = adapterId ? (report.adapters || []).find((a) => a.id === adapterId) : null;
    if (!adapter) {
      return {
        ok: false, code: 'CAPABILITY_PRICE_UNKNOWN',
        error: `云端文字 ${provider}/${model} 尚未核实价格并接入受控账本；本次没有发起任何请求`,
        hint: '请主人核价并启用受控适配器与额度，或切回本地 Qwen4 / Ollama',
      };
    }
    if (adapter.billable === true && body?.confirmPaid !== true) {
      return { ok: false, code: 'CAPABILITY_PAID_NOT_ALLOWED', error: '付费文字测试需要主人显式确认并受额度/启用约束；本次没有发起请求', hint: '离线阶段不发起真实付费测试；请到额度设置核对后由主人显式确认' };
    }
    const env = await capabilityService.runOwnerTextTest({ provider, model, adapter: adapter.id });
    const ms = Math.max(0, now() - started);
    if (!env || env.ok !== true) {
      const e = env?.error || {};
      return { ok: false, code: e.code || 'CAPABILITY_PROVIDER_ERROR', error: e.error || '模型测试失败', hint: e.hint || '请查看模型健康状态或稍后重试', ms };
    }
    const result = env.result || {};
    return {
      ok: true, provider, model, adapter: env.adapter, ms, text: String(result.text || '').slice(0, 500),
      usage: result.usage || null, costMicros: Number(env.usage?.settledCostMicros) || 0,
    };
  }

  async function probe() {
    textSource.invalidate();
    try { await capabilityService.refreshHealth({ force: true }); } catch {}
    return getPageState({ forceCatalog: true });
  }

  async function saveLauncher(body = {}) {
    const patch = {};
    for (const k of ['autoStart', 'keepAlive', 'timeoutMs', 'pollIntervalMs', 'cooldownMs', 'minFreeVramMiB', 'minFreeRamMiB', 'backendScript', 'modelPath', 'mmprojPath']) {
      if (body && body[k] !== undefined) patch[k] = body[k];
    }
    const result = await capabilityService.updateTextLauncher(patch);
    if (!result || result.ok !== true) return result;
    return { ...result, config: sanitizeLauncherConfig(result.config) };
  }

  /** 主人显式启动 Qwen4（跳过 autoStart 开关与冷却期；并发仍去重）。 */
  async function runLauncher() {
    if (!launcher) return { ok: false, code: 'QWEN4_LAUNCHER_NOT_CONFIGURED', error: 'Qwen4 启动器未接入', hint: '请主人手动启动' };
    const started = now();
    const result = await launcher.ensureReady({ trigger: 'manual' });
    textSource.invalidate();
    try { await capabilityService.refreshHealth({ force: true, adapterId: QWEN4_ADAPTER_ID }); } catch {}
    if (!result.ok) return { ok: false, code: result.code || 'QWEN4_LAUNCH_FAILED', error: result.error || '启动 Qwen4 失败', hint: result.hint || '', ms: Math.max(0, now() - started) };
    return { ok: true, started: result.started === true, alreadyReady: result.alreadyReady === true, ms: Math.max(0, now() - started) };
  }

  async function stopLauncher() {
    if (!launcher) return { ok: false, code: 'QWEN4_LAUNCHER_NOT_CONFIGURED', error: 'Qwen4 启动器未接入' };
    const result = await launcher.stop();
    textSource.invalidate();
    try { await capabilityService.refreshHealth({ force: true, adapterId: QWEN4_ADAPTER_ID }); } catch {}
    return result;
  }

  async function restartLauncher() {
    if (!launcher) return { ok: false, code: 'QWEN4_LAUNCHER_NOT_CONFIGURED', error: 'Qwen4 启动器未接入' };
    const result = await launcher.restart();
    textSource.invalidate();
    try { await capabilityService.refreshHealth({ force: true, adapterId: QWEN4_ADAPTER_ID }); } catch {}
    if (!result.ok) return { ok: false, code: result.code || 'QWEN4_LAUNCH_FAILED', error: result.error || '重启 Qwen4 失败', hint: result.hint || '' };
    return { ok: true, started: result.started === true || result.alreadyReady === true };
  }

  return { getPageState, assign, test, probe, saveLauncher, runLauncher, stopLauncher, restartLauncher };
}
