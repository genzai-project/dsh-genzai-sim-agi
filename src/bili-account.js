/**
 * @file src/bili-account.js
 * @role P59-R13：B站 账号唯一操控权的纯逻辑（归属解析 / 运行判定 / 写授权 / 令牌回执）。
 * @exports BILI_ACCOUNT_ERRORS, resolveBiliAccountOwner,
 *          biliOwnerDecision, biliOwnerWriteDecision, authorizeBiliWrite
 * @depends 无（纯 JS；store/路由/测试共用同一份判定，别在别处再写一份）
 * @note 归属只认角色 `profile.json` 的 `bili.accountControl===true`，**不猜**：
 *       多个角色同时勾（手工改坏/旧数据）→ 冲突，不启动、不放行；没人勾 → 回退当前角色（P58 行为）。
 *       主人未启用/不存在 → 停 + 可读原因，不静默换人。
 *       本文件不读盘、不联网、不打印令牌。
 * @ai 改这里前：① `biliOwnerDecision` 是宿主启动/页面状态的唯一口径；
 *     ② `biliOwnerWriteDecision` 是桥接写授权的唯一口径；③ 错误一律 `{ok:false, code, error, hint}`；
 *     ④ 任何分支都不许把 token 放进返回值。
 */

/** 错误码（与计划 §5.5 对齐；新增的归属类错误只用于本功能）。 */
export const BILI_ACCOUNT_ERRORS = Object.freeze({
  TOKEN_REQUIRED: 'BILI_TOKEN_REQUIRED',
  TOKEN_INVALID: 'BILI_TOKEN_INVALID',
  READONLY: 'BILI_ACCOUNT_READONLY',
  OWNER_CONFLICT: 'BILI_OWNER_CONFLICT',
  OWNER_DISABLED: 'BILI_OWNER_DISABLED',
  OWNER_MISSING: 'BILI_OWNER_MISSING',
  OWNER_UNSET: 'BILI_OWNER_UNSET',
});

function text(value, max = 120) {
  return String(value ?? '').trim().slice(0, max);
}

function plainCharacter(value) {
  if (!value || typeof value !== 'object') return null;
  const id = text(value.id, 80);
  if (!id) return null;
  return {
    id,
    name: text(value.name || id, 80),
    dir: text(value.dir, 260),
    ...(value.ghost === true ? { ghost: true } : {}),
  };
}

function ownerListText(owners = []) {
  return owners.map((item) => item.name || item.id).filter(Boolean).join('、');
}

/**
 * 扫描角色清单，找出勾了「B站 账号归它管」的角色。
 *
 * @param {{characters?:object[], readProfile?:(character:object)=>object|null}} input
 *   `readProfile(character)` 返回该角色 `profile.json` 的原始对象（缺/坏返回 null）。
 * @returns {{ok:true, owner:object|null, owners:object[], conflict:boolean}}
 */
export function resolveBiliAccountOwner({ characters = [], readProfile = null } = {}) {
  const owners = [];
  for (const raw of Array.isArray(characters) ? characters : []) {
    const character = plainCharacter(raw);
    if (!character || !character.dir) continue;
    let profile = null;
    try { profile = typeof readProfile === 'function' ? readProfile(character) : null; } catch { profile = null; }
    if (profile?.bili?.accountControl === true) owners.push(character);
  }
  if (owners.length === 1) return { ok: true, owner: owners[0], owners, conflict: false };
  if (owners.length > 1) return { ok: true, owner: null, owners, conflict: true };
  return { ok: true, owner: null, owners: [], conflict: false };
}

/**
 * B站 面该不该跑 / 按谁跑：宿主启动调度器与页面状态共用。
 *
 * @param {object} input
 * @param {{owner:object|null, owners:object[], conflict:boolean}} input.ownerInfo
 * @param {object|null} input.current 回退角色（通常是前台角色；P58 行为）
 * @param {(id:string)=>boolean} [input.isEnabled] 角色是否启用；不给 = 都算启用
 * @returns {{ok:true, owner:object|null, character:object, source:'owner'|'fallback', hint?:string}
 *          |{ok:false, code:string, status:number, error:string, hint:string,
 *            owner?:object|null, owners?:object[]}}
 */
export function biliOwnerDecision({ ownerInfo = null, current = null, isEnabled = () => true } = {}) {
  const owners = Array.isArray(ownerInfo?.owners) ? ownerInfo.owners : [];
  if (ownerInfo?.conflict === true || owners.length > 1) {
    return {
      ok: false,
      code: BILI_ACCOUNT_ERRORS.OWNER_CONFLICT,
      status: 409,
      error: `B站 账号归属冲突：${ownerListText(owners)} 都勾了「B站 账号归它管」`,
      hint: '去角色卡只留一个勾选；B站 现在不启动，也不会随便挑一个',
      owners,
    };
  }
  const owner = plainCharacter(ownerInfo?.owner);
  const fallback = plainCharacter(current);
  if (owner) {
    if (owner.ghost) {
      return {
        ok: false,
        code: BILI_ACCOUNT_ERRORS.OWNER_MISSING,
        status: 404,
        error: `B站 账号归「${owner.name}」管，但这个角色已经不在了`,
        hint: '去角色卡把归属改给还在的角色；不会自动换人',
        owner,
        owners,
      };
    }
    let enabled = true;
    try { enabled = typeof isEnabled === 'function' ? isEnabled(owner.id) === true : true; } catch { enabled = false; }
    if (!enabled) {
      return {
        ok: false,
        code: BILI_ACCOUNT_ERRORS.OWNER_DISABLED,
        status: 403,
        error: `B站 账号归「${owner.name}」管，但这个角色没启用`,
        hint: '先去角色卡/名册启用它，或把归属改给别的角色；不会自动换人',
        owner,
        owners,
      };
    }
    return { ok: true, owner, character: owner, source: 'owner' };
  }
  if (!fallback) {
    return {
      ok: false,
      code: BILI_ACCOUNT_ERRORS.OWNER_UNSET,
      status: 409,
      error: '还没有当前角色，B站 不能启动',
      hint: '先建一个角色并设为当前角色，再到角色卡勾「B站 账号归它管」',
      owner: null,
      owners: [],
    };
  }
  return {
    ok: true,
    owner: null,
    character: fallback,
    source: 'fallback',
    hint: `还没有角色设「B站 账号归它管」，暂由当前角色「${fallback.name}」管；去角色卡设置归属`,
  };
}

/**
 * 写授权（桥接 `/api/socialV2/bili-authorize` 的唯一判定）。
 *
 * @param {object} input
 * @param {object} input.ownerInfo
 * @param {string} input.callerId 令牌反解出的角色 id（无效令牌在更外层拒绝）
 * @param {object|null} input.current 回退角色
 * @param {(id:string)=>boolean} [input.isEnabled]
 * @returns {{ok:boolean, status:number, body:object}}
 */
export function biliOwnerWriteDecision({ ownerInfo = null, callerId = '', current = null, isEnabled = () => true } = {}) {
  const run = biliOwnerDecision({ ownerInfo, current, isEnabled });
  if (run.ok !== true) {
    return {
      ok: false,
      status: run.status || 409,
      body: {
        ok: false,
        code: run.code,
        error: run.error,
        hint: run.hint,
        ...(run.owner ? { owner: { id: run.owner.id, name: run.owner.name } } : {}),
        ...(run.owners ? { owners: run.owners.map((item) => ({ id: item.id, name: item.name })) } : {}),
      },
    };
  }
  const caller = text(callerId, 80);
  if (run.source === 'fallback') {
    const currentId = text(run.character?.id, 80);
    if (caller && currentId && caller !== currentId) {
      return {
        ok: false,
        status: 403,
        body: {
          ok: false,
          code: BILI_ACCOUNT_ERRORS.READONLY,
          error: `还没有角色设「B站 账号归它管」，B站 暂由当前角色「${run.character.name}」管`,
          hint: '让当前角色自己发，或让主人到角色卡设置归属；B站 账号只归一个角色管',
          character: { id: run.character.id, name: run.character.name },
        },
      };
    }
    return {
      ok: true,
      status: 200,
      body: {
        ok: true,
        owner: false,
        fallback: true,
        character: { id: run.character.id, name: run.character.name },
        hint: run.hint,
      },
    };
  }
  const owner = run.owner;
  if (caller && caller === owner.id) {
    return {
      ok: true,
      status: 200,
      body: {
        ok: true,
        owner: true,
        character: { id: owner.id, name: owner.name },
        hint: '',
      },
    };
  }
  return {
    ok: false,
    status: 403,
    body: {
      ok: false,
      code: BILI_ACCOUNT_ERRORS.READONLY,
      error: `B站 账号归「${owner.name}」管，不是你这个角色`,
      hint: `B站 账号只归一个角色管；让「${owner.name}」自己发，或让主人到角色卡把归属改给你。你仍可以用 bili_cli 的读命令看视频`,
      owner: { id: owner.id, name: owner.name },
    },
  };
}

/**
 * MCP `bili_cli` 的写命令前置：没令牌直接回可读错误；有令牌交给桥接判定。
 * `request` 由调用方注入（生产是 mcp-snowluma-safe 的 agentApi；测试传假函数），
 * 本函数不读环境、不发请求、不打印令牌。
 *
 * @param {{token?:string, command?:string, args?:string[],
 *          request?:(path:string, init:object)=>Promise<object>}} input
 * @returns {Promise<{ok:boolean, body:object}>}
 */
export async function authorizeBiliWrite({ token = '', command = '', args = [], request = null } = {}) {
  const bearer = text(token, 512);
  if (!bearer) {
    return {
      ok: false,
      body: {
        ok: false,
        code: BILI_ACCOUNT_ERRORS.TOKEN_REQUIRED,
        error: '写操作要带唤醒提示里的【会话令牌】',
        hint: '从唤醒提示的【会话令牌】原样取；读操作（看视频/搜索/历史）不用带。B站 账号只归一个角色管，不是它会被拒',
      },
    };
  }
  if (typeof request !== 'function') {
    return {
      ok: false,
      body: {
        ok: false,
        code: BILI_ACCOUNT_ERRORS.TOKEN_INVALID,
        error: 'B站 写授权通道不可用（桥接请求函数缺失）',
        hint: '重启 DSH/桥接后重试',
      },
    };
  }
  try {
    const body = await request('/api/socialV2/bili-authorize', {
      method: 'POST',
      headers: { 'x-agent-token': bearer },
      body: JSON.stringify({ command: text(command, 80), args: Array.isArray(args) ? args : [] }),
    });
    if (body && typeof body === 'object' && body.ok === true) return { ok: true, body };
    return {
      ok: false,
      body: {
        ok: false,
        code: text(body?.code, 80) || 'BILI_AUTHORIZE',
        error: text(body?.error, 600) || 'B站 写授权没有通过',
        hint: text(body?.hint, 600) || '',
        ...(body?.owner ? { owner: body.owner } : {}),
      },
    };
  } catch (error) {
    const code = text(error?.code, 80) || 'BILI_AUTHORIZE_UNAVAILABLE';
    return {
      ok: false,
      body: {
        ok: false,
        code,
        error: text(error?.message, 600) || 'B站 写授权请求失败',
        hint: text(error?.hint, 600) || '先确认桥接在跑（3100），或重启桥接后再试',
      },
    };
  }
}
