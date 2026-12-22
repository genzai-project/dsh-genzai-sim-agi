// 模拟 DSH 的 dsh-mcp-client：以 stdio 拉起桥接的 MCP server，握手并列出工具，
// 验证三个 MCP server 在新版 DSH 环境下仍能被正常接入（不需要 SnowLuma 在线）。
//
// P34-R2：MCP 工具是 per-agent scoped 注册，DSH 的 tools.restrict 隐藏不了它们；
// 所以每个 preset 用 GENZAI_TOOL_SCOPE 让本进程在**注册期**只注册该子系统的工具。
// 这里直接按 scope 拉起进程，验证“注册期过滤”真的生效（不需要重启 DSH）。
import path from 'node:path';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE = process.execPath;

const SERVERS = [
  { serverName: 'genzai', script: 'src/mcp-snowluma-safe.js' },
  { serverName: 'paint', script: 'src/mcp-paint-server.js' },
];

let failures = 0;
const fail = (msg) => { failures += 1; console.error(`❌ ${msg}`); };

// P61-R7：同一条测试里每个 scope 被拉起 2–3 次（接入 / scope 过滤 / schema 预算都用同一份结果），
// 15 次 stdio 拉起 ≈ 48s。这里按 `script + env` 记忆化，并在开头**并发预热** 7 个唯一组合：
// 一次进程启动、一份工具清单，断言各段复用。语义不变（同一 server 在同一 env 下结果只取一次）。
const toolsCache = new Map();
const cacheKey = (script, env) => `${script}|${JSON.stringify(env ?? {})}`;

async function listTools(script, env = {}) {
  const key = cacheKey(script, env);
  if (!toolsCache.has(key)) toolsCache.set(key, listToolsUncached(script, env));
  return toolsCache.get(key);
}

async function listToolsUncached(script, env = {}) {
  const transport = new StdioClientTransport({
    command: NODE,
    args: [path.join(ROOT, script)],
    cwd: ROOT,
    stderr: 'pipe',
    env: { ...process.env, ...env },
  });
  const client = new Client({ name: 'dsh-mcp-probe', version: '0.0.0' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    return tools;
  } finally {
    try { await client.close(); } catch {}
  }
}

// 预热：把后面用到的 7 个唯一组合并发拉起，之后各段 await 直接命中缓存。
await Promise.all([
  listTools('src/mcp-snowluma-safe.js'),
  listTools('src/mcp-snowluma-safe.js', { GENZAI_TOOL_SCOPE: 'main' }),
  listTools('src/mcp-snowluma-safe.js', { GENZAI_TOOL_SCOPE: 'qq' }),
  listTools('src/mcp-snowluma-safe.js', { GENZAI_TOOL_SCOPE: 'bili' }),
  listTools('src/mcp-snowluma-safe.js', { GENZAI_TOOL_SCOPE: 'work' }),
  listTools('src/mcp-snowluma-safe.js', { GENZAI_TOOL_SCOPE: 'work-safe' }),
  listTools('src/mcp-paint-server.js'),
]);

// 1) 三个 server 能正常接入 + DSH 命名契约。
for (const { serverName, script } of SERVERS) {
  try {
    const tools = await listTools(script);
    const names = tools.map((t) => t.name).sort();
    console.log(`✅ ${serverName}: ${names.length} tools`);
    console.log(`   ${names.join(', ')}`);
    const bad = names.filter((n) => !/^[A-Za-z0-9_-]{1,64}$/.test(n));
    if (bad.length) fail(`${serverName}: 不符合 DSH 工具名契约: ${bad.join(', ')}`);
  } catch (error) {
    fail(`${serverName}: ${error?.message ?? error}`);
  }
}

// 2) 注册期 scope 过滤：每个子系统 MCP 进程只注册自己的工具。
{
  const expect = {
    main: { has: ['home_inner_state', 'home_skill_admin', 'home_memory_access', 'home_qq_note', 'video_cli', 'web_search', 'web_fetch'], no: ['qq_send_message', 'bili_cli', 'home_work_fs', 'home_language_mode'] },
  qq: { has: ['qq_send_message', 'qq_reply', 'home_qq_note', 'home_memory_access', 'web_search', 'qq_wait_for_messages'], no: ['bili_cli', 'video_cli', 'home_work_fs', 'home_skill_admin', 'qq_gateway_status', 'home_language_mode'] },
    bili: { has: ['bili_cli', 'video_cli', 'home_language_mode', 'home_inner_state', 'web_fetch'], no: ['qq_send_message', 'qq_read', 'home_qq_note', 'home_work_fs', 'home_skill_admin', 'home_memory_access'] },
    work: { has: ['home_work_fs', 'home_command', 'home_inner_state'], no: ['qq_send_message', 'bili_cli', 'video_cli', 'home_language_mode', 'home_qq_note', 'home_memory_access', 'web_search', 'web_fetch'] },
    'work-safe': { has: ['home_work_fs', 'home_inner_state'], no: ['qq_send_message', 'bili_cli', 'video_cli', 'home_language_mode', 'home_qq_note', 'web_search'] },
  };
  for (const [scope, spec] of Object.entries(expect)) {
    let names = [];
    try {
      const tools = await listTools('src/mcp-snowluma-safe.js', { GENZAI_TOOL_SCOPE: scope });
      names = tools.map((t) => t.name);
      console.log(`   scope=${scope}: ${names.length} tools`);
    } catch (error) {
      fail(`scope=${scope}: ${error?.message ?? error}`);
      continue;
    }
    for (const name of spec.has) {
      if (!names.includes(name)) fail(`scope=${scope}: 缺少 ${name}`);
    }
    for (const name of spec.no) {
      if (names.includes(name)) fail(`scope=${scope}: 不该注册 ${name}`);
    }
  }
  // 不带 scope 必须退回“全注册”，否则别处（测试/兼容）会被误伤。
  const all = await listTools('src/mcp-snowluma-safe.js');
  if (all.length < 40) fail(`无 scope 时应注册全部工具（实际 ${all.length}）`);
}

// 3) 网关探活：P40 起并入主服务，只给 B站。
{
  const bili = await listTools('src/mcp-snowluma-safe.js', { GENZAI_TOOL_SCOPE: 'bili' });
  const qq = await listTools('src/mcp-snowluma-safe.js', { GENZAI_TOOL_SCOPE: 'qq' });
  assert.equal(bili.filter((tool) => tool.name === 'qq_gateway_status').length, 1, 'B站 的 scope 应注册 qq_gateway_status');
  assert.equal(qq.filter((tool) => tool.name === 'qq_gateway_status').length, 0, 'QQ 的 scope 不应注册 qq_gateway_status');
  console.log('✅ scope=网关探活：B站 1 个、QQ 0 个');
}

// 4) P34-R3 工具描述瘦身契约：schema 预算、单条上限、不能出现内部路径/密钥提示。
{
  // P40-R3：联网工具并入主服务，schema 随之增加（网关探活 +2 项联网）；预算按实测上调约 2%。
  // P41-R4：新增 qq_send_file（交付清单），描述已压到最简；预算按实测再上调约 1%（qq 35,434）。
  // P46-R3：新增 home_console_say（主循环在控制台说话），只给 main；预算按实测上调（main 17,992）。
  // P52-R10：home_memory_deep 新增整理草稿动作（op/选择/self-view/3 题），只注册给主循环/工作；
  //           main/work 预算按实测上调（main 18,552 / work 14,646）。
  // P53-R3：新增 video_cli（只给 main/bili）；main/bili 预算按实测上调（main 19,247 / bili 16,779）。
  // P54-R14：新增 home_music（只给 main/bili）；实测 main 20,379 / bili 17,911，预算各留约 1%。
  // P55-R5：新增 home_qq_note（只给 main/qq）；实测 main 21,301 / qq 36,419，预算各留约 1%。
  // P56-R6b：新增 home_mobile_send（只给 main）；实测 main 21,915，预算留约 1%（22,200）。
  // P58-R7/R8/R9：home_memory_deep 增加 search-archive 动作 + accepted 逐条收单（accepted 只给 main/work）；
  //               实测 work 14,782，预算按实测上调约 1%（14,930）；qq 仍 36,786 < 36,800。
  // P62-R11：home_subsystem 加 sleep/wake 两个动作（动作不是新工具；描述压到一行「只停主动」）；
  //           实测 main 22,287 / qq 36,878，预算只上调到 22,300 / 36,900（留 13 / 22 字，不是整体放宽）。
  // P63-R5：home_subsystem 加 intent 动作 + intentAction/text 两个可选参数（动作不是新工具）；
  //         实测 main 22,600 / qq 37,191 / bili 18,422 / work 15,187，预算按实测各上调约 1%。
  // P66-R21：新增 home_pet（只给 main，say/act/quiet/look），描述/参数压到最简；
  //          实测 main 23,346，预算留约 1%（23,600）。
  // P67-S3：新增 home_eye（只给 main，summary/shot），描述/参数压到最简；
  //          实测 main 23,818，预算按实测上调约 1%（24,100）。
  // P67-S4：home_pet 加移动/表演/表情/自拍/状态动作（动作不是新工具，代际仍 9）；
  //          motion/expression 枚举 + 新动作说明使实测 main 24,223，预算按实测上调约 1%（24,500）。
  // P71-S9：home_pet 加 computer 动作 + taskState/totalSteps 两个可选参数（报电脑任务进度；动作不是新工具，代际仍 10）；
  //          实测 main 24,694，预算按实测上调约 0.8%（24,900）；其它 scope 不变。
  // P73-S5：新增 home_wechat_note（只给 main/wechat；wechat 不进这个预算表）；实测 main 25,514，预算按实测上调约 0.9%（25,750）；
  //          qq/bili/work 不变（它们看不到 home_wechat_note）。
  // P74-R4：home_memory_access 描述补 submit/list 说明并开放给普通 QQ/微信会话；实测 main 25,764 / qq 38,908，预算按实测各上调约 1%（26,000 / 39,300）。
// P74-R7：home_subsystem 描述/动作更新（sleep 新语义；新增 alarm-add/update/cancel/list；
//           去 wake 并加 alarmId、changes 说明）；实测 main 25,951 / qq 39,147 / bili 18,661 / work 15,426，
//           bili/work 预算按实测上调约 1%（18,850 / 15,550）；main/qq 原预算仍够，不放大。
// P76-S2：新增 home_capability（统一能力入口，仅 main；描述 + 参数 schema）；实测 main 27,073，预算按实测上调约 1%（27,400）。
// P80-S6：新增 home_game（仅 main，游戏面控制面）。先把工具描述/参数说明压到最短（保留默认关/不代打/
//          不操控本体/新测试存档/动作列表），home_game 单项仍占 1,022 字符；实测 main 28,423。
//          换算可知：main 去掉 home_game 后是 27,401，已经比 P76-S2 的 27,400 多 1 字——所以这次不是
//          「再压几句就够」，旧预算本身已被其它工具吃满，home_game 只能靠预算按实测上调消化。
//          仍按历史口径「实测 + 约 1%」：28,423 → 28,700（留 277 字，约 0.97%，不是无上限放宽）。
const BUDGET = { main: 28700, qq: 39300, bili: 18850, work: 15550 };
  const FORBIDDEN = [/\*\*/, /C:\\/i, /~\/\.dsh/i, /Bearer\s/i, /token\s*=/i];
  for (const [scope, cap] of Object.entries(BUDGET)) {
    const tools = await listTools('src/mcp-snowluma-safe.js', { GENZAI_TOOL_SCOPE: scope });
    let chars = 0;
    for (const tool of tools) {
      chars += JSON.stringify(tool).length;
      const desc = String(tool.description ?? '');
      if (desc.length < 6 || desc.length > 180) fail(`scope=${scope}: ${tool.name} 描述长度 ${desc.length}（要求 6~180）`);
      for (const re of FORBIDDEN) {
        if (re.test(desc)) fail(`scope=${scope}: ${tool.name} 描述含不该有的内容 ${re}`);
      }
      for (const [param, schema] of Object.entries(tool.inputSchema?.properties ?? {})) {
        const pdesc = String(schema?.description ?? '');
        // bili_cli.command 要列 45 个命令名，是准确度必需的长描述（唯一例外）。
        const allowedLong = tool.name === 'bili_cli' && param === 'command';
        if (pdesc.length > (allowedLong ? 200 : 120)) {
          fail(`scope=${scope}: ${tool.name}.${param} 参数描述 ${pdesc.length} 字（上限 ${allowedLong ? 200 : 120}）`);
        }
      }
    }
    if (chars > cap) fail(`scope=${scope}: schema ${chars} 字符超过预算 ${cap}`);
    else console.log(`✅ scope=${scope}: schema ${chars} 字符（预算 ${cap}）`);
  }
  // 关键工具的语义不能瘦丢：发送要讲清“字符串/数组”，等待要讲清 messages/reply。
  const qq = await listTools('src/mcp-snowluma-safe.js', { GENZAI_TOOL_SCOPE: 'qq' });
  const byName = new Map(qq.map((tool) => [tool.name, tool]));
  const send = String(byName.get('qq_send_message')?.description ?? '');
  if (!send.includes('数组')) fail('qq_send_message 描述丢了“数组=多条”的语义');
  const wait = String(byName.get('qq_wait_for_messages')?.description ?? '');
  if (!wait.includes('messages') || !wait.includes('reply')) fail('qq_wait_for_messages 描述丢了 messages/reply 语义');
  for (const name of ['qq_send_message', 'qq_read', 'qq_wait_for_messages']) {
    const props = byName.get(name)?.inputSchema?.properties ?? {};
    if (!props.key || !props.token) fail(`${name} 缺少 key/token 参数`);
  }
}

    // 5) R11.2 回归 / P74-R6：wait 必须放大网络保持时间（改走 node:http 长轮询，不再被 fetch 默认超时/undici 300s 掐断）。
const mcpSource = fs.readFileSync(path.join(ROOT, 'src/mcp-snowluma-safe.js'), 'utf8');
try {
      assert.ok(mcpSource.includes("action === 'wait'") && mcpSource.includes("agentApiLongPoll('/api/socialV2/subsystem'") && mcpSource.includes('? 2147000000'), 'P74-R6：wait 走 node:http 长轮询并放大网络保持时间');
      assert.ok(mcpSource.includes('timeoutMs: requestTimeout'), 'wait/request 必须传 timeoutMs');
      assert.ok(mcpSource.includes('signal: extra?.signal'), 'P74-R6：wait 长轮询必须传播取消信号');
  assert.ok(mcpSource.includes('GENZAI_TOOL_SCOPE'), 'MCP server 必须按 preset 的 scope 过滤注册');
} catch (error) {
  fail(`wait/scope 契约失败：${error?.message ?? error}`);
}

console.log(failures === 0 ? '\n全部 MCP server 接入正常' : `\n${failures} 个 MCP 检查异常`);
process.exit(failures === 0 ? 0 : 1);
