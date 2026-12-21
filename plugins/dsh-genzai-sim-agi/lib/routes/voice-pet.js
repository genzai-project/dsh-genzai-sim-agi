import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isOwnerRequest } from '../capabilities/routes.js';
import { voiceCloudFile } from '../../../../src/voice-cloud-config.js';
// P76-FIX S3：火山备选（cloud.volcengine.tts）的正式主人配置接口；与旧 UI 接口/旧发送链路不同，不经过桥接转发。
import { VOLC_CONFIG_ROUTE, handleVolcProviderConfig } from '../capabilities/voice-volc-config.js';

export function createVoicePetHandlers(deps) {
  const {
    API_PREFIX, json, readBody, callBridge, consoleBase, consoleToken,
  } = deps;

async function handleVoice(req, res, url) {
  // P76-FIX S3：发声页「火山引擎（备选）」配置 = cloud.volcengine.tts 的正式配置来源。
  // 沿用同一份 DPAPI 加密文件（<DATA_HOME>/state/voice-cloud.json）：cloud.volcengine.tts 适配器 hooks 与
  // QQ/微信旧发送链路读同一份；这里只做本机读写 + 字段校验，不发任何网络请求、不做试音。
  // 路由外层已做回环 + 同源 + JSON + DSH 鉴权；这里再拒绝角色/渠道/桌宠令牌（只认主人控制台）。
  if (url.pathname === `${API_PREFIX}${VOLC_CONFIG_ROUTE}`) {
    if (!isOwnerRequest(req)) { json(res, 403, { ok: false, code: 'CONSOLE_ONLY', error: '仅主人控制台可配置火山备选' }); return; }
    const stateDir = deps.QQ_STATE_DIR || path.join(String(deps.DATA_HOME || ''), 'state');
    // 测试可注入 fake 存储/handler（不碰真实 DPAPI 与真实 data）；生产走默认实现。
    const configHandler = typeof deps.handleVolcProviderConfig === 'function' ? deps.handleVolcProviderConfig : handleVolcProviderConfig;
    const configFile = typeof deps.volcConfigFile === 'function' ? deps.volcConfigFile(stateDir) : voiceCloudFile(stateDir);
    const result = await configHandler({ req, file: configFile, readBody });
    json(res, result.status, result.body);
    return;
  }
  // P76-S8：新「发声」页只读状态（P76-S5 的 voiceCenter 聚合，同一份真源；不运行模型、不读密钥值、不含本机路径）。
  if (url.pathname === `${API_PREFIX}/voice/capabilities`) {
    if (!isOwnerRequest(req)) { json(res, 403, { ok: false, code: 'CONSOLE_ONLY', error: '仅主人控制台可查看发声状态' }); return; }
    if (String(req.method || 'GET').toUpperCase() !== 'GET') { json(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: '只支持 GET' }); return; }
    const center = deps.voiceCenter;
    if (!center || typeof center.status !== 'function') { json(res, 503, { ok: false, code: 'VOICE_CENTER_UNAVAILABLE', error: '发声状态还没装配', hint: '完全重启 DSH 后再看' }); return; }
    try {
      const data = await center.status({ force: url.searchParams.get('force') === '1' });
      json(res, 200, data);
    } catch {
      json(res, 500, { ok: false, code: 'VOICE_CENTER_FAILED', error: '读不到发声状态（已脱敏）', hint: '稍后重试；仍失败看诊断日志' });
    }
    return;
  }
  // 语音自检：三步（服务/合成/发送前置）分别给结论，避免"语音坏了"只能靠猜。
  if (url.pathname === `${API_PREFIX}/voice/tts-check`) {
    if (String(req.method || 'GET').toUpperCase() !== 'POST') { json(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: '只支持 POST' }); return; }
    const result = await callBridge('/api/voice/tts-check', { method: 'POST', body: '{}', timeoutMs: 90_000 });
    const data = result.data ?? { ok: false, code: 'BRIDGE_UNAVAILABLE', error: result.error || '桥接不可用', hint: '确认 QQ 桥接在运行（开关 → QQ 行「启动」）' };
    json(res, result.status || 200, data);
    return;
  }

  const suffix = url.pathname.slice(`${API_PREFIX}/voice`.length) || '';
  const method = String(req.method || 'GET').toUpperCase();
  const target = `${consoleBase()}/api/voice${suffix}${url.search || ''}`;
  const headers = { 'x-console-token': consoleToken() };
  const init = { method: req.method };
  if (method !== 'GET' && method !== 'HEAD') {
    init.body = await readBody(req);
    headers['content-type'] = 'application/json';
  }
  init.headers = headers;
  try {
    const r = await fetch(target, init);
    const buf = Buffer.from(await r.arrayBuffer());
    res.writeHead(r.status, {
      'content-type': r.headers.get('content-type') || 'application/json; charset=utf-8',
      ...(r.headers.get('content-disposition') ? { 'content-disposition': r.headers.get('content-disposition') } : {}),
    });
    res.end(buf);
  } catch (e) {
    json(res, 502, { ok: false, error: `语音服务不可达（桥接是否在运行？）：${e?.message ?? e}` });
  }
}

// 原生「浏览目录 / 选择文件」——浏览器拿不到绝对路径，只能由宿主进程弹 Windows 对话框。
// 仅 Windows 且 DSH 跑在本机时有意义；其它情况返回可读错误，前端提示手动填。
//
// 路径不能走 PowerShell stdout：Windows PowerShell 5.1 重定向时用 OEM/GBK 编码，
// Node 按 UTF-8 解码，中文目录会变成 `�`，后端 fsp.stat 直接 ENOENT（2026-10-29 反馈）。
// 改成：PowerShell 把选中路径写进临时 UTF-8 文件，Node 读文件后删除；彻底绕开控制台编码。
async function handleBrowse(req, res, url) {
  const mode = url.searchParams.get('mode') === 'file' ? 'file' : 'dir';
  const title = url.searchParams.get('title') || (mode === 'file' ? '选择文件' : '选择目录');
  // 文件过滤只认枚举（目前只有 snowluma）：不接受任意 filter 串，避免用户被诱导选错类型。
  const filterKey = String(url.searchParams.get('filter') || '').trim().toLowerCase();
  const fileFilter = filterKey === 'snowluma'
    ? 'SnowLuma 启动文件 (SnowLuma.exe;launcher.bat)|SnowLuma.exe;launcher.bat|所有文件 (*.*)|*.*'
    : '可执行文件 (*.exe)|*.exe|所有文件 (*.*)|*.*';
  if (process.platform !== 'win32') {
    json(res, 200, { ok: false, error: '只有 Windows 支持原生选择框，请手动填路径' });
    return;
  }
  const psQuote = (s) => `'${String(s).replace(/'/g, "''")}'`;
  const outFile = path.join(os.tmpdir(), `genzai-browse-${process.pid}-${randomUUID()}.txt`);
  const writeOut = (expr) => `[System.IO.File]::WriteAllText(${psQuote(outFile)}, ${expr}, (New-Object System.Text.UTF8Encoding -ArgumentList $false))`;
  const ps = mode === 'file'
    ? `Add-Type -AssemblyName System.Windows.Forms;
$d = New-Object System.Windows.Forms.OpenFileDialog;
$d.Title = ${psQuote(title)};
$d.Filter = ${psQuote(fileFilter)};
if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { ${writeOut('$d.FileName')} }`
    : `Add-Type -AssemblyName System.Windows.Forms;
$d = New-Object System.Windows.Forms.FolderBrowserDialog;
$d.Description = ${psQuote(title)};
$d.ShowNewFolderButton = $true;
if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { ${writeOut('$d.SelectedPath')} }`;
  const child = execFile('powershell.exe', ['-STA', '-NoProfile', '-Command', ps], { windowsHide: true, timeout: 180_000 }, (error) => {
    let picked = '';
    try { picked = String(fs.readFileSync(outFile, 'utf8')).replace(/^\uFEFF/, '').trim(); } catch {}
    try { fs.unlinkSync(outFile); } catch {}
    if (error && !picked) json(res, 200, { ok: false, error: `选择框打不开：${String(error.message || error).slice(0, 160)}` });
    else if (!picked) json(res, 200, { ok: false, cancelled: true, error: '已取消' });
    else json(res, 200, { ok: true, path: picked });
  });
  child.on('error', () => {
    try { fs.unlinkSync(outFile); } catch {}
    json(res, 200, { ok: false, error: '无法启动 PowerShell（可能不在本机桌面）' });
  });
}

  return { voice: handleVoice, browse: handleBrowse };
}
