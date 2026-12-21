/**
 * @file lib/services/install.js
 * @role 新手体检 / 一键安装 / doctor-fix / 安装 job 状态
 * @exports createInstallService, npmCliCandidates, npmInstallCommand
 * @note `getInstallJob` / `setInstallJob` 保留给 routes/diagnostics.js 原样使用。
 * @note P79-S4（D6-BE-05）：npm 安装不再走 shell（以前 Win32 用 `npm.cmd` + `shell:true`），
 *       改成 `process.execPath` + `npm-cli.js` 绝对路径、`shell:false`；找不到 npm-cli.js 时
 *       返回结构化失败（code/error/hint），**不回退 shell:true**。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { detectLocalPack } from '../../../../src/voice-pack-status.js';
import { resolveDshVersion } from '../dsh-compat.js';
import { isHardened } from '../../../../src/state-acl.mjs';
import { plaintextSecretLabels } from '../../../../src/config-secrets.js';
import { subsystemsConfig } from '../../../../src/subsystems/config.js';

/**
 * npm-cli.js 候选路径（按可信度排）：标准 Windows/macOS 安装是①，部分发行版 npm 在②；
 * 再按 `npm_execpath`、PATH 目录、Windows 常见安装位置补充，兼容"宿主自带 Node 没带 npm、
 * 但系统 Node 的 npm 在 PATH 里"的机器。纯函数：`env` 默认空，测试可完全确定。
 */
export function npmCliCandidates(execPath = process.execPath, options = {}) {
  const { env = {}, pathDirs = null } = options;
  const out = [];
  const push = (value) => {
    const text = String(value ?? '').trim().replace(/^"(.*)"$/, '$1');
    if (!text) return;
    const abs = path.resolve(text);
    if (!out.includes(abs)) out.push(abs);
  };
  const dir = path.dirname(String(execPath || process.execPath));
  const execPathJs = String(env.npm_execpath ?? '').trim();
  if (/\.js$/i.test(execPathJs)) push(execPathJs);
  push(path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  push(path.join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  const rawDirs = Array.isArray(pathDirs)
    ? pathDirs
    : String(env.PATH ?? env.Path ?? '').split(path.delimiter);
  for (const raw of rawDirs) {
    const d = String(raw ?? '').trim().replace(/^"(.*)"$/, '$1');
    if (!d) continue;
    push(path.join(d, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
    push(path.join(d, 'npm-cli.js'));
  }
  const programFiles = String(env.ProgramFiles ?? env.PROGRAMFILES ?? '').trim();
  if (programFiles) push(path.join(programFiles, 'nodejs', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  const appData = String(env.APPDATA ?? '').trim();
  if (appData) push(path.join(appData, 'npm', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  const localAppData = String(env.LOCALAPPDATA ?? '').trim();
  if (localAppData) push(path.join(localAppData, 'Programs', 'nodejs', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  return out;
}

/**
 * 生成 npm 安装命令：`process.execPath` + `npm-cli.js` 绝对路径，`shell:false`。
 * 找不到 npm-cli.js 时返回 `{ok:false, code:'NPM_CLI_NOT_FOUND', error, hint}`，
 * 绝不回退 `shell:true`（那等于把命令拼给 cmd.exe，见 D6-BE-05）。
 * @param {object} [options] npmCli / exists / args 是单测接缝（@internal）
 */
export function npmInstallCommand(options = {}) {
  const {
    execPath = process.execPath,
    npmCli = '',
    args = ['install', '--no-audit', '--no-fund'],
    exists = fs.existsSync,
    env = {},
    pathDirs = null,
  } = options;
  const tried = [];
  const candidates = npmCli ? [String(npmCli)] : npmCliCandidates(execPath, { env, pathDirs });
  for (const candidate of candidates) {
    tried.push(candidate);
    let present = false;
    try { present = Boolean(exists(candidate)); } catch { present = false; }
    if (present) {
      return {
        ok: true, cmd: String(execPath), args: [candidate, ...args], shell: false,
        npmCli: candidate, code: '', error: '', hint: '',
      };
    }
  }
  return {
    ok: false, cmd: '', args: [], shell: false, npmCli: '',
    code: 'NPM_CLI_NOT_FOUND',
    error: `找不到 npm-cli.js（试过：${tried.join('；')}）`,
    hint: '请安装含 npm 的 Node.js（或把 npm-cli.js 放回 Node 安装目录）后重试；不会用 shell 代替。',
  };
}

export function createInstallService(deps) {
  const {
    readAll, readQqConfig, readUnified, saveQqConfig, saveUnified,
    bridgeStatus, startBridge, currentDshUrl, diagnoseSnowLuma,
    buildInstallChecks, planDoctorFix, discoverSnowLumaConnection,
    normalizeAllowlist, maskPath, pluginLog,
    DSH_HOME, QQBOT_ROOT, UNIFIED_FILE, STATE_DIR, spawn,
  } = deps;
  for (const [name, value] of Object.entries({
    readAll, readQqConfig, readUnified, saveQqConfig, saveUnified,
    bridgeStatus, startBridge, currentDshUrl, diagnoseSnowLuma,
    buildInstallChecks, planDoctorFix, discoverSnowLumaConnection,
    normalizeAllowlist, maskPath, pluginLog, DSH_HOME, QQBOT_ROOT,
    UNIFIED_FILE, STATE_DIR, spawn,
  })) {
    if (!value) throw new Error(`createInstallService: 缺少依赖 ${name}`);
  }

  let installJob = { running: false, startedAt: null, finishedAt: null, steps: [] };

  function dshProfileWithSurfcore() {
    const root = path.join(DSH_HOME, 'profiles');
    let names = [];
    try { names = fs.readdirSync(root).filter((n) => { try { return fs.statSync(path.join(root, n)).isDirectory(); } catch { return false; } }); } catch { return ''; }
    for (const name of names) {
      // 两种都能作为"已装进 DSH"的证据：
      //   ① profile package.json 的 dsh.profile.bundles 里有 surfcore；
      //   ② cordis.patch.yml 里有我们托管的 mcp 条目（不同版本写的是不同 id）。
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(root, name, 'package.json'), 'utf8'));
        const bundles = pkg?.dsh?.profile?.bundles;
        if (Array.isArray(bundles) && (bundles.includes('dsh-genzai-sim-agi') || bundles.includes('surfcore'))) return name;
      } catch {}
      try {
        const patch = fs.readFileSync(path.join(root, name, 'cordis.patch.yml'), 'utf8');
        if (/surfcore|mcp-snowluma/.test(patch)) return name;
      } catch {}
    }
    return '';
  }

  function rawConfigSecretLabels() {
    // 体检要看**原始** config：读路径会先解密，解密后就分不清“明文”和“密文解出来的明文”。
    try {
      let text = fs.readFileSync(path.join(QQBOT_ROOT, 'config.json'), 'utf8');
      if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
      return plaintextSecretLabels(JSON.parse(text));
    } catch {
      return [];
    }
  }

  async function installChecks(bridge = null) {
    const all = readAll();
    const qqCfg = readQqConfig().config ?? {};
    const snow = qqCfg.snowluma ?? {};
    let runtimeBridge = bridge;
    if (!runtimeBridge) {
      try { runtimeBridge = await bridgeStatus(); } catch { runtimeBridge = null; }
    }
    let snowState = { state: 'unknown', hint: '' };
    try { snowState = await diagnoseSnowLuma(runtimeBridge?.snowluma ?? {}, { bridge: runtimeBridge }); } catch {}
    const bridgeSrc = path.join(QQBOT_ROOT, 'src', 'bridge.js');
    let secretsHardened = false;
    try {
      secretsHardened = isHardened(path.join(QQBOT_ROOT, 'state'))
        && isHardened(path.join(QQBOT_ROOT, 'config.json'));
    } catch {}
    return buildInstallChecks({
      nodeVersion: process.versions.node,
      dshVersion: resolveDshVersion(),
      dshBaseUrl: String(qqCfg.dsh?.baseUrl ?? ''),
      allowRemote: qqCfg.dsh?.allowRemote === true,
      secretsHardened,
      plaintextSecrets: rawConfigSecretLabels(),
      hasUnified: readUnified().hasUserFile,
      unifiedMasked: maskPath(UNIFIED_FILE),
      ownerQQ: String(all.unified?.admin?.qq ?? '').trim(),
      groups: Array.isArray(qqCfg.allow?.groups) ? qqCfg.allow.groups : [],
      privates: Array.isArray(qqCfg.allow?.private) ? qqCfg.allow.private : [],
      snow,
      snowState,
      qqEnabled: subsystemsConfig(qqCfg).qq.enabled === true,
      wakeGuard: runtimeBridge?.wakeGuard ?? null,
      bridgeSrc: fs.existsSync(bridgeSrc),
      bridgeMasked: maskPath(bridgeSrc),
      profile: dshProfileWithSurfcore(),
      token: String(qqCfg.consoleToken ?? '').trim(),
    });
  }

  function installStep(key, name) {
    const step = { key, name, status: 'running', detail: '', at: new Date().toISOString() };
    installJob.steps.push(step);
    return step;
  }

  function runCommand(cmd, args, { cwd, timeoutMs = 600_000 } = {}) {
    return new Promise((resolve) => {
      // shell:false：参数数组原样交给 CreateProcess。npm 走 npmInstallCommand()，
      // git/powershell 这类调用的参数也不含 shell 语法，统一不开 shell。
      const child = spawn(cmd, args, { cwd, windowsHide: true, shell: false });
      let out = '';
      const timer = setTimeout(() => { try { child.kill(); } catch {} }, timeoutMs);
      child.stdout?.on('data', (d) => { out += String(d).slice(0, 4000); });
      child.stderr?.on('data', (d) => { out += String(d).slice(0, 4000); });
      child.on('error', (error) => { clearTimeout(timer); resolve({ ok: false, out: String(error?.message ?? error) }); });
      child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, out: out.trim() }); });
    });
  }

  function doctorFix(body) {
    const all = readAll();
    const qqCfg = readQqConfig().config ?? {};
    const actions = planDoctorFix({
      hasUnified: readUnified().hasUserFile,
      hasToken: Boolean(String(qqCfg.consoleToken ?? '').trim()),
      ownerQQ: body?.ownerQQ,
      currentOwnerQQ: all.unified?.admin?.qq,
    });
    for (const action of actions) {
      if (action.startsWith('生成统一配置')) saveUnified({});
      else if (action.startsWith('生成控制台令牌')) saveQqConfig({ consoleToken: randomUUID().replace(/-/g, '') });
      else if (action.startsWith('写入管理员 QQ')) saveUnified({ admin: { qq: String(body.ownerQQ).trim() } });
    }
    return actions;
  }

  async function runInstall(opts) {
    const done = (step, ok, detail = '') => { step.status = ok ? 'ok' : 'fail'; step.detail = String(detail).slice(0, 600); };
    try {
      // 1) 本机依赖（只装运行桥接/插件所需的本机 npm 依赖；不下载项目本体/模型/SnowLuma）
      const depsStep = installStep('deps', '补齐本机依赖（npm install · 可能需要联网）');
      if (fs.existsSync(path.join(QQBOT_ROOT, 'node_modules', '.package-lock.json')) || fs.existsSync(path.join(QQBOT_ROOT, 'node_modules', 'express'))) {
        done(depsStep, true, '已经装过，跳过');
      } else {
        const npmCmd = npmInstallCommand({ env: process.env });
        if (!npmCmd.ok) {
          done(depsStep, false, `${npmCmd.code}：${npmCmd.error}；${npmCmd.hint}`);
          throw new Error(`${npmCmd.code}：${npmCmd.error}`);
        }
        const r = await runCommand(npmCmd.cmd, npmCmd.args, { cwd: QQBOT_ROOT, timeoutMs: 900_000 });
        done(depsStep, r.ok, r.ok ? '本机依赖已补齐' : (r.out.slice(-400) || 'npm install 失败：确认本机已安装 Node/npm 且网络可用'));
        if (!r.ok) throw new Error('依赖安装失败');
      }

      // 2) 注册到 DSH（只追加/更新本插件自己的条目；setup-dsh 会先备份被覆盖的 profile 文件，不动其它设置）
      const dshStep = installStep('dsh', '注册到 DSH（预设 / MCP / 插件；只更新本插件条目并先备份）');
      if (dshProfileWithSurfcore()) {
        done(dshStep, true, '已注册，跳过');
      } else {
        // profile 必须跟着"当前 DSH 用的那个"走：setup-dsh 默认写 web，
        // 而用户可能是 desktop/自定义 profile —— 写错地方插件根本不会出现。
        let profile = String(process.env.DSH_PROFILE ?? '').trim();
        if (!profile) {
          try {
            const names = fs.readdirSync(path.join(DSH_HOME, 'profiles')).filter((n) => fs.statSync(path.join(DSH_HOME, 'profiles', n)).isDirectory() && !n.includes('.'));
            profile = names.includes('web') ? 'web' : (names[0] ?? 'web');
          } catch { profile = 'web'; }
        }
        const r = await runCommand(process.execPath, [path.join(QQBOT_ROOT, 'scripts', 'setup-dsh.mjs'), profile], { cwd: QQBOT_ROOT, timeoutMs: 120_000 });
        done(dshStep, r.ok, r.ok ? '已注册（重启 DSH 生效）' : (r.out.slice(-400)));
      }

      // 3) 配置与令牌（只补缺失的骨架/令牌，save* 都是深度合并，不动已有 data/config/密钥）
      const cfgStep = installStep('config', '补齐配置骨架 / 控制台令牌（不覆盖已有内容）');
      const changed = doctorFix({ ownerQQ: opts.ownerQQ });
      done(cfgStep, true, changed.length ? changed.join('、') : '已经齐了');

      // 4) 只发现本机已在跑的 SnowLuma 并写入连接（不下载、不安装 SnowLuma；没开就跳过）
      const snowStep = installStep('snowluma', '发现本机 SnowLuma 连接（不下载、不安装 SnowLuma）');
      try {
        const found = await discoverSnowLumaConnection({ cfg: readQqConfig().config ?? {}, timeoutMs: 4000 });
        if (found.ok) {
          const snow = { httpUrl: found.baseUrl };
          if (found.wsUrl) snow.wsUrl = found.wsUrl;
          if (found.token) snow.accessToken = found.token;
          saveQqConfig({ snowluma: snow });
          done(snowStep, true, `已发现并写入连接：${found.self?.nickname ?? ''}（${found.self?.user_id ?? ''}）`);
        } else {
          snowStep.status = 'skipped';
          snowStep.detail = `没发现/没连上 SnowLuma（${String(found.error ?? '未启动').slice(0, 160)}）：它不是本流程下载安装的；请自行安装并启动扫码登录，之后到「QQ → 详细设置」点自动发现`;
        }
      } catch (error) {
        snowStep.status = 'skipped';
        snowStep.detail = `没发现 SnowLuma（${String(error?.message ?? error).slice(0, 160)}）：请自行安装并启动；本流程不会下载或安装它`;
      }

      // 5) 主人 + 白名单
      const idStep = installStep('identity', '写入主人 QQ 与白名单（只追加你确认的项）');
      if (opts.groups.length) {
        // 保留用户已有私聊白名单，只追加主人（2026-10-31：以前 [owner] 整体替换会冲掉用户加的人）
        const existingGroups = Array.isArray(readQqConfig().config?.allow?.groups) ? readQqConfig().config.allow.groups : [];
        const { allow, warnings } = normalizeAllowlist({
          allow: { ...(readQqConfig().config?.allow ?? {}), groups: [...new Set([...existingGroups, ...opts.groups])] },
          ownerQQ: opts.ownerQQ,
        });
        saveQqConfig({ allow });
        for (const w of warnings) pluginLog(`[安装] 白名单：${w.code} ${w.message}`);
        done(idStep, true, `追加 ${opts.groups.length} 个群（保留已有名单）${opts.ownerQQ ? ' + 主人私聊' : ''}${warnings.length ? `（${warnings.length} 条修正）` : ''}`);
      } else {
        done(idStep, true, '没选群，跳过（已有白名单保持不变；之后在「QQ」页的白名单卡里加）');
      }

      // 6) 可选：只读检查本机语音包 / 桌宠（不下载任何模型、权重、运行时）
      //    语音包的真实位置来自 config.json 的 voicePacks.dir，不是插件数据根；
      //    以前看 <插件数据根>/state/voice-packs，装了也会报「未装」。
      const optStep = installStep('optional', '检查本机可选组件（语音包 / 桌宠；不下载、不安装）');
      const voiceConfig = readQqConfig().config ?? {};
      const voiceLocal = detectLocalPack({
        baseDir: String(voiceConfig?.voicePacks?.dir || ''),
        fallbackDir: path.join(QQBOT_ROOT, 'state', 'voice-packs'),
        id: 'voice-local',
        extra: [path.join(QQBOT_ROOT, 'state', 'voice-packs')],
      });
      done(optStep, true, voiceLocal.installed ? `本机旧本地语音包已存在：${voiceLocal.dir}（可选）` : '本机旧本地语音包未安装（可选；不下载，不影响文字功能；新「发声」页的模型也需自备）');

      // 7) 按需启动桥接（只在本机依赖已补齐时；不安装 / 不启动 SnowLuma）
      const bridgeStep = installStep('bridge', '按需启动 QQ 桥接（不安装 SnowLuma）');
      try {
        const before = await bridgeStatus().catch(() => ({ running: false }));
        if (before.running) done(bridgeStep, true, `已在运行（端口 ${before.port}）`);
        else {
          await startBridge({ dshWebUrl: currentDshUrl() });
          done(bridgeStep, true, '已启动（SnowLuma 仍需自行启动并扫码登录）');
        }
      } catch (error) { done(bridgeStep, false, String(error?.message ?? error)); }
    } catch (error) {
      const last = installJob.steps[installJob.steps.length - 1];
      if (last && last.status === 'running') { last.status = 'fail'; last.detail = String(error?.message ?? error); }
    } finally {
      installJob.running = false;
      installJob.finishedAt = new Date().toISOString();
    }
  }

  return {
    installChecks,
    doctorFix,
    runInstall,
    getInstallJob: () => installJob,
    setInstallJob: (value) => { installJob = value; },
  };
}
