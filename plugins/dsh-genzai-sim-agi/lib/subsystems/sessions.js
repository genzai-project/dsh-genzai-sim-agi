/**
 * @file lib/subsystems/sessions.js
 * @role 宿主侧子系统会话管理：工作区、建/复用会话、投 prompt、取消/归档、权限
 * @exports createSubsystemSessionManager, bootstrapDecision, isSessionNotFoundError
 * @depends ../scheduler.js（applySessionPermission）, ../../../../src/subsystems/registry.js
 * @note P75-S4-R9（DSH 0.3.0-rc.4）：`sessionController.inspect` 已不存在；`session/create`
 *       的 `sessionId` 是「可复用的空白草稿，或不存在时的新 id」，命中已存在且已开过回合的
 *       旧会话时宿主会**另铸**一个 `session-<uuid>` 并在返回值 `sessionId` 里告知
 *       （types.ts：返回值“may differ from the requested sessionId”）。
 *       所以：① 旧宿主有 inspect 时沿用 inspect 重试；否则用 rc.4 的被动读 state 判存在；
 *       ② `inherited` 的旧会话只要存在或未知就**绝不 create**（交给后续 selectModel/prompt 自带的
 *       resume）；③ 必须 create 时读取返回值：新 id 采用实际返回 id，旧 id 返回不同 id 视为
 *       误铸壳→归档并明确失败；只有旧宿主/旧假控制器不返回 id 时才回退假定请求 id。
 *       created/revived 以 DSH 证据为准，不再拿 inherited 冒充 revived。
 * @ai 改这个文件前：① 不要把 cwd 和 workspaceId 同时传（互斥）；② 失败要返回 code/hint，
 *     ③ 不在这里写角色/记忆；④ 不把令牌写进日志。
 */
import { applySessionPermission } from '../scheduler.js';
import { subsystemWorkspacePath, formatSessionTitle } from '../../../../src/subsystems/registry.js';
import { ensureSubsystemWorkspace } from './workspace.js';

function service(ctx, name) {
  if (!ctx) return null;
  try {
    if (typeof ctx.get === 'function') {
      const got = ctx.get(name);
      if (got) return got;
    }
    return ctx[name] ?? null;
  } catch {
    return null;
  }
}

/**
 * P14：该给这个会话发“【第一次启动】”还是只补一条 resume？
 * P52-R2：区分 created（真新建）/ revived（inspect 抖动后 create 复活已有 id）/
 * inherited（本地记过这个 id）/ primed（这个 id 已发过首启）。
 * - fresh/工具代际/换角色 → bootstrap（优先于一切）；
 * - 继承 + 已引导 + 上下文没被证伪 → resume（复活也算继承）；
 * - 真新建 → bootstrap；其余按旧规则；
 * - 不再用 created 单独判新会话。
 */
export function bootstrapDecision({
  created = false, revived = false, inherited = false, primed = false,
  fresh = false, toolGenStale = false, characterChanged = false,
  sessionId = '', bootstrapped = '', contextSeen = null,
} = {}) {
  const id = String(sessionId ?? '').trim();
  if (!id) return 'resume';
  if (fresh === true || toolGenStale === true || characterChanged === true) return 'bootstrap';
  if (inherited === true && primed === true && contextSeen !== false) return 'resume';
  if (created === true && inherited !== true) return 'bootstrap';
  if (revived === true && contextSeen === false) return 'bootstrap';
  if (String(bootstrapped ?? '').trim() === id) return 'resume';
  return 'bootstrap';
}

/** 被动读/探测里“会话不存在”的判定（rc.4：session/not-found；兼容同义 code/消息）。 */
export function isSessionNotFoundError(error) {
  const code = String(error?.code ?? error?.data?.code ?? error?.cause?.code ?? '').trim().toLowerCase();
  if (['session/not-found', 'session_not_found', 'session_query_session_not_found', 'not-found', 'not_found'].includes(code)) return true;
  const message = String(error?.message ?? error ?? '');
  if (/session\/not-found/i.test(message)) return true;
  return /session\b[^\n]{0,160}\bnot found\b/i.test(message);
}

export function createSubsystemSessionManager({ ctx, dshHome, projectRoot = '', pluginLog = () => {} } = {}) {
  async function ensureWorkspace(workspacePath, title, sessionId = '') {
    const controller = service(ctx, 'workspaceController');
    if (!controller?.create || !workspacePath) return null;
    return ensureSubsystemWorkspace({
      controller, dshHome, workspacePath, title, sessionId, log: pluginLog,
    });
  }

  /** 旧宿主（带 inspect）重试间隔；rc.4 无 inspect 时不再走这条重试，避免每次白等 5×300ms。 */
  const INSPECT_ATTEMPTS = 5;
  const INSPECT_INTERVAL_MS = 300;
  /** rc.4 被动读 state 的存在性探测超时（超时=未知，不当作不存在）。 */
  const EXISTENCE_PROBE_TIMEOUT_MS = 1500;

  function freshSignal(ms = EXISTENCE_PROBE_TIMEOUT_MS) {
    try {
      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
    } catch {}
    return undefined;
  }

  /** 从 session/create 的返回值取实际会话 id（rc.4：{ sessionId, agentPreset? }）。空串=旧宿主/旧假控制器未返回。 */
  function createdSessionIdOf(value) {
    if (!value || typeof value !== 'object') return '';
    const raw = value.sessionId ?? value.id ?? value.session?.id ?? value.agent?.id ?? '';
    return String(raw ?? '').trim();
  }

  /**
   * 会话存在性探测（只读，不 resume）：
   * - 旧宿主有 `inspect`：保持旧行为（抖动重试 5×300ms）；成功=exists；仍失败=unknown。
   * - rc.4：`controller.state({ sessionId }, signal)` 被动读（state/controller.ts readState：
   *   冷读不恢复 Agent；不存在抛 session/not-found）→ 成功=exists；明确 not-found=absent；
   *   超时/其它异常=unknown。绝不把 unknown 当 absent。
   */
  async function probeExistence(controller, sessionId) {
    if (!controller || !sessionId) return { status: 'unknown', info: null };
    if (typeof controller.inspect === 'function') {
      for (let i = 0; i < INSPECT_ATTEMPTS; i += 1) {
        try {
          const info = await controller.inspect(sessionId);
          return { status: 'exists', info: info ?? {} };
        } catch {}
        if (i < INSPECT_ATTEMPTS - 1) await new Promise((resolve) => setTimeout(resolve, INSPECT_INTERVAL_MS));
      }
      return { status: 'unknown', info: null };
    }
    if (typeof controller.state === 'function') {
      try {
        const info = await controller.state({ sessionId }, freshSignal());
        return { status: 'exists', info: info ?? {} };
      } catch (error) {
        if (isSessionNotFoundError(error)) return { status: 'absent', info: null };
        return { status: 'unknown', info: null };
      }
    }
    return { status: 'unknown', info: null };
  }

  /** best-effort 归档本次误铸的壳（只归档、不删数据；绝不碰历史壳）。 */
  async function archiveStraySession(strayId) {
    if (!strayId) return false;
    try {
      const controller = service(ctx, 'workspaceController');
      if (typeof controller?.archiveSession === 'function') {
        await controller.archiveSession({ sessionId: strayId });
        return true;
      }
    } catch (error) {
      pluginLog(`[subsystems] 本次误铸会话归档失败 ${strayId}：${String(error?.message ?? error).slice(0, 120)}`);
    }
    return false;
  }

  /**
   * P52-R2：能否确认会话上下文还在。
   * inspect 的 events 是最硬的证据；meta/header.createdAt 次之；拿不到返回 null（按“未知”处理）。
   */
  function hasContext(info) {
    if (!info || typeof info !== 'object') return null;
    if (Array.isArray(info.events)) return info.events.length > 0;
    const meta = info.meta && typeof info.meta === 'object' ? info.meta
      : info.header && typeof info.header === 'object' ? info.header : null;
    if (meta) return Boolean(meta.createdAt || meta.turnCount || meta.messageCount);
    // rc.4 被动读 state：{ cursor, active, running, queue, pendingInput }；有事件游标即视为有上下文。
    if (typeof info.cursor === 'number' && Number.isFinite(info.cursor)) return info.cursor >= 0;
    return null;
  }

  async function ensureSession({ sessionId, workspacePath, title, sessionTitle = '', preset = '', permission = '', inherited = false } = {}) {
    if (!sessionId) return { ok: false, code: 'SESSION_ID', error: '缺少 sessionId' };
    const controller = service(ctx, 'sessionController');
    if (!controller?.create) return { ok: false, code: 'SESSION_SERVICE', error: 'DSH sessionController 不可用' };
    const requestedId = String(sessionId);
    const existed = await probeExistence(controller, requestedId);
    const workspaceTarget = () => workspacePath || subsystemWorkspacePath(projectRoot || dshHome, 'main');

    // ── 复用：存在；或 inherited 且存在性未知（按复用 best-effort，交给后续 prompt resume）──
    if (existed.status === 'exists' || (inherited === true && existed.status === 'unknown')) {
      if (existed.status === 'exists') {
        // 旧会话已存在时不再 create，但 best-effort 修一下工作区标题（DSH 会把 junction 真实路径当新工作区）。
        try { await ensureWorkspace(workspaceTarget(), title, requestedId); }
        catch (error) { pluginLog(`[subsystems] 工作区标题修复失败：${String(error?.message ?? error)}`); }
      }
      const confirmed = existed.status === 'exists';
      return {
        ok: true, sessionId: requestedId, created: false,
        // revived 只在 DSH 证据确认旧会话存在（旧宿主 inspect 成功 / rc.4 state 命中）时为 true；
        // 未知按复用，不冒充复活；contextSeen 未知保持 null（不能写 false，否则 bootstrapDecision 会误 bootstrap）。
        revived: inherited === true && confirmed,
        reused: true,
        inherited: inherited === true,
        existence: existed.status,
        contextSeen: confirmed ? hasContext(existed.info) : null,
      };
    }

    // ── 走到这里：不存在（inherited 旧 id → 用旧 id 重建；新 id → 新建），或 inherited=false 且未知 ──
    let workspaceId = null;
    try {
      workspaceId = await ensureWorkspace(workspaceTarget(), title, requestedId);
    } catch (error) {
      pluginLog(`[subsystems] 工作区创建失败：${String(error?.message ?? error)}`);
    }
    const params = workspaceId ? { workspaceId } : { cwd: workspacePath };
    if (preset) params.agentPreset = preset;
    let created;
    try {
      created = await controller.create({ sessionId: requestedId, ...params });
    } catch (error) {
      return {
        ok: false, code: 'SESSION_CREATE',
        error: `创建子系统会话失败：${String(error?.message ?? error)}`,
        hint: preset ? `检查 DSH 是否已安装 preset ${preset}（运行 setup-dsh 后重启 DSH）` : '检查 DSH 是否在线',
      };
    }
    const returnedId = createdSessionIdOf(created);
    // inherited 的旧会话只可能“不存在→用旧 id 重建”；若 DSH 反而另铸了别的 id，那是误铸壳：
    // 立即归档本次新建（只归档不删数据），绝不向它 rename/selectModel/prompt/记状态，并明确失败。
    if (inherited === true && returnedId && returnedId !== requestedId) {
      const archived = await archiveStraySession(returnedId);
      pluginLog(`[subsystems] DSH 未按旧 id 重建会话：请求 ${requestedId}，宿主另铸 ${returnedId}${archived ? '（已归档本次误铸壳）' : '（归档失败，请人工检查）'}`);
      return {
        ok: false, code: 'SESSION_CREATE_MISMATCH',
        error: `DSH 未复活旧会话 ${requestedId}，反而新建了 ${returnedId}${archived ? '（该误铸会话已归档）' : '（该误铸会话归档失败）'}`,
        sessionId: requestedId, orphanSessionId: returnedId, archived,
      };
    }
    // 新 id（或旧宿主/旧假控制器未返回 id）：采用 DSH 返回的实际 id（可能≠请求 id），后续全部以它为准。
    const actualId = returnedId || requestedId;
    const adopted = actualId !== requestedId;
    if (adopted) pluginLog(`[subsystems] 宿主另铸会话 ${actualId}（请求 ${requestedId}），后续以实际返回 id 为准`);
    if (sessionTitle && typeof controller.rename === 'function') {
      try { await controller.rename({ sessionId: actualId, title: sessionTitle }); } catch {}
    }
    if (permission) {
      try { applySessionPermission(ctx, actualId, permission, pluginLog); } catch {}
    }
    return {
      ok: true, sessionId: actualId,
      ...(adopted ? { requestedSessionId: requestedId } : {}),
      created: true,
      // inherited=true 且 was absent：按旧 id 重建 = 复活（上下文为空 → contextSeen:false 让调用方 bootstrap）。
      revived: inherited === true,
      reused: false,
      inherited: inherited === true,
      adopted,
      existence: existed.status,
      contextSeen: inherited === true ? false : null,
      workspaceId,
    };
  }

  /**
   * 只给了 effort、没带 provider/model 时取当前模型路由。
   * 旧宿主用 inspect；rc.4 没有 inspect，改用被动读 projections 的 modelSelection 投影
   * （dsh-agent/src/model-selection.ts：{ lastUsed, next }；projections 对不存在/迁移中返回 null/降级值）。
   * 注：主循环/画画/工作/交接都经 resolveSubsystemModel 带上 provider+model，正常不会走这里。
   */
  async function currentModelOf(controller, sessionId) {
    if (typeof controller.inspect === 'function') {
      try {
        const info = await controller.inspect(sessionId);
        const last = info?.modelSelection?.lastUsed || info?.projections?.values?.modelSelection?.lastUsed || null;
        if (last?.provider && last?.model) return { provider: last.provider, model: last.model };
      } catch {}
    }
    if (typeof controller.projections === 'function') {
      try {
        const value = await controller.projections({ sessionId }, freshSignal());
        const ms = value && typeof value === 'object' ? value.values?.modelSelection : null;
        const last = ms?.lastUsed || ms?.next || null;
        if (last?.provider && last?.model) return { provider: last.provider, model: last.model };
      } catch {}
    }
    return null;
  }

  async function selectModel({ sessionId, effort = '', provider = '', model = '' } = {}) {
    const controller = service(ctx, 'sessionController');
    if (!controller?.selectModel || !sessionId) return { ok: false, code: 'SESSION_MODEL', error: 'DSH 不支持会话级模型选择' };
    const wanted = ['low', 'high', 'max'].includes(String(effort)) ? String(effort) : '';
    let selected = { provider: String(provider ?? ''), model: String(model ?? '') };
    if (!wanted && !selected.provider && !selected.model) return { ok: true, skipped: true };
    if (!selected.provider || !selected.model) {
      const last = await currentModelOf(controller, sessionId);
      if (last) selected = { provider: last.provider || selected.provider, model: last.model || selected.model };
    }
    if (!selected.provider || !selected.model) return { ok: false, code: 'SESSION_MODEL_ROUTE', error: '拿不到当前会话模型，稍后重试' };
    try {
      const request = { sessionId, provider: selected.provider, model: selected.model };
      if (wanted) request.reasoningEffort = wanted;
      await controller.selectModel(request);
      return { ok: true, effort: wanted, provider: selected.provider, model: selected.model };
    } catch (error) {
      return { ok: false, code: 'SESSION_MODEL', error: String(error?.message ?? error) };
    }
  }

  /**
   * P56-R5：`content` 允许字符串（拼成一个 text 块，P46 行为不变）或 parts 数组
   * （`{type:'text'}` / `{type:'image', mimeType|mediaType, data}`；steer/queue 直接带图给她）。
   * DSH 0.3.0-rc.2 的 SessionPromptRequest 图片块字段是 `mediaType`（0.2.2-rc.5 同）；
   * 内部调用方仍可能写 `mimeType`，这里统一翻译成 DSH 的字段名（P71-S1 实测 schema 要求）。
   * 非法的块丢掉；一个都不剩时退化成空 text 块（不改变“必有一块”的请求形状）。
   */
  function promptBlocks(content) {
    if (!Array.isArray(content)) return [{ type: 'text', text: String(content ?? '') }];
    const blocks = [];
    for (const item of content) {
      const type = String(item?.type ?? '');
      if (type === 'text') {
        blocks.push({ type: 'text', text: String(item?.text ?? '') });
      } else if (type === 'image' && item?.data && (item?.mediaType || item?.mimeType)) {
        blocks.push({ type: 'image', mediaType: String(item.mediaType || item.mimeType), data: item.data });
      }
    }
    return blocks.length ? blocks : [{ type: 'text', text: '' }];
  }

  async function prompt(sessionId, content, { mode = 'queue' } = {}) {
    const controller = service(ctx, 'sessionController');
    if (!controller?.prompt) return { ok: false, code: 'SESSION_SERVICE', error: 'DSH sessionController.prompt 不可用' };
    const signal = new AbortController().signal;
    const wanted = mode === 'steer' ? 'steer' : 'queue';
    let lastError = null;
    // DSH 新建会话后 Agent 还在初始化时，prompt 会抛 session/agent-busy（message=prompt rejected）。
    // 这不是永久失败；短退避重试几次，避免刚点开关就报“投递失败”。
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        const result = await controller.prompt({
          // DSH SessionPromptRequest 要求客户端生成 requestId；缺了会在内部 bindPrompt
          // 抛错并被包装成 session/agent-busy → "prompt rejected"。
          requestId: `genzai-${sessionId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
          sessionId,
          mode: wanted,
          content: promptBlocks(content),
        }, signal);
        return { ok: true, result, mode: wanted };
      } catch (error) {
        lastError = error;
        const code = String(error?.code ?? '');
        const message = String(error?.message ?? error);
        const busy = code === 'session/agent-busy' || /agent-busy|prompt rejected/i.test(message);
        // P45：steer 只在运行中的回合可用；空闲/并发不可用时回退 queue 一次，消息不丢。
        const steerUnavailable = wanted === 'steer'
          && (code === 'session/steer-unavailable' || /steer-unavailable|no longer accepts steering/i.test(message));
        if (steerUnavailable) {
          return prompt(sessionId, content, { mode: 'queue' }).then((result) => ({ ...result, fallback: true }));
        }
        if (!busy || attempt >= 7) break;
        pluginLog(`[subsystems] 会话还在忙，稍后重试投递（${attempt + 1}/8）：${sessionId}`);
        await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
      }
    }
    const code = String(lastError?.code ?? 'SESSION_PROMPT');
    // steer 在 agent-busy 下不重试到死：退回 queue，保证消息不丢（R4 再优化顺序）。
    if (wanted === 'steer' && (code === 'session/agent-busy' || /agent-busy/i.test(String(lastError?.message ?? '')))) {
      return prompt(sessionId, content, { mode: 'queue' }).then((result) => ({ ...result, fallback: true }));
    }
    return {
      ok: false,
      code,
      error: `投递提示词失败：${String(lastError?.message ?? lastError)}${lastError?.reason ? `（${String(lastError.reason).slice(0, 200)}）` : ''}`,
    };
  }

  /**
   * P52-R15：取 controller 上的方法时也做防御——宿主对象可能是带 getter 的代理，
   * 读属性本身就可能抛错；拿不到方法就返回 null，由调用方转成 code/hint。
   */
  function methodOf(controller, name) {
    try {
      return controller && typeof controller[name] === 'function' ? controller[name] : null;
    } catch {
      return null;
    }
  }

  /**
   * P52-R15：DSH 的 state/updateQueue 带 AbortSignal 参数；不传时宿主内部
   * `signal.throwIfAborted()` 会抛 “Cannot read properties of undefined (reading 'throwIfAborted')”。
   * 统一传一个未中止的 signal（旧宿主忽略多余参数）。
   */
  function freshSignal() {
    return new AbortController().signal;
  }

  function inboxFailureCode(error) {
    const name = String(error?.name ?? '');
    const code = String(error?.code ?? '');
    const message = String(error?.message ?? error);
    // 真正的取消是 AbortError；而真机那条 “Cannot read properties of undefined
    // (reading 'throwIfAborted')” 是宿主内部 TypeError（没传 signal），仍按 STATE 记。
    if (name === 'AbortError' || code === 'ABORT_ERR' || /operation was aborted|this operation was aborted/i.test(message)) {
      return 'SESSION_INBOX_ABORTED';
    }
    return 'SESSION_INBOX_STATE';
  }

  /**
   * P52-R15：从 state 里取待处理队列，兼容已知的几种形状：
   *   {queue:[...]} / {inbox:[...]} / {items:[...]} / {state:{queue:[...]}} /
   *   {inbox:{'next-turn':[...]}}（DSH 0.2 的 inbox 投影形状）。
   * 返回 [{items, forceQueued}]；完全不认识时返回 null（调用方报 SESSION_INBOX_SHAPE，不抛）。
   */
  function inboxListsOf(state) {
    if (Array.isArray(state)) return [{ items: state, forceQueued: false }];
    if (!state || typeof state !== 'object') return null;
    const lists = [];
    const add = (value, forceQueued = false) => {
      if (Array.isArray(value)) lists.push({ items: value, forceQueued });
      else if (value && typeof value === 'object') {
        // DSH 0.2 投影：inbox = { 'next-turn': UserMessage[], 'next-step': UserMessage[] }
        add(value['next-turn'], true);
      }
    };
    add(state.queue);
    add(state.inbox);
    add(state.items);
    if (state.state && typeof state.state === 'object') {
      add(state.state.queue);
      add(state.state.inbox);
      add(state.state.items);
    }
    return lists.length ? lists : null;
  }

  function isQueuedItem(item, forceQueued = false) {
    if (!item || typeof item !== 'object') return false;
    if (forceQueued) return true;
    const placement = String(item.placement ?? item.boundary ?? '').trim().toLowerCase();
    if (placement) return placement === 'queued' || placement === 'next-turn';
    // 不知道 placement 的项不动：steering 已插到当前步，用 remove 误删会打断正在跑的回合。
    return false;
  }

  async function cancel(sessionId) {
    const controller = service(ctx, 'sessionController');
    const cancelFn = methodOf(controller, 'cancel');
    if (!cancelFn || !sessionId) return { ok: false, code: 'SESSION_SERVICE', error: 'DSH sessionController.cancel 不可用' };
    try {
      await cancelFn.call(controller, { sessionId }, freshSignal());
      return { ok: true };
    } catch (error) {
      return { ok: false, code: 'SESSION_CANCEL', error: String(error?.message ?? error) };
    }
  }

  /**
   * P45-R4：清一个会话的待处理 inbox（next-turn 队列）。
   * DSH 0.2.2 的 sessionController.cancel 语义是“取消当前回合、**保留** inbox”
   * （见 host 的 CancelOptions.keepInbox 默认 true），所以不能靠 cancel 清队列；
   * 官方入口是 state 读队列 + updateQueue({action:{kind:'remove'}})。
   * 只清 placement=queued（next-turn）；steering 已插到当前步，不动。
   *
   * P52-R15：这是启动路径，**任何失败都只返回 code，不抛**；startMain 记审计后继续 resume。
   * 真机 10:40:24 的 main-inbox-clear-failed 就是宿主 state/updateQueue 缺 signal 时
   * 内部 `throwIfAborted` 炸掉；同时兼容 API 形状变化（返回 undefined/新 inbox 投影）。
   */
  async function clearInbox(sessionId) {
    const controller = service(ctx, 'sessionController');
    if (!controller || !sessionId) return { ok: false, code: 'SESSION_SERVICE', error: 'DSH sessionController 不可用' };
    const stateFn = methodOf(controller, 'state');
    const updateFn = methodOf(controller, 'updateQueue');
    if (!stateFn || !updateFn) {
      return { ok: false, code: 'SESSION_INBOX_API', error: 'DSH sessionController.state/updateQueue 不可用或形状已变' };
    }
    const signal = freshSignal();
    let state;
    try {
      state = await stateFn.call(controller, { sessionId }, signal);
    } catch (error) {
      return {
        ok: false,
        code: inboxFailureCode(error),
        error: `读取会话队列失败：${String(error?.message ?? error)}`,
        cleared: 0,
        pending: 0,
      };
    }
    const lists = inboxListsOf(state);
    if (!lists) {
      return {
        ok: false,
        code: 'SESSION_INBOX_SHAPE',
        error: 'DSH 会话队列形状不认识（state 里没有 queue/inbox 数组）',
        cleared: 0,
        pending: 0,
      };
    }
    const itemIds = [];
    for (const { items, forceQueued } of lists) {
      for (const item of items) {
        if (!isQueuedItem(item, forceQueued)) continue;
        const itemId = String(item?.id ?? '').trim();
        if (itemId && !itemIds.includes(itemId)) itemIds.push(itemId);
      }
    }
    let cleared = 0;
    const failed = [];
    for (const itemId of itemIds) {
      try {
        const result = await updateFn.call(controller, { sessionId, itemId, action: { kind: 'remove' } }, signal);
        if (result?.accepted === false) failed.push({ itemId, error: 'not-accepted' });
        else cleared += 1;
      } catch (error) {
        failed.push({ itemId, error: String(error?.message ?? error).slice(0, 120) });
      }
    }
    return {
      ok: failed.length === 0,
      cleared,
      pending: itemIds.length,
      ...(failed.length ? { failed: failed.slice(0, 5) } : {}),
      ...(failed.length ? { code: 'SESSION_INBOX_PARTIAL', error: `还有 ${failed.length} 条未清` } : {}),
    };
  }

  async function archive(sessionId) {
    const controller = service(ctx, 'workspaceController');
    if (!controller?.archiveSession || !sessionId) return { ok: false, code: 'SESSION_SERVICE', error: 'DSH workspaceController 不可用' };
    try {
      await controller.archiveSession({ sessionId });
      return { ok: true };
    } catch (error) {
      return { ok: false, code: 'SESSION_ARCHIVE', error: String(error?.message ?? error) };
    }
  }

  return { ensureWorkspace, ensureSession, selectModel, prompt, cancel, clearInbox, archive };
}
