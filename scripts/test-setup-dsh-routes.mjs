// P76-FIX-S1：DSH 分系统路由脚本已退役为只读识别（原 P12-R4 写入脚本不再写/删任何 profile 文件）。
//
// 钉住（临时 profile，不碰真实 ~/.dsh）：
// 1. --check 只读报告旧 genzai-* 路由残留，exit 0，文件逐字节不变、不产生备份；
// 2. --apply / --revert / --ollama / --models-json 一律 PROVIDER_ROUTES_RETIRED、exit 1、零写入；
// 3. 没有旧路由残留时如实报告空列表；--help 说明只读；无效 profile 明确失败。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const script = path.join(import.meta.dirname, 'setup-dsh-routes.mjs');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-routes-'));
if (!root.startsWith(os.tmpdir()) || !path.basename(root).startsWith('genzai-routes-')) throw new Error('临时目录越界');
const profileDir = path.join(root, 'profiles', 'demo');
fs.mkdirSync(profileDir, { recursive: true });
const patchFile = path.join(profileDir, 'cordis.patch.yml');
fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({ name: 'demo-profile', dsh: { profile: { bundles: ['dsh-genzai-sim-agi'] } } }), 'utf8');

const cleanOriginal = ['- id: keep-me', '  name: "@example/keep-me"', '  config:', '    answer: 42', '- id: llm-pi-ai', '  name: "@deepseek-ai/dsh-llm-pi-ai"', '  config:', '    providers:', '      zai:', '        apiKeyEnv: ZAI_API_KEY', ''].join('\n');
const legacyOriginal = [
  '- id: keep-me', '  name: "@example/keep-me"', '  config:', '    answer: 42',
  '- id: llm-pi-ai', '  name: "@deepseek-ai/dsh-llm-pi-ai"', '  config:', '    providers:',
  '      zai:', '        apiKeyEnv: ZAI_API_KEY',
  '      ollama:', '        baseURL: http://127.0.0.1:11434/v1', '        models:', '          - id: qwen2.5:7b-instruct',
  '# === genzai subsystem routes BEGIN ===',
  '      genzai-main:', '        apiKeyEnv: GENZAI_MAIN_KEY',
  '      genzai-wechat:', '        apiKeyEnv: GENZAI_WECHAT_KEY',
  '# === genzai subsystem routes END ===',
  '',
].join('\n');

function run(args, dshHome = root) {
  try {
    const stdout = execFileSync(process.execPath, [script, ...args, '--dsh-home', dshHome, '--profile', 'demo', '--json'], { encoding: 'utf8' });
    return { status: 0, json: JSON.parse(stdout.trim()) };
  } catch (error) {
    const stdout = String(error.stdout ?? '').trim();
    let json = null;
    try { json = stdout ? JSON.parse(stdout) : null; } catch {}
    return { status: error.status ?? 1, json, stderr: String(error.stderr ?? '') };
  }
}
const backups = () => fs.readdirSync(profileDir).filter((f) => f.includes('.bak'));

try {
  // 1) 干净 profile（只有 zai，没有旧 genzai-*）：--check 只读报告，exit 0
  fs.writeFileSync(patchFile, cleanOriginal, 'utf8');
  const clean = run(['--check']);
  assert.equal(clean.status, 0, '干净 profile：--check exit 0');
  assert.equal(clean.json.ok, true);
  assert.equal(clean.json.readOnly, true, '--check 标只读');
  assert.equal(clean.json.retired, true, '脚本标退役');
  assert.equal(clean.json.hasBlock, false);
  assert.deepEqual(clean.json.legacyProviderIds, [], '没有旧 genzai-* 残留');
  assert.equal(fs.readFileSync(patchFile, 'utf8'), cleanOriginal, '--check 不修改文件');
  assert.deepEqual(backups(), [], '--check 不产生备份');

  // 2) 含旧 genzai-* 路由块的 profile：只读识别残留，不删不改
  fs.writeFileSync(patchFile, legacyOriginal, 'utf8');
  const legacy = run(['--check']);
  assert.equal(legacy.status, 0, '有旧残留只提示，不改退出码为写入');
  assert.equal(legacy.json.ok, true);
  assert.equal(legacy.json.hasBlock, true, '识别旧标记块');
  assert.deepEqual(legacy.json.legacyProviderIds.slice().sort(), ['genzai-main', 'genzai-wechat'], '只读列出残留的旧 genzai-* 提供方（不输出值）');
  assert.equal(fs.readFileSync(patchFile, 'utf8'), legacyOriginal, '只读检查不删旧路由（由主人自行清理）');
  assert.deepEqual(backups(), []);

  // 3) --apply / --revert / --ollama / --models-json：一律退役拒绝，零写入
  const modelsJson = path.join(root, 'models.json');
  fs.writeFileSync(modelsJson, JSON.stringify(['qwen2.5:7b-instruct']), 'utf8');
  for (const [label, args] of [
    ['--apply', ['--apply']], ['--revert', ['--revert']], ['--apply --ollama', ['--apply', '--ollama']],
    ['--apply --models-json', ['--apply', '--models-json', modelsJson]], ['--apply --without-ollama', ['--apply', '--without-ollama']],
  ]) {
    const r = run(args);
    assert.equal(r.status, 1, `${label} 必须 exit 1`);
    assert.equal(r.json?.ok, false, `${label} 返回 ok=false`);
    assert.equal(r.json?.code, 'PROVIDER_ROUTES_RETIRED', `${label} 错误码 PROVIDER_ROUTES_RETIRED`);
    assert.ok(String(r.json?.hint || '').includes('deepseek-official'), `${label} 提示统一提供方 deepseek-official`);
    assert.equal(fs.readFileSync(patchFile, 'utf8'), legacyOriginal, `${label} 不修改 profile`);
    assert.deepEqual(backups(), [], `${label} 不产生备份`);
  }

  // 4) 没有 GENZAI 标记块但手工写了 genzai-* provider：只读识别也能报出
  const manual = ['- id: llm-pi-ai', '  config:', '    providers:', '      genzai-qq:', '        apiKeyEnv: GENZAI_QQ_KEY', '      zai:', '        apiKeyEnv: ZAI_API_KEY', ''].join('\n');
  fs.writeFileSync(patchFile, manual, 'utf8');
  const m = run(['--check']);
  assert.equal(m.json.hasBlock, false);
  assert.deepEqual(m.json.legacyProviderIds, ['genzai-qq'], '无标记块时也能只读识别手工旧 genzai-* provider');
  assert.equal(fs.readFileSync(patchFile, 'utf8'), manual);

  // 5) 不存在的 dsh-home → PROFILE_MISSING，不写任何东西
  const missingRoot = path.join(root, 'no-such-home');
  const missing = run(['--check'], missingRoot);
  assert.equal(missing.status, 1);
  assert.equal(missing.json?.code, 'PROFILE_MISSING');
  assert.equal(fs.existsSync(missingRoot), false, '不创建缺失的 dsh-home');

  // 6) --help 说明只读
  const help = execFileSync(process.execPath, [script, '--help'], { encoding: 'utf8' });
  assert.ok(help.includes('只读') && help.includes('PROVIDER_ROUTES_RETIRED'), '--help 说明只读与退役');

  // 7) 输出字段与来源的精细断言（只读/零写入契约）
  fs.writeFileSync(patchFile, cleanOriginal, 'utf8');
  const cleanJson = run(['--check']).json;
  assert.equal(cleanJson.action, 'check', 'action 字段为 check');
  assert.equal(cleanJson.profile, 'demo', '报告 profile 名');
  assert.equal(cleanJson.file, patchFile, '报告被检查的 patch 文件');
  assert.equal(cleanJson.ok, true, '干净 profile ok=true');
  assert.equal(cleanJson.readOnly, true, '干净 profile readOnly');
  assert.equal(cleanJson.retired, true, '干净 profile retired');
  assert.equal(cleanJson.hasBlock, false, '干净 profile 无旧块');
  assert.ok(String(cleanJson.message).includes('没有旧 genzai-*'), '干净 profile 明确说明没有旧路由残留');
  assert.equal(Array.isArray(cleanJson.legacyProviderIds), true, 'legacyProviderIds 是数组');
  assert.equal(cleanJson.legacyProviderIds.length, 0, '干净 profile 残列为空');
  assert.equal('backup' in cleanJson, false, '只读检查不报告备份（没写盘）');
  fs.writeFileSync(patchFile, legacyOriginal, 'utf8');
  const legacyJson = run(['--check']).json;
  assert.equal(legacyJson.action, 'check', '旧残留：action=check');
  assert.equal(legacyJson.profile, 'demo', '旧残留：profile=demo');
  assert.equal(legacyJson.file, patchFile, '旧残留：file 指向 patch');
  assert.equal(legacyJson.ok, true, '旧残留：仍 ok=true（只提示）');
  assert.equal(legacyJson.hasBlock, true, '旧残留：hasBlock=true');
  assert.ok(String(legacyJson.message).includes('残留旧 genzai-*'), '旧残留：message 说明残留');
  assert.ok(String(legacyJson.message).includes('由主人自行清理'), '旧残留：message 说明由主人清理');
  assert.equal(legacyJson.legacyProviderIds.length, 2, '旧残留：列出 2 个旧提供方');
  assert.equal(legacyJson.legacyProviderIds.includes('zai'), false, '旧残留：不把正常 zai 当旧分系统路由');
  assert.equal(JSON.stringify(legacyJson).includes('GENZAI_MAIN_KEY'), false, '只读报告不回显凭据引用值/名称细节');
  assert.equal(JSON.stringify(legacyJson).includes('sk-'), false, '只读报告不含密钥样字符串');
  const applyJson = run(['--apply']).json;
  assert.equal(applyJson.action, 'apply', '--apply 拒绝时 action=apply');
  assert.equal(applyJson.ok, false, '--apply 拒绝 ok=false');
  assert.equal(applyJson.code, 'PROVIDER_ROUTES_RETIRED', '--apply 拒绝码');
  assert.ok(String(applyJson.error).includes('不再写入'), '--apply 错误说明不再写入');
  assert.ok(String(applyJson.hint).includes('自行清理'), '--apply hint 说明旧路由由主人清理');
  const revertJson = run(['--revert']).json;
  assert.equal(revertJson.action, 'revert', '--revert 拒绝时 action=revert');
  assert.equal(revertJson.ok, false, '--revert 拒绝 ok=false');
  assert.equal(revertJson.code, 'PROVIDER_ROUTES_RETIRED', '--revert 拒绝码（不代主人删旧路由）');
  const badProfile = run(['--check', '--profile', 'missing']);
  assert.equal(badProfile.status, 1, '不存在的 profile 明确失败');
  assert.equal(badProfile.json?.ok, false, '不存在的 profile ok=false');
  // 源码只读契约：脚本与模块不含任何写盘/删除/结束进程调用，也不导出旧生成器
  const scriptSrc = fs.readFileSync(script, 'utf8');
  assert.ok(scriptSrc.includes('PROVIDER_ROUTES_RETIRED'), '脚本源码含退役错误码');
  assert.ok(scriptSrc.includes('只读'), '脚本源码标明只读');
  assert.equal(scriptSrc.includes('upsertRouteBlock'), false, '脚本不再引用旧生成器 upsertRouteBlock');
  assert.equal(scriptSrc.includes('stripRouteBlock'), false, '脚本不再引用旧删除器 stripRouteBlock');
  assert.equal(scriptSrc.includes('writeFileSync'), false, '脚本无 writeFileSync');
  assert.equal(scriptSrc.includes('appendFileSync'), false, '脚本无 appendFileSync');
  assert.equal(scriptSrc.includes('copyFileSync'), false, '脚本无 copyFileSync 备份');
  assert.equal(scriptSrc.includes('renameSync'), false, '脚本无 renameSync 原子写');
  assert.equal(scriptSrc.includes('rmSync') || scriptSrc.includes('unlinkSync'), false, '脚本无删除调用');
  assert.equal(scriptSrc.includes('child_process'), false, '脚本不拉起外部进程');
  const routesSrc = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'dsh-provider-routes.js'), 'utf8');
  assert.equal(routesSrc.includes('export function buildRouteBlock'), false, '模块不再导出 buildRouteBlock');
  assert.equal(routesSrc.includes('export function upsertRouteBlock'), false, '模块不再导出 upsertRouteBlock');
  assert.equal(routesSrc.includes('export function stripRouteBlock'), false, '模块不再导出 stripRouteBlock');
  assert.equal(routesSrc.includes('export function routeBlockMatches'), false, '模块不再导出 routeBlockMatches');
  assert.ok(routesSrc.includes('legacyProviderIds'), '模块只读识别残留旧 provider');
  assert.ok(routesSrc.includes('DEFAULT_TEXT_PROVIDER'), '模块的统一 provider 来自 text-providers 真源');

  console.log('✅ test-setup-dsh-routes 通过（只读识别 + 写操作退役）');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
