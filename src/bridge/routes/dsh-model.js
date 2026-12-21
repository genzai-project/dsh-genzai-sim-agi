/**
 * @file src/bridge/routes/dsh-model.js
 * @role DSH 模型/思考强度/跟随默认
 * @exports createDshModelRoutes
 */
import path from 'node:path';

export function createDshModelRoutes(deps) {
  const {
    getCfg, readBody, ROOT, CONFIG_FILE = path.join(ROOT ?? '', 'config.json'), readConfigObject, atomicWriteJson, writeConfigFile = (f, o) => atomicWriteJson(f, o), log,
    followsDefaultModel, resolveDefaultModel, effectiveChatModel,
    writesGlobalDefault, invalidateDefaultModel, recordModelRequested,
    normalizeReasoningEffort, catalogChoices, findCatalogModel,
    resolvePriceTable, fetchModelCatalog, withTimeout, unwrap,
    REASONING_EFFORT_OPTIONS, REASONING_EFFORT_DEFAULT,
    getDefaultModelCacheError, getModelStatusState,
    bumpModelSelectionEpoch, setImageInputSupport,
  } = deps;

  let catalogInFlight = null;
  const catalogErrorLogged = new Set();

  return {
    async get(req, res, url, sendJson) {
      const cfg = getCfg();
      const followDefault = followsDefaultModel();
      const followed = followDefault ? await resolveDefaultModel() : null;
      const chosen = effectiveChatModel({
        followDefault,
        config: cfg.dsh,
        defaultSelection: followed,
        defaultError: getDefaultModelCacheError(),
      });
      const provider = chosen.provider || 'deepseek-official';
      const model = chosen.model || 'deepseek-flash';
      const effectiveEffort = String(chosen.reasoningEffort || REASONING_EFFORT_DEFAULT);
      let options = REASONING_EFFORT_OPTIONS.slice();
      let labels = {};
      let providerDefault = null;
      let catalogSource = 'fallback';
      let catalog = null;
      let choices = { models: [], providers: [] };
      try {
        if (!catalogInFlight) {
          catalogInFlight = withTimeout(fetchModelCatalog(), 3000, 'session/modelCatalog')
            .finally(() => { catalogInFlight = null; });
        }
        catalog = unwrap(await catalogInFlight, 'session.modelCatalog');
        choices = catalogChoices(catalog, { priceTable: resolvePriceTable(cfg.pricing) });
        if (!findCatalogModel(choices.models, provider, model)) {
          choices.models.unshift({
            provider, model, name: model, imageInput: null, efforts: [],
            effortLabels: {}, defaultEffort: null,
            price: { tier: 'unknown', label: '价目表未登记' },
          });
          if (!choices.providers.includes(provider)) choices.providers.unshift(provider);
        }
        const group = (catalog?.groups ?? []).find((g) => g?.id === provider);
        const entry = (group?.models ?? []).find((m) => m?.id === model);
        const efforts = entry?.reasoning?.efforts ?? [];
        const advertised = efforts.map((e) => String(e?.id ?? '')).filter((id) => REASONING_EFFORT_OPTIONS.includes(id));
        if (advertised.length) {
          options = advertised;
          labels = Object.fromEntries(efforts.map((e) => [String(e.id), { name: e.name ?? '', description: e.description ?? '' }]));
          providerDefault = entry.reasoning.defaultEffort ?? null;
          catalogSource = 'dsh';
        }
      } catch (error) {
        const reason = String(error?.message ?? error);
        if (!catalogErrorLogged.has(reason)) {
          catalogErrorLogged.add(reason);
          log(`读取 DSH 模型能力失败，思考强度暂用内置清单：${reason}`);
        }
      }
      const modelStatusState = getModelStatusState();
      sendJson({
        provider,
        model,
        reasoningEffort: effectiveEffort,
        options,
        labels,
        default: REASONING_EFFORT_DEFAULT,
        providerDefault,
        catalogSource,
        followDefault,
        modelSource: chosen.source,
        effectiveReasoningEffort: effectiveEffort,
        configProvider: String(cfg.dsh?.provider || ''),
        configModel: String(cfg.dsh?.model || ''),
        configReasoningEffort: String(cfg.dsh?.reasoningEffort || ''),
        defaultModel: followed ?? null,
        defaultModelError: chosen.defaultError ?? '',
        models: choices.models,
        providers: choices.providers,
        globalSideEffect: writesGlobalDefault({
          followed,
          provider,
          model,
          reasoningEffort: effectiveEffort,
        }),
        modelStatus: modelStatusState,
        requested: modelStatusState.requested ?? null,
        lastApply: modelStatusState.lastApply ?? null,
        lastUsed: modelStatusState.lastUsed ?? null,
        lastApplyStale: Boolean(modelStatusState.lastApply?.at
          && modelStatusState.bootAt
          && Date.parse(modelStatusState.lastApply.at) < Date.parse(modelStatusState.bootAt)),
        bootAt: modelStatusState.bootAt ?? null,
        pending: modelStatusState.pending === true,
        lastError: modelStatusState.lastError ?? null,
      });
    },

    async save(req, res, url, sendJson) {
      const cfg = getCfg();
      const body = await readBody(req);
      const provider = String(body.provider ?? '').trim();
      const model = String(body.model ?? '').trim();
      if (!provider || !model) {
        sendJson({ ok: false, code: 'MODEL_REQUIRED', error: 'provider 和 model 不能为空', hint: '从 DSH 模型目录下拉里选择' }, 400);
        return;
      }
      let catalog;
      try {
        catalog = unwrap(await withTimeout(fetchModelCatalog(), 3000, 'session/modelCatalog'), 'session.modelCatalog');
      } catch (error) {
        sendJson({
          ok: false, code: 'MODEL_CATALOG_UNAVAILABLE',
          error: `读取 DSH 模型目录失败：${String(error?.message ?? error).slice(0, 180)}`,
          hint: '稍后重试；目录不可用时只保留当前模型，避免选到不可用的模型',
        }, 503);
        return;
      }
      const choices = catalogChoices(catalog, { priceTable: resolvePriceTable(cfg.pricing) });
      let picked = findCatalogModel(choices.models, provider, model);
      const currentProvider = String(cfg.dsh?.provider || 'deepseek-official');
      const currentModel = String(cfg.dsh?.model || 'deepseek-flash');
      if (!picked && provider === currentProvider && model === currentModel) {
        picked = { provider, model, name: model, efforts: [], effortLabels: {}, defaultEffort: null, imageInput: null, price: { tier: 'unknown', label: '价目表未登记' } };
      }
      if (!picked) {
        sendJson({
          ok: false, code: 'MODEL_NOT_FOUND',
          error: `DSH 模型目录里没有 ${provider}/${model}`,
          hint: '刷新模型列表后重选；不要手填目录外的模型',
        }, 400);
        return;
      }
      const allowedEfforts = (picked.efforts ?? []).filter((e) => REASONING_EFFORT_OPTIONS.includes(e));
      const requestedEffort = String(body.reasoningEffort ?? cfg.dsh?.reasoningEffort ?? REASONING_EFFORT_DEFAULT).trim().toLowerCase();
      let effort;
      try { effort = normalizeReasoningEffort(requestedEffort); }
      catch (error) {
        sendJson({ ok: false, code: 'MODEL_EFFORT_INVALID', error: error?.message ?? '思考强度无效', hint: '可选 low / high / max' }, 400);
        return;
      }
      if (allowedEfforts.length && !allowedEfforts.includes(effort)) {
        sendJson({
          ok: false, code: 'MODEL_EFFORT_UNSUPPORTED',
          error: `${picked.name || model} 不支持 ${effort}`,
          hint: `这个模型可选：${allowedEfforts.join(' / ')}`,
        }, 400);
        return;
      }
      const configFile = CONFIG_FILE;
      const file = readConfigObject(configFile);
      file.dsh = { ...(file.dsh ?? {}), provider, model, reasoningEffort: effort };
      writeConfigFile(configFile, file);
      cfg.dsh = { ...(cfg.dsh ?? {}), provider, model, reasoningEffort: effort };
      bumpModelSelectionEpoch();
      setImageInputSupport(null);
      recordModelRequested({ provider, model, reasoningEffort: effort, source: 'settings' });
      const warnings = [];
      if (picked.imageInput === false) warnings.push('这个模型未声明图片输入：QQ 图片/表情将只发文字标签，不会发 image block');
      if (picked.imageInput == null) warnings.push('模型目录没有声明图片能力：未知，按文字兜底更安全');
      if (picked.price?.tier === 'expensive') warnings.push('这个模型比默认 flash 贵不少，请留意 token 花费');
      log(`控制台：DSH 模型已设为 ${provider}/${model}，思考强度 ${effort}（对已有会话于下一条消息生效）`);
      sendJson({
        ok: true,
        saved: true,
        applied: false,
        pending: true,
        provider,
        model,
        reasoningEffort: effort,
        requested: { provider, model, reasoningEffort: effort },
        imageInput: picked.imageInput,
        price: picked.price ?? null,
        globalSideEffect: true,
        nextMessage: true,
        warnings,
      });
    },

    async effort(req, res, url, sendJson) {
      const cfg = getCfg();
      const body = await readBody(req);
      let effort;
      try { effort = normalizeReasoningEffort(body.reasoningEffort); }
      catch (error) { sendJson({ ok: false, error: error?.message ?? '思考强度无效' }, 400); return; }
      const configFile = CONFIG_FILE;
      const file = readConfigObject(configFile);
      file.dsh = { ...(file.dsh ?? {}), reasoningEffort: effort };
      writeConfigFile(configFile, file);
      cfg.dsh = { ...(cfg.dsh ?? {}), reasoningEffort: effort };
      bumpModelSelectionEpoch();
      recordModelRequested({
        provider: String(cfg.dsh?.provider || ''),
        model: String(cfg.dsh?.model || ''),
        reasoningEffort: effort,
        source: 'settings-effort',
      });
      log(`控制台：DSH 思考强度已设为 ${effort}（对已有会话于下一条消息生效）`);
      sendJson({ ok: true, saved: true, applied: false, pending: true, reasoningEffort: effort });
    },

    async followDefault(req, res, url, sendJson) {
      const cfg = getCfg();
      const body = await readBody(req);
      const follow = body?.follow !== false;
      const configFile = CONFIG_FILE;
      try {
        const file = readConfigObject(configFile);
        file.dsh = { ...(file.dsh ?? {}), followDefaultModel: follow };
        writeConfigFile(configFile, file);
      } catch (error) {
        sendJson({
          ok: false,
          code: 'config-write-failed',
          error: `保存失败：${error?.message ?? error}`,
          hint: `手动把 ${configFile} 里的 dsh.followDefaultModel 改成 ${follow}，或检查该文件是否只读`,
        }, 500);
        return;
      }
      cfg.dsh = { ...(cfg.dsh ?? {}), followDefaultModel: follow };
      invalidateDefaultModel();
      bumpModelSelectionEpoch();
      log(`控制台：QQ 工作区${follow ? '跟随' : '不再跟随'} DSH 默认模型（下一条消息生效）`);
      sendJson({ ok: true, followDefaultModel: follow });
    },
  };
}
