import { parseSessionKey, sessionKind } from '../../qq-key.js';
/**
 * @file src/bridge/routes/social-v2-admin.js
 * @role 二代仿真管理状态：手动唤醒 / 群分层 / 限制静音 / 补历史 / 会话初始提示词
 * @exports createSocialV2AdminRoutes
 * @note initialPrompts / initialPromptsWritable / groupPolicyCache 初始化晚于路由表构造，
 *       必须 getter/setter 注入；reset 与 wake-config 暂留 bridge。
 */
export function createSocialV2AdminRoutes(deps) {
  const {
    getCfg, getCurrentMode, getSocialV2, readBody, log,
    modeAllowed, getSocialV2State, saveSocialV2State, sendWakePromptV2,
    readGroupPolicy, ensureGroupMeta, groupProfile, normalizeGroupPolicy,
    atomicWriteJson, GROUP_POLICY_FILE, setGroupPolicyCache,
    readLimitMutes, LIMIT_MUTE_FILE, gateEvents,
    runHistoryCatchUp,
    getInitialPrompts, getInitialPromptMaxChars, getInitialPromptsWritable,
    canonicalV2Key, setInitialPrompt,
  } = deps;
  for (const [name, value] of Object.entries({
    getCfg, getCurrentMode, getSocialV2, readBody, modeAllowed, getSocialV2State,
    saveSocialV2State, sendWakePromptV2, readGroupPolicy, ensureGroupMeta, groupProfile,
    normalizeGroupPolicy, atomicWriteJson, readLimitMutes, gateEvents,
    runHistoryCatchUp, getInitialPrompts, getInitialPromptMaxChars,
    getInitialPromptsWritable, canonicalV2Key, setInitialPrompt,
  })) {
    if (!value) throw new Error(`createSocialV2AdminRoutes: 缺少依赖 ${name}`);
  }

  async function wake(req, res, url, sendJson) {
    const cfg = getCfg();
    const currentMode = getCurrentMode();
    const body = await readBody(req);
    const key = String(body.key ?? '').trim();
    const reason = String(body.reason ?? 'admin').trim() || 'admin';
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return; }
    const parsedKey = parseSessionKey(key);
    if (!parsedKey) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
    const kind = parsedKey.kind;
    const id = Number(parsedKey.id);
    if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
      sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
      return;
    }
    const st = getSocialV2State(key);
    if (st.pendingWakeTimer) {
      clearTimeout(st.pendingWakeTimer);
      st.pendingWakeTimer = null;
    }
    // 第一次唤醒必须走 bootstrap：那条 prompt 里带着「二代协议说明 + 操作者为这个会话
    // 预写的初始提示词（群环境/氛围）」。若用手动唤醒的 admin 文案顶掉它，这个会话就
    // 永远拿不到引导 —— 而 bootstrapSent 一旦置真，后续再也不会补发。
    const firstWake = !st.bootstrapSent;
    if (firstWake) st.bootstrapSent = true;
    const effectiveReason = firstWake ? 'bootstrap' : reason;
    saveSocialV2State();
    // 和其它唤醒入口保持一致：sendWakePromptV2 是异步的，这里不 await（不能让 HTTP 回复
    // 等一个可能卡几十秒的模型回合），但必须挂 catch。裸调用一旦 reject 就是
    // unhandledRejection：Node 会打警告甚至按配置退出进程，而 HTTP 那边已经回了 {ok:true}，
    // 表面上"唤醒成功"，实际上谁也不知道它失败了。
    void sendWakePromptV2(key, effectiveReason).catch((error) => log(`[reserved2] 手动唤醒异常 ${key}:`, error?.message ?? error));
    log(`控制台：手动唤醒 ${key}（${effectiveReason}${firstWake && reason !== effectiveReason ? `，首次唤醒，请求原因 ${reason} 已升级为 bootstrap` : ''}）`);
    sendJson({ ok: true, key, reason: effectiveReason, requestedReason: reason, firstWake });
  }

  async function groupPolicy(req, res, url, sendJson) {
    const socialV2 = getSocialV2();
    if (req.method === 'GET') {
      const policy = readGroupPolicy();
      const groups = [];
      for (const [key, st] of socialV2.conversations) {
        if (sessionKind(key) !== 'group') continue;
        const id = parseSessionKey(key).id;
        await ensureGroupMeta(id);
        const profile = groupProfile(key, st);
        groups.push({
          key,
          name: profile.name || '',
          memberCount: profile.memberCount || 0,
          activityCount: profile.activityCount || 0,
          tier: profile.tier,
          source: profile.source,
          override: policy.overrides[key] || 'auto',
        });
      }
      groups.sort((a, b) => (b.memberCount || 0) - (a.memberCount || 0));
      sendJson({ ok: true, policy, groups });
      return;
    }
    if (req.method === 'POST') {
      const rawBody = await readBody(req);
      const body = typeof rawBody === 'string' ? JSON.parse(rawBody || '{}') : (rawBody || {});
      const next = normalizeGroupPolicy({
        ...readGroupPolicy(),
        ...(body && typeof body === 'object' ? body : {}),
        overrides: body?.overrides && typeof body.overrides === 'object' ? body.overrides : readGroupPolicy().overrides,
      });
      atomicWriteJson(GROUP_POLICY_FILE, next);
      setGroupPolicyCache({ key: '', value: next });
      sendJson({ ok: true, policy: next });
      return;
    }
    sendJson({ ok: false, code: 'GROUP_POLICY_METHOD', error: '只支持 GET/POST', hint: '刷新设置页后重试' }, 405);
  }

  async function limitMute(req, res, url, sendJson) {
    const raw = await readBody(req);
    const body = typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw || {});
    const code = String(body.code || '').trim();
    if (!code) { sendJson({ ok: false, code: 'LIMIT_MUTE_CODE_REQUIRED', error: 'code 不能为空', hint: '刷新错误报告后再点永久不再显示' }, 400); return; }
    const mutes = readLimitMutes();
    mutes.muted = { ...(mutes.muted || {}), [code]: { at: Date.now(), setting: String(body.setting || '') } };
    atomicWriteJson(LIMIT_MUTE_FILE, mutes);
    try {
      const rows = gateEvents.list({ limit: 500, includeAcked: false }).events
        .filter((ev) => (ev.gate === 'limit' || ev.gate === 'timeout') && ev.reason?.code === code)
        .map((ev) => ev.id);
      if (rows.length) gateEvents.ack(rows);
    } catch {}
    sendJson({ ok: true, code, muted: true });
  }

  async function historyCatchup(req, res, url, sendJson) {
    const body = await readBody(req);
    try {
      const result = await runHistoryCatchUp('manual', { force: body.force === true });
      sendJson(result);
    } catch (error) {
      sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
    }
  }

  async function initialPrompt(req, res, url, sendJson) {
    const initialPrompts = getInitialPrompts();
    if (req.method === 'GET') {
      const key = String(url.searchParams.get('key') ?? '').trim();
      if (!key) {
        const entries = [...initialPrompts.entries()]
          .map(([entryKey, entry]) => ({
            key: entryKey,
            chars: entry.text.length,
            createdAt: entry.createdAt || 0,
            updatedAt: entry.updatedAt || 0,
            preview: entry.text.replace(/\s+/g, ' ').slice(0, 80)
          }))
          .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        sendJson({ ok: true, entries, maxChars: getInitialPromptMaxChars(), writable: getInitialPromptsWritable() });
        return;
      }
      const canonical = canonicalV2Key(key);
      if (!canonical) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
      const entry = initialPrompts.get(canonical) ?? null;
      sendJson({
        ok: true,
        key: canonical,
        exists: !!entry,
        text: entry?.text ?? '',
        createdAt: entry?.createdAt || 0,
        updatedAt: entry?.updatedAt || 0,
        maxChars: getInitialPromptMaxChars(),
        writable: getInitialPromptsWritable()
      });
      return;
    }
    const body = await readBody(req);
    const key = String(body.key ?? '').trim();
    const explicitDelete = body.delete === true;
    // 只接受 { key, text: string } 或 { key, delete: true }：
    // 缺 text 时不当作"清空"（否则一次漏字段的调用就把操作者写的内容删了）。
    if (!explicitDelete && typeof body.text !== 'string') {
      sendJson({ ok: false, error: 'text 必须是字符串（留空表示删除），或用 delete:true 显式删除' }, 400);
      return;
    }
    const result = setInitialPrompt(key, explicitDelete ? '' : body.text);
    if (!result.ok) { sendJson({ ok: false, error: result.error }, result.statusCode ?? 400); return; }
    log(`控制台：${result.deleted ? '已删除' : '已保存'}会话初始提示词 ${result.key}${result.deleted ? '' : `（${result.chars} 字符，仅首次唤醒注入）`}`);
    sendJson({
      ok: true,
      key: result.key,
      deleted: result.deleted,
      chars: result.chars,
      exists: !!result.entry,
      updatedAt: result.entry?.updatedAt || 0,
      maxChars: getInitialPromptMaxChars()
    });
  }

  return { wake, groupPolicy, limitMute, historyCatchup, initialPrompt };
}
