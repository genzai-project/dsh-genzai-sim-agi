/**
 * @file src/data-inventory.js
 * @role 「我的数据」清单：哪些东西存在哪、多大、能不能导出/删除、会不会进发布包
 * @exports DATA_GROUPS, collectGroupFiles, collectAllFiles, buildInventory, summarizeFiles
 * @depends node:fs, node:path
 * @note 这是数据边界的**唯一清单**：安全页展示、导出/归档、发布隔离门禁都读它，
 *       不要在别处再写一份"哪些文件算用户数据"。
 * @ai 改这里前：① 新增数据目录/文件必须同时更新 docs/DATA-BOUNDARY.md 与发布排除表；
 *     ② `protected: true` 的组不允许归档删除（审计/安全模式），也不允许被发布包带出去；
 *     ③ 遍历要封顶（文件数/深度），别让一个巨大目录把页面拖死。
 *     ④ P16 起根只有三个：data（用户数据根）、state（桥接运行态，通常 = data/state）、
 *        program（程序目录，只剩角色示例/资源，不再有用户配置）。
 */
import fs from 'node:fs';
import path from 'node:path';

export const MAX_FILES_PER_GROUP = 20000;
export const MAX_WALK_DEPTH = 8;

/**
 * 数据分组。`where` 里的路径相对于 roots：
 *   data    → 用户数据根（`<程序目录>/data`，或门牌号指向的位置）
 *   state   → 桥接运行态（正常就是 `<data>/state`）
 *   program → 程序目录（只剩代码/资源/角色示例；不再是数据位置）
 */
export const DATA_GROUPS = Object.freeze([
  {
    id: 'config',
    label: '配置与凭据',
    description: '插件配置、桥接配置、B站配置、凭据文件、额度与更新记录。导出时会脱敏密钥字段。',
    risk: 'high',
    protected: false,
    publishExcluded: true,
    items: [
      { root: 'data', path: 'config.json', kind: 'file' },
      { root: 'data', path: 'bridge.json', kind: 'file' },
      { root: 'data', path: 'bili.config.json', kind: 'file' },
      { root: 'data', path: 'token-keys.json', kind: 'file' },
      { root: 'data', path: 'token-budget.json', kind: 'file' },
      { root: 'data', path: 'updates.json', kind: 'file' },
      { root: 'data', path: 'updates-pending.json', kind: 'file' },
      { root: 'data', path: 'alignments.json', kind: 'file' },
      { root: 'data', path: 'align-candidates.json', kind: 'file' },
      { root: 'data', path: 'extensions.json', kind: 'file' },
      { root: 'data', path: 'hard-boundary.md', kind: 'file' },
    ],
  },
  {
    id: 'characters',
    label: '角色与角色卡',
    description: '角色目录（角色卡/内心/技巧/提示词覆盖/存档）。程序里的 roles/ 只是示例，不算用户数据。',
    risk: 'high',
    protected: false,
    publishExcluded: true,
    items: [{ root: 'data', path: 'characters', kind: 'dir' }],
  },
  {
    id: 'memory',
    label: '四层记忆',
    description: '短时/长时/关键记忆与记忆卡、跨平台记忆文件。',
    risk: 'high',
    protected: false,
    publishExcluded: true,
    items: [{ root: 'data', path: 'memory', kind: 'dir' }],
  },
  {
    id: 'conversations',
    label: '会话与对话状态',
    description: 'QQ/B站/主循环/工作的会话映射、对话上下文、表情与身份锚点。',
    risk: 'high',
    protected: false,
    publishExcluded: true,
    items: [
      { root: 'state', path: 'social-v2.json', kind: 'file' },
      { root: 'state', path: 'sessions.json', kind: 'file' },
      { root: 'state', path: 'current-role.json', kind: 'file' },
      { root: 'state', path: 'agents', kind: 'dir' },
      { root: 'state', path: 'qq-agents', kind: 'dir' },
      { root: 'state', path: 'bili-agents', kind: 'dir' },
      { root: 'state', path: 'main-agents', kind: 'dir' },
      { root: 'state', path: 'stickers.json', kind: 'file' },
      { root: 'state', path: 'owner-presence.json', kind: 'file' },
      { root: 'state', path: 'self-identity.json', kind: 'file' },
      { root: 'state', path: 'mode.json', kind: 'file' },
      { root: 'state', path: 'outbox.json', kind: 'file' },
      { root: 'state', path: 'preset-fingerprint.json', kind: 'file' },
      { root: 'state', path: 'model-status.json', kind: 'file' },
    ],
  },
  {
    id: 'logs',
    label: '运行日志与审计',
    description: '插件/桥接日志、工具调用记录、闸门与安全审计。默认只记事件，不记聊天原文。',
    risk: 'medium',
    protected: false,
    publishExcluded: true,
    items: [
      { root: 'data', path: 'plugin.log', kind: 'file' },
      { root: 'data', path: 'bridge-supervisor.log', kind: 'file' },
      { root: 'data', path: 'audit.jsonl', kind: 'file' },
      { root: 'data', path: 'gate-events.jsonl', kind: 'file' },
      { root: 'data', path: 'gate-events-ack.json', kind: 'file' },
      { root: 'data', path: 'context-telemetry-plugin.jsonl', kind: 'file' },
      { root: 'data', path: 'voice-errors.log', kind: 'file' },
      { root: 'state', path: 'bridge.log', kind: 'file' },
      { root: 'state', path: 'bridge.log.1', kind: 'file' },
      { root: 'state', path: 'qq-activity.log', kind: 'file' },
      { root: 'state', path: 'qq-activity.log.1', kind: 'file' },
      { root: 'state', path: 'tool-calls.jsonl', kind: 'file' },
      { root: 'state', path: 'tool-calls.jsonl.1', kind: 'file' },
      { root: 'state', path: 'context-telemetry-bridge.jsonl', kind: 'file' },
      { root: 'state', path: 'owner-audit.jsonl', kind: 'file' },
      { root: 'state', path: 'apply-update.log', kind: 'file' },
    ],
  },
  {
    id: 'usage',
    label: '用量与账单',
    description: 'token 用量、额度、账单与遥测汇总。',
    risk: 'low',
    protected: false,
    publishExcluded: true,
    items: [
      { root: 'data', path: 'token-usage-state.json', kind: 'file' },
      { root: 'data', path: 'token-usage-daily.json', kind: 'file' },
      { root: 'data', path: 'token-alert.json', kind: 'file' },
      { root: 'data', path: 'billing', kind: 'dir' },
      { root: 'state', path: 'token-usage.jsonl', kind: 'file' },
    ],
  },
  {
    id: 'music',
    label: '音乐曲库',
    description: '音乐标签缓存（可重建）+ 听懂笔记/识曲缓存（用户内容，别整删）；旧 data/video/music 保留回退。',
    risk: 'medium',
    protected: false,
    publishExcluded: true,
    items: [{ root: 'data', path: 'music', kind: 'dir' }],
  },
  {
    id: 'backups',
    label: '备份与迁移',
    description: '写前备份、角色快照、迁移备份与旧密钥隔离区。确认新版可用后再归档。',
    risk: 'medium',
    protected: false,
    publishExcluded: true,
    items: [
      { root: 'data', path: 'backups', kind: 'dir' },
      { root: 'state', path: 'secret-migrations', kind: 'dir' },
      { root: 'state', path: 'secret-backup-quarantine', kind: 'dir' },
    ],
  },
  {
    id: 'cache',
    label: '缓存（可重建）',
    description: '模型目录、动态缓存、更新暂存、运行时临时文件；删掉会自己长回来。',
    risk: 'low',
    protected: false,
    publishExcluded: true,
    items: [
      { root: 'data', path: 'model-catalog-cache.json', kind: 'file' },
      { root: 'data', path: 'staging', kind: 'dir' },
      { root: 'data', path: 'updates-applied', kind: 'dir' },
      { root: 'data', path: 'runtime', kind: 'dir' },
      { root: 'data', path: 'shots', kind: 'dir' },
      { root: 'data', path: 'video', kind: 'dir' },
      { root: 'data', path: 'pet', kind: 'dir' },
      { root: 'state', path: 'bili-dynamics-cache.json', kind: 'file' },
      { root: 'state', path: 'voice-tts', kind: 'dir' },
    ],
  },
  {
    id: 'security',
    label: '安全模式与审计',
    description: '开发者模式、临时放行、日志内容开关、安全事件。可以被导出，但不能被「删除我的数据」清掉。',
    risk: 'medium',
    protected: true,
    publishExcluded: true,
    items: [
      { root: 'state', path: 'security-mode.json', kind: 'file' },
      { root: 'state', path: 'security-events.jsonl', kind: 'file' },
      { root: 'state', path: 'privacy-mode.json', kind: 'file' },
    ],
  },
]);

function rootOf(roots, name) {
  const dir = String(roots?.[name] ?? '').trim();
  return dir;
}

/**
 * 把某个组展开成真实文件列表（目录递归，带封顶）。
 * @param {string} groupId
 * @param {{data?:string, state?:string, program?:string}} roots
 * @returns {Array<{path:string, base:string, rel:string, group:string, bytes:number, mtimeMs:number}>}
 */
export function collectGroupFiles(groupId, roots) {
  const group = DATA_GROUPS.find((item) => item.id === groupId);
  if (!group) return [];
  const out = [];
  const push = (base, full, bytes, mtimeMs) => {
    if (out.length >= MAX_FILES_PER_GROUP) return;
    out.push({ path: full, base, rel: path.relative(base, full).split(path.sep).join('/'), group: group.id, bytes, mtimeMs });
  };
  const walk = (base, dir, depth) => {
    if (depth > MAX_WALK_DEPTH || out.length >= MAX_FILES_PER_GROUP) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (out.length >= MAX_FILES_PER_GROUP) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(base, full, depth + 1); continue; }
      if (!entry.isFile()) continue;
      try {
        const st = fs.statSync(full);
        push(base, full, st.size, st.mtimeMs);
      } catch {}
    }
  };
  for (const item of group.items) {
    const base = rootOf(roots, item.root);
    if (!base) continue;
    const full = path.join(base, item.path);
    if (item.kind === 'dir') {
      // rel 相对 root（含 item.path），这样导出/归档时不会把不同目录下的同名文件混在一起。
      walk(base, full, 0);
      continue;
    }
    try {
      const st = fs.statSync(full);
      if (st.isFile()) push(base, full, st.size, st.mtimeMs);
    } catch {}
  }
  return out;
}

/** 把文件列表汇总成 {files, bytes, updatedAt}。 */
export function summarizeFiles(files) {
  let bytes = 0;
  let updatedAt = 0;
  for (const file of files) {
    bytes += Number(file.bytes) || 0;
    updatedAt = Math.max(updatedAt, Number(file.mtimeMs) || 0);
  }
  return { files: files.length, bytes, updatedAt: updatedAt ? new Date(updatedAt).toISOString() : '' };
}

/**
 * 生成给页面/接口用的清单。
 * @param {{roots:object, maskPath?:(value:string)=>string, groupIds?:string[]}} options
 */
export function buildInventory({ roots, maskPath = (value) => String(value ?? ''), groupIds = null } = {}) {
  const wanted = Array.isArray(groupIds) && groupIds.length ? new Set(groupIds) : null;
  const groups = [];
  for (const group of DATA_GROUPS) {
    if (wanted && !wanted.has(group.id)) continue;
    const files = collectGroupFiles(group.id, roots);
    const summary = summarizeFiles(files);
    groups.push({
      id: group.id,
      label: group.label,
      description: group.description,
      risk: group.risk,
      protected: group.protected === true,
      publishExcluded: group.publishExcluded === true,
      ...summary,
      // 只给脱敏后的位置（通常是 2–4 个根），不列每个文件，页面也不需要。
      locations: group.items
        .map((item) => {
          const base = rootOf(roots, item.root);
          return base ? maskPath(path.join(base, item.path)) : '';
        })
        .filter(Boolean),
    });
  }
  return { generatedAt: new Date().toISOString(), groups };
}

/** 所有组的所有文件（发布隔离门禁用）。 */
export function collectAllFiles(roots) {
  return DATA_GROUPS.flatMap((group) => collectGroupFiles(group.id, roots));
}
