// 数据搬迁器（P16-R2）：预演不改、apply 校验、verify、revert、relocate、桥接占用、冲突合并。
// 全部在临时目录里跑；只建 junction（Windows 免管理员），绝不碰真实 ~/.dsh。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildPlan, formatPlan, applyMigration, verifyMigration, revertMigration, finishMigration, relocateDataHome,
  listFiles, bridgeRunning,
} from './migrate-data-home.mjs';
import { MARKER_FILE, LOCATOR_FILE, readMarker, readLocator } from '../src/data-home.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}
function throwsCode(fn, code, label) {
  try {
    fn();
  } catch (error) {
    ok(error?.code === code, label, `实际 code=${error?.code} message=${error?.message}`);
    return;
  }
  ok(false, label, '没有抛错');
}

/** 带 junction 的临时目录不能用 rmSync 直接删（Windows EPERM）；先拆链接。 */
function removeTree(root) {
  const walk = (dir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      try {
        if (fs.lstatSync(full).isSymbolicLink()) { fs.unlinkSync(full); continue; }
      } catch {}
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(root);
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

function makeFixture(label = 'a') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-migrate-${label}-`));
  const program = path.join(tmp, '程序 目录');
  const dsh = path.join(tmp, 'dsh');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(path.join(program, 'src'), { recursive: true });
  fs.mkdirSync(dsh, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  write(path.join(program, 'package.json'), '{"name":"genzai-test"}\n');
  write(path.join(program, 'src', 'bridge.js'), '// fixture\n');
  write(path.join(program, 'config.json'), JSON.stringify({ dsh: {}, snowluma: { accessToken: 'dpapi:v1:fixture' } }));
  write(path.join(program, 'state', 'sessions.json'), '{"program":true}\n');
  write(path.join(program, 'state', 'bridge.log'), 'bridge log\n');
  write(path.join(program, 'state', 'qq-agents', 'x', 'f.json'), '{}\n');
  write(path.join(program, 'state', 'social-v2.json'), '{"from":"program"}\n');

  const surf = path.join(dsh, 'surfcore');
  write(path.join(surf, 'config.json'), '{"version":1,"plugin":true}\n');
  write(path.join(surf, 'bili.config.json'), '{"owner":{"mid":""}}\n');
  write(path.join(surf, 'plugin.log'), 'plugin log\n');
  write(path.join(surf, 'token-usage-state.json'), '{"used":1}\n');
  write(path.join(surf, 'characters', 'char-1', 'character-card.json'), '{"values":{}}\n');
  write(path.join(surf, 'characters', 'current.json'), '{"id":"char-1"}\n');
  write(path.join(surf, 'memory', 'memory-card.json'), '{}\n');
  write(path.join(surf, 'backups', 'old.json'), '{}\n');
  write(path.join(surf, 'state', 'social-v2.json'), '{"from":"legacy"}\n');
  fs.mkdirSync(path.join(surf, 'state', 'bili-agents'), { recursive: true });

  const env = { DSH_HOME: dsh, USERPROFILE: home, HOME: home };
  return { tmp, program, dsh, home, surf, env };
}

// ═══ 1. 预演：只读、数字对、不创建 ══════════════════════════════════
{
  const fx = makeFixture('plan');
  try {
    const plan = buildPlan({ programRoot: fx.program, env: fx.env });
    ok(plan.currentLayout === 'legacy', '预演识别旧布局');
    ok(plan.blocked === '', '有旧数据时预演不拦', plan.blockedReason);
    ok(plan.targetRoot === path.join(fx.program, 'data'), '目标目录是 data/');
    ok(plan.sources.length === 3, `三类来源（实际 ${plan.sources.length}）`);
    const legacy = plan.sources.find((item) => item.kind === 'legacy');
    ok(legacy.files === 9, `旧数据根文件数（实际 ${legacy.files}）`);
    const state = plan.sources.find((item) => item.kind === 'program-state');
    ok(state.files === 4, `程序运行态文件数（实际 ${state.files}）`);
    const config = plan.sources.find((item) => item.kind === 'bridge-config');
    ok(config.files === 1 && config.to.endsWith('bridge.json'), '桥接配置单文件 → bridge.json');
    ok(plan.steps.length >= 6, '步骤清单完整');
    ok(plan.conflicts.includes('state/social-v2.json'), '能识别 state 同名冲突');
    ok(plan.bridgeRunning === false, '桥接未运行');
    ok(!fs.existsSync(path.join(fx.program, 'data')), '预演不创建 data/');
    ok(!fs.existsSync(plan.targetPartial), '预演不创建 data.partial-*');
    const text = formatPlan(plan);
    ok(text.includes('数据搬迁预演') && text.includes('目标数据'), '预演文本有标题和目标');
    ok(!text.includes('⛔'), '预演文本没有拦截字样');
  } finally {
    removeTree(fx.tmp);
  }
}

// ═══ 2. 桥接在跑 / 没有旧数据 / 已经搬过 ═══════════════════════════
{
  const fx = makeFixture('blocked');
  try {
    write(path.join(fx.program, 'state', 'bridge.lock'), '999999\n');
    ok(bridgeRunning(path.join(fx.program, 'state')) === true, 'bridge.lock 存在算在跑');
    const plan = buildPlan({ programRoot: fx.program, env: fx.env });
    ok(plan.bridgeRunning === true, '预演能标出桥接在跑');
    throwsCode(() => applyMigration(plan, { log: () => {} }), 'BRIDGE_RUNNING', '桥接在跑时 apply 必须拒绝');
    ok(!fs.existsSync(path.join(fx.program, 'data')), '被拒绝后没有创建 data/');
  } finally {
    removeTree(fx.tmp);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-migrate-empty-'));
  try {
    fs.mkdirSync(path.join(tmp, 'program', 'src'), { recursive: true });
    write(path.join(tmp, 'program', 'src', 'bridge.js'), '// fixture\n');
    const plan = buildPlan({ programRoot: path.join(tmp, 'program'), env: { DSH_HOME: path.join(tmp, 'dsh'), USERPROFILE: tmp } });
    ok(plan.blocked === 'NO_SOURCE', '没有旧数据时预演拦下', plan.blocked);
  } finally {
    removeTree(tmp);
  }
}

// ═══ 3. 真搬：产物、冲突、标记、报告 ════════════════════════════════
{
  const fx = makeFixture('apply');
  try {
    const plan = buildPlan({ programRoot: fx.program, env: fx.env });
    const data = path.join(fx.program, 'data');
    const report = applyMigration(plan, { log: () => {} });
    ok(fs.existsSync(path.join(data, MARKER_FILE)), 'data 里有布局标记');
    const marker = readMarker(data);
    ok(marker.version === 1, '标记版本 1');
    ok(marker.migratedFrom === fx.surf, '标记记住旧数据根');
    ok(marker.stateRenamedTo.endsWith('state.pre-migration-' + marker.stateRenamedTo.split('state.pre-migration-')[1]), '标记记住旧 state');
    ok(fs.existsSync(path.join(data, 'bridge.json')), '桥接配置落到 data/bridge.json');
    ok(fs.readFileSync(path.join(data, 'bridge.json'), 'utf8').includes('dpapi:v1:fixture'), '桥接配置内容一致');
    ok(!fs.existsSync(path.join(fx.program, 'config.json')), '程序根不再有 config.json');
    ok(fs.existsSync(path.join(data, 'characters', 'char-1', 'character-card.json')), '角色文件搬进来了');
    ok(fs.existsSync(path.join(data, 'memory', 'memory-card.json')), '记忆文件搬进来了');
    ok(fs.existsSync(path.join(data, 'state', 'sessions.json')), '桥接运行态合并进 data/state');
    ok(fs.readFileSync(path.join(data, 'state', 'social-v2.json'), 'utf8').includes('program'), '冲突时保留程序根那份');
    const legacyCopies = fs.readdirSync(path.join(data, 'state')).filter((name) => name.startsWith('social-v2.json.from-legacy-'));
    ok(legacyCopies.length === 1, '旧布局那份改名留档', legacyCopies.join(','));
    ok(fs.readFileSync(path.join(data, 'state', legacyCopies[0]), 'utf8').includes('legacy'), '留档是旧布局内容');
    ok(fs.lstatSync(fx.surf).isSymbolicLink(), '旧数据根变成 junction');
    ok(fs.realpathSync(fx.surf).toLowerCase() === fs.realpathSync(data).toLowerCase(), 'junction 指向 data');
    ok(fs.lstatSync(path.join(fx.program, 'state')).isSymbolicLink(), '程序 state 变成 junction');
    ok(fs.realpathSync(path.join(fx.program, 'state')).toLowerCase() === fs.realpathSync(path.join(data, 'state')).toLowerCase(), 'state junction 指向 data/state');
    ok(fs.existsSync(marker.legacyRenamedTo), '旧数据目录改名保留');
    ok(fs.existsSync(marker.stateRenamedTo), '旧 state 改名保留');
    ok(report.copied.files === 9 && report.copied.bytes > 0, '报告有复制数量与字节');
    ok(report.merged.some((item) => item.conflict === true), '报告记录冲突');
    ok(fs.existsSync(path.join(data, 'backups', path.basename(path.dirname(marker.report)), 'migration-report.json')), '报告落在 data/backups/pre-migration-*');
    ok(fs.existsSync(path.join(data, 'backups', path.basename(path.dirname(marker.report)), 'config.json')), '旧桥接配置也留了备份');

    // verify
    const verify = verifyMigration({ programRoot: fx.program, env: fx.env });
    ok(verify.ok === true, '搬完自检通过', JSON.stringify(verify.checks.filter((c) => !c.ok)));
    ok(verify.checks.some((c) => c.id === 'legacy-junction' && c.ok), '自检覆盖旧根 junction');
    ok(verify.checks.some((c) => c.id === 'report-verification' && c.ok), '自检覆盖报告结论');

    // 再搬一次 → ALREADY_MIGRATED
    const again = buildPlan({ programRoot: fx.program, env: fx.env });
    ok(again.blocked === 'ALREADY_MIGRATED', '第二次预演识别已迁移');
    throwsCode(() => applyMigration(again, { log: () => {} }), 'ALREADY_MIGRATED', '第二次 apply 必须拒绝');

    // 回滚
    const reverted = revertMigration({ programRoot: fx.program, env: fx.env, log: () => {} });
    ok(reverted.ok === true, '回滚成功');
    ok(!fs.existsSync(fx.surf) || !fs.lstatSync(fx.surf).isSymbolicLink(), '回滚后旧根不再是 junction');
    ok(fs.existsSync(path.join(fx.surf, 'config.json')), '回滚后旧数据根恢复');
    ok(fs.readFileSync(path.join(fx.surf, 'characters', 'char-1', 'character-card.json'), 'utf8').includes('values'), '回滚后角色文件在');
    ok(fs.existsSync(path.join(fx.program, 'config.json')), '回滚后桥接配置回程序根');
    ok(!fs.lstatSync(path.join(fx.program, 'state')).isSymbolicLink(), '回滚后 state 是真实目录');
    ok(fs.readFileSync(path.join(fx.program, 'state', 'sessions.json'), 'utf8').includes('program'), '回滚后 state 内容完整');
    ok(!fs.existsSync(data), '回滚后 data 改名保留');
    ok(fs.readdirSync(fx.program).some((name) => name.startsWith('data.unused-')), '回滚留下 data.unused-*');
    const after = buildPlan({ programRoot: fx.program, env: fx.env });
    ok(after.currentLayout === 'legacy' && after.blocked === '', '回滚后能重新预演');
  } finally {
    removeTree(fx.tmp);
  }
}

// ═══ 4. 回滚缺标记 / 标记被删后 verify 失败 ═════════════════════════
{
  const fx = makeFixture('noverify');
  try {
    throwsCode(() => revertMigration({ programRoot: fx.program, env: fx.env }), 'NO_MARKER', '没搬过时回滚要报 NO_MARKER');
    const plan = buildPlan({ programRoot: fx.program, env: fx.env });
    applyMigration(plan, { log: () => {} });
    fs.rmSync(path.join(fx.program, 'data', MARKER_FILE));
    const verify = verifyMigration({ programRoot: fx.program, env: fx.env });
    ok(verify.ok === false, '标记被删后自检失败');
    ok(verify.checks.some((c) => c.id === 'marker' && !c.ok), '自检指出标记缺失');
  } finally {
    removeTree(fx.tmp);
  }
}

// ═══ 5. 搬到别处（门牌号 + 传送门）═════════════════════════════════
{
  const fx = makeFixture('relocate');
  try {
    const plan = buildPlan({ programRoot: fx.program, env: fx.env });
    applyMigration(plan, { log: () => {} });
    const target = path.join(fx.tmp, '新 数据目录');
    const result = relocateDataHome({ programRoot: fx.program, env: fx.env, target, log: () => {} });
    ok(result.ok === true, '搬迁到别处自检通过', JSON.stringify((result.checks || []).filter((c) => !c.ok)));
    ok(fs.existsSync(path.join(target, MARKER_FILE)), '新位置有布局标记');
    ok(readLocator(fx.program, fx.env) === path.resolve(target), '门牌号写了新路径');
    ok(fs.existsSync(path.join(fx.program, LOCATOR_FILE)), '门牌号文件在程序根');
    ok(fs.lstatSync(fx.surf).isSymbolicLink(), '旧根仍是 junction');
    ok(fs.realpathSync(fx.surf).toLowerCase() === fs.realpathSync(target).toLowerCase(), '传送门改指向新位置');
    ok(fs.existsSync(path.join(fx.program, 'data', MARKER_FILE)), '旧 data 目录保留未删');
    const current = buildPlan({ programRoot: fx.program, env: fx.env });
    ok(current.currentRoot === path.resolve(target), '解析器按门牌号找到新位置', current.currentRoot);
    throwsCode(() => relocateDataHome({ programRoot: fx.program, env: fx.env, target: result.to }), 'SAME_TARGET', '搬到自己拒绝');
    throwsCode(() => relocateDataHome({ programRoot: fx.program, env: fx.env, target: 'relative/path' }), 'BAD_TARGET', '相对路径拒绝');
  } finally {
    removeTree(fx.tmp);
  }
}

// ═══ 6. 收尾（--finish）：迁移后幂等；legacy 被手动恢复时标 pending ═══
{
  const fx = makeFixture('finish');
  try {
    const plan = buildPlan({ programRoot: fx.program, env: fx.env });
    applyMigration(plan, { log: () => {} });
    const again = finishMigration({ programRoot: fx.program, env: fx.env, log: () => {} });
    ok(again.ok === true, '收尾幂等：已迁移时自检仍通过', JSON.stringify(again.checks.filter((c) => !c.ok)));
    ok(again.pending.length === 0, '收尾幂等：没有待处理项', again.pending.join(','));
    ok(again.steps.includes('legacy-junction-ok') || again.steps.includes('legacy-junction-created'), '收尾识别旧根传送门已就位');

    // 模拟“旧根又被人放回真实目录”：拆 junction + 建真实目录 → finish 只能标 pending，不能硬删。
    removeTree(fx.surf);
    write(path.join(fx.surf, 'manual.txt'), 'manual\n');
    const conflicted = finishMigration({ programRoot: fx.program, env: fx.env, log: () => {} });
    ok(conflicted.pending.includes('legacy'), '旧根被手动占用时标 pending', conflicted.pending.join(','));
    const marker = readMarker(path.join(fx.program, 'data'));
    ok(marker.legacyKept === true, '标记写入 legacyKept');
    const verify = verifyMigration({ programRoot: fx.program, env: fx.env });
    ok(verify.ok === true, '暂留状态自检仍通过（有 pending 提示）', JSON.stringify(verify.checks.filter((c) => !c.ok)));
    ok(verify.checks.some((c) => c.id === 'pending-cleanup'), '自检有 pending-cleanup 一项');
  } finally {
    removeTree(fx.tmp);
  }
}

// ═══ 7. listFiles 跳过临时目录 ═════════════════════════════════════
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-migrate-list-'));
  try {
    write(path.join(tmp, 'a.txt'), 'a');
    write(path.join(tmp, 'data.partial-x', 'b.txt'), 'b');
    write(path.join(tmp, 'trash', 'c.txt'), 'c');
    write(path.join(tmp, 'sub', 'd.txt'), 'd');
    const files = listFiles(tmp).map((item) => item.rel);
    ok(files.includes('a.txt') && files.includes('sub/d.txt'), '正常文件被列出');
    ok(!files.some((name) => name.startsWith('data.partial')), '跳过 data.partial-*');
    ok(files.includes('trash/c.txt'), 'trash/ 也属于用户数据，会被一起搬');
  } finally {
    removeTree(tmp);
  }
}

console.log(`✅ test-migrate-data-home：${passed} 项通过`);
