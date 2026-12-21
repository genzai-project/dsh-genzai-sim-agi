// P28-R3：当前入口文档同步——只钉“现在”的事实，不再钉历史阶段。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));

let failures = 0;
function ok(cond, label) {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}`); }
}

const index = read('docs/README.md');
ok(index.includes('SESSION-BRIEF.md') && index.includes('FILE-MAP.md') && index.includes('_work/plans'), 'docs/README 索引到交接/文件地图/工作区计划');

const brief = read('docs/SESSION-BRIEF.md');
// P61-R4：BRIEF 压到 ≤8KB，只留「现在/下一步/未验/最近提交 + 指针」，不再列各代 P4x 细节。
ok(brief.includes('_work/plans') && brief.includes('ROUNDS'), 'SESSION-BRIEF 指向轮次台账与工作区计划');
ok(!brief.includes('P14-R5'), 'SESSION-BRIEF 不再留 P14 历史节');

const rounds = read('docs/ROUNDS.md');
// P62-R15：仓库只留最近两代（P61/P62）；P36–P60 移到工作区 _work/ROUNDS-ARCHIVE.md，原地留指针。
ok(rounds.includes('| P62-R15 |') && rounds.includes('| P61-R21 |') && rounds.includes('P36–P60') && rounds.includes('ROUNDS-ARCHIVE.md'), 'ROUNDS 只留最近两代（P61/P62）+ 历史指针（P36–P60 在工作区）');
ok(!rounds.includes('| P60-R1 |'), 'ROUNDS 不再列 P60 逐轮（已归档）');
ok(!rounds.includes('| P14-R1 |'), 'ROUNDS 不再列 P14 逐轮');

const settings = read('docs/GENZAI-SETTINGS.md');
ok(settings.includes('_work/plans/') && !settings.includes('P27-PLAN.md') && !settings.includes('P26-PLAN.md'), 'GENZAI-SETTINGS 计划指针指工作区 _work/plans');
ok(settings.includes('P30（2026-11-26 起）') || settings.includes('P30 已通过'), 'GENZAI-SETTINGS 写 P30 状态');

const architecture = read('docs/ARCHITECTURE.md');
ok((architecture.includes('六个面') || architecture.includes('五个面')) && architecture.includes('安全') && architecture.includes('同机'), 'ARCHITECTURE 写各面一体/安全/同机（P73-S2 六面口径）');
// P61-R3：稳定层不再写死门禁数字（「644/644」这种未实测口径已删），改为指向状态页。
ok(/全量门禁（口径与最新实测见 PROJECT-STATE\.md/.test(architecture), 'ARCHITECTURE 不写死门禁数字，指向 PROJECT-STATE');

const fileMap = read('docs/FILE-MAP.md');
// P73-S2：registry 40 / 118 段（P73 之前是 39 / 100 段；P55 之前是 38 / 111 段）。
ok(fileMap.includes('registry **40**') && fileMap.includes('**118 段**'), 'FILE-MAP 写 registry 40 / 118 段');
ok(fileMap.includes('relay-policy.js') && fileMap.includes('integrity.js'), 'FILE-MAP 写 relay 与完整性模块');
ok(fileMap.includes('check-legacy-runtime.mjs'), 'FILE-MAP 写同机检查脚本');

const dataHome = read('docs/DATA-HOME.md');
ok(dataHome.includes('同机与旧版共存'), 'DATA-HOME 写同机共存');

const security = read('docs/SECURITY.md');
ok((security.includes('不能证明') || security.includes('不能说明')) && security.includes('文件指纹'), 'SECURITY 写能/不能证明');

ok(!exists('docs/P40-PLAN.md') && !exists('docs/P39-PLAN.md') && !exists('docs/P38-PLAN.md') && !exists('docs/P48-PLAN.md'), '开发计划已移出 docs（工作区 _work/plans）');
ok(!exists('docs/P27-PLAN.md') && !exists('docs/P26-PLAN.md'), '旧计划已移出仓库');
ok(exists('docs/cases/README.md') && exists('docs/cases/_TEMPLATE.md'), 'cases 索引与模板存在');

if (failures) {
  console.error(`\n❌ test-p23-doc-sync 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p23-doc-sync 通过');
