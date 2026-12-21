/**
 * @file src/bridge/routes/bili-authorize.js
 * @role P59-R13：`POST /api/socialV2/bili-authorize` —— B站 写命令的账号归属闸门
 * @exports createBiliAuthorizeRoutes
 * @depends ../../bili-account.js（归属解析/写判定；纯逻辑）
 * @note 只做「令牌 → 角色 → 账号主人」判定；通过后由 MCP 继续 spawn bili.mjs。
 *       不打印/不回传令牌；令牌无效与没带令牌是两件事（401 可区分）。
 * @ai 改这里前：① 判定必须走 `resolveBiliAccountOwner` + `biliOwnerWriteDecision`，别在路由里重写；
 *     ② 主人未启用/不存在要明确拒绝（不静默回退），没人勾才回退当前角色；
 *     ③ 失败一律 `{ok:false, code, error, hint}`。
 */
import {
  BILI_ACCOUNT_ERRORS,
  biliOwnerDecision,
  biliOwnerWriteDecision,
  resolveBiliAccountOwner,
} from '../../bili-account.js';

function text(value, max = 200) {
  return String(value ?? '').trim().slice(0, max);
}

/**
 * @param {{readBody:Function, listCharacters:Function,
 *          resolveCharacterByToken:(token:string)=>object|null,
 *          readProfile:(character:object)=>object|null,
 *          readCurrentCharacter:Function,
 *          isCharacterEnabled?:(id:string)=>boolean, log?:Function}} deps
 */
export function createBiliAuthorizeRoutes(deps = {}) {
  const {
    readBody,
    listCharacters,
    resolveCharacterByToken,
    readProfile,
    readCurrentCharacter,
    isCharacterEnabled = () => true,
    log = () => {},
  } = deps;
  for (const [name, value] of Object.entries({ readBody, listCharacters, resolveCharacterByToken, readProfile, readCurrentCharacter })) {
    if (typeof value !== 'function') throw new Error(`createBiliAuthorizeRoutes: 缺少依赖 ${name}`);
  }

  /** 当前归属 + 回退角色（只读；页面/GET 摘要与 POST 共用）。 */
  function ownerInfoNow() {
    let characters = [];
    try { characters = listCharacters() || []; } catch { characters = []; }
    const ownerInfo = resolveBiliAccountOwner({
      characters,
      readProfile: (character) => {
        try { return readProfile(character); } catch { return null; }
      },
    });
    let current = null;
    try { current = readCurrentCharacter() || null; } catch { current = null; }
    return { ownerInfo, current };
  }

  function enabledFor(id) {
    try { return isCharacterEnabled(id) === true; } catch { return false; }
  }

  /** POST /api/socialV2/bili-authorize */
  async function authorize(req, res, url, sendJson) {
    if (typeof sendJson !== 'function') throw new Error('bili-authorize: 缺少 sendJson');
    // P59-R13-fix2：只读主人摘要，给 MCP 的 bili_cli 注入状态目录用；不回 token、不写盘。
    if (req.method === 'GET') {
      if (String(url?.searchParams?.get('ownerOnly') ?? '') !== '1') {
        sendJson({
          ok: false, code: 'BILI_OWNER_QUERY',
          error: 'GET 只支持 ?ownerOnly=1（主人摘要）',
          hint: '写授权仍然用 POST；GET 不返回令牌/QQ',
        }, 400);
        return;
      }
      const { ownerInfo, current } = ownerInfoNow();
      const run = biliOwnerDecision({ ownerInfo, current, isEnabled: enabledFor });
      const body = {
        ok: true,
        owner: run.ok === true && run.source === 'owner'
          ? { id: run.owner.id, name: run.owner.name }
          : null,
        fallback: run.ok === true && run.source === 'fallback',
        character: run.character ? { id: run.character.id, name: run.character.name } : null,
        ...(run.ok === true ? {} : { code: run.code, error: run.error, hint: run.hint }),
      };
      sendJson(body, 200);
      return;
    }
    if (req.method !== 'POST') {
      sendJson({ ok: false, code: 'BILI_METHOD', error: '只支持 GET ?ownerOnly=1 / POST', hint: '写授权由 bili_cli 自动调用' }, 405);
      return;
    }
    const token = text(req.headers?.['x-agent-token'], 512);
    if (!token) {
      sendJson({
        ok: false,
        code: BILI_ACCOUNT_ERRORS.TOKEN_REQUIRED,
        error: '写操作要带唤醒提示里的【会话令牌】',
        hint: '从唤醒提示的【会话令牌】原样取值放在 x-agent-token；读操作不需要',
      }, 401);
      return;
    }
    let resolved = null;
    try { resolved = resolveCharacterByToken(token); } catch { resolved = null; }
    if (!resolved?.id) {
      sendJson({
        ok: false,
        code: BILI_ACCOUNT_ERRORS.TOKEN_INVALID,
        error: '会话令牌无效或不属于任何角色',
        hint: '从唤醒提示的【会话令牌】原样取；令牌会随角色切换失效',
      }, 401);
      return;
    }
    let body = {};
    try {
      const raw = await readBody(req);
      body = typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw && typeof raw === 'object' ? raw : {});
    } catch {
      sendJson({ ok: false, code: 'BILI_BODY', error: '请求体不是合法 JSON', hint: '刷新后重试' }, 400);
      return;
    }
    const command = text(body?.command, 80);
    if (!command) {
      sendJson({ ok: false, code: 'BILI_COMMAND', error: '缺少 command', hint: '命令名与 bili_cli 的 command 相同' }, 400);
      return;
    }
    const { ownerInfo, current } = ownerInfoNow();
    const decision = biliOwnerWriteDecision({
      ownerInfo,
      callerId: resolved.id,
      current,
      isEnabled: enabledFor,
    });
    const payload = { ...decision.body, command };
    if (decision.ok === true && decision.body?.owner === true) {
      // 回执只带角色 id/名字，不带令牌；MCP 用它给模型一句可读回执。
      payload.character = decision.body.character;
    }
    if (decision.ok !== true) {
      log(`[bili-authorize] 拒绝 ${resolved.id} 的写命令 ${command}：${payload.code}`);
    }
    sendJson(payload, decision.status || 200);
  }

  return { authorize };
}
