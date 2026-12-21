#!/usr/bin/env node
/**
 * @file scripts/scan-terminology.mjs
 * @role 用户可见术语扫描：拦截旧称“概览 / 目的机制 / SurfCore / 前代 / 本代 / 旧扩展标识 / 技能组旧显示名”回流
 * @exports scanTerminology, scanTerminologyFiles, TERMINOLOGY_RULES
 * @note 扫描 `src-ui`、宿主 `lib`、用户可见工具提示与当前文档；不扫生成物 `lib/client.js`。
 *       历史路径 `~/.dsh/surfcore`、`/dsh-surfcore/api` 是数据/接口名，永远允许。
 * @ai 改这个文件前：① 允许项只放“历史路径/接口名”，不要为了方便把用户可见词放进来；
 *     ② 新增规则要同时加 test-terminology 的阳性用例；③ 不要扫描生成物 lib/client.js。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..');

export const TERMINOLOGY_RULES = Object.freeze([
  { id: 'overview', pattern: /概览/g, label: '“概览”应改为“开关/总控”' },
  { id: 'purpose', pattern: /目的机制/g, label: '“目的机制”应改为“内心活动/规划”' },
  { id: 'surfcore', pattern: /\bSurfCore\b/g, label: '“SurfCore”应改为“GENZAI”（历史路径/接口名除外）' },
  // 排除“当前代码/当前代”这类误伤；只拦真正在说项目代际的“前代”。
  { id: 'predecessor', pattern: /(?<!当)前代/g, label: '“前代”应改为“前身/旧版/历史”' },
  { id: 'generation', pattern: /本代(?!码)/g, label: '“本代”应改为“当前版本/本项目”' },
  // P76-S8：旧扩展系统退场、技能组七页按拍板更名。只拦明确的代码标识/旧导航三元组，不误伤「扩展能力」「视频生成」「音乐理解」这类正常名词。
  { id: 'extensions', pattern: /\bExtensionsTab\b|\bExtensionHost\b|\bextensionsHandler\b/g, label: '旧扩展页/装载器标识已退场（ExtensionsTab/ExtensionHost）；能力按 docs/CAPABILITY-ADAPTERS.md 接入' },
  { id: 'oldlabels', pattern: /\["(?:video|music|voice|extensions)",\s*"(?:视频|音乐|语音|扩展)"/g, label: '技能组旧显示名（视频/音乐/语音/扩展）应改为 观影/听音/发声 或移除' },
]);

/** 这些片段是历史路径 / 接口名，不是用户可见术语。 */
const ALLOWED_SNIPPETS = Object.freeze([
  '~/.dsh/surfcore',
  '/dsh-surfcore',
  'surfcore/config.json',
  'surfcoreDir',
  'SURFCORE_DIR',
]);

function isAllowedLine(line) {
  return ALLOWED_SNIPPETS.some((snippet) => line.includes(snippet));
}

/**
 * @param {{file:string, text:string}[]} files
 * @returns {{file:string, line:number, term:string, label:string, text:string}[]}
 */
export function scanTerminologyFiles(files) {
  const hits = [];
  for (const item of Array.isArray(files) ? files : []) {
    const lines = String(item?.text ?? '').split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (!line || isAllowedLine(line)) continue;
      for (const rule of TERMINOLOGY_RULES) {
        rule.pattern.lastIndex = 0;
        if (rule.pattern.test(line)) {
          hits.push({
            file: item.file,
            line: index + 1,
            term: rule.id,
            label: rule.label,
            text: line.trim().slice(0, 200),
          });
        }
      }
    }
  }
  return hits;
}

/** 读取目录下所有 .js / .md（不递归隐藏目录），返回扫描结果。 */
export function scanTerminology({ roots = [], extensions = ['.js', '.md'] } = {}) {
  const allowed = new Set(extensions);
  const files = [];
  const skipGenerated = (file) => path.relative(REPO_ROOT, file).replace(/\\/g, '/').endsWith('plugins/dsh-genzai-sim-agi/lib/client.js');
  const walk = (target) => {
    let stat = null;
    try { stat = fs.statSync(target); } catch { return; }
    if (stat.isFile()) {
      if (skipGenerated(target)) return;
      if (!allowed.has(path.extname(target))) return;
      try { files.push({ file: path.relative(REPO_ROOT, target), text: fs.readFileSync(target, 'utf8') }); } catch {}
      return;
    }
    if (!stat.isDirectory()) return;
    let entries = [];
    try { entries = fs.readdirSync(target, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(target, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (skipGenerated(full)) continue;
      if (!allowed.has(path.extname(entry.name))) continue;
      try { files.push({ file: path.relative(REPO_ROOT, full), text: fs.readFileSync(full, 'utf8') }); } catch {}
    }
  };
  for (const root of roots) walk(path.resolve(REPO_ROOT, root));
  return scanTerminologyFiles(files);
}

function main() {
  const args = process.argv.slice(2);
  const includeDocs = args.includes('--with-docs');
  const roots = includeDocs
    ? ['plugins/dsh-genzai-sim-agi/src-ui', 'plugins/dsh-genzai-sim-agi/tools/commands', 'docs', 'plugins/dsh-genzai-sim-agi/README.md', 'README.md']
    : ['plugins/dsh-genzai-sim-agi/src-ui', 'plugins/dsh-genzai-sim-agi/tools/commands'];
  const hits = scanTerminology({ roots });
  if (!hits.length) {
    console.log(`✅ 术语扫描通过（${roots.join(', ')}）`);
    return;
  }
  console.error(`❌ 发现 ${hits.length} 处旧称：`);
  for (const hit of hits.slice(0, 80)) {
    console.error(`   ${hit.file}:${hit.line}  ${hit.label}`);
    console.error(`      ${hit.text}`);
  }
  if (hits.length > 80) console.error(`   …还有 ${hits.length - 80} 处`);
  process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
