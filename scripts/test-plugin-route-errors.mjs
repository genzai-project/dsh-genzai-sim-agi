// NF-9/NF-10（插件侧）回归：dispatch 兜底必须透传 statusCode/code/hint；
// >=500 的 error 原文统一脱敏（细节只进插件日志），显式 expose:true 的安全文案除外。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 插件日志会写 DSH_HOME/surfcore/logs：测试必须指向临时目录，不能碰真实用户数据。
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-plugin-route-errors-'));
process.env.DSH_HOME = tmpHome;
const { json } = await import('../plugins/dsh-genzai-sim-agi/lib/http-guard.js');
const { createRouteRegistrar } = await import('../plugins/dsh-genzai-sim-agi/lib/routes/register.js');

const fakeRes = () => ({
  status: 0,
  headers: {},
  body: '',
  writeHead(code, headers) { this.status = code; this.headers = headers ?? {}; },
  end(data) { this.body = String(data ?? ''); },
});
const bodyOf = (res) => JSON.parse(res.body);

try {
  // 1) 5xx：error 原文脱敏、code 保留、expose 不进响应。
  {
    const res = fakeRes();
    json(res, 500, { ok: false, code: 'BOOM', error: 'fs 失败：C:\\secret\\user\\config.json' });
    assert.equal(res.status, 500);
    const body = bodyOf(res);
    assert.equal(body.error, '服务器内部错误');
    assert.equal(body.code, 'BOOM', '业务 code 要保留，便于前端分类');
    assert.equal(res.body.includes('secret'), false, '5xx 不得回显内部路径');
    assert.equal('expose' in body, false, 'expose 是内部标记，不能泄漏到响应');
  }

  // 2) 显式 expose 的 5xx（安全文案）保留原文。
  {
    const res = fakeRes();
    json(res, 503, { ok: false, error: '只读降级：state 写失败，修好后重启', hint: '先修 state 文件', expose: true });
    const body = bodyOf(res);
    assert.equal(res.status, 503);
    assert.match(body.error, /只读降级/, '显式 expose 的 5xx 应保留给用户看的说明');
    assert.equal(body.hint, '先修 state 文件');
    assert.equal('expose' in body, false);
  }

  // 3) 4xx 业务消息/code/hint 原样保留。
  {
    const res = fakeRes();
    json(res, 400, { ok: false, code: 'BAD_INPUT', error: '参数不合法', hint: '检查后重试' });
    const body = bodyOf(res);
    assert.equal(res.status, 400);
    assert.equal(body.error, '参数不合法');
    assert.equal(body.code, 'BAD_INPUT');
    assert.equal(body.hint, '检查后重试');
  }

  // 4) 真实 dispatch 兜底：400 不能被吞成 500，code/hint 要透传。
  {
    let captured = null;
    const ctx = {
      webServer: { register(spec) { captured = spec; return () => {}; } },
      get: () => null,
    };
    const { route } = createRouteRegistrar({ ctx, disposers: [] });
    route('prefix', '/dsh-genzai-sim-agi/api/fixture', async () => {
      const error = new Error('请求体不是合法 JSON');
      error.statusCode = 400;
      error.code = 'INVALID_JSON';
      error.hint = 'POST 请求体必须是 JSON 对象';
      throw error;
    });
    const req = { url: '/dsh-genzai-sim-agi/api/fixture', method: 'POST', headers: { host: '127.0.0.1:1', 'content-type': 'application/json' } };
    const res = fakeRes();
    await captured.handler(req, res);
    assert.equal(res.status, 400, 'handler 的 statusCode 必须由 dispatch 透传');
    const body = bodyOf(res);
    assert.equal(body.code, 'INVALID_JSON');
    assert.equal(body.hint, 'POST 请求体必须是 JSON 对象');
    assert.equal(body.error, '请求体不是合法 JSON');
  }

  // 5) dispatch 的 5xx 仍要脱敏。
  {
    let captured = null;
    const ctx = {
      webServer: { register(spec) { captured = spec; return () => {}; } },
      get: () => null,
    };
    const { route } = createRouteRegistrar({ ctx, disposers: [] });
    route('prefix', '/dsh-genzai-sim-agi/api/fixture2', async () => {
      const error = new Error('EACCES: C:\\secret\\user\\state\\x.json');
      error.statusCode = 500;
      throw error;
    });
    const req = { url: '/dsh-genzai-sim-agi/api/fixture2', method: 'POST', headers: { host: '127.0.0.1:1', 'content-type': 'application/json' } };
    const res = fakeRes();
    await captured.handler(req, res);
    assert.equal(res.status, 500);
    assert.equal(res.body.includes('secret'), false, 'dispatch 5xx 不得回显内部路径');
    assert.match(bodyOf(res).error, /服务器内部错误/);
  }
} finally {
  delete process.env.DSH_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
}

console.log('plugin route error contract tests OK');
