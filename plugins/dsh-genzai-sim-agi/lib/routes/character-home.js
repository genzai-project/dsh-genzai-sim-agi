/**
 * @file lib/routes/character-home.js
 * @role 角色之家四接口：角色卡 / 内心活动 / 技巧 / 四层记忆
 * @exports createCharacterHomeHandlers
 * @depends 由调用方注入 json/readBody/四个 service/modelComplete
 */
export function createCharacterHomeHandlers({
  json, readBody, characterCardService, innerStateService,
  skillsService, memoryV2Service, modelComplete,
}) {
  const deps = { json, readBody, characterCardService, innerStateService, skillsService, memoryV2Service, modelComplete };
  for (const [name, value] of Object.entries(deps)) {
    if (!value) throw new Error(`createCharacterHomeHandlers: 缺少依赖 ${name}`);
  }

  async function characterCard(req, res, url) {
    const id = String(url.searchParams.get('id') ?? '').trim();
    if (req.method === 'GET') {
      try {
        // P58：?all=1 时 schema 直接给全部 173 项（默认只给核心 ∪ 已填）。
        const result = characterCardService.snapshot(id, { includeExtra: url.searchParams.get('all') === '1' });
        json(res, result.ok === false ? 404 : 200, result);
      } catch (error) {
        json(res, 500, { ok: false, code: 'CARD_READ', error: String(error?.message ?? error), hint: '刷新页面后重试' });
      }
      return;
    }
    if (req.method !== 'POST') { json(res, 405, { ok: false, code: 'CARD_METHOD', error: '只支持 GET/POST', hint: '刷新页面后重试' }); return; }
    let body = {};
    try { body = JSON.parse(await readBody(req, 1024 * 1024) || '{}'); } catch {
      json(res, 400, { ok: false, code: 'CARD_BODY', error: '请求体不是合法 JSON', hint: '刷新页面后重试' });
      return;
    }
    const action = String(body.action ?? 'save');
    try {
      let result;
      if (action === 'save') result = characterCardService.save(id, body);
      else if (action === 'patch') result = characterCardService.patch(id, body);
      else if (action === 'apply-template') result = characterCardService.applyTemplate(id, body);
      else if (action === 'save-as-template') result = characterCardService.saveAsTemplate(id, body);
      else if (action === 'add-field') result = characterCardService.addField(id, body);
      else if (action === 'remove-field') result = characterCardService.removeField(id, body);
      else if (action === 'restore-fields') result = characterCardService.restoreFields(id, body);
      else if (action === 'preview') result = characterCardService.preview(id, body);
      else if (action === 'drop-legacy') result = characterCardService.dropLegacy(id, body, { now: Date.now() });
      else if (action === 'generate') result = await characterCardService.generate(id, body, { complete: modelComplete.complete, model: modelComplete.resolveModel?.() ?? null, protectAnyFilled: true });
      else if (action === 'extract') result = await characterCardService.extract(id, body, { complete: modelComplete.complete, model: modelComplete.resolveModel?.() ?? null });
      else result = { ok: false, code: 'CARD_ACTION', error: `未知操作：${action}`, hint: '刷新页面后重试' };
      json(res, result.ok === false ? 400 : 200, result);
    } catch (error) {
      json(res, 500, { ok: false, code: 'CARD_FAILED', error: String(error?.message ?? error), hint: '刷新页面后重试；若持续失败请检查角色目录权限' });
    }
  }

  async function innerState(req, res, url) {
    const id = String(url.searchParams.get('id') ?? '').trim();
    if (req.method === 'GET') {
      try {
        // P58-R4：7 天情绪/情感趋势（只给页面看）。没有数据返回空数组，不报错。
        if (String(url.searchParams.get('action') ?? '') === 'history') {
          if (typeof innerStateService.history !== 'function') {
            json(res, 501, { ok: false, code: 'INNER_HISTORY_UNAVAILABLE', error: '内心趋势接口未接线', hint: '重启 DSH 后重试' });
            return;
          }
          const result = innerStateService.history(id, { days: url.searchParams.get('days') ?? '' });
          json(res, result.ok === false ? 404 : 200, result);
          return;
        }
        const result = innerStateService.snapshot(id); json(res, result.ok === false ? 404 : 200, result);
      }
      catch (error) { json(res, 500, { ok: false, code: 'INNER_READ', error: String(error?.message ?? error), hint: '刷新页面后重试' }); }
      return;
    }
    if (req.method !== 'POST') { json(res, 405, { ok: false, code: 'INNER_METHOD', error: '只支持 GET/POST', hint: '刷新页面后重试' }); return; }
    let body = {};
    try { body = JSON.parse(await readBody(req, 256 * 1024) || '{}'); } catch {
      json(res, 400, { ok: false, code: 'INNER_BODY', error: '请求体不是合法 JSON', hint: '刷新页面后重试' });
      return;
    }
    try {
      const result = innerStateService.action(id, body);
      json(res, result.ok === false ? 400 : 200, result);
    } catch (error) {
      json(res, 500, { ok: false, code: 'INNER_FAILED', error: String(error?.message ?? error), hint: '刷新页面后重试' });
    }
  }

  async function skills(req, res, url) {
    const id = String(url.searchParams.get('id') ?? '').trim();
    if (req.method === 'GET') {
      try {
        const entry = String(url.searchParams.get('entry') ?? '').trim();
        if (entry) { const result = skillsService.read(id, entry); json(res, result.ok === false ? 404 : 200, result); return; }
        const tags = url.searchParams.getAll('tags');
        const result = skillsService.snapshot(id, {
          q: url.searchParams.get('q') ?? '',
          scope: url.searchParams.get('scope') ?? '',
          tags: tags.length ? tags : (url.searchParams.get('tag') ?? ''),
        });
        json(res, result.ok === false ? 404 : 200, result);
      } catch (error) {
        json(res, 500, { ok: false, code: 'SKILL_READ', error: String(error?.message ?? error), hint: '刷新页面后重试' });
      }
      return;
    }
    if (req.method !== 'POST') { json(res, 405, { ok: false, code: 'SKILL_METHOD', error: '只支持 GET/POST', hint: '刷新页面后重试' }); return; }
    let body = {};
    try { body = JSON.parse(await readBody(req, 256 * 1024) || '{}'); } catch {
      json(res, 400, { ok: false, code: 'SKILL_BODY', error: '请求体不是合法 JSON', hint: '刷新页面后重试' });
      return;
    }
    try {
      const action = String(body.action ?? 'save');
      const ref = String(body.ref ?? body.id ?? body.no ?? '').trim();
      let result;
      if (action === 'delete') result = skillsService.remove(id, ref);
      else if (action === 'run') result = await skillsService.run(id, ref, body.input && typeof body.input === 'object' ? body.input : {});
      else if (action === 'set-enabled') result = skillsService.setEnabled(id, ref, body.enabled === true);
      else if (action === 'set-readers') result = skillsService.setReaders(id, ref, body.readers);
      else if (action === 'set-shelf') result = skillsService.shelf(id, body);
      else if (action === 'approve-request') result = skillsService.approveRequest(id, String(body.commandId ?? ''), body);
      else if (action === 'reject-request') result = skillsService.rejectRequest(id, String(body.commandId ?? ''), String(body.reason ?? ''));
      else if (action === 'search') result = skillsService.search(id, { q: body.q, tags: body.tags });
      else if (action === 'resolve-proposal') result = skillsService.resolveProposal(id, String(body.proposalId ?? ''), body.decision === 'approve' ? 'approve' : 'reject');
      else if (action === 'save-examples') result = skillsService.saveExamples(id, String(body.id ?? ''), String(body.text ?? ''));
      else result = skillsService.save(id, body);
      const status = result.ok !== false
        ? 200
        : result.code === 'SKILL_LANGUAGE_LOCKED' || result.code === 'SKILL_REQUEST_DONE'
          ? 409
          : result.code === 'SKILL_NOT_FOUND' || result.code === 'SKILL_REQUEST_NOT_FOUND'
            ? 404
            : 400;
      json(res, status, result);
    } catch (error) {
      json(res, 500, { ok: false, code: 'SKILL_FAILED', error: String(error?.message ?? error), hint: '刷新页面后重试' });
    }
  }

  async function memoryV2(req, res, url) {
    const id = String(url.searchParams.get('id') ?? '').trim();
    if (req.method === 'GET') {
      try {
        const result = await memoryV2Service.snapshot(id, {
          layer: url.searchParams.get('layer') ?? 'short',
          key: url.searchParams.get('key') ?? '',
          q: url.searchParams.get('q') ?? '',
          tag: url.searchParams.get('tag') ?? '',
          category: url.searchParams.get('category') ?? '',
          from: url.searchParams.get('from') ?? '',
          to: url.searchParams.get('to') ?? '',
          limit: url.searchParams.get('limit') ?? '',
          entry: url.searchParams.get('entry') ?? '',
        });
        json(res, result.ok === false ? 404 : 200, result);
      } catch (error) {
        json(res, 500, { ok: false, code: 'MEMORY_V2_READ', error: String(error?.message ?? error), hint: '刷新页面后重试' });
      }
      return;
    }
    if (req.method !== 'POST') { json(res, 405, { ok: false, code: 'MEMORY_V2_METHOD', error: '只支持 GET/POST', hint: '刷新页面后重试' }); return; }
    let body = {};
    try { body = JSON.parse(await readBody(req, 512 * 1024) || '{}'); } catch {
      json(res, 400, { ok: false, code: 'MEMORY_V2_BODY', error: '请求体不是合法 JSON', hint: '刷新页面后重试' });
      return;
    }
    try {
      const result = await memoryV2Service.action(id, body);
      json(res, result.ok === false ? 400 : 200, result);
    } catch (error) {
      json(res, 500, { ok: false, code: 'MEMORY_V2_FAILED', error: String(error?.message ?? error), hint: '刷新页面后重试' });
    }
  }

  /**
   * P58-R8：记忆页的三个数（占用 / 正文≈token / 进上下文≈token）。
   * GET /api/memory-v2/inject-view?id=<角色>&face=main|qq|bili[&mode=wide|narrow]
   */
  async function memoryInjectView(req, res, url) {
    if (req.method !== 'GET') { json(res, 405, { ok: false, code: 'MEMORY_VIEW_METHOD', error: '只支持 GET', hint: '刷新页面后重试' }); return; }
    const id = String(url.searchParams.get('id') ?? '').trim();
    try {
      const result = memoryV2Service.injectView(id, {
        face: url.searchParams.get('face') ?? 'main',
        mode: url.searchParams.get('mode') ?? '',
      });
      json(res, result.ok === false ? (result.code === 'MEMORY_INJECT_NO_CHARACTER' ? 404 : 400) : 200, result);
    } catch (error) {
      json(res, 500, { ok: false, code: 'MEMORY_VIEW_READ', error: String(error?.message ?? error), hint: '刷新页面后重试' });
    }
  }

  /**
   * P58-R8：索引体检。GET=只读体检；POST {action:'repair'}=先备份 index.json 再重建。
   */
  async function memoryIndexCheck(req, res, url) {
    const id = String(url.searchParams.get('id') ?? '').trim();
    if (req.method === 'GET') {
      try {
        const result = memoryV2Service.indexCheck(id, { action: url.searchParams.get('action') ?? '' });
        json(res, result.ok === false ? (result.code === 'MEMORY_INDEX_NO_CHARACTER' ? 404 : 400) : 200, result);
      } catch (error) {
        json(res, 500, { ok: false, code: 'MEMORY_INDEX_READ', error: String(error?.message ?? error), hint: '刷新页面后重试' });
      }
      return;
    }
    if (req.method !== 'POST') { json(res, 405, { ok: false, code: 'MEMORY_INDEX_METHOD', error: '只支持 GET/POST', hint: '刷新页面后重试' }); return; }
    let body = {};
    try { body = JSON.parse(await readBody(req, 64 * 1024) || '{}'); } catch {
      json(res, 400, { ok: false, code: 'MEMORY_INDEX_BODY', error: '请求体不是合法 JSON', hint: '刷新页面后重试' });
      return;
    }
    try {
      const result = memoryV2Service.indexCheck(id, {}, body);
      const status = result.ok === false ? (result.code === 'MEMORY_INDEX_NO_CHARACTER' ? 404 : 400) : 200;
      json(res, status, result);
    } catch (error) {
      json(res, 500, { ok: false, code: 'MEMORY_INDEX_REPAIR', error: String(error?.message ?? error), hint: '索引已备份，刷新页面后可重试或按备份手工恢复' });
    }
  }

  /**
   * P58-R8：数字生命卡搜索/详情。
   * GET /api/memory-v2/archive?id=<角色>&q=&layer=&limit=  /  &entry=<归档id> 取单条正文
   */
  async function memoryArchive(req, res, url) {
    if (req.method !== 'GET') { json(res, 405, { ok: false, code: 'MEMORY_ARCHIVE_METHOD', error: '只支持 GET', hint: '恢复用 /memory-v2/archive/restore' }); return; }
    const id = String(url.searchParams.get('id') ?? '').trim();
    try {
      const result = memoryV2Service.archiveSearch(id, {
        q: url.searchParams.get('q') ?? '',
        layer: url.searchParams.get('layer') ?? '',
        limit: url.searchParams.get('limit') ?? '',
        entry: url.searchParams.get('entry') ?? '',
        archiveId: url.searchParams.get('entry') ?? '',
      });
      json(res, result.ok === false ? (result.code === 'ARCHIVE_NOT_FOUND' ? 404 : 400) : 200, result);
    } catch (error) {
      json(res, 500, { ok: false, code: 'MEMORY_ARCHIVE_READ', error: String(error?.message ?? error), hint: '刷新页面后重试' });
    }
  }

  /** P58-R8：恢复归档回原层（先备份归档件；重放幂等）。 */
  async function memoryArchiveRestore(req, res, url) {
    if (req.method !== 'POST') { json(res, 405, { ok: false, code: 'MEMORY_ARCHIVE_METHOD', error: '只支持 POST', hint: '刷新页面后重试' }); return; }
    const id = String(url.searchParams.get('id') ?? '').trim();
    let body = {};
    try { body = JSON.parse(await readBody(req, 64 * 1024) || '{}'); } catch {
      json(res, 400, { ok: false, code: 'MEMORY_ARCHIVE_BODY', error: '请求体不是合法 JSON', hint: '刷新页面后重试' });
      return;
    }
    try {
      const result = memoryV2Service.archiveRestore(id, body);
      const status = result.ok === false
        ? result.code === 'ARCHIVE_NOT_FOUND' ? 404 : result.code === 'ARCHIVE_ID' ? 400 : 400
        : 200;
      json(res, status, result);
    } catch (error) {
      json(res, 500, { ok: false, code: 'MEMORY_ARCHIVE_RESTORE', error: String(error?.message ?? error), hint: '刷新页面后重试' });
    }
  }

  /** P58-R9：整理草稿（GET 列表+全文 / POST apply|reject）。 */
  async function memoryConsolidation(req, res, url) {
    const id = String(url.searchParams.get('id') ?? '').trim();
    if (req.method === 'GET') {
      try {
        const result = memoryV2Service.consolidation(id, {
          action: 'list',
          status: url.searchParams.get('status') ?? '',
          draft: url.searchParams.get('draft') ?? '',
        });
        json(res, result.ok === false ? 404 : 200, result);
      } catch (error) {
        json(res, 500, { ok: false, code: 'CONSOLIDATION_READ', error: String(error?.message ?? error), hint: '刷新页面后重试' });
      }
      return;
    }
    if (req.method !== 'POST') { json(res, 405, { ok: false, code: 'CONSOLIDATION_METHOD', error: '只支持 GET/POST', hint: '刷新页面后重试' }); return; }
    let body = {};
    try { body = JSON.parse(await readBody(req, 256 * 1024) || '{}'); } catch {
      json(res, 400, { ok: false, code: 'CONSOLIDATION_BODY', error: '请求体不是合法 JSON', hint: '刷新页面后重试' });
      return;
    }
    try {
      const result = memoryV2Service.consolidation(id, {}, body);
      const status = result.ok === false
        ? result.code === 'CONSOLIDATION_NOT_FOUND' ? 404 : result.code === 'CONSOLIDATION_STATUS' ? 409 : 400
        : 200;
      json(res, status, result);
    } catch (error) {
      json(res, 500, { ok: false, code: 'CONSOLIDATION_FAILED', error: String(error?.message ?? error), hint: '刷新页面后重试' });
    }
  }

  return {
    characterCard, innerState, skills, memoryV2,
    memoryInjectView, memoryIndexCheck, memoryArchive, memoryArchiveRestore, memoryConsolidation,
  };
}
