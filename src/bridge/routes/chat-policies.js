/**
 * @file src/bridge/routes/chat-policies.js
 * @role P74-S6 R17 群聊策略主人控制面 HTTP（仅 x-console-token；带 x-agent-token 的智能体/角色调用在 handler 内 403 CONSOLE_ONLY）：
 *       GET /api/chat-policies（list/get，只读）；POST /api/chat-policies
 *       action: list | get | create | set | update | delete。
 * @exports createChatPolicyRoutes, CHAT_POLICY_OWNER_ACTIONS, CHAT_POLICY_RESPONSE_CONTRACT
 * @depends node 标准库、src/conversation/chat-policy-runtime.js（读写 <角色>/subsystems/chat-policies.json）
 * @note 给 S8 页面用的稳定 JSON：列表项 = {key, platform, mode, aliases, codewords, online:{windowMs,afterMessages,cooldownMs,dailyMax},
 *       proactive:{enabled,windows,dailyMax,cooldownMs}, enabled, updatedAt, updatedBy}；写失败带 code/error/errors[]。
 *       角色 token/普通会话不可写：本路由任何请求带 x-agent-token 都拒绝；角色如需提示只走服务端只读接口，不裸露本 API。
 */
import { createChatPolicyRuntime } from '../../conversation/chat-policy-runtime.js';
import { parsePolicyKey } from '../../role-runtime/chat-policy.js';

export const CHAT_POLICY_OWNER_ACTIONS = Object.freeze(['list', 'get', 'create', 'set', 'update', 'delete']);
export const CHAT_POLICY_RESPONSE_CONTRACT = Object.freeze({
  list: 'GET /api/chat-policies?characterId= → {ok, characterId, policies:[policyItem], count, exists, corrupt}',
  get: 'GET /api/chat-policies?characterId=&key= → {ok, characterId, key, platform, configured, policy}',
  write: 'POST /api/chat-policies {action, characterId, key, policy|patch} → {ok, characterId, key, platform, policy, backup?}',
});

export function createChatPolicyRoutes({
  readBody = async (req) => req.body ?? {},
  readCurrentCharacter = () => null,
  currentCharacterDir = () => '',
  characterDirById = null,
  runtime = null,
  now = () => Date.now(),
  log = () => {},
} = {}) {
  const rt = runtime || createChatPolicyRuntime({ now, log });

  function charOf(characterId = '') {
    let cur = null;
    try { cur = readCurrentCharacter() || null; } catch {}
    const id = String(characterId || cur?.id || '').trim();
    let dir = '';
    if (id && typeof characterDirById === 'function') {
      try { dir = String(characterDirById(id) || ''); } catch { dir = ''; }
    }
    if (!dir) { try { dir = String(currentCharacterDir(id || undefined) || ''); } catch { dir = ''; } }
    if (!dir) { try { dir = String(currentCharacterDir() || ''); } catch { dir = ''; } }
    if (!dir && cur?.id && (!id || cur.id === id)) dir = String(cur.dir || '');
    return { id, dir };
  }

  function isAgentCall(req) { return Boolean(req?.headers?.['x-agent-token']); }
  function denyAgent(res, sendJson) {
    sendJson({ ok: false, code: 'CONSOLE_ONLY', error: '群聊策略只允许主人控制面修改（x-console-token）；智能体/角色调用被拒绝', hint: '角色只读：策略由服务端注入提示词；修改请主人在控制台/手机群设置操作' }, 403);
  }

  function listBody(id, dir) {
    const res = rt.listPolicies(dir);
    return {
      ok: true, characterId: id, exists: res.exists, corrupt: res.corrupt === true, count: res.policies.length,
      policies: res.policies.map((p) => ({ ...p, characterId: id })),
    };
  }

  async function status(req, res, url, sendJson) {
    if (isAgentCall(req)) { denyAgent(res, sendJson); return; }
    const params = url?.searchParams ?? new URLSearchParams();
    const { id, dir } = charOf(params.get('characterId') || '');
    if (!dir) { sendJson({ ok: false, code: 'POLICY_NO_CHARACTER', error: '没有当前角色' }, 404); return; }
    const key = String(params.get('key') || '').trim();
    if (!key) { sendJson(listBody(id, dir)); return; }
    const parsed = parsePolicyKey(key);
    if (!parsed) { sendJson({ ok: false, code: 'POLICY_KEY_INVALID', error: '只支持群策略 key（group:<群号> / wechat:<账号>:group:<群> / mobile:group:<房间>）' }, 400); return; }
    const got = rt.getPolicy(dir, key);
    sendJson({
      ok: true, characterId: id, key: parsed.key, platform: parsed.platform,
      configured: got.configured === true, policy: got.configured ? got.policy : null,
    });
  }

  async function action(req, res, url, sendJson) {
    if (isAgentCall(req)) { denyAgent(res, sendJson); return; }
    let body = {};
    try { const raw = await readBody(req); body = raw && typeof raw === 'object' ? raw : JSON.parse(String(raw || '{}')); } catch { body = {}; }
    const name = String(body.action || 'list').trim();
    if (!CHAT_POLICY_OWNER_ACTIONS.includes(name)) {
      sendJson({ ok: false, code: 'POLICY_ACTION_INVALID', error: `未知群聊策略动作：${name}`, hint: `支持 ${CHAT_POLICY_OWNER_ACTIONS.join(' / ')}` }, 400);
      return;
    }
    const { id, dir } = charOf(body.characterId || body.character || '');
    if (!dir) { sendJson({ ok: false, code: 'POLICY_NO_CHARACTER', error: '没有当前角色' }, 404); return; }
    if (name === 'list') { sendJson(listBody(id, dir)); return; }
    const key = String(body.key ?? '').trim();
    const parsed = parsePolicyKey(key);
    if (!parsed) { sendJson({ ok: false, code: 'POLICY_KEY_INVALID', error: '只支持群策略 key（group:<群号> / wechat:<账号>:group:<群> / mobile:group:<房间>）', errors: [] }, 400); return; }
    if (name === 'get') {
      const got = rt.getPolicy(dir, parsed.key);
      sendJson({ ok: true, characterId: id, key: parsed.key, platform: parsed.platform, configured: got.configured === true, policy: got.configured ? got.policy : null });
      return;
    }
    if (name === 'delete') {
      const r = rt.deletePolicy(dir, parsed.key, { at: now() });
      sendJson(r.ok ? { ok: true, characterId: id, key: parsed.key, removed: r.removed === true, backup: r.backup || '' } : { ok: false, code: r.code, error: r.error }, r.ok ? 200 : 400);
      return;
    }
    const patch = body.policy && typeof body.policy === 'object' && !Array.isArray(body.policy) ? body.policy : (body.patch && typeof body.patch === 'object' && !Array.isArray(body.patch) ? body.patch : null);
    if (!patch) { sendJson({ ok: false, code: 'POLICY_PATCH_INVALID', error: '缺少要写入的 policy/patch 对象', errors: [] }, 400); return; }
    const r = rt.setPolicy(dir, parsed.key, patch, { updatedBy: 'owner', at: now() });
    if (!r.ok) { sendJson({ ok: false, code: r.code, error: r.error, errors: r.errors || [] }, 400); return; }
    sendJson({ ok: true, characterId: id, key: r.key, platform: r.platform, policy: r.policy, backup: r.backup || '', existed: r.existed === true });
  }

  return { status, action, runtime: rt };
}
