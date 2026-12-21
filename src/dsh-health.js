// DSH 升级后的健康检查（2026-11-01 用户反馈：升级后 QQ 会话没有 qq_* 工具）。
//
// 两个独立故障面：
//   ① profile 里残留旧的全局 MCP 条目 → 普通会话也会拿到 qq_*，且 P24 迁移没跑完；
//   ② GENZAI bundle 的 preset 没挂 @deepseek-ai/dsh-mcp-client → QQ 会话拿不到工具。
// 这里只做纯判断，读写/DSH 调用由 bridge 做。
import fs from 'node:fs';
import path from 'node:path';

/** 旧全局 MCP 的 loader id；只用于检测“迁移未完成/误挂全局”，不再是期望状态。 */
export const REQUIRED_MCP_IDS = Object.freeze([
  'mcp-genzai', 'mcp-paint',
  'mcp-snowluma', 'mcp-snowluma-host', 'mcp-web-search-safe',
]);

const PRESETS = Object.freeze([
  'qq-chat-v2', 'genzai-main', 'genzai-bili', 'genzai-work', 'genzai-work-safe', 'genzai-work-danger', 'genzai-paint',
]);

function hasId(text, id) {
  return new RegExp(`(^|\\n)\\s*-?\\s*(?:id:\\s*)?${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(text);
}

/** 扫 ~/.dsh/profiles/<name>/cordis.patch.yml：旧全局 MCP 是否已清干净、preset 直连行是否就绪。 */
export function checkProfileMcp(home) {
  const dshHome = path.join(String(home || ''), '.dsh');
  const root = path.join(dshHome, 'profiles');
  const bundleDir = path.join(dshHome, 'plugins', 'dsh-genzai-sim-agi');
  const presetReady = PRESETS.every((preset) => {
    try {
      const text = fs.readFileSync(path.join(bundleDir, 'presets', `${preset}.patch.yml`), 'utf8');
      return text.includes("name: '@deepseek-ai/dsh-mcp-client'") && text.includes('ELECTRON_RUN_AS_NODE');
    } catch {
      return false;
    }
  });

  const profiles = [];
  let names = [];
  try { names = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch {}
  for (const name of names) {
    const file = path.join(root, name, 'cordis.patch.yml');
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const legacy = REQUIRED_MCP_IDS.filter((id) => hasId(text, id)).map((id) => `legacy:${id}`);
    const missing = [...legacy, ...(presetReady ? [] : ['mcp-client'])];
    profiles.push({ name, file, missing, hasSurfcore: /\bsurfcore\b/.test(text) });
  }
  const healthy = profiles.filter((p) => p.missing.length === 0);
  return {
    ok: healthy.length > 0,
    checked: profiles.length,
    healthy: healthy.map((p) => p.name),
    broken: profiles.filter((p) => p.missing.length > 0).map((p) => ({ profile: p.name, missing: p.missing, file: p.file })),
  };
}

/**
 * 会话的 preset 是否与当前配置不一致。
 * 只在「实际值存在且与期望不同」时判为不一致；实际值缺失（旧会话没记录 preset）只告警不动，
 * 避免把一批老会话全删掉。
 */
export function presetMismatch(expected, actual) {
  const want = String(expected ?? '').trim();
  const got = String(actual ?? '').trim();
  if (!want || !got) return false;
  return want !== got;
}
