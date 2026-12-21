// 数据位置解析（P16-R1，纯逻辑）：env → 门牌号 → data 标记 → 旧布局 → 默认旧布局。
// 全部在临时目录里跑，不碰真实 ~/.dsh。
// release-privacy:allow home-path 夹具：验证 ~ 展开逻辑（~/env-tilde、~/x），不是真实主目录
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DATA_HOME_VERSION, MARKER_FILE, LOCATOR_FILE,
  resolveProgramRoot, resolveDataHome, dataPaths, bridgeConfigFile,
  readMarker, readLocator, writeLocator, probeWritable, isProgramRoot, expandHome, maskDataHome,
} from '../src/data-home.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-datahome-'));
const program = path.join(tmp, 'program');
const dsh = path.join(tmp, 'dsh');
const userHome = path.join(tmp, 'home');
fs.mkdirSync(path.join(program, 'src'), { recursive: true });
fs.mkdirSync(dsh, { recursive: true });
fs.mkdirSync(userHome, { recursive: true });
fs.writeFileSync(path.join(program, 'package.json'), '{"name":"genzai-test"}', 'utf8');
fs.writeFileSync(path.join(program, 'src', 'bridge.js'), '// stub\n', 'utf8');

const env = { DSH_HOME: dsh, USERPROFILE: userHome, HOME: userHome };
const legacy = path.join(dsh, 'surfcore');
const fresh = path.join(program, 'data');

// ── 常量 ───────────────────────────────────────────────
ok(DATA_HOME_VERSION === 1, '布局版本是 1');
ok(MARKER_FILE === '.genzai-home.json', '标记文件名固定');
ok(LOCATOR_FILE === 'data-location.txt', '门牌号文件名固定');

// ── 程序根识别 ─────────────────────────────────────────
ok(isProgramRoot(program) === true, '带 package.json + src/bridge.js 的目录算程序根');
ok(isProgramRoot(dsh) === false, '缺 src/bridge.js 不算程序根');
ok(path.resolve(resolveProgramRoot({ env: { ...env, GENZAI_PROGRAM_ROOT: program } })) === path.resolve(program), 'GENZAI_PROGRAM_ROOT 生效');
ok(path.resolve(resolveProgramRoot({ env: { ...env, SURFCORE_ROOT: program } })) === path.resolve(program), '旧环境变量 SURFCORE_ROOT 仍生效');

// 新名优先：GENZAI_ROOT / GENZAI_QQBOT_ROOT 排在旧名前面。
const otherProgram = path.join(tmp, 'other-program');
fs.mkdirSync(path.join(otherProgram, 'src'), { recursive: true });
fs.writeFileSync(path.join(otherProgram, 'package.json'), '{"name":"genzai-other"}', 'utf8');
fs.writeFileSync(path.join(otherProgram, 'src', 'bridge.js'), '// stub\n', 'utf8');
ok(path.resolve(resolveProgramRoot({ env: { ...env, GENZAI_ROOT: program, SURFCORE_ROOT: otherProgram } })) === path.resolve(program), 'GENZAI_ROOT 优先于 SURFCORE_ROOT');
ok(path.resolve(resolveProgramRoot({ env: { ...env, GENZAI_QQBOT_ROOT: program, SURFCORE_QQBOT_ROOT: otherProgram } })) === path.resolve(program), 'GENZAI_QQBOT_ROOT 优先于 SURFCORE_QQBOT_ROOT');
ok(resolveDataHome({ env, programRoot: program }).portalHome === path.join(dsh, 'genzai'), '解析结果带 portalHome（~/.dsh/genzai）');
ok(dataPaths(resolveDataHome({ env, programRoot: program })).portalHome === path.join(dsh, 'genzai'), 'dataPaths 带 portalHome');
ok(path.resolve(resolveProgramRoot({ env, programRoot: program })) === path.resolve(program), '显式 programRoot 优先');

// ── 旧布局默认（今天的行为，不能变）────────────────────
const legacyDefault = resolveDataHome({ env, programRoot: program });
ok(legacyDefault.layout === 'legacy', '没有 data 标记时按旧布局');
ok(legacyDefault.source === 'legacy-default', '旧目录还不存在时 source=legacy-default');
ok(legacyDefault.home === path.join(dsh, 'surfcore'), '默认数据根仍是 ~/.dsh/surfcore');
ok(!fs.existsSync(legacy), '解析器不创建目录');
const legacyPaths = dataPaths(legacyDefault);
ok(legacyPaths.bridgeConfig === path.join(program, 'config.json'), '旧布局桥接配置在程序根');
ok(legacyPaths.state === path.join(program, 'state'), '旧布局运行态在程序根 state');
ok(legacyPaths.stateIsLegacy === true, '旧布局标记 stateIsLegacy');
ok(legacyPaths.pluginConfig === path.join(legacy, 'config.json'), '旧布局插件配置在数据根');

// 旧目录存在 → source=legacy
fs.mkdirSync(legacy, { recursive: true });
ok(resolveDataHome({ env, programRoot: program }).source === 'legacy', '旧目录存在时 source=legacy');

// ── 新布局：data 标记 ──────────────────────────────────
fs.mkdirSync(fresh, { recursive: true });
fs.writeFileSync(path.join(fresh, MARKER_FILE), JSON.stringify({ version: 1, createdAt: '2026-11-21T00:00:00.000Z', migratedFrom: legacy }), 'utf8');
const migrated = resolveDataHome({ env, programRoot: program });
ok(migrated.layout === 'data', '有标记就是新布局');
ok(migrated.source === 'marker', 'source=marker');
ok(migrated.home === fresh, '数据根是程序目录下的 data');
ok(migrated.migratedFrom === legacy, '能回读迁移来源');
ok(readMarker(fresh)?.version === 1, 'readMarker 能读版本');
const dataPathsNew = dataPaths(migrated);
ok(dataPathsNew.bridgeConfig === path.join(fresh, 'bridge.json'), '新布局桥接配置叫 data/bridge.json');
ok(dataPathsNew.state === path.join(fresh, 'state'), '新布局运行态在 data/state');
ok(dataPathsNew.pluginConfig === path.join(fresh, 'config.json'), '新布局插件配置仍是 config.json');
ok(dataPathsNew.stateIsLegacy === false, '新布局 stateIsLegacy=false');
ok(bridgeConfigFile(migrated) === dataPathsNew.bridgeConfig, 'bridgeConfigFile 与 dataPaths 一致');
// P53-R4：视频新根 + 旧的 videos 字段保持不变。
ok(dataPathsNew.video === path.join(fresh, 'video'), 'dataPaths.video = <home>/video');
ok(dataPathsNew.videoShots === path.join(fresh, 'video', 'shots'), 'dataPaths.videoShots');
ok(dataPathsNew.videoVideos === path.join(fresh, 'video', 'videos'), 'dataPaths.videoVideos');
ok(dataPathsNew.legacyShots === path.join(fresh, 'shots'), 'dataPaths.legacyShots');
ok(dataPathsNew.legacyVideos === path.join(fresh, 'videos'), 'dataPaths.legacyVideos');
ok(dataPathsNew.videos === path.join(fresh, 'videos'), '旧 videos 字段不变（legacy 别名）');

// 目录树关键位置
for (const key of ['characters', 'memory', 'backups', 'bili', 'pet', 'runtime', 'extensions', 'staging', 'updatesInbox', 'updatesApplied', 'billing', 'trash', 'exports']) {
  ok(typeof dataPathsNew[key] === 'string' && dataPathsNew[key].startsWith(fresh), `路径表 ${key} 在数据根下`);
}
ok(dataPathsNew.roles === path.join(program, 'roles'), 'roles 仍是程序里的示例');
ok(dataPathsNew.assets === path.join(program, 'assets'), 'assets 仍在程序根');
ok(dataPathsNew.agentPresets === path.join(program, 'dsh', 'agent-presets'), 'preset 仍在程序根');

// 坏标记 → 当作没有
fs.writeFileSync(path.join(fresh, MARKER_FILE), '{oops', 'utf8');
ok(readMarker(fresh) === null, '坏 JSON 标记返回 null');
ok(resolveDataHome({ env, programRoot: program }).layout === 'legacy', '坏标记回落到旧布局');
fs.writeFileSync(path.join(fresh, MARKER_FILE), JSON.stringify({ version: 1 }), 'utf8');

// 标记属于别的 DSH_HOME（测试/多 profile）：不能把主库 data 当成自己的。
const foreignDsh = path.join(tmp, 'foreign-dsh');
fs.mkdirSync(path.join(foreignDsh, 'surfcore'), { recursive: true });
fs.writeFileSync(path.join(fresh, MARKER_FILE), JSON.stringify({ version: 1, dshHome: path.join(tmp, 'another-dsh') }), 'utf8');
const foreign = resolveDataHome({ env: { ...env, DSH_HOME: foreignDsh }, programRoot: program });
ok(foreign.layout === 'legacy', '标记属于别的 DSH_HOME 时不用主库 data', foreign.layout);
ok(foreign.home === path.join(foreignDsh, 'surfcore'), '回落到该 DSH_HOME 的 surfcore', foreign.home);
fs.writeFileSync(path.join(fresh, MARKER_FILE), JSON.stringify({ version: 1, dshHome: dsh }), 'utf8');
ok(resolveDataHome({ env, programRoot: program }).layout === 'data', '标记 dshHome 匹配时仍用 data');
fs.writeFileSync(path.join(fresh, MARKER_FILE), JSON.stringify({ version: 1 }), 'utf8');

// ── 不可写回退 ────────────────────────────────────────
const readOnly = resolveDataHome({ env, programRoot: program, checkWritable: true, writable: () => false });
ok(readOnly.source === 'fallback', '数据根不可写时回退');
ok(readOnly.readOnly === true, '回退时标 readOnly');
ok(readOnly.home === path.join(dsh, 'genzai'), '回退到 ~/.dsh/genzai');
ok(resolveDataHome({ env, programRoot: program, checkWritable: true, writable: () => true }).source === 'marker', '可写时不回退');

// ── 门牌号 ────────────────────────────────────────────
const elsewhere = path.join(tmp, 'D盘数据 有空格');
fs.mkdirSync(elsewhere, { recursive: true });
writeLocator(program, elsewhere);
ok(readLocator(program, env) === path.resolve(elsewhere), '门牌号能读回带空格/中文路径');
const viaLocator = resolveDataHome({ env, programRoot: program });
ok(viaLocator.source === 'locator', '门牌号优先于 data 标记');
ok(viaLocator.home === path.resolve(elsewhere), '门牌号决定数据根');
ok(viaLocator.layout === 'data', '门牌号按新布局处理');

// 门牌号里写相对路径 → 不认
fs.writeFileSync(path.join(program, LOCATOR_FILE), 'relative/nope\n', 'utf8');
ok(readLocator(program, env) === '', '相对路径门牌号被忽略');
ok(resolveDataHome({ env, programRoot: program }).source === 'marker', '忽略门牌号后回到 data 标记');

// 门牌号支持 ~ 与 BOM
fs.writeFileSync(path.join(program, LOCATOR_FILE), `\uFEFF~${path.sep}genzai-home-test\n`, 'utf8');
ok(readLocator(program, env) === path.join(userHome, 'genzai-home-test'), '门牌号支持 ~ 展开并去 BOM');
fs.unlinkSync(path.join(program, LOCATOR_FILE));

// ── 环境变量优先 ──────────────────────────────────────
const envRoot = path.join(tmp, 'env-root');
const viaEnv = resolveDataHome({ env: { ...env, GENZAI_DATA_HOME: envRoot }, programRoot: program });
ok(viaEnv.source === 'env', 'GENZAI_DATA_HOME 优先级最高');
ok(viaEnv.home === path.resolve(envRoot), '环境变量决定数据根');
ok(viaEnv.layout === 'data', '环境变量按新布局处理');
const viaEnvTilde = resolveDataHome({ env: { ...env, GENZAI_DATA_HOME: '~/env-tilde' }, programRoot: program });
ok(viaEnvTilde.home === path.join(userHome, 'env-tilde'), '环境变量支持 ~');

// ── 小工具 ────────────────────────────────────────────
ok(expandHome('~/x', env) === path.join(userHome, 'x'), 'expandHome 处理 ~');
ok(probeWritable(tmp) === true, '可写目录探针为 true');
const aFile = path.join(tmp, 'plain.txt');
fs.writeFileSync(aFile, 'x', 'utf8');
ok(probeWritable(aFile) === false, '普通文件不是可写目录');
const masked = maskDataHome(`日志：${path.join(fresh, 'state', 'bridge.log')} 程序：${program} 用户：${userHome}`, { home: fresh, program, dshHome: dsh });
ok(!masked.includes(fresh) && !masked.includes(program), '掩码替换数据根与程序根');
ok(masked.includes('%USERPROFILE%'), 'OS 用户名被换成 %USERPROFILE%');
ok(!masked.includes(os.userInfo().username), '掩码不泄漏真实用户名');

console.log(`✅ test-data-home：${passed} 项通过`);
