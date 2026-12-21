// Offline integration tests. Every setup invocation receives its own repository and DSH_HOME.
// QQ_BRIDGE_TEST_YAML_ROOT is only useful when auditing with an intentionally read-only
// node_modules tree; normal installs resolve the declared js-yaml dependency directly.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const parserRoot = process.env.QQ_BRIDGE_TEST_YAML_ROOT || path.dirname(require.resolve('js-yaml/package.json'));
const yaml = (await import(pathToFileURL(path.join(parserRoot, 'dist/js-yaml.mjs')).href)).default;
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-audit-setup-'));
let failures = 0;

function fixture(name, patch = '') {
  const base = path.join(sandbox, name);
  const repo = path.join(base, 'repo');
  const home = path.join(base, 'home');
  fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(root, 'scripts/setup-dsh.mjs'), path.join(repo, 'scripts/setup-dsh.mjs'));
  // setup-dsh.mjs 直接从仓库源生成 bundle patch，生成器必须一起进夹具。
  fs.copyFileSync(path.join(root, 'scripts/build-agent-preset-patches.mjs'), path.join(repo, 'scripts/build-agent-preset-patches.mjs'));
  fs.cpSync(path.join(root, 'dsh'), path.join(repo, 'dsh'), { recursive: true });
  fs.cpSync(path.join(root, 'plugins'), path.join(repo, 'plugins'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.copyFileSync(path.join(root, 'src/preset-yaml.js'), path.join(repo, 'src/preset-yaml.js'));
  // P79-S11：setup-dsh 用 scripts/lib/dsh-paths.mjs（唯一实现在 src/dsh-paths.js）解析 dsh CLI。
  fs.mkdirSync(path.join(repo, 'scripts', 'lib'), { recursive: true });
  fs.copyFileSync(path.join(root, 'scripts/lib/dsh-paths.mjs'), path.join(repo, 'scripts/lib/dsh-paths.mjs'));
  fs.copyFileSync(path.join(root, 'src/dsh-paths.js'), path.join(repo, 'src/dsh-paths.js'));
  fs.cpSync(parserRoot, path.join(repo, 'node_modules/js-yaml'), { recursive: true });
  fs.mkdirSync(path.join(home, 'profiles/web'), { recursive: true });
  const patchFile = path.join(home, 'profiles/web/cordis.patch.yml');
  fs.writeFileSync(patchFile, patch);
  fs.writeFileSync(path.join(home, 'profiles/web/package.json'), JSON.stringify({
    name: 'fixture-profile', dependencies: { existing: '1.0.0' },
    dsh: { profile: { bundles: ['existing'] } },
  }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'path'));
  // 宿主机装过的 DSH 不能渗进夹具：本机 DSH_INSTALL_DIR 指着一个真安装（而且是包目录），
  // 注册表里也有 DeepSeek Harness 卸载项。不清掉，「没有 dsh CLI」的用例在装了 DSH 的
  // 机器上会误过/误失败（P79-S11）。
  for (const key of Object.keys(env)) {
    if (/^DSH_/i.test(key)) delete env[key];
  }
  Object.assign(env, {
    PATH: path.dirname(process.execPath),
    DSH_HOME: home,
    HOME: home,
    USERPROFILE: home,
    QQ_BRIDGE_SKIP_DSH_INSTALL: '1',
    DSH_PATHS_NO_REGISTRY: '1',
    ProgramFiles: path.join(base, 'no-program-files'),
    'ProgramFiles(x86)': path.join(base, 'no-program-files-x86'),
    LOCALAPPDATA: path.join(base, 'no-local-appdata'),
  });
  const run = (profile = 'web', extraEnv = {}) => spawnSync(process.execPath, [path.join(repo, 'scripts/setup-dsh.mjs'), profile], {
    env: { ...env, ...extraEnv }, cwd: repo, encoding: 'utf8', timeout: 15000,
  });
  return { repo, home, patchFile, run };
}

function test(name, fn) {
  try { fn(); console.log(`PASS ${name}`); }
  catch (error) { failures++; console.error(`FAIL ${name}: ${error.message}`); }
}

try {
  test('shared inserts, quoted IDs, flow YAML and unrelated nested arrays survive repeat setup（MCP 被移除）', () => {
    const source = `# user patch\n- insert:\n    - id: mcp-snowluma\n      name: old\n    - id: custom\n      name: custom-plugin\n      config:\n        empty:\n          []\n        nested:\n          - id: mcp-snowluma-host\n            value: keep\n- insert:\n    - id: 'mcp-snowluma-host' # previous setup\n      name: old\n- {insert: [{id: mcp-web-search-safe, name: old}]}\n`;
    const f = fixture('structured', source);
    const originalCustom = yaml.load(source)[0].insert[1];
    for (let i = 0; i < 2; i++) {
      const result = f.run();
      assert.equal(result.status, 0, result.stderr || result.error?.message);
      const doc = yaml.load(fs.readFileSync(f.patchFile, 'utf8'));
      const entries = doc.flatMap((op) => op.insert || []);
      assert.deepEqual(entries.find((entry) => entry.id === 'custom'), originalCustom);
      for (const id of ['mcp-snowluma', 'mcp-snowluma-host', 'mcp-web-search-safe']) {
        assert.equal(entries.filter((entry) => entry.id === id).length, 0, `${id} 应被移除`);
      }
    }
    const pkg = JSON.parse(fs.readFileSync(path.join(f.home, 'profiles/web/package.json')));
    assert.equal(pkg.dependencies.existing, '1.0.0');
    assert.deepEqual(pkg.dsh.profile.bundles, ['existing', 'dsh-genzai-sim-agi']);
    assert.ok(
      fs.readdirSync(path.join(f.home, 'profiles/web')).some((name) => name.startsWith('package.json.bak-')),
      '写 profile package.json 前必须留备份',
    );
  });

  test('legacy root [] is repaired without altering literal strings', () => {
    const f = fixture('legacy', `[]\n- insert:\n    - id: custom\n      name: custom\n      config:\n        text: |\n          []\n          keep me\n`);
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(yaml.load(fs.readFileSync(f.patchFile, 'utf8'))[0].insert[0].config.text, '[]\nkeep me\n');
  });

  test('malformed patch fails before replacing user configuration or presets', () => {
    const source = '- insert: [broken\n';
    const f = fixture('malformed', source);
    const result = f.run();
    assert.notEqual(result.status, 0);
    assert.equal(fs.readFileSync(f.patchFile, 'utf8'), source);
    assert.equal(fs.existsSync(path.join(f.home, '.agent-presets')), false);
  });

  test('profile traversal is rejected before filesystem changes', () => {
    const f = fixture('traversal');
    const result = f.run('../../escape');
    assert.notEqual(result.status, 0);
    assert.equal(fs.existsSync(path.join(f.home, 'escape')), false);
    assert.equal(fs.existsSync(path.join(f.home, '.agent-presets')), false);
  });

  test('existing mode, DSH settings and non-link plugin directory remain untouched', () => {
    const f = fixture('preserve', '[]\n');
    fs.mkdirSync(path.join(f.repo, 'state'), { recursive: true });
    const mode = '{"mode":"closed-agent","closedAgentPreset":"custom"}\n';
    fs.writeFileSync(path.join(f.repo, 'state/mode.json'), mode);
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(path.join(f.repo, 'state/mode.json'), 'utf8'), mode);
    const blocker = fixture('plugin-conflict', '[]\n');
    fs.mkdirSync(path.join(blocker.home, 'plugins/dsh-genzai-sim-agi'), { recursive: true });
    fs.writeFileSync(path.join(blocker.home, 'plugins/dsh-genzai-sim-agi/keep.txt'), 'keep');
    assert.notEqual(blocker.run().status, 0);
    assert.equal(fs.readFileSync(path.join(blocker.home, 'plugins/dsh-genzai-sim-agi/keep.txt'), 'utf8'), 'keep');
  });

  if (process.platform === 'win32') test('Windows runs the npm .cmd shim with literal profile arguments', () => {
    const f = fixture('windows-cli');
    const bin = path.join(f.repo, 'bin');
    fs.mkdirSync(bin);
    const capture = path.join(bin, 'called.json');
    const cli = path.join(bin, 'fake-dsh.mjs');
    fs.writeFileSync(cli, `import fs from 'node:fs'; fs.writeFileSync(process.env.QQ_TEST_CAPTURE, JSON.stringify({args: process.argv.slice(2), home: process.env.DSH_HOME}));\n`);
    fs.writeFileSync(path.join(bin, 'dsh.cmd'), `@echo off\r\n"${process.execPath}" "${cli}" %*\r\n`);
    const profile = 'test&name%CD%!';
    const result = f.run(profile, {
      PATH: [bin, path.dirname(process.execPath)].join(path.delimiter),
      QQ_BRIDGE_SKIP_DSH_INSTALL: '0', QQ_TEST_CAPTURE: capture,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(fs.existsSync(capture), `CLI was not invoked: ${result.stdout}`);
    assert.deepEqual(JSON.parse(fs.readFileSync(capture)), { args: ['plugin', '--profile', profile, 'install'], home: f.home });
  });

  // P79-S11：DSH 装在自定义/绿色目录时，dsh.cmd 在
  // <安装根>\resources\runtime\cli\bin\dsh.cmd，**不在 PATH**；DSH_INSTALL_DIR 还可能
  // 指向包目录（<root>\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh）。
  // 以前这里会直接失败并回滚，现在必须能自己找到并调起。
  if (process.platform === 'win32') test('自定义 DSH 安装目录：dsh.cmd 不在 PATH 也能注册（P79-S11）', () => {
    const f = fixture('custom-dsh-dir');
    const installRoot = path.join(f.home, 'Deepseek');
    const runtimeDir = path.join(installRoot, 'resources', 'runtime');
    const cliDir = path.join(runtimeDir, 'cli', 'bin');
    fs.mkdirSync(cliDir, { recursive: true });
    const bundledNode = path.join(runtimeDir, 'primary-runtime', 'dependencies', 'node', 'bin', 'node.exe');
    fs.mkdirSync(path.dirname(bundledNode), { recursive: true });
    fs.writeFileSync(bundledNode, '');
    fs.writeFileSync(path.join(runtimeDir, 'primary-runtime', 'runtime.json'), JSON.stringify({ desktopVersion: '0.3.0-rc.4' }));
    const bin = path.join(f.repo, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    const capture = path.join(bin, 'called.json');
    const cli = path.join(bin, 'fake-dsh.mjs');
    fs.writeFileSync(cli, 'import fs from \'node:fs\'; fs.writeFileSync(process.env.QQ_TEST_CAPTURE, JSON.stringify({args: process.argv.slice(2), home: process.env.DSH_HOME}));\n');
    fs.writeFileSync(path.join(cliDir, 'dsh.cmd'), `@echo off\r\n"${process.execPath}" "${cli}" %*\r\n`);
    // 实测形态：DSH_INSTALL_DIR 是包目录，不是安装根。
    const packageDir = path.join(installRoot, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh');
    fs.mkdirSync(packageDir, { recursive: true });
    const result = f.run('web', {
      PATH: path.dirname(process.execPath), // 故意不含 CLI 目录
      DSH_INSTALL_DIR: packageDir,
      QQ_BRIDGE_SKIP_DSH_INSTALL: '0',
      QQ_TEST_CAPTURE: capture,
    });
    assert.equal(result.status, 0, (result.stderr || '') + (result.stdout || ''));
    assert.ok(fs.existsSync(capture), `CLI was not invoked: ${result.stdout}`);
    assert.deepEqual(JSON.parse(fs.readFileSync(capture)), { args: ['plugin', '--profile', 'web', 'install'], home: f.home });
    assert.match(result.stdout, /dsh CLI：.*dsh\.cmd/, '日志里写明用的是哪个 dsh.cmd（绝对路径）');
  });

  if (process.platform === 'win32') test('install that trims bundles rolls profile back to backup', () => {
    const f = fixture('rollback');
    const bin = path.join(f.repo, 'bin');
    fs.mkdirSync(bin);
    const cli = path.join(bin, 'trim-dsh.mjs');
    fs.writeFileSync(cli, `import fs from 'node:fs'; import path from 'node:path';
const file = path.join(process.env.DSH_HOME, 'profiles', 'web', 'package.json');
const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
pkg.dsh.profile.bundles = ['existing'];
fs.writeFileSync(file, JSON.stringify(pkg));
`);
    fs.writeFileSync(path.join(bin, 'dsh.cmd'), `@echo off\r\n"${process.execPath}" "${cli}" %*\r\n`);
    const result = f.run('web', {
      PATH: [bin, path.dirname(process.execPath)].join(path.delimiter),
      QQ_BRIDGE_SKIP_DSH_INSTALL: '0',
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /已回滚 profile/);
    const pkg = JSON.parse(fs.readFileSync(path.join(f.home, 'profiles/web/package.json'), 'utf8'));
    assert.deepEqual(pkg.dsh.profile.bundles, ['existing'], '回滚后不能留下 dsh-genzai-sim-agi 或丢失原 bundle');
    assert.equal(pkg.dependencies.existing, '1.0.0');
    assert.equal(pkg.dependencies['dsh-genzai-sim-agi'], undefined);
  });

  if (process.platform === 'win32') test('首次安装且没有 dsh CLI：必须失败并回滚（不能悄悄跳过）', () => {
    const f = fixture('no-cli-first', '[]\n');
    const before = fs.readFileSync(f.patchFile, 'utf8');
    const result = f.run('web', {
      PATH: path.dirname(process.execPath),
      QQ_BRIDGE_SKIP_DSH_INSTALL: '0',
    });
    assert.notEqual(result.status, 0, '首次安装没有 CLI 时必须报错');
    assert.match(result.stderr, /已回滚 profile/);
    assert.equal(fs.readFileSync(f.patchFile, 'utf8'), before, '回滚后 cordis.patch.yml 必须与运行前一致');
    const pkg = JSON.parse(fs.readFileSync(path.join(f.home, 'profiles/web/package.json'), 'utf8'));
    assert.equal(pkg.dependencies['dsh-genzai-sim-agi'], undefined);
  });

  if (process.platform === 'win32') test('bundle 本次运行前已物化且没有 dsh CLI：跳过 pnpm 物化，不回滚配置', () => {
    const f = fixture('no-cli-resume', '[]\n');
    // 第一次用 skip 装好（物化链接 + 写配置），第二次不给 skip、也不给 dsh CLI。
    assert.equal(f.run('web').status, 0);
    const patched = fs.readFileSync(f.patchFile, 'utf8');
    const result = f.run('web', {
      PATH: path.dirname(process.execPath),
      QQ_BRIDGE_SKIP_DSH_INSTALL: '0',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout + result.stderr, /跳过 pnpm 物化/);
    assert.equal(fs.readFileSync(f.patchFile, 'utf8'), patched, '不能因为 CLI 缺失回滚已经写好的配置');
    const pkg = JSON.parse(fs.readFileSync(path.join(f.home, 'profiles/web/package.json'), 'utf8'));
    assert.ok(pkg.dependencies['dsh-genzai-sim-agi'], 'profile 依赖必须保留');
    assert.ok(pkg.dsh.profile.bundles.includes('dsh-genzai-sim-agi'), 'profile bundle 必须保留');
  });
  test('托管标记块外的用户注释在重复运行后仍保留（M-10）', () => {
    const source = [
      '# 用户注释 A：不要删',
      '- insert:',
      '    - id: custom',
      '      name: custom-plugin',
      '# === qq-bridge MCP BEGIN ===',
      '- insert:',
      '    - id: mcp-snowluma',
      '      name: old',
      '# === qq-bridge MCP END ===',
      '# 用户注释 B：块后说明',
      '',
    ].join('\n');
    const f = fixture('managed-comments', source);
    for (let i = 0; i < 2; i++) {
      const r = f.run();
      assert.equal(r.status, 0, r.stderr || r.stdout);
      const text = fs.readFileSync(f.patchFile, 'utf8');
      assert.ok(text.includes('# 用户注释 A：不要删'), '块前注释必须保留');
      assert.ok(text.includes('# 用户注释 B：块后说明'), '块后注释必须保留');
      assert.ok(text.includes('custom-plugin'), '块外自定义条目必须保留');
      const doc = yaml.load(text);
      const entries = doc.flatMap((op) => op.insert || []);
      for (const id of ['mcp-snowluma', 'mcp-snowluma-host', 'mcp-web-search-safe']) {
        assert.equal(entries.filter((entry) => entry.id === id).length, 0, `${id} 应被移除`);
      }
    }
  });
} finally {
  // Resolve the exact fixture root before removing this test's temporary files.
  assert.equal(path.dirname(path.resolve(sandbox)), path.resolve(os.tmpdir()));
  fs.rmSync(sandbox, { recursive: true, force: true });
}
process.exitCode = failures ? 1 : 0;
