/**
 * @file lib/routes/mobile-works.js
 * @role P65-R12 桌面端作品库最小接口：GET 分组/回收站计数与最近 5 条标题；POST 还原/全部还原/清空。
 * @exports createMobileWorksHandlers
 * @depends ../plugin-utils.js（readJsonObject）
 * @note 鉴权与控制台 API 一致（register.js 已做回环 + 同源 + JSON）；本文件只做动作分发。
 *       响应只有分组/计数/标题/时间，**不回路径**；清空必须 confirm:true。
 * @ai 改这里前：① 错误一律 {ok:false, code, error, hint}；② 不认识的动作回 WORKS_ACTION；
 *     ③ 不新增文件操作（只改 data/mobile/works.json）。
 */
import { readJsonObject } from '../plugin-utils.js';

const ACTIONS = Object.freeze(['restore', 'restore-all', 'clear']);

function failBody(result) {
  return {
    ok: false,
    code: String(result?.code ?? 'WORKS_ACTION'),
    error: String(result?.error ?? '作品操作失败'),
    hint: String(result?.hint ?? ''),
  };
}

function statusOf(result) {
  return Number(result?.status) || 400;
}

export function createMobileWorksHandlers({ json, readBody, works }) {
  if (typeof json !== 'function' || typeof readBody !== 'function') {
    throw new Error('createMobileWorksHandlers: 缺少 json/readBody');
  }
  if (!works || typeof works.status !== 'function' || typeof works.trash !== 'function') {
    throw new Error('createMobileWorksHandlers: 缺少 works 服务');
  }

  async function handleGet(req, res) {
    const listed = works.listGroups();
    const status = works.status();
    const trashed = works.trash();
    json(res, 200, {
      ok: status.ok === true && listed.ok === true && trashed.ok === true,
      version: 1,
      groups: listed.ok ? listed.groups : [],
      groupCount: listed.ok ? listed.count : 0,
      hiddenCount: trashed.ok ? trashed.count : 0,
      recent: trashed.ok ? trashed.items.slice(0, 5).map(({ id, title, type, at }) => ({ id, title, type, at })) : [],
      ...(status.ok === true ? {} : { code: status.code, error: status.error, hint: status.hint }),
    });
  }

  async function handlePost(req, res) {
    let body;
    try {
      body = await readJsonObject(readBody, req);
    } catch {
      json(res, 400, { ok: false, code: 'WORKS_JSON', error: '请求体不是合法 JSON', hint: '刷新页面后再试' });
      return;
    }
    const action = String(body?.action ?? '').trim();
    if (!ACTIONS.includes(action)) {
      json(res, 400, { ok: false, code: 'WORKS_ACTION', error: `未知动作：${action || '（空）'}`, hint: `只支持 ${ACTIONS.join(' / ')}` });
      return;
    }
    let result;
    if (action === 'restore') result = works.restore({ workId: body?.workId });
    else if (action === 'restore-all') result = works.restoreAll();
    else result = works.clearTrash({ confirm: body?.confirm === true });
    if (!result || result.ok !== true) {
      json(res, statusOf(result), failBody(result));
      return;
    }
    if (action === 'restore') { json(res, 200, { ok: true, workId: result.workId }); return; }
    if (action === 'restore-all') { json(res, 200, { ok: true, restored: result.restored }); return; }
    json(res, 200, { ok: true, removed: result.removed });
  }

  async function mobileWorks(req, res) {
    if (req.method === 'GET') return handleGet(req, res);
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'WORKS_METHOD', error: `不支持 ${req.method}`, hint: 'GET 读计数/最近；POST 还原或清空' });
      return;
    }
    return handlePost(req, res);
  }

  return { mobileWorks };
}
