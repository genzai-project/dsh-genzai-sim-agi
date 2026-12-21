// P24：DSH 健康审计——旧的全局 MCP 应已迁移；GENZAI preset 应直连 @deepseek-ai/dsh-mcp-client。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkProfileMcp, presetMismatch, REQUIRED_MCP_IDS } from '../src/dsh-health.js';
import { readBridgeSource } from './lib/bridge-src.mjs';

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
};

const PRESETS = ['qq-chat-v2', 'genzai-main', 'genzai-bili', 'genzai-work', 'genzai-work-safe', 'genzai-work-danger', 'genzai-paint'];
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-health-'));
try {
  const writeProfile = (name, body) => {
    const dir = path.join(home, '.dsh', 'profiles', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), body, 'utf8');
  };
  const bundleDir = path.join(home, '.dsh', 'plugins', 'dsh-genzai-sim-agi');
  const writePresetBundle = () => {
    fs.mkdirSync(path.join(bundleDir, 'presets'), { recursive: true });
    for (const preset of PRESETS) {
      fs.writeFileSync(path.join(bundleDir, 'presets', `${preset}.patch.yml`),
        "name: '@deepseek-ai/dsh-mcp-client'\nELECTRON_RUN_AS_NODE\n", 'utf8');
    }
  };
  writePresetBundle();

  // 1) 旧全局 MCP 已清、preset 直连行就绪 → 健康
  writeProfile('desktop', '[]\n');
  {
    const r = checkProfileMcp(home);
    ok(r.ok === true && r.checked === 1 && r.healthy.includes('desktop'), '迁移完成 + preset 直连就绪 → 健康', JSON.stringify(r));
  }

  // 2) profile 残留旧全局 MCP → 必须报 legacy
  writeProfile('web', [
    '[]',
    '- insert:',
    '    - id: mcp-snowluma',
    '    - id: mcp-snowluma-host',
    '    - id: mcp-web-search-safe',
  ].join('\n'));
  {
    const r = checkProfileMcp(home);
    ok(r.ok === true, 'desktop 健康时整体不判坏');
    const web = r.broken.find((x) => x.profile === 'web');
    ok(web && ['mcp-snowluma', 'mcp-snowluma-host', 'mcp-web-search-safe'].every((id) => web.missing.includes(`legacy:${id}`)),
      'web 残留三条旧全局 MCP 被列出', JSON.stringify(web));
    ok(web && !web.missing.includes('legacy:mcp-genzai'), '没有误报新 id', JSON.stringify(web));
    ok(REQUIRED_MCP_IDS.includes('mcp-genzai') && REQUIRED_MCP_IDS.includes('mcp-snowluma'),
      '健康检查同时认新 id 与旧 id（旧安装升级仍能被识别）');
  }

  // 3) 只剩坏 profile → ok=false（触发 L2）
  fs.rmSync(path.join(home, '.dsh', 'profiles', 'desktop'), { recursive: true, force: true });
  {
    const r = checkProfileMcp(home);
    ok(r.ok === false && r.checked === 1, '全部 profile 都坏 → ok=false', JSON.stringify(r));
  }

  // 4) 删掉一个 preset 的直连行 → 所有 profile 报 mcp-client
  fs.writeFileSync(path.join(bundleDir, 'presets', 'genzai-main.patch.yml'), '[]\n', 'utf8');
  {
    const r = checkProfileMcp(home);
    ok(r.broken.some((x) => x.missing.includes('mcp-client')), 'preset 缺直连行要报 mcp-client', JSON.stringify(r));
  }

  // 5) 没有 profiles 目录：不能判坏（可能是非标准安装）
  {
    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-health-empty-'));
    const r = checkProfileMcp(emptyHome);
    ok(r.ok === false && r.checked === 0, '没有 profile 时 checked=0（调用方不应据此报警）');
    fs.rmSync(emptyHome, { recursive: true, force: true });
  }

  // 6) preset 一致性：只在双方都有值时判不一致
  ok(presetMismatch('qq-chat-v2', 'qq-chat-v2') === false, 'preset 相同 → 无需重建');
  ok(presetMismatch('qq-chat-v2', 'standard') === true, 'preset 不同 → 重建');
  ok(presetMismatch('qq-chat-v2', '') === false, '旧会话没记录 preset → 不误删');
  ok(presetMismatch('', 'standard') === false, '当前模式没有预设 → 不误删');

  // 7) 接线：桥接必须真的做这两件事
  const bridge = readBridgeSource();
  ok(bridge.includes('checkProfileMcp'), '桥接要检查 profile MCP');
  ok(bridge.includes('auditDshHealth'), '桥接要调用健康审计');
  ok(bridge.includes('presetMismatch(expected, item.agentPreset)'), '按 session 的 agentPreset 判断是否重建');
  ok(bridge.includes('retireSession(key)'), 'preset 不一致要退役会话');
  ok(bridge.includes('dsh-profile-mcp-missing'), '缺 MCP 要写 L2 事件');
  ok(bridge.includes('session-preset-rebuilt'), '重建会话要写事件');
  ok(bridge.includes('setup-dsh.mjs'), '建议里要给出 setup-dsh.mjs 这条下一步');
  ok(bridge.includes('宿主机终端'), '建议要说明在宿主机终端执行（模型没有本地工具）');
  ok(bridge.includes('脚本本身不会重启 DSH'), '要说明 setup 脚本不会自动重启，避免用户以为会话被中断');
  ok(bridge.includes('manualOnly: true'), '事件里标记 manualOnly，便于 UI/调用方区分');

  // 8) 控制台一键修复入口：只显式触发，不自动跑
  const plugin = [
    fs.readFileSync(path.resolve('plugins/dsh-genzai-sim-agi/lib/index.js'), 'utf8'),
    fs.readFileSync(path.resolve('plugins/dsh-genzai-sim-agi/lib/routes/dsh.js'), 'utf8'),
  ].join('\n');
  ok(plugin.includes('dshRepair'), '插件要有 DSH 注册修复接口');
  ok(plugin.includes('DSH_REPAIR_SCRIPT_MISSING'), '缺脚本要给出结构化 code');
  ok(plugin.includes('ELECTRON_RUN_AS_NODE'), '用 Electron 内置 node 跑脚本的兜底');
  ok(!/startup[\s\S]{0,80}dshRepair\(/.test(plugin), '修复不能自动执行（只能点按钮）');
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}

if (failures) { console.error(`\n${failures} 项失败`); process.exit(1); }
console.log('\n✅ dsh-health 通过');
