/**
 * @file lib/routes/dsh.js
 * @role DSH 模型/思考强度/跟随默认代理 + DSH 注册修复
 * @exports createDshHandlers
 * @note 修复脚本路径以 QQBOT_ROOT 为仓库根（原先引用未定义的 rootPkg，会导致
 *       /api/dsh/repair 直接 ReferenceError；这里一并修正为真实仓库根）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

export function createDshHandlers(deps) {
  const {
    json, readBody, callBridge, QQBOT_ROOT, STATE_DIR,
  } = deps;
  for (const [name, value] of Object.entries({ json, readBody, callBridge, QQBOT_ROOT })) {
    if (!value) throw new Error(`createDshHandlers: 缺少依赖 ${name}`);
  }

  // R34：桥接没启动时也要能选模型。每次成功读到 DSH 目录就落一份缓存，
  // 桥接不可用时用缓存降级（offline:true），不假装是实时目录。
  const CATALOG_CACHE = STATE_DIR ? path.join(STATE_DIR, 'model-catalog-cache.json') : '';

  function readCatalogCache() {
    if (!CATALOG_CACHE) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(CATALOG_CACHE, 'utf8'));
      if (!raw || !Array.isArray(raw.models) || !raw.models.length) return null;
      return raw;
    } catch {
      return null;
    }
  }

  function writeCatalogCache(data) {
    if (!CATALOG_CACHE || !Array.isArray(data?.models) || !data.models.length) return;
    try {
      fs.mkdirSync(path.dirname(CATALOG_CACHE), { recursive: true });
      fs.writeFileSync(CATALOG_CACHE, JSON.stringify({
        at: new Date().toISOString(),
        models: data.models,
        providers: Array.isArray(data.providers) ? data.providers : [],
        options: Array.isArray(data.options) ? data.options : [],
        labels: data.labels && typeof data.labels === 'object' ? data.labels : {},
      }), 'utf8');
    } catch {
      // 缓存只是离线兜底；写不进去不影响在线路径。
    }
  }

  async function dshModel(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'POST') {
      json(res, 405, { ok: false, code: 'DSH_MODEL_METHOD', error: '只支持 GET/POST' });
      return;
    }
    let body;
    if (method === 'POST') {
      try { body = JSON.parse((await readBody(req)) || '{}'); }
      catch { json(res, 400, { ok: false, code: 'DSH_MODEL_BODY', error: '请求体不是合法 JSON' }); return; }
    }
    const result = await callBridge('/api/dsh/model', { method, body, timeoutMs: 8000 });
    const data = result.data ?? {};
    if (!result.ok) {
      const cached = readCatalogCache();
      // 「桥接没启动」是预期状态，不是故障：GET 一律 200 + offline，
      // 让设置页还能选/手填。以前返回 502，会被 http-guard 脱敏成「服务器内部错误」。
      if (method === 'GET') {
        const bridgeDown = !result.status;
        const detail = String(data.error || result.error || '').slice(0, 300);
        json(res, 200, {
          ok: true,
          offline: true,
          cachedAt: cached?.at ?? '',
          provider: '',
          model: '',
          followDefault: true,
          modelSource: cached ? 'cache' : 'none',
          models: cached?.models ?? [],
          providers: cached?.providers ?? [],
          options: cached?.options ?? [],
          labels: cached?.labels ?? {},
          detail,
          error: '',
          hint: cached
            ? '桥接没启动：这是上次读到的模型目录，保存后等桥接启动生效'
            : bridgeDown
              ? '桥接没启动，也还没读到过模型目录：可以直接填 provider/model（留空 = 跟随 DSH 默认）；启动 QQ 桥接后会读到目录。'
              : `桥接在跑，但读不到 DSH 模型目录${detail ? `（${detail}）` : ''}：可以直接填 provider/model。`,
        });
        return;
      }
    } else {
      writeCatalogCache(data);
    }
    const status = result.status || (result.ok ? 200 : 502);
    json(res, status, {
      ...data,
      ...(result.ok ? {} : {
        ok: false,
        code: data.code || 'DSH_MODEL_BRIDGE',
        error: data.error || result.error || 'QQ 桥接不可用',
        hint: data.hint || '先启动 QQ 桥接，再刷新模型列表；若桥接版本旧，请重启桥接/升级 GENZAI',
      }),
    });
  }

  async function dshEffort(req, res) {
    if (String(req.method || 'GET').toUpperCase() !== 'POST') {
      json(res, 405, { ok: false, code: 'DSH_EFFORT_METHOD', error: '只支持 POST' });
      return;
    }
    let body;
    try { body = JSON.parse((await readBody(req)) || '{}'); }
    catch { json(res, 400, { ok: false, code: 'DSH_EFFORT_BODY', error: '请求体不是合法 JSON' }); return; }
    const result = await callBridge('/api/dsh/effort', { method: 'POST', body, timeoutMs: 8000 });
    const data = result.data ?? {};
    const status = result.status || (result.ok ? 200 : 502);
    json(res, status, {
      ...data,
      ...(result.ok ? {} : {
        ok: false,
        code: data.code || 'DSH_EFFORT_BRIDGE',
        error: data.error || result.error || 'QQ 桥接不可用',
        hint: data.hint || '先启动 QQ 桥接，再保存思考强度；若桥接版本旧，请重启桥接/升级 GENZAI',
      }),
    });
  }

  async function dshFollowDefault(req, res) {
    if (String(req.method || 'GET').toUpperCase() !== 'POST') {
      json(res, 405, { ok: false, code: 'DSH_FOLLOW_METHOD', error: '只支持 POST', hint: '在设置页点「跟随 DSH 默认模型」开关' });
      return;
    }
    let body;
    try { body = JSON.parse((await readBody(req)) || '{}'); }
    catch { json(res, 400, { ok: false, code: 'DSH_FOLLOW_BODY', error: '请求体不是合法 JSON' }); return; }
    const result = await callBridge('/api/dsh/follow-default', { method: 'POST', body, timeoutMs: 8000 });
    const data = result.data ?? {};
    const status = result.status || (result.ok ? 200 : 502);
    json(res, status, {
      ...data,
      ...(result.ok ? {} : {
        ok: false,
        code: data.code || 'DSH_FOLLOW_BRIDGE',
        error: data.error || result.error || 'QQ 桥接不可用',
        hint: data.hint || '先启动/重启 QQ 桥接；桥接版本旧时升级 GENZAI',
      }),
    });
  }

  async function dshRepair(req, res) {
    if (req.method !== 'POST') { json(res, 405, { ok: false, code: 'DSH_REPAIR_METHOD', error: '只支持 POST', hint: '从设置页点「修复 DSH 注册」' }); return; }
    let body = {};
    try { body = JSON.parse((await readBody(req)) || '{}'); } catch { json(res, 400, { ok: false, code: 'DSH_REPAIR_BODY', error: '请求体不是合法 JSON' }); return; }
    const profile = String(body.profile ?? '').trim();
    if (profile && (profile === '.' || profile === '..' || /[\\/\x00-\x1f<>:"|?*]/.test(profile) || /[. ]$/.test(profile))) {
      json(res, 400, { ok: false, code: 'DSH_REPAIR_PROFILE', error: 'profile 名非法', hint: '只填 profile 目录名（如 desktop），不要填路径' });
      return;
    }
    const repoRoot = QQBOT_ROOT;
    const script = path.join(repoRoot, 'scripts', 'setup-dsh.mjs');
    if (!fs.existsSync(script)) {
      json(res, 400, {
        ok: false, code: 'DSH_REPAIR_SCRIPT_MISSING', error: `找不到修复脚本：${script}`,
        hint: '这是 zip 安装缺失 scripts/ 的情况：重新解压完整安装包，或手动在仓库根目录运行 node scripts/setup-dsh.mjs',
      });
      return;
    }
    const args = [script, ...(profile ? [profile] : [])];
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', PYTHONIOENCODING: 'utf-8' };
    const run = (cmd) => new Promise((resolve) => {
      execFile(cmd, args, { cwd: repoRoot, timeout: 180_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024, env }, (error, stdout, stderr) => resolve({ error, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }));
    });
    let result = await run(process.execPath);
    if (result.error && (result.error.code === 'ENOENT' || result.error.code === 'EACCES')) {
      result = await run('node');
    }
    const output = `${result.stdout}\n${result.stderr}`.trim();
    if (result.error) {
      json(res, 500, {
        ok: false, code: 'DSH_REPAIR_FAILED',
        error: String(result.stderr || result.error.message || result.error).slice(0, 1200),
        hint: '在宿主机终端手动运行 node scripts\\setup-dsh.mjs <profile> 查看完整输出；按提示完全重启 DSH',
        output: output.slice(-4000),
      });
      return;
    }
    json(res, 200, {
      ok: true,
      profile: profile || '(auto)',
      requiresRestart: true,
      hint: '已写回 profile。请**完全退出并重开 DSH**（不是刷新页面），然后到控制台重置旧的 QQ 会话。',
      output: output.slice(-4000),
    });
  }

  return { dshModel, dshEffort, dshFollowDefault, dshRepair };
}
