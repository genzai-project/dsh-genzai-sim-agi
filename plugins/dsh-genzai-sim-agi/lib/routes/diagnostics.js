import { readJsonObject } from '../plugin-utils.js';

/**
 * @file lib/routes/diagnostics.js
 * @role 诊断页：只读体检 / 基础环境修复（新手安装）/ doctor-fix / 备份与恢复
 * @exports createDiagnosticsHandler
 * @depends 由 index.js 注入 store/桥接/安装任务/诊断辅助等依赖（不反向 import index）
 * @note P77-S7：分组改为 基础环境 → 六个有开关/进程的子系统（主循环/QQ/微信/B站/工作/画画），游戏另用 16n-game.js 的只读块 → 平台 / 需自备 → 安全与可选；
 *       diag.ok 只由 level=fail 决定（warn 只提示、optional 是需自备/未配置）；counts / state 由 summarizeDiagnostics 统一算。
 *       诊断只读（工作目录可写是唯一既有探针，且仅在工作子系统启用时执行）；
 *       「新手安装（基础环境）」只补本机依赖/注册/配置/白名单并按需启动桥接，不下载项目本体，不安装 SnowLuma/模型/权重。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { buildSubsystemChecks, summarizeDiagnostics, makeDiagCheck, DIAG_GROUP_ORDER } from '../diag-subsystems.js';
import { subsystemsConfig } from '../../../../src/subsystems/config.js';
import { createStatusCache } from '../status-cache.js';

function text(value, max = 200) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function createDiagnosticsHandler(deps) {
  const {
    json, readBody, pluginLog, maskPath,
    PLUGIN_ROOT, QQBOT_ROOT, QQ_CONFIG, BILI_MJS, BILI_CONFIG, BILI_CRED, ALIGN_FILE,
    QQ_ALIGNMENT_BRIEF, BILI_ALIGNMENT_FILE,
    STATE_DIR, BACKUP_DIR, PRIVACY_POLICY_VERSION, QQ_STATE_DIR,
    resolvePersonaFile, readCurrentCharacter, characterPaths, supervisor,
    readAll, readQqConfig, saveQqConfig, saveUnified, readUnified,
    pathSummary, backupFile, safeBackupName, normalizeAllowlist,
    activeMemoryPaths, activePlatformStateDir,
    bridgeStatus, installChecks, installOk, doctorFix,
    discoverSnowLumaConnection, readTelemetryTail, summarizeTelemetry,
    getInstallJob, setInstallJob, runInstall,
    listAgentPresets = null,
    listBackups = null,
    statusCache = null,
    // P77-S7 可选依赖（缺了不影响主流程；对应可选体检项会用「未检测/无法确认」的诚实文案）：
    diagnoseSnowLuma = null,
    callBridge = null,
    paint = null,
    voiceCenter = null,
  } = deps;
  for (const [name, value] of Object.entries({
    json, readBody, readAll, readQqConfig, saveQqConfig, saveUnified, readUnified,
    pathSummary, backupFile, safeBackupName, resolvePersonaFile,
    activeMemoryPaths, activePlatformStateDir,
    bridgeStatus, installChecks, installOk, doctorFix, runInstall,
    getInstallJob, setInstallJob,
  })) {
    if (!value) throw new Error(`createDiagnosticsHandler: 缺少依赖 ${name}`);
  }
  if (!QQBOT_ROOT) throw new Error('createDiagnosticsHandler: 缺少依赖 QQBOT_ROOT');

  const cache = statusCache && typeof statusCache.get === 'function' ? statusCache : createStatusCache();

  async function buildDiagnostics() {
    // level 语义：ok=通过；optional=需自备/未配置（不影响使用）；warn=建议处理（不拖红整体）；fail=真的失败。
    // 每项带 group；ok / tone 由 makeDiagCheck 从 level 派生（tone 可被「无法确认/启动中」等中性态覆盖）。
    const checks = [];
    const add = (name, group, level, detail = '', fix = '', opts = {}) => {
      checks.push(makeDiagCheck(name, group, level, detail, fix, opts));
    };

    add('插件目录', '基础环境', fs.existsSync(PLUGIN_ROOT) ? 'ok' : 'fail', maskPath(PLUGIN_ROOT),
      fs.existsSync(PLUGIN_ROOT) ? '' : '插件目录不存在：用发布包 dist/installer/install.bat 修复/重装');
    add('项目根目录', '基础环境', fs.existsSync(QQBOT_ROOT) ? 'ok' : 'fail', maskPath(QQBOT_ROOT),
      fs.existsSync(QQBOT_ROOT) ? '' : '程序根目录不存在：用发布包 dist/installer/install.bat 修复/重装');

    const all = readAll();
    const qqConfig = readQqConfig().config ?? {};
    const switches = subsystemsConfig(qqConfig);
    const qqEnabled = switches.qq.enabled === true;
    const biliEnabled = switches.bili.enabled === true;
    const workEnabled = switches.work.enabled === true;
    const paintEnabled = switches.paint.enabled === true;
    const wechatEnabled = switches.wechat.enabled === true;

    // ── B站：工具链/配置是程序文件；未登录（cookie）是需自备（可选），不拖红 ──────────────
    const biliToolExists = fs.existsSync(BILI_MJS);
    add('B站工具链', 'B站', biliToolExists ? 'ok' : 'fail', biliToolExists ? maskPath(BILI_MJS) : '缺 tools/bili.mjs：程序文件不完整',
      biliToolExists ? '' : '用发布包 dist/installer/install.bat 修复/重装程序本体；然后完整重启 DSH');
    const biliConfigExists = fs.existsSync(BILI_CONFIG);
    if (biliConfigExists) {
      add('B站配置', 'B站', 'ok', `${maskPath(BILI_CONFIG)}（只读检查存在性，不回显内容）`);
    } else if (biliEnabled) {
      add('B站配置', 'B站', 'warn', '已开启 B站，但还没生成 B站配置文件',
        '到「B站」页保存一次设置或扫码登录后自动生成；仍不生成看「诊断 → 日志」');
    } else {
      add('B站配置', 'B站', 'optional', '未生成（可选）：还没用过 B站；首次保存/扫码登录后自动生成',
        '想用 B站 时到「B站」页扫码登录并保存即可');
    }
    const biliCredExists = fs.existsSync(BILI_CRED);
    add('B站登录（cookie）', 'B站', biliCredExists ? 'ok' : 'optional',
      biliCredExists ? '已写入（不回显内容）' : '未登录 / 未写入（需自备）：到「B站」页扫码登录后自动生成；登录前调度不会真正收发，不计失败',
      biliCredExists ? '' : '想收 B站 消息/评论/私信时到「B站」页扫码登录（账号需自备）；不登录不影响其它子系统');

    const unified = all.unified ?? {};
    const qqMemoryOn = unified.memory?.qqToBili?.enabled === true;
    if (qqMemoryOn) {
      const memPath = activeMemoryPaths().qqForBili;
      const memExists = fs.existsSync(memPath);
      add('QQ→B站记忆', '平台 / 需自备', memExists ? 'ok' : 'optional',
        memExists ? maskPath(memPath) : '已开启 QQ→B站 记忆，但还没生成摘要（可选）',
        memExists ? '' : '到「记忆」页确认 QQ→B站 记忆同步已开启并等待一次同步；不生成不影响聊天');
    }
    const briefPath = path.join(activePlatformStateDir(QQ_STATE_DIR()), 'bili-memory-brief.md');
    const briefExists = fs.existsSync(briefPath);
    add('B站→QQ 记忆简报', '平台 / 需自备', briefExists ? 'ok' : 'optional',
      briefExists ? '当前角色 bili/bili-memory-brief.md 已生成' : '还没生成（可选）：B站 记忆同步/定时刷新后自动生成；不影响其它功能',
      briefExists ? '' : '想用 B站→QQ 记忆简报时到「B站」页开启记忆同步，等一次刷新');

    // 并行探：ffmpeg（可选） / 桥接状态。两者互相独立。
    const [ffmpeg, bridge] = await Promise.all([
      new Promise((resolve) => {
        try {
          execFile('ffmpeg', ['-version'], { timeout: 5000, windowsHide: true }, (error) => resolve(!error));
        } catch { resolve(false); }
      }),
      bridgeStatus().catch(() => ({ running: false, ok: false, error: '桥接状态接口读不到' })),
    ]);
    add('ffmpeg（抽帧看画面）', '平台 / 需自备', ffmpeg ? 'ok' : 'optional',
      ffmpeg ? '可用' : '未安装（可选）：只影响“看懂视频/抽帧看画面”等能力，不影响聊天和其它功能',
      ffmpeg ? '' : '想用抽帧看画面时自行安装 ffmpeg 并加入 PATH；本入口不会自动下载/安装它');

    add('隐私策略', '安全与可选', PRIVACY_POLICY_VERSION >= 3 ? 'ok' : 'fail',
      `v${PRIVACY_POLICY_VERSION}（私信/密钥/PII 一律不跨平台）`,
      PRIVACY_POLICY_VERSION >= 3 ? '' : '插件版本过旧：用发布包 dist/installer/install.bat 完整更新后重启 DSH');

    // 预设清单、基础环境体检、SnowLuma 诊断、微信运行态、语音/画画能力状态并行准备。
    const presetPromise = Promise.resolve()
      .then(() => (typeof listAgentPresets === 'function' ? listAgentPresets() : null))
      .catch(() => null);
    const snowPromise = Promise.resolve()
      .then(() => (typeof diagnoseSnowLuma === 'function' ? diagnoseSnowLuma(bridge?.snowluma ?? {}, { bridge }) : null))
      .catch(() => null);
    const wechatPromise = (async () => {
      if (!wechatEnabled || bridge.running !== true || typeof callBridge !== 'function') return null;
      try {
        const res = await callBridge('/api/wechat/overview', { timeoutMs: 5000 });
        const data = res && res.data && typeof res.data === 'object' ? res.data : null;
        return res?.ok === true && data && data.ok !== false ? data : null;
      } catch { return null; }
    })();
    const voicePromise = Promise.resolve()
      .then(() => (voiceCenter && typeof voiceCenter.status === 'function' ? voiceCenter.status() : null))
      .catch(() => null);
    const paintPromise = (async () => {
      if (!paintEnabled || !paint || typeof paint.status !== 'function') return null;
      try { return await paint.status({ force: false }); } catch { return null; }
    })();

    let character = null;
    try { character = readCurrentCharacter(); } catch {}
    let characterDir = '';
    try { characterDir = character?.id ? (character.dir || characterPaths(character.id).dir) : ''; } catch {}
    let subsystemStatus = {};
    try { subsystemStatus = supervisor?.status?.() ?? {}; } catch { subsystemStatus = {}; }

    const [install, presetIds, snowState, wechatStatus, voiceStatus, paintStatus] = await Promise.all([
      installChecks(bridge),
      presetPromise,
      snowPromise,
      wechatPromise,
      voicePromise,
      paintPromise,
    ]);

    const installList = Array.isArray(install) ? install : [];
    const ownerQQ = String(unified?.admin?.qq ?? qqConfig.ownerQQ ?? '').trim();
    const subsystemChecks = buildSubsystemChecks({
      repoRoot: QQBOT_ROOT,
      presetIds,
      qqConfig,
      subsystemStatus,
      bridge,
      character: character?.id ? { id: character.id, name: character.name, dir: characterDir } : null,
      bridgeRunning: bridge.running === true,
      wechatStatus,
      ownerQQ,
      snowState,
    });

    // P14-R3：工作目录可写体检（只写一个探针文件再删；不自动改 ACL）。只在工作子系统启用时要求。
    if (workEnabled) {
      const workRoot = String(subsystemStatus?.work?.root || '');
      if (!workRoot) {
        add('工作目录可写', '工作', 'warn', '无法确认：运行态没给出工作目录',
          '打开「开关 → 总控」启动工作后重试；或到「工作」页检查允许根目录', { tone: '' });
      } else {
        try {
          fs.mkdirSync(workRoot, { recursive: true });
          const probe = path.join(workRoot, `.diag-${process.pid}-${Date.now()}.tmp`);
          fs.writeFileSync(probe, 'ok', 'utf8');
          fs.unlinkSync(probe);
          add('工作目录可写', '工作', 'ok', workRoot);
        } catch (error) {
          add('工作目录可写', '工作', 'fail', `写不进去：${text(error?.message ?? error, 160)}`,
            '检查工作目录的 ACL / 磁盘空间；本插件不自动改系统权限');
        }
      }
    }

    // ── 需自备 / 可选能力（level=optional 不计 fail/warn；绝不用名字里有没有「可选」来判断）────
    if (voiceStatus && typeof voiceStatus === 'object') {
      const speak = voiceStatus.local?.speak ?? {};
      if (speak.state === 'ready') {
        add('本地语音（VoxCPM2）', '平台 / 需自备', 'ok', '本机语音可用（免费、本地；由「发声」页统一管理）');
      } else {
        add('本地语音（VoxCPM2）', '平台 / 需自备', 'optional',
          `未配置 / 未就绪（可选）：${text(speak.reason, 180) || '需自备 audio.cpp 运行时与 VoxCPM2 权重'}；本入口不会下载模型/权重`,
          '想用本机发声时到「发声」页查看本机依赖说明并自行准备运行时与权重；不影响文字和其它子系统');
      }
      const cloudProviders = Array.isArray(voiceStatus.cloud?.providers) ? voiceStatus.cloud.providers : [];
      const readyCloud = cloudProviders.filter((p) => p && p.state === 'ready');
      if (readyCloud.length) {
        add('云端语音（MiniMax / 火山引擎）', '平台 / 需自备', 'ok',
          `已配置：${readyCloud.map((p) => p.id || '云端语音').join('、')}（按量计费；需你显式选择 + 三档额度 + 启用才会调用）`);
      } else {
        add('云端语音（MiniMax / 火山引擎）', '平台 / 需自备', 'optional',
          '未配置（可选）：云端语音未配置凭据；不会发起任何云端请求，不影响文字功能',
          '想用云端发声时到「发声」页按说明配置（MiniMax 走 DSH 凭据 MINIMAX_API_KEY；火山引擎填 AppID / AccessKey / 音色 ID）；按量计费需你显式启用');
      }
    }
    {
      const p = paintStatus && typeof paintStatus === 'object' ? paintStatus : null;
      if (!paintEnabled) {
        add('本机画画引擎（ComfyUI / 工作台）', '平台 / 需自备', 'optional',
          '未启用画画，不要求本机引擎（ComfyUI 与工作台需自备，不随包分发、不自动下载）',
          '想用本机画画时到「开关 → 总控」打开画画，再到「画画」页按说明准备并启动本机服务；DSH 生图与其它功能不受影响');
      } else {
        const gatewayOk = p?.gateway?.ok === true;
        const comfyOk = p?.comfy?.ok === true;
        const detail = p
          ? `工作台网关：${gatewayOk ? '已连接' : `未连接${p.gateway?.error ? `（${text(p.gateway.error, 100)}）` : ''}`} · ComfyUI 引擎：${comfyOk ? '已连接' : `未连接${p.comfy?.error ? `（${text(p.comfy.error, 100)}）` : ''}`}`
          : '未检测：读不到本机画画引擎状态（可选）';
        add('本机画画引擎（ComfyUI / 工作台）', '平台 / 需自备', gatewayOk && comfyOk ? 'ok' : 'optional', detail,
          gatewayOk && comfyOk ? '' : '想用本机画画时到「画画」页启动本机服务 / 检查 ComfyUI 地址；它们需自备，不随包分发、不自动下载；不装不影响其它功能');
      }
    }

    const seen = new Set();
    const allChecks = [...installList, ...subsystemChecks, ...checks]
      .filter((c) => {
        if (!c || typeof c !== 'object') return false;
        const key = `${c.group || '基础环境'}::${c.name}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .map((c) => {
        const lv = ['ok', 'optional', 'warn', 'fail'].includes(c.level) ? c.level : 'fail';
        const group = DIAG_GROUP_ORDER.includes(c.group) ? c.group : '基础环境';
        return {
          ...c,
          group, level: lv,
          ok: lv === 'ok' || lv === 'optional',
          tone: typeof c.tone === 'string' ? c.tone : (lv === 'ok' ? 'good' : lv === 'warn' ? 'warn' : lv === 'fail' ? 'bad' : ''),
          fix: c.fix ?? '',
        };
      })
      .sort((a, b) => DIAG_GROUP_ORDER.indexOf(a.group) - DIAG_GROUP_ORDER.indexOf(b.group));
    const summary = summarizeDiagnostics(allChecks);
    const telemetry = summarizeTelemetry(
      readTelemetryTail(path.join(STATE_DIR, 'context-telemetry-plugin.jsonl'), 512 * 1024),
      { limit: 20 },
    );
    return {
      // diag.ok / overall / counts / state 全部只按 level 算：fail 才拖红；warn 只提示；optional 不计失败。
      ok: summary.ok,
      overall: summary.overall,
      noFailures: summary.noFailures,
      state: summary.state,
      counts: summary.counts,
      checks: allChecks,
      groups: [...DIAG_GROUP_ORDER],
      installOk: installOk(installList),
      install: getInstallJob(),
      bridge,
      paths: pathSummary(),
      telemetry: { recent: telemetry, count: telemetry.length },
      checkedAt: new Date().toISOString(),
      backups: typeof listBackups === 'function' ? listBackups(20) : [],
    };
  }

  return async function handleDiagnostics(req, res) {
    if (req.method === 'GET') {
      const force = /(?:^|[?&])refresh=1(?:&|$)/.test(String(req.url || ''));
      const timings = /(?:^|[?&])timings=1(?:&|$)/.test(String(req.url || ''));
      const startedAt = Date.now();
      const payload = await cache.get('diagnostics', 30_000, buildDiagnostics, { force });
      json(res, 200, timings ? { ...payload, timings: { totalMs: Date.now() - startedAt, cached: !force } } : payload);
      return;
    }
    const body = await readJsonObject(readBody, req);
    // ── 基础环境修复入口：只读发现本机 SnowLuma（不下载、不安装）→ 列本机已有群供主人勾选 ──
    if (body.action === 'install-scan') {
      const cfg = readQqConfig().config ?? {};
      let found = { ok: false, error: '未探测' };
      try { found = await discoverSnowLumaConnection({ cfg, timeoutMs: 4000 }); } catch (error) { found = { ok: false, error: String(error?.message ?? error) }; }
      let groups = [];
      if (found.ok) {
        try {
          const resp = await fetch(`${found.baseUrl}/get_group_list`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(found.token ? { Authorization: `Bearer ${found.token}` } : {}) },
            body: '{}',
          });
          const data = await resp.json().catch(() => ({}));
          groups = (Array.isArray(data?.data) ? data.data : [])
            .map((g) => ({ id: String(g.group_id ?? ''), name: String(g.group_name ?? '') }))
            .filter((g) => /^\d{5,15}$/.test(g.id));
        } catch {}
      }
      json(res, 200, {
        ok: found.ok,
        error: found.ok ? '' : String(found.error ?? '连不上 SnowLuma'),
        snow: {
          online: Boolean(found.ok),
          uin: String(found.self?.user_id ?? ''),
          nickname: String(found.self?.nickname ?? ''),
          httpUrl: found.baseUrl ?? '',
          wsUrl: found.wsUrl ?? '',
          hasToken: Boolean(found.token),
          wsToken: Boolean(found.wsToken),
        },
        groups,
      });
      return;
    }
    // ── 基础环境修复：补齐本机依赖 → 注册 DSH（只更新本插件条目）→ 补配置/令牌 → 发现 SnowLuma
    //    （需自备，不安装）→ 追加主人/白名单 → 只读检查可选组件 → 按需启动桥接。不下载项目本体/模型/权重。
    if (body.action === 'install-run') {
      const job = getInstallJob();
      if (job.running) { json(res, 200, { ok: true, install: job }); return; }
      const opts = {
        ownerQQ: String(body.ownerQQ ?? '').trim(),
        groups: (Array.isArray(body.groups) ? body.groups : []).map((g) => String(g ?? '').trim()).filter((g) => /^\d{5,15}$/.test(g)),
        voice: body.voice === true,
        pet: body.pet === true,
      };
      const nextJob = { running: true, startedAt: new Date().toISOString(), finishedAt: null, steps: [] };
      setInstallJob(nextJob);
      void runInstall(opts);
      json(res, 200, { ok: true, install: nextJob });
      return;
    }
    if (body.action === 'install-apply') {
      const changed = [];
      const cfg = readQqConfig().config ?? {};
      // 1) 端点 / token：服务端再发现一次（不把 token 交给浏览器；只写入发现的连接，不动其它 snowluma 配置）
      if (body.discoverSnow !== false) {
        try {
          const found = await discoverSnowLumaConnection({ cfg, timeoutMs: 4000 });
          if (found.ok) {
            const snow = { httpUrl: found.baseUrl };
            if (found.wsUrl) snow.wsUrl = found.wsUrl;
            if (found.token) snow.accessToken = found.token;
            saveQqConfig({ snowluma: snow });
            changed.push('写入 SnowLuma 地址与 token');
          }
        } catch {}
      }
      // 2) 主人 QQ（用户确认过的才写）
      const owner = String(body.ownerQQ ?? '').trim();
      if (/^\d{5,15}$/.test(owner)) {
        saveUnified({ admin: { qq: owner } });
        changed.push('写入管理员 QQ');
      }
      // 3) 白名单：只追加用户点过 confirm 的群（保留已有群与私聊白名单，不覆盖）
      const groups = (Array.isArray(body.groups) ? body.groups : [])
        .map((g) => String(g ?? '').trim())
        .filter((g) => /^\d{5,15}$/.test(g));
      if (body.applyGroups && groups.length) {
        const existingGroups = Array.isArray(cfg.allow?.groups) ? cfg.allow.groups : [];
        const merged = [...new Set([...existingGroups, ...groups])];
        const { allow, warnings } = normalizeAllowlist({
          allow: { ...(cfg.allow ?? {}), groups: merged },
          ownerQQ: owner || cfg.ownerQQ || '',
        });
        saveQqConfig({ allow });
        for (const w of warnings) pluginLog(`[install-apply] 白名单：${w.code} ${w.message}`);
        changed.push(`写入白名单（追加 ${groups.length} 个群，保留已有名单${owner ? ' + 主人私聊' : ''}${warnings.length ? `，${warnings.length} 条修正` : ''}）`);
      }
      // 4) 配置骨架 / 控制台令牌（只补缺失项，不覆盖已有配置/密钥）
      for (const action of doctorFix({ ownerQQ: owner })) {
        if (!changed.includes(action)) changed.push(action);
      }
      json(res, 200, { ok: true, changed, needRestart: changed.some((c) => /DSH|白名单/.test(c)) });
      return;
    }
    if (body.action === 'doctor-fix') {
      const changed = doctorFix(body);
      json(res, 200, { ok: true, changed, restartRequired: changed.length > 0 });
      return;
    }
    if (body.action === 'backup') {
      const created = [];
      for (const [label, file] of [
        ['qq-config', QQ_CONFIG], ['bili-config', BILI_CONFIG], ['unified-config', path.join(STATE_DIR, 'config.json')],
        ['persona', resolvePersonaFile()], ['alignments', ALIGN_FILE],
        ['qq-memory', activeMemoryPaths().qqForBili], ['qq-alignment', QQ_ALIGNMENT_BRIEF], ['bili-alignment', BILI_ALIGNMENT_FILE],
      ]) {
        const out = backupFile(file, label);
        if (out) created.push({ label, file: maskPath(out) });
      }
      json(res, 200, { ok: true, created });
      return;
    }
    if (body.action === 'restore') {
      const name = safeBackupName(body.name);
      if (!name) { json(res, 400, { ok: false, error: '备份名非法' }); return; }
      const source = path.join(BACKUP_DIR, name);
      if (!fs.existsSync(source)) { json(res, 404, { ok: false, code: 'PERSONA_BACKUP_MISSING', error: '备份不存在', hint: '刷新备份列表后重试' }); return; }
      const map = [
        ['qq-config-', QQ_CONFIG], ['bili-config-', BILI_CONFIG], ['unified-config-', path.join(STATE_DIR, 'config.json')],
        ['persona-', resolvePersonaFile()], ['alignments-', ALIGN_FILE],
      ];
      const hit = map.find(([prefix]) => name.startsWith(prefix));
      if (!hit) { json(res, 400, { ok: false, error: '这个备份不支持一键恢复（请手动复制）' }); return; }
      backupFile(hit[1], 'before-restore');
      fs.copyFileSync(source, hit[1]);
      json(res, 200, { ok: true, restored: name, target: maskPath(hit[1]) });
      return;
    }
    json(res, 400, { ok: false, error: '未知 action' });
  };
}
