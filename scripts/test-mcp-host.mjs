// P40：网关探活 `qq_gateway_status` 并入主 MCP 服务（原 snowluma-host 服务退役）。
// 本测试以 stdio 拉起主服务，按 scope 验证：
//   · B站 拿到 qq_gateway_status；主循环/QQ/画画/工作 都拿不到（保持改名前行为）。
//   · 真实调用一次：SnowLuma 不在线也必须返回可读 JSON，不能抛异常/空白。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = path.join(ROOT, 'src', 'mcp-snowluma-safe.js');

async function session(scope) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ENTRY],
    cwd: ROOT,
    stderr: 'ignore',
    env: { ...process.env, GENZAI_TOOL_SCOPE: scope },
  });
  const client = new Client({ name: 'genzai-gateway-test', version: '0.0.0' });
  await client.connect(transport);
  return {
    client,
    async names() {
      const { tools } = await client.listTools();
      return tools.map((tool) => tool.name);
    },
    async close() { try { await client.close(); } catch {} },
  };
}

let failures = 0;
const fail = (message) => { failures += 1; console.error(`❌ ${message}`); };

// 1) 只有 B站 scope 注册 qq_gateway_status。
// P61-R7：7 个 scope 以前串行各拉一次 MCP 进程（~3s/次，共 24s）；这里**并发拉起**，
// 且 bili 的会话留给第 2 节的真实调用复用（同一 server/env，结果不变）。
const SCOPE_EXPECT = { bili: true, main: false, qq: false, paint: false, work: false, 'work-safe': false, 'work-danger': false };
const pendingSessions = Object.fromEntries(Object.entries(SCOPE_EXPECT).map(([scope]) => [scope, session(scope)]));
{
  const expected = SCOPE_EXPECT;
  for (const [scope, wanted] of Object.entries(expected)) {
    let names = [];
    let s;
    try { s = await pendingSessions[scope]; } catch (error) {
      fail(`scope=${scope}: 启动失败 ${error?.message ?? error}`);
      continue;
    }
    try { names = await s.names(); } catch (error) {
      fail(`scope=${scope}: 列工具失败 ${error?.message ?? error}`);
      continue;
    } finally {
      if (scope !== 'bili') await s.close();
    }
    const has = names.includes('qq_gateway_status');
    if (has !== wanted) fail(`scope=${scope}: qq_gateway_status ${wanted ? '应该注册' : '不该注册'}（实际 ${has}）`);
    if (wanted && !has) continue;
  }
  console.log('✅ scope 矩阵：只有 B站 拿到 qq_gateway_status');
}

// 2) 真实调用一次：网关不在线时返回 reachable:false + hint，不是异常。
{
  const s = await pendingSessions.bili;
  try {
    const result = await s.client.callTool({ name: 'qq_gateway_status', arguments: {} });
    const text = String(result.content?.[0]?.text ?? '');
    let payload = null;
    try { payload = JSON.parse(text); } catch { fail(`qq_gateway_status 返回不是 JSON：${text.slice(0, 120)}`); }
    if (payload && typeof payload.reachable !== 'boolean') fail('qq_gateway_status 缺少 reachable 字段');
    if (payload && payload.reachable === false && typeof payload.hint !== 'string') fail('网关不可达时缺少可操作 hint');
    console.log(`✅ qq_gateway_status 可调用：${text.slice(0, 120).replace(/\s+/g, ' ')}`);
  } catch (error) {
    fail(`qq_gateway_status 调用抛异常：${error?.message ?? error}`);
  } finally {
    await s.close();
  }
}

console.log(failures === 0 ? '✅ 网关探活工具检查通过' : `❌ ${failures} 项异常`);
process.exit(failures === 0 ? 0 : 1);
