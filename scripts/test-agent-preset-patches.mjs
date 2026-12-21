// 钉住 DSH 0.1.7 preset 装配的「防漂移」契约（纯离线，不需要 DSH 在跑）：
//   1. bundle patch（plugins/dsh-genzai-sim-agi/presets/*.patch.yml）与仓库权威源
//      （dsh/agent-presets/<preset>/{preset.yml,agent.cordis.yml}）逐字一致；
//   2. patch 的形状符合新机制：insert 一条 @deepseek-ai/dsh-agent-preset 行，
//      config 里带 id/name/description/order/plugins；
//   3. 守卫行只能用「从 profile 目录可解析」的引用方式（裸说明符），
//      不允许任何相对/绝对路径子行名 —— 那正是 0.1.7 下静默装不上的坑；
//   4. 安全边界（qq-tool-restrict 的 fail-closed 白名单）一份实现、两个 preset 共用。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import yaml from 'js-yaml';
import {
  BUNDLE_DIR, GUARD_SPECIFIER, GENZAI_GUARD_SPECIFIER, WECHAT_GUARD_SPECIFIER, PRESETS, REPO_ROOT, YAML_SCHEMA,
  requiredGuardFor, guardSpecifierFor,
  buildPatches, patchFileFor, presetRowId,
} from './build-agent-preset-patches.mjs';

const isQqPreset = (name) => String(name).startsWith('qq-chat');
const isWechatPreset = (name) => name === 'genzai-wechat';
// P73-S2：守卫映射统一由 build 脚本的 requiredGuardFor/guardSpecifierFor 给出（qq / wechat / genzai 三套）。
const guardRowId = (name) => requiredGuardFor(name);
const guardSpecifier = (name) => guardSpecifierFor(name);
const guardSourceName = (name) => `./${requiredGuardFor(name)}.mjs`;

let failures = 0;
function ok(cond, label) {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}`); }
}

const read = (p) => fs.readFileSync(p, 'utf8');
const load = (p) => yaml.load(read(p), { schema: YAML_SCHEMA });
const plain = (v) => JSON.parse(JSON.stringify(v));

console.log('## 1. 产物与源不漂移（--check 语义）');
{
  const results = buildPatches({ check: true, log: () => {} });
  for (const { file, changed } of results) {
    ok(!changed, `${path.relative(REPO_ROOT, file)} 与源一致（不一致请跑 node scripts/build-agent-preset-patches.mjs）`);
  }
}

console.log('## 2. patch 形状符合 DSH 0.1.7 的 preset 机制');
for (const name of PRESETS) {
  const file = patchFileFor(name);
  ok(fs.existsSync(file), `${path.relative(REPO_ROOT, file)} 存在`);
  const doc = load(file);
  ok(Array.isArray(doc) && doc.length === 1 && Array.isArray(doc[0]?.insert), `${name}: 顶层是 [ { insert: [...] } ]`);
  const row = doc[0].insert[0];
  ok(row.id === presetRowId(name), `${name}: 行 id = ${presetRowId(name)}（非 preset 名，便于按行定位）`);
  ok(row.name === '@deepseek-ai/dsh-agent-preset', `${name}: 行 name = @deepseek-ai/dsh-agent-preset`);
  ok(row.config?.id === name, `${name}: config.id = ${name}（桥接按这个 id 解析 preset）`);
  const meta = load(path.join(REPO_ROOT, 'dsh', 'agent-presets', name, 'preset.yml'));
  ok(row.config.name === meta.name && row.config.description === meta.description && row.config.order === meta.order,
    `${name}: preset.yml 的 name/description/order 原样带进 config`);
  ok(Array.isArray(row.config.plugins) && row.config.plugins.length > 0, `${name}: config.plugins 非空（新机制里必填）`);

  // 与源行列表逐字对比：只允许守卫行的 name 被改写。
  const source = load(path.join(REPO_ROOT, 'dsh', 'agent-presets', name, 'agent.cordis.yml'));
  const expected = plain(source);
  const srcGuard = guardSourceName(name);
  const outGuard = guardSpecifier(name);
  for (const r of expected) if (r.name === srcGuard) r.name = outGuard;
  assert.deepEqual(plain(row.config.plugins), expected, `${name}: config.plugins 必须与 agent.cordis.yml 完全一致（守卫名除外）`);
  ok(true, `${name}: config.plugins 与 agent.cordis.yml 逐字一致（${expected.length} 行）`);

  // 人格正文是产品本体：单独再钉一次，防止「顺手改写/截断」。
  const srcPersona = source.find((r) => r.id === 'persona');
  const patchPersona = row.config.plugins.find((r) => r.id === 'persona');
  ok(typeof srcPersona?.config?.prefix === 'string' && srcPersona.config.prefix === patchPersona?.config?.prefix,
    `${name}: persona.prefix 逐字一致（${srcPersona?.config?.prefix?.length ?? 0} 字符）`);
}

console.log('## 2b. MCP 入口必须认 DSH_HOME（P50-R2：数据根搬 D 盘后 ~/.dsh 不再存在）');
{
  // 为什么钉这条：preset 的 MCP args 里以前写死 `path.join(process.env.USERPROFILE, '.dsh', ...)`。
  // P50-R3 把数据根搬到 DSH_HOME 之后，`~/.dsh` 会被改名保留，写死的路径就找不到插件，
  // 结果是「GENZAI 会话里 MCP 工具全起不来」——这种失败不会报错，只会没有工具。
  const EXPECTED = "process.env.DSH_HOME || path.join(process.env.USERPROFILE, '.dsh')";
  for (const name of PRESETS) {
    const sourceText = read(path.join(REPO_ROOT, 'dsh', 'agent-presets', name, 'agent.cordis.yml'));
    ok(sourceText.includes(EXPECTED), `${name}/agent.cordis.yml：MCP args 用「${EXPECTED}」（DSH_HOME 优先，回落 ~/.dsh）`);
    ok(!sourceText.includes("path.join(process.env.USERPROFILE, '.dsh', 'plugins'"), `${name}：没有把 ~/.dsh 写死成唯一插件根`);
    const patchText = read(patchFileFor(name));
    const occurrences = (patchText.match(/DSH_HOME/g) ?? []).length;
    ok(occurrences >= 1, `${path.relative(REPO_ROOT, patchFileFor(name))}：生成物里也认 DSH_HOME（${occurrences} 处）`);
    ok(patchText.includes(EXPECTED), `${name}：生成物里的表达式与源同一条（不是只改了生成物）`);

    // P50-R4：MCP 子进程的环境由 scrubbedParentEnv() 清洗，DSH_* 全部被剥掉；
    // 只在 args 表达式里认 DSH_HOME 不够（那是在宿主进程求值）。每条 MCP 行的 env 必须显式给，
    // 否则子进程回落 ~/.dsh：工具读程序根 config.json（旧控制台令牌 → 401），并往 ~/.dsh/surfcore 写缓存。
    const patchDoc = load(patchFileFor(name));
    const mcpRows = patchDoc[0].insert[0].config.plugins.filter((r) => typeof r.id === 'string' && r.id.startsWith('mcp-'));
    ok(mcpRows.length > 0, `${name}：有 MCP 行（${mcpRows.length} 条）`);
    for (const m of mcpRows) {
      const raw = m?.config?.env?.DSH_HOME;
      ok(raw !== undefined, `${name}/${m.id}：env 显式给 DSH_HOME（子进程环境会清洗掉 DSH_*）`);
      ok(String(raw?.expr ?? raw ?? '').includes('process.env.DSH_HOME'), `${name}/${m.id}：env.DSH_HOME 取宿主 DSH_HOME（${String(raw?.expr ?? raw)}）`);
    }
  }
}

console.log('## 3. 守卫行引用方式：只用「profile 目录可解析」的裸说明符');
for (const name of PRESETS) {
  const row = load(patchFileFor(name))[0].insert[0];
  const wantedId = guardRowId(name);
  const wantedSpec = guardSpecifier(name);
  const guard = row.config.plugins.find((r) => r.id === wantedId);
  ok(guard !== undefined, `${name}: 有 ${wantedId} 守卫行`);
  ok(guard?.name === wantedSpec, `${name}: 守卫行 name = ${wantedSpec}`);
  const bad = row.config.plugins.filter((r) => typeof r.name === 'string' && (r.name.startsWith('.') || path.isAbsolute(r.name)));
  ok(bad.length === 0, `${name}: 没有任何相对/绝对路径子行名（0.1.7 下会按 profile 目录解析而装不上）${bad.length ? `：${bad.map((r) => r.name).join(', ')}` : ''}`);
  const guardFile = path.join(BUNDLE_DIR, wantedSpec.slice(wantedSpec.indexOf('/') + 1));
  ok(fs.existsSync(guardFile), `${name}: 守卫实现存在（${path.relative(REPO_ROOT, guardFile)}）`);
}

console.log('## 4. bundle 声明与安全边界');
{
  const pkg = JSON.parse(read(path.join(BUNDLE_DIR, 'package.json')));
  const patches = pkg.dsh?.bundle?.patch;
  ok(Array.isArray(patches), 'surfcore 的 dsh.bundle.patch 是数组（一个 bundle 可带多层 patch）');
  for (const name of PRESETS) {
    const declared = `./presets/${name}.patch.yml`;
    ok(patches?.includes(declared), `bundle 列出了 ${declared}`);
    ok(fs.existsSync(path.join(BUNDLE_DIR, declared)), `${declared} 存在`);
  }

  const canonical = path.join(BUNDLE_DIR, 'qq-tool-restrict.mjs');
  const canonicalText = read(canonical);
  // P34-R2：白名单纯规则迁到 src/tool-scope.js，这里按**导出值**断言，不再按源码文字对账。
  const canonicalMod0 = await import(pathToFileURL(canonical).href);
  ok(canonicalMod0.SAFE_TOOL_PREFIXES.includes('mcp__genzai__')
    && !canonicalMod0.SAFE_TOOL_PREFIXES.includes('mcp__web-search-safe__'), '权威守卫的 MCP 白名单前缀只有 genzai（host/web 前缀已退役）');
  ok(canonicalMod0.SAFE_EXACT_TOOLS.includes('ask_user_question')
    && canonicalMod0.SAFE_EXACT_TOOLS.includes('todo_write'), '权威守卫放行无害模型侧工具');
  ok(canonicalText.includes('return `工具 "'), '权威守卫保留拒绝文案');
  // 一份实现：两个 preset 目录下的同名文件必须是 re-export 壳，且导出同名成员。
  // 期望路径从 BUNDLE_DIR 推导（包改名/换目录时不用再改这条断言）。
  const expectedShim = `export * from '../../../${path.relative(REPO_ROOT, canonical).replaceAll('\\', '/')}'`;
  const canonicalMod = await import(pathToFileURL(canonical).href);
  for (const name of PRESETS.filter(isQqPreset)) {
    const shim = path.join(REPO_ROOT, 'dsh', 'agent-presets', name, 'qq-tool-restrict.mjs');
    const shimText = read(shim);
    const shimPattern = new RegExp(`^${expectedShim.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm');
    ok(shimPattern.test(shimText),
      `${name}/qq-tool-restrict.mjs 是指向唯一实现的 re-export 壳（缺 ${expectedShim}）`);
    const shimMod = await import(pathToFileURL(shim).href);
    assert.equal(shimMod.apply, canonicalMod.apply, `${name}: 壳与实现在同一模块实例上`);
    assert.equal(shimMod.name, 'qq-tool-restrict');
    assert.deepEqual(shimMod.inject, ['tools']);
  }
  ok(true, 're-export 壳与权威实现导出同一份 apply/inject');

  // P73-S2：微信守卫一份实现 + preset 目录 re-export 壳（与 QQ 同款）。
  const wxCanonical = path.join(BUNDLE_DIR, 'wechat-tool-restrict.mjs');
  const wxCanonicalText = read(wxCanonical);
  const wxMod = await import(pathToFileURL(wxCanonical).href);
  ok(WECHAT_GUARD_SPECIFIER === 'dsh-genzai-sim-agi/wechat-tool-restrict.mjs', '微信守卫说明符 = dsh-genzai-sim-agi/wechat-tool-restrict.mjs');
  ok(wxCanonicalText.includes("from './tool-surface.mjs'") && wxCanonicalText.includes('wechatAllowedToolFor')
    && wxCanonicalText.includes('hiddenToolsFor'), '微信守卫与 src/tool-scope.js 同源（wechatAllowedToolFor/hiddenToolsFor）');
  for (const name of PRESETS.filter(isWechatPreset)) {
    const canonicalRel = path.relative(REPO_ROOT, wxCanonical).replaceAll('\\', '/');
    const shim = path.join(REPO_ROOT, 'dsh', 'agent-presets', name, 'wechat-tool-restrict.mjs');
    const shimText = read(shim);
    ok(shimText.includes(`export * from '../../../${canonicalRel}'`),
      `${name}/wechat-tool-restrict.mjs 是指向唯一实现的 re-export 壳（缺 ../../../${canonicalRel}）`);
    const shimMod = await import(pathToFileURL(shim).href);
    assert.equal(shimMod.apply, wxMod.apply, `${name}: 壳与实现在同一模块实例上`);
    assert.equal(shimMod.name, 'wechat-tool-restrict');
    assert.deepEqual(shimMod.inject, ['tools']);
  }

  // 微信守卫 fail-closed 复检：放行 wx_*/受限 home_*/只读联网；拒 QQ/本地/电脑/列表外工具。
  {
    let wxGuardFn;
    const wxRestricted = [];
    wxMod.apply({
      tools: {
        restrict: ({ deny }) => wxRestricted.push(...deny),
        guard: (fn) => { wxGuardFn = fn; },
      },
      on: () => () => {},
    });
    ok(wxRestricted.includes('pwsh') && wxRestricted.includes('read') && wxRestricted.includes('mcp__genzai__qq_read')
      && wxRestricted.includes('mcp__genzai__bili_cli') && wxRestricted.includes('mcp__genzai__home_work_fs')
      && wxRestricted.includes('cua_run_code') && wxRestricted.includes('office_open'),
      '微信守卫隐藏名单含本地执行/QQ/B站/工作文件/CUA/Office');
    ok(!wxRestricted.includes('mcp__genzai__wx_reply') && !wxRestricted.includes('mcp__genzai__wx_status'), '微信守卫不隐藏自己的 wx_*');
    ok(!wxRestricted.includes('mcp__genzai__home_wechat_note') && !wxRestricted.includes('mcp__genzai__home_inner_state')
      && wxRestricted.includes('ask_user_question') && wxRestricted.includes('todo_write'), 'P74-R22：微信守卫不隐藏放行的 home_*，隐藏/拒绝 ask_user_question/todo_write');
    for (const name of ['mcp__genzai__wx_reply', 'mcp__genzai__wx_status', 'mcp__genzai__home_wechat_note', 'mcp__genzai__home_inner_state',
      'mcp__genzai__web_search']) {
      assert.equal(wxGuardFn({ name }), undefined, `微信守卫应放行 ${name}`);
    }
    for (const name of ['mcp__genzai__qq_read', 'mcp__genzai__qq_send_message', 'mcp__genzai__bili_cli', 'mcp__genzai__video_cli',
      'mcp__genzai__home_qq_note', 'mcp__genzai__home_work_fs', 'mcp__genzai__home_console_say', 'mcp__genzai__home_language_mode',
      'pwsh', 'read', 'write', 'cua_run_code', 'office_open', 'working_directory', 'mcp__paint__paint_image', 'mcp__other__x', '', null, 'ask_user_question', 'todo_write']) {
      assert.equal(typeof wxGuardFn({ name }), 'string', `微信守卫应拒绝 ${String(name)}`);
    }
    ok(true, '微信守卫 fail-closed：wx_*/受限 home_*/只读联网放行；QQ/本地/电脑/未知一律拒');
  }

  // fail-closed 复检（独立于 test-audit-setup-guards.mjs 的那份假 ctx 测试）。
  let guardFn;
  const restricted = [];
  canonicalMod.apply({ tools: { restrict: ({ deny }) => restricted.push(...deny), guard: (fn) => { guardFn = fn; } } });
  ok(restricted.includes('pwsh') && restricted.includes('dev_install_package'), 'restrict 名单含本地执行面与开发注入器工具');
  for (const name of ['mcp__genzai__qq_send_message', 'mcp__genzai__web_fetch']) {
    assert.equal(guardFn({ name }), undefined, `白名单应放行 ${name}`);
  }
  for (const name of ['ask_user_question', 'todo_write']) assert.equal(typeof guardFn({ name }), 'string', `P74-R22：QQ 守卫应拒绝 ${name}`);
  ok(true, '白名单放行 QQ MCP 与无害模型侧工具');
  let deniedAll = true;
  for (const name of ['bash', 'read', 'write', 'dev_future_unknown_tool', 'mcp__other__x', '', null, undefined, 123]) {
    if (typeof guardFn({ name }) !== 'string') deniedAll = false;
  }
  ok(deniedAll, '非法/未知/空工具名一律拒绝（fail-closed）');

  // GENZAI 子系统守卫：main 无本地工具；work 无 QQ/联网；bili 无 QQ。
  const genzaiGuard = path.join(BUNDLE_DIR, 'genzai-tool-restrict.mjs');
  const genzaiMod = await import(pathToFileURL(genzaiGuard).href);
  const guardFor = (profile) => {
    let fn = null;
    const fake = { tools: { restrict: () => {}, guard: (next) => { fn = next; } } };
    genzaiMod.apply(fake, { profile });
    return fn;
  };
  const mainGuard = guardFor('main');
  ok(mainGuard({ name: 'mcp__genzai__home_inner_state' }) === undefined, 'main 守卫放行 home_*');
  ok(typeof mainGuard({ name: 'mcp__genzai__qq_send_message' }) === 'string', 'main 守卫拒绝 qq_*');
  ok(typeof mainGuard({ name: 'pwsh' }) === 'string', 'main 守卫拒绝本地工具');
  const workGuard = guardFor('work');
  ok(workGuard({ name: 'pwsh' }) === undefined, 'work 守卫放行本地工具');
  ok(typeof workGuard({ name: 'mcp__genzai__qq_send_message' }) === 'string', 'work 守卫拒绝 qq_*');
  ok(typeof workGuard({ name: 'mcp__genzai__web_search' }) === 'string', 'work 守卫拒绝联网工具');
  const workSafeGuard = guardFor('work-safe');
  ok(typeof workSafeGuard({ name: 'pwsh' }) === 'string', 'work-safe 守卫拒绝本地 shell');
  ok(typeof workSafeGuard({ name: 'write' }) === 'string', 'work-safe 守卫拒绝内置写文件');
  ok(workSafeGuard({ name: 'mcp__genzai__home_work_fs' }) === undefined, 'work-safe 守卫放行 home_work_fs');
  const workDangerGuard = guardFor('work-danger');
  ok(workDangerGuard({ name: 'pwsh' }) === undefined, 'work-danger 守卫放行本地 shell');
  ok(typeof workDangerGuard({ name: 'mcp__genzai__qq_send_message' }) === 'string', 'work-danger 守卫拒绝 qq_*');
  const biliGuard = guardFor('bili');
  ok(typeof biliGuard({ name: 'read' }) === 'string', 'bili 守卫拒绝本地读');
  ok(typeof biliGuard({ name: 'pwsh' }) === 'string', 'bili 守卫拒绝本地 shell');
  ok(biliGuard({ name: 'mcp__genzai__bili_cli' }) === undefined, 'bili 守卫放行 bili_cli');
  ok(biliGuard({ name: 'mcp__genzai__video_cli' }) === undefined, 'bili 守卫放行 video_cli（P53-R3）');
  ok(mainGuard({ name: 'mcp__genzai__video_cli' }) === undefined, 'main 守卫放行 video_cli（P53-R3）');
  ok(typeof workGuard({ name: 'mcp__genzai__video_cli' }) === 'string', 'work 守卫拒绝 video_cli');
  ok(typeof guardFn({ name: 'mcp__genzai__video_cli' }) === 'string', 'QQ 守卫拒绝 video_cli');
  ok(typeof biliGuard({ name: 'mcp__genzai__qq_send_message' }) === 'string', 'bili 守卫拒绝 qq_*');
  ok(biliGuard({ name: 'mcp__genzai__web_search' }) === undefined, 'bili 守卫放行联网搜索');
}

console.log(failures === 0 ? '\n✅ agent preset patch 契约通过' : `\n❌ ${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
