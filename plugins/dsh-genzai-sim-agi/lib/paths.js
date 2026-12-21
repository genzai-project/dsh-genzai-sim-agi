/**
 * @file lib/paths.js
 * @role 路径与运行环境解析的**唯一入口**（程序根 / 数据根 / 两份配置 / 记忆文件）
 * @exports PLUGIN_ROOT, HOME, DSH_HOME, DATA_HOME, SURFCORE_DIR, STATE_DIR, BACKUP_DIR, MEMORY_DIR, AUDIT_LOG, UNIFIED_FILE, ALIGN_FILE, CANDIDATE_FILE, PLUGIN_LOG, maskPath, displayProgramPath …
 * @depends node-path.js, ../../../src/data-home.js
 * @note 数据根不是这里算的：`src/data-home.js` 才是唯一解析器（env → 门牌号 → data 标记 → 旧布局）。
 * @ai 改路径前：① 先看 @role；② 数据根/程序根只从 data-home 取，不要在这里再拼 `.dsh/surfcore`；
 *     ③ 行为变化要同步 docs/ 与对应 test-*.mjs；④ 不许把密钥写进日志/错误信息。
 */
/**
 * 路径与运行环境解析（合体插件唯一入口）。
 *
 * 关键点：插件可能以 link:（junction）方式装进 DSH profile。Node 对目录 junction
 * 通常会把 import.meta.url 解析到真实路径，但不能假设；程序根由 data-home 的候选探针解析。
 *
 * P16 起，用户数据可能已经搬进 `<程序目录>/data`；这里只做“取现成结果 + 导出别名”，
 * 判断逻辑一律在 src/data-home.js。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findNodeExe } from '../../../src/node-path.js';
import { resolveDataHome, dataPaths, maskDataHome, userHome } from '../../../src/data-home.js';

export { findNodeExe };

export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const HOME = userHome();
export const DSH_HOME = process.env.DSH_HOME || path.join(HOME, '.dsh');

/** 程序根候选（junction 下的插件目录会用得到），顺序由 data-home 统一决定。 */
const ROOT_CANDIDATES = [
  path.resolve(PLUGIN_ROOT, '..', '..'),
  path.resolve(PLUGIN_ROOT, '..', '..', '..'),
].filter(Boolean);

/** 数据根解析结果（含 source/layout/migratedFrom）；诊断页要显示它。 */
export const DATA_HOME_INFO = resolveDataHome({ extraCandidates: ROOT_CANDIDATES });
/** 全部实际路径（唯一来源）。 */
export const PATHS = dataPaths(DATA_HOME_INFO);

/** 程序根（只有代码/示例/资源）。旧名 QQBOT_ROOT 保留。 */
export const QQBOT_ROOT = PATHS.program;
/** 用户数据根：迁移前是 `~/.dsh/surfcore`，迁移后是 `<程序目录>/data`。 */
export const DATA_HOME = PATHS.home;
/** 数据根的新名字（与桥接侧 naming 对齐）。 */
export const DATA_ROOT = DATA_HOME;
/** @deprecated 旧名，语义是“用户数据根”；新代码用 DATA_ROOT。 */
export const SURFCORE_DIR = DATA_ROOT;
/**
 * @deprecated 这个别名历史上有两种含义（插件侧=数据根，桥接侧=运行态）。
 * 插件内部一律改用 DATA_HOME；保留只为历史 import 不炸（旧扩展装载器已退场）。
 */
export const STATE_DIR = DATA_HOME;

export const BACKUP_DIR = PATHS.backups;
export const MEMORY_DIR = PATHS.memory;
export const AUDIT_LOG = path.join(DATA_HOME, 'audit.jsonl');
export const UNIFIED_FILE = PATHS.pluginConfig;
export const ALIGN_FILE = path.join(DATA_HOME, 'alignments.json');
export const CANDIDATE_FILE = path.join(DATA_HOME, 'align-candidates.json');
/** 所有系统共用的硬边界正文（P18-R4）；缺失时 preset-runtime 回落仓库默认。 */
export const HARD_BOUNDARY_FILE = path.join(DATA_HOME, 'hard-boundary.md');
export const PLUGIN_LOG = path.join(DATA_HOME, 'plugin.log');
export const BRIDGE_SUPERVISOR_LOG = path.join(DATA_HOME, 'bridge-supervisor.log');

/** 桥接配置：旧布局在程序根 config.json，新布局在 `<data>/bridge.json`。 */
export const QQ_CONFIG = PATHS.bridgeConfig;
export const QQ_CONFIG_EXAMPLE = PATHS.bridgeConfigExample;
/** 桥接运行态：旧布局 `<程序目录>/state`，新布局 `<data>/state`。 */
export const QQ_STATE_DIR = PATHS.state;
export const QQ_PERSONA_DIR = PATHS.roles;
// 新用户没配置 persona.file 时的兜底路径；已有 roles/*.md 时由 resolvePersonaFile() 自动发现。
export const DEFAULT_PERSONA_FILE = path.join(QQ_PERSONA_DIR, '角色卡.md');
export const QQ_ALIGNMENT_BRIEF = path.join(QQ_STATE_DIR, 'alignment-brief.md');
export const QQ_LOCK_FILE = path.join(QQ_STATE_DIR, 'bridge.lock');
// B站数据也收进 GENZAI 自己的状态目录，和 QQ 共用同一个数据根。
export const BILI_DIR = PATHS.bili;
// 和 tools/lib/config.mjs 共用同一优先级，避免“设置页写 A、daily 读 B”。
export const BILI_CONFIG = process.env.SURFCORE_BILI_CONFIG || PATHS.biliConfig;
export const BILI_CRED = path.join(BILI_DIR, 'credentials.json');
// 主人（用户本人）的 B站 凭据：只用于「一键抓取偏好」的只读扫描，绝不用于发评论/动态。
// 单独一个文件，避免和鱼自己的 cookie 混在一起（身份串号是事故）。
export const OWNER_BILI_CRED = path.join(BILI_DIR, 'owner-credentials.json');
export const BILI_AI_DIR = BILI_DIR;
export const BILI_TOOLS_DIR = path.join(PLUGIN_ROOT, 'tools');
export const BILI_MJS = path.join(BILI_TOOLS_DIR, 'bili.mjs');
export const BILI_ALIGNMENT_FILE = path.join(MEMORY_DIR, 'alignment-for-bili.md');

export const PLATFORM_DIR = path.join(PLUGIN_ROOT, 'platforms');

export function ensureDirs() {
  for (const dir of [DATA_HOME, BACKUP_DIR, MEMORY_DIR, QQ_STATE_DIR, BILI_DIR, PATHS.pet, PATHS.runtime]) {
    try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  }
}

/** 真 node.exe（Electron 的 process.execPath 是 Harness.exe，跑不了部分脚本）。 */
/** 统一从 src/node-path.js 解析（含 DSH Desktop 安装目录）。 */

/**
 * 把绝对路径里的人名/数据根换成占位符（日志与接口用）。
 * @param {string} input
 */
export function maskPath(input) {
  return maskDataHome(input, { home: DATA_HOME, program: QQBOT_ROOT, dshHome: DSH_HOME });
}

/** 界面上的程序根称呼（Q4B：中文说法，不泄露 Windows 用户名）。 */
const PROGRAM_LABEL = '程序目录';

/**
 * 显示用路径格式化（P79-S2 Q4B）：程序根换成「程序目录」，数据根仍按原脱敏规则。
 *
 * 只给页面/卡片这类「看得见的路径」用；日志与接口脱敏继续用 `maskPath`（`$GENZAI_PROGRAM` 等
 * 占位符是给机器/日志看的，不该甩到主人眼前）。顺序很重要：先脱数据根（它通常就在程序根下面），
 * 再换程序根，否则 `<程序目录>/data` 会先被程序根吃掉，数据根本身就漏出来了。
 *
 * @param {string} input
 * @param {{home?:string, program?:string, dshHome?:string}} ctx 测试/夹具可覆盖根路径
 */
export function displayProgramPath(input, ctx = {}) {
  let text = String(input ?? '');
  const home = ctx.home || DATA_HOME;
  const program = ctx.program || QQBOT_ROOT;
  const dsh = ctx.dshHome || DSH_HOME;
  try {
    if (home) text = text.split(home).join('$GENZAI_DATA');
    if (program) text = text.split(program).join(PROGRAM_LABEL);
    if (dsh) text = text.split(dsh).join('$DSH_HOME');
    text = text.replace(/[A-Za-z]:\\Users\\[^\\/]+/g, '%USERPROFILE%');
  } catch {}
  return text;
}
