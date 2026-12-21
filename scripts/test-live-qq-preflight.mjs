// 阶段 C1 live 预检：只读，不启动服务、不发 QQ 消息、不打印 token。
//
// 用法：
//   node scripts/test-live-qq-preflight.mjs --dsh-url=http://127.0.0.1:9203
// 检查：DSH GUI / 桥接 3100 / SnowLuma 3000/3001、桥接状态、mode、allow.private、
//       dshBaseUrl 是否等于当前 GUI、SnowLuma 是否登录。
import fs from 'node:fs';
import net from 'node:net';
import { decodeConfigSecrets } from '../src/config-secrets.js';

const arg = (name, fallback = '') => {
  const hit = process.argv.find((item) => item.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const DSH_URL = String(arg('dsh-url', process.env.DSH_WEB_URL || 'http://127.0.0.1:9203')).replace(/\/+$/, '');
const checks = [];
const add = (ok, name, detail = '', hint = '') => checks.push({ ok: Boolean(ok), name, detail, hint });

function portOpen(port, host = '127.0.0.1', timeout = 1500) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const done = (value) => { try { socket.destroy(); } catch {} resolve(value); };
    socket.setTimeout(timeout);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

async function getJson(url, options = {}) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(6000) });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 200) }; }
  return { status: res.status, ok: res.ok, data };
}

let config = {};
try { config = decodeConfigSecrets(JSON.parse(fs.readFileSync('config.json', 'utf8'))); } catch {}
let stateToken = '';
try { stateToken = fs.readFileSync('state/console-token', 'utf8').trim(); } catch {}
// 桥接鉴权优先 config.consoleToken（合法时），否则回退 state/console-token；两个都试，不打印值。
const configuredToken = String(config.consoleToken ?? '').trim();
const tokenCandidates = [...new Set([configuredToken, stateToken].filter(Boolean))];

add(Boolean(config.dsh), '读取 config.json', config.dsh ? 'ok' : '失败');
add(tokenCandidates.length > 0, '找到控制台令牌', tokenCandidates.length ? `候选 ${tokenCandidates.length} 个（不回显）` : '缺失：config.consoleToken / state/console-token 都没有');

const dshPort = Number(new URL(DSH_URL).port || 80);
add(await portOpen(dshPort), `DSH GUI ${DSH_URL}`, dshPort ? `端口 ${dshPort} 在监听` : 'URL 无端口');

const bridgeOpen = await portOpen(config.consolePort ?? 3100);
add(bridgeOpen, `桥接 ${config.consolePort ?? 3100}`, bridgeOpen ? '端口在监听' : '未运行');
let status = null;
if (bridgeOpen && tokenCandidates.length) {
  let lastError = '';
  for (const token of tokenCandidates) {
    try {
      const r = await getJson(`http://127.0.0.1:${config.consolePort ?? 3100}/api/status`, {
        headers: { 'x-console-token': token },
      });
      if (r.ok && r.data) {
        status = r.data;
        add(true, '读取 /api/status', `HTTP ${r.status}（令牌来源：${token === configuredToken ? 'config.json' : 'state/console-token'}）`);
        break;
      }
      lastError = `HTTP ${r.status}：${r.data?.error ?? ''}`;
    } catch (error) {
      lastError = String(error?.message ?? error);
    }
  }
  if (!status) add(false, '读取 /api/status', lastError, '检查 config.consoleToken / state/console-token 是否与桥接一致');
}
if (status) {
  add(status.dshReady === true, '桥接已连上 DSH', status.dshReady === true ? 'dshReady=true' : 'dshReady=false',
    '等桥接连上 DSH；看 state/bridge.log');
  add(status.mode === 'reserved2', '当前模式 reserved2', String(status.mode ?? 'unknown'),
    '到「开关」页切到二代仿真（reserved2）后重启桥接');
  add(status.snowluma?.connected === true, 'SnowLuma 已连接', String(status.snowluma?.connected),
    '启动 SnowLuma 并扫码登录');
  add(status.snowluma?.everConnected === true, 'SnowLuma 本次进程连过', String(status.snowluma?.everConnected),
    '启动 SnowLuma 并等桥接连上');
  const actualDsh = String(status.dshBaseUrl ?? '').replace(/\/+$/, '');
  add(actualDsh === DSH_URL, '桥接的 dshBaseUrl 等于当前 GUI', actualDsh || '(空)',
    `不要用 start.bat（它读 config.dsh.baseUrl=${config.dsh?.baseUrl ?? '?'}）；请用 GUI「启动 QQ 桥接」`);
  const owner = String(config.ownerQQ ?? '');
  const allowPrivate = Array.isArray(status.allowPrivate) ? status.allowPrivate.map(String) : [];
  add(Boolean(owner) && allowPrivate.includes(owner), '目标私聊在 allow.private', `owner=${owner ? '已配置' : '空'} / allow.private=${allowPrivate.length} 个`,
    '在 QQ 白名单里把管理员私聊加上');
  add(config.socialV2?.enabled !== false, 'socialV2 总开关', String(config.socialV2?.enabled !== false));
}

const snowUrl = String(config.snowluma?.httpUrl ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
const snowPort = Number(new URL(snowUrl).port || 3000);
add(await portOpen(snowPort), `SnowLuma HTTP ${snowUrl}`, `端口 ${snowPort} ${await portOpen(snowPort) ? '在监听' : '未监听'}`);
if (await portOpen(snowPort)) {
  try {
    const r = await getJson(`${snowUrl}/get_login_info`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(config.snowluma?.accessToken ? { authorization: `Bearer ${config.snowluma.accessToken}` } : {}),
      },
      body: '{}',
    });
    const data = r.data?.data ?? r.data;
    add(r.ok && data?.user_id, 'SnowLuma 已登录', data?.user_id ? `账号 ${String(data.user_id).replace(/(\d{3})\d+(\d{2})/, '$1***$2')} 在线` : '未登录',
      '在 SnowLuma 里扫码登录');
  } catch (error) {
    add(false, 'SnowLuma 登录检查', String(error?.message ?? error));
  }
}

console.log('\nC1 live 预检：');
for (const c of checks) {
  console.log(`${c.ok ? '✅' : '❌'} ${c.name}：${c.detail}${c.ok || !c.hint ? '' : `\n   → ${c.hint}`}`);
}
const failed = checks.filter((c) => !c.ok);
if (failed.length) {
  console.error(`\n❌ ${failed.length} 项未通过；先修这些，不要发 QQ 消息。`);
  process.exit(1);
}
const owner = String(config.ownerQQ);
console.log(`\n✅ 预检通过。测试目标：private:${owner}`);
console.log('下一步：从你的 QQ 给机器人发一条私聊（例如「在吗？用一句话回我就行」），然后发「已发送」。');
