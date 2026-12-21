/**
 * @file lib/diag-subsystems.js
 * @role P77-S7 诊断页体检（按六个真实子系统 + 基础环境）：状态真值表消费、预设/门禁/模型/工具通道/角色/命令表、QQ 配置与 SnowLuma、微信小助手、唤醒额度
 * @exports buildSubsystemChecks, summarizeDiagnostics, DIAG_GROUP_ORDER, diagCheckOk
 * @depends src/subsystems/status.js（唯一真值表纯函数）、config.js、model-config.js、commands.js、prompt-modules.js
 * @note 纯函数：不探端口、不写文件；读不到的运行态标「无法确认」并给下一步，不假装通过、也不判失败。
 * @ai 改这个文件前：① 每项都要有「怎么补」；② 不要把密钥/明文码写进 detail；
 *     ③ 只有 level=fail 才是真失败（红色）；warn 只提示、optional 是需自备/未配置（中性）；禁止用名字里有没有「可选」来判断；
 *     ④ 关闭的子系统永远 ok/中性，不看残留 running/error；新增检查补 test-diag-subsystems / test-p77-s7-status-diagnostics。
 */
import fs from 'node:fs';
import path from 'node:path';
import { subsystemsConfig, SUBSYSTEM_LABELS, SUBSYSTEM_IDS } from '../../../src/subsystems/config.js';
import { subsystemModel, modelSpecText } from '../../../src/subsystems/model-config.js';
import { readCommands, archivePath } from '../../../src/subsystems/commands.js';
import { readPromptGates, promptModulesPath, listPromptSegments } from '../../../src/prompt-modules.js';
import {
  normalizeStatusTone, deriveSubsystemStatus, deriveQqStatus, deriveWechatStatus,
} from '../../../src/subsystems/status.js';

export const DIAG_LEVELS = Object.freeze(['ok', 'optional', 'warn', 'fail']);

/** 诊断页分组顺序（唯一）：基础环境 → 六子系统 → 平台 / 需自备 → 安全与可选。 */
export const DIAG_GROUP_ORDER = Object.freeze([
  '基础环境', '主循环', 'QQ', '微信', 'B站', '工作', '画画', '平台 / 需自备', '安全与可选',
]);

/** 体检项的单条 `ok` 语义：只有 ok / optional 才算「这一项没问题」；warn/fail 都不算 ok。 */
export function diagCheckOk(level) {
  const lv = String(level ?? '');
  return lv === 'ok' || lv === 'optional';
}

/** 级别 → 默认颜色 tone（ok 绿 / warn 黄 / fail 红 / optional 与未知 中性灰）。 */
export function toneForLevel(level) {
  if (level === 'ok') return 'good';
  if (level === 'warn') return 'warn';
  if (level === 'fail') return 'bad';
  return '';
}

/** 造一条标准体检项：level 是唯一事实，ok/tone 都由 level 派生（tone 可被「无法确认/启动中」等中性态覆盖）。 */
export function makeDiagCheck(name, group, level, detail = '', fix = '', opts = {}) {
  const lv = DIAG_LEVELS.includes(level) ? level : 'fail';
  return {
    name, group, level: lv,
    ok: diagCheckOk(lv),
    tone: opts.tone === undefined ? toneForLevel(lv) : normalizeStatusTone(opts.tone),
    detail, fix,
  };
}

/**
 * 诊断汇总（CONTRACT §1.2 / §1.3）：**只看 level**。
 *  - ok：没有任何 fail（warn 只提示、optional 不计失败）；
 *  - overall：'ok' | 'fail'；
 *  - state：{ overall, noFailures, ok, optional, warn, fail }；
 *  - counts：{ ok, optional, warn, fail }。
 * 禁止按名称文案（例如名字里带「可选」）判断——只认 level 字段。
 */
export function summarizeDiagnostics(checks = []) {
  const counts = { ok: 0, optional: 0, warn: 0, fail: 0 };
  for (const check of Array.isArray(checks) ? checks : []) {
    const lv = check && DIAG_LEVELS.includes(check.level) ? check.level : 'fail';
    counts[lv] += 1;
  }
  const noFailures = counts.fail === 0;
  const overall = noFailures ? 'ok' : 'fail';
  return {
    ok: noFailures,
    overall,
    noFailures,
    counts,
    state: { overall, noFailures, ...counts },
  };
}

/** [给人看的标签, 相对程序根的文件, DSH 注册 id]。 */
const PRESET_FILES = Object.freeze([
  ['主循环', 'dsh/agent-presets/genzai-main/agent.cordis.yml', 'genzai-main'],
  ['QQ', 'dsh/agent-presets/qq-chat-v2/agent.cordis.yml', 'qq-chat-v2'],
  ['微信', 'dsh/agent-presets/genzai-wechat/agent.cordis.yml', 'genzai-wechat'],
  ['B站', 'dsh/agent-presets/genzai-bili/agent.cordis.yml', 'genzai-bili'],
  ['工作（3 级）', 'dsh/agent-presets/genzai-work/agent.cordis.yml', 'genzai-work'],
  ['工作（2 级）', 'dsh/agent-presets/genzai-work-safe/agent.cordis.yml', 'genzai-work-safe'],
  ['工作（1 级）', 'dsh/agent-presets/genzai-work-danger/agent.cordis.yml', 'genzai-work-danger'],
  ['画画', 'dsh/agent-presets/genzai-paint/agent.cordis.yml', 'genzai-paint'],
]);

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/**
 * 六子系统 + 基础环境体检。
 * @param {object} input
 * @param {string} [input.repoRoot] 程序根（读预设文件）
 * @param {object} [input.qqConfig] 当前 QQ/桥接配置（subsystems / allow / snowluma）
 * @param {object} [input.subsystemStatus] supervisor.status()
 * @param {object} [input.bridge] bridgeStatus() 结果（running / ok / error / snowluma / wakeGuard）
 * @param {object|null} [input.character] {id,name,dir}
 * @param {boolean} [input.bridgeRunning]
 * @param {string[]|null} [input.presetIds] DSH 已注册 preset id 清单；null=读不到（warn 无法确认）
 * @param {object|null} [input.wechatStatus] 桥接 /api/wechat/overview 的 data（只在微信启用且桥接在跑时读取）
 * @param {string} [input.ownerQQ] 主人 QQ（统一配置 admin.qq 或旧 ownerQQ）
 * @param {object|null} [input.snowState] diagnoseSnowLuma() 结果（补充提示文案）
 * @returns {Array<{name:string,group:string,level:'ok'|'optional'|'warn'|'fail',ok:boolean,tone:string,detail:string,fix:string}>}
 */
export function buildSubsystemChecks({
  repoRoot = '',
  qqConfig = {},
  subsystemStatus = {},
  bridge = {},
  character = null,
  bridgeRunning = false,
  presetIds = null,
  wechatStatus = null,
  ownerQQ = '',
  snowState = null,
} = {}) {
  const checks = [];
  const add = (name, group, level, detail, fix = '', opts = {}) => {
    checks.push(makeDiagCheck(name, group, level, detail, fix, opts));
  };
  /** 把真值表结果落成体检项：error→fail；warn/unknown→warn（unknown tone 中性）；其余 ok；颜色来自真值表。 */
  const addTruth = (name, group, truth, fix = '') => {
    let level = 'ok';
    if (truth.key === 'error') level = 'fail';
    else if (truth.key === 'warn' || truth.key === 'unknown') level = 'warn';
    else if (truth.key === 'optional') level = 'optional';
    const detail = truth.key === 'error' || truth.key === 'off'
      ? (truth.detail || truth.label)
      : truth.key === 'running'
        ? (truth.detail && truth.detail !== '运行中' ? truth.detail : truth.label)
        : (truth.detail && truth.detail !== truth.label ? `${truth.label}：${truth.detail}` : truth.label);
    add(name, group, level, detail, fix, { tone: truth.tone });
  };
  const switches = subsystemsConfig(qqConfig);
  const status = subsystemStatus && typeof subsystemStatus === 'object' ? subsystemStatus : {};
  const hasStatus = status.ok !== false && ['main', 'qq', 'wechat', 'bili', 'work', 'paint', 'switches']
    .some((key) => status[key] && typeof status[key] === 'object');
  const statusUnknown = !hasStatus;
  const main = status.main ?? {};
  const bili = status.bili ?? {};
  const wechat = status.wechat ?? {};
  const work = status.work ?? {};
  const paint = status.paint ?? {};
  const bridgeObj = bridge && typeof bridge === 'object' ? bridge : {};
  const bridgeRunningNow = bridgeRunning === true || bridgeObj.running === true;
  const bridgeOk = bridgeObj.ok !== false;
  const bridgeError = String(bridgeObj.error ?? '').trim();
  const snowConnected = bridgeObj.snowluma?.connected === true;
  const snowEverConnected = bridgeObj.snowluma?.everConnected === true;
  const snowConfigured = Boolean(
    String(qqConfig?.snowluma?.httpUrl ?? '').trim()
    || String(qqConfig?.snowluma?.wsUrl ?? '').trim()
    || String(qqConfig?.snowluma?.accessToken ?? '').trim()
    || bridgeObj.snowluma?.configured === true,
  );
  const snowHint = String(snowState?.hint ?? '').trim();

  // ── 六子系统：同一个真值表纯函数，关着就是「已关闭」中性，不看残留 running/error ──────────
  const mainTruth = deriveSubsystemStatus({
    enabled: switches.main.enabled === true,
    running: main.running === true,
    starting: main.starting === true,
    error: String(main.error ?? ''),
    unknown: statusUnknown,
  });

  const qqEnabled = switches.qq.enabled === true;
  const qqTruth = deriveQqStatus({
    enabled: qqEnabled,
    bridgeRunning: bridgeRunningNow,
    bridgeOk,
    bridgeError,
    snowConnected,
    snowEverConnected,
    snowConfigured,
  });

  const wechatEnabled = switches.wechat.enabled === true;
  const wechatTruth = deriveWechatStatus({
    enabled: wechatEnabled,
    bridgeRunning: bridgeRunningNow,
    bridgeOk,
    bridgeError,
    dispatchError: String(wechat.dispatchError ?? ''),
    unknown: statusUnknown && !bridgeRunningNow,
  });

  const biliTruth = deriveSubsystemStatus({
    enabled: switches.bili.enabled === true,
    running: bili.running === true,
    error: String(bili.error ?? ''),
    unknown: statusUnknown,
    runningLabel: '运行中（调度在跑）',
    warnLabel: '已开启，调度还没跑起来',
  });

  const workTruth = deriveSubsystemStatus({
    enabled: switches.work.enabled === true,
    running: work.running === true,
    armed: work.armed === true,
    error: String(work.error ?? ''),
    unknown: statusUnknown,
    pendingLabel: '已开启，待任务',
    pendingDetail: '已就绪，等任务；任务由主循环写进命令表',
    runningLabel: '执行中',
    warnLabel: '已开启，还没跑起来',
  });

  const paintTruth = deriveSubsystemStatus({
    enabled: switches.paint.enabled === true,
    running: paint.running === true,
    armed: paint.armed === true,
    error: String(paint.error ?? ''),
    unknown: statusUnknown,
    pendingLabel: '已开启，待任务',
    pendingDetail: '已开启，待主循环派单；待命不烧 token',
    runningLabel: '任务执行中',
    warnLabel: '已开启，还没跑起来',
  });

  const unknownFix = '稍后点「重新体检」；仍读不到就看「诊断 → 日志」或重启 DSH';
  addTruth('主循环 子系统', '主循环', mainTruth,
    mainTruth.key === 'warn' ? '到「开关 → 总控」勾选主循环并点「启动所选」；仍不跑就看插件日志（诊断 → 日志）' : unknownFix);

  // QQ 子系统详情：附上 SnowLuma 诊断提示（有就带，不泄露任何令牌）
  let qqDetail = qqTruth.detail || qqTruth.label;
  if (qqEnabled && snowHint && qqTruth.key !== 'running') qqDetail += `（SnowLuma 诊断：${snowHint}）`;
  const qqFix = {
    warn: bridgeRunningNow
      ? '到「QQ → 详细设置 → SnowLuma 连接与启动」填地址/令牌或点自动发现，再启动 SnowLuma 并扫码登录（第三方运行时需自备，不随包分发）'
      : '到「开关 → 进程启动」启动 QQ 桥接；QQ 收发还需要 SnowLuma（需自备）',
    error: snowEverConnected && !snowConnected
      ? '启动 / 重启 SnowLuma 并扫码登录；恢复后看护横幅会自动消失'
      : '到「诊断 → 日志」看桥接错误，或在「开关 → 进程启动」重启桥接；持续失败看桥接日志',
    unknown: unknownFix,
  }[qqTruth.key] ?? '';
  add('QQ 子系统', 'QQ', qqTruth.key === 'error' ? 'fail' : (qqTruth.key === 'warn' ? 'warn' : 'ok'),
    qqTruth.key === 'off' ? qqDetail
      : qqTruth.key === 'running' ? `${qqTruth.label} · ${qqDetail}`
        : `${qqTruth.label}：${qqDetail}`,
    qqFix, { tone: qqTruth.tone });

  add('微信 子系统', '微信', wechatTruth.key === 'error' ? 'fail' : (wechatTruth.key === 'warn' ? 'warn' : 'ok'),
    `${wechatTruth.label}${wechatTruth.detail ? ` · ${wechatTruth.detail}` : ''}`,
    wechatTruth.key === 'warn' ? '到「开关 → 进程启动」启动 QQ 桥接（微信运行时由桥接托管）'
      : (wechatTruth.key === 'error' ? '到「微信」页看运行时状态，或看「诊断 → 日志」的桥接错误' : ''),
    { tone: wechatTruth.tone });

  addTruth('B站 子系统', 'B站', biliTruth,
    biliTruth.key === 'warn' ? '到「B站」页扫码登录并确认账号；仍不起看「诊断 → 日志」或重启 DSH' : unknownFix);
  addTruth('工作 子系统', '工作', workTruth,
    workTruth.key === 'warn' ? '到「开关 → 总控」勾选工作并点「启动所选」；工作只接主循环派进命令表的任务' : unknownFix);
  addTruth('画画 子系统', '画画', paintTruth,
    paintTruth.key === 'warn' ? '到「开关 → 总控」勾选画画并点「启动所选」；本机引擎/ComfyUI 是可选外部依赖（见「画画」页）' : unknownFix);

  // ── 微信小助手（依赖项，不是子系统本体）：只在微信启用时才要求 ───────────────────────────
  if (!wechatEnabled) {
    add('微信小助手', '微信', 'optional',
      '未启用微信，不要求小助手（默认关；需自备专用 Python 3.12 venv 与固定版本微信 4.2.0.53）',
      '想用微信时再到「微信」页按 requirements.txt 准备小助手与真实适配层（vendor）；不装不影响其它子系统');
  } else if (!bridgeRunningNow) {
    add('微信小助手', '微信', 'warn', '无法确认：QQ 桥接没在跑，读不到小助手状态（微信运行时由桥接托管）',
      '先到「开关 → 进程启动」启动 QQ 桥接，再回来点「重新体检」', { tone: '' });
  } else {
    const helper = wechatStatus && wechatStatus.ok !== false && wechatStatus.helper && typeof wechatStatus.helper === 'object'
      ? wechatStatus.helper : null;
    if (!helper) {
      add('微信小助手', '微信', 'warn', '无法确认：读不到微信运行态（/api/wechat/overview 不可用或超时）',
        '先确认桥接在跑、版本匹配；到「微信」页刷新看小助手状态，或看「诊断 → 日志」', { tone: '' });
    } else if (helper.lastError && helper.running !== true) {
      add('微信小助手', '微信', 'fail', `启动失败：${String(helper.lastError).slice(0, 160)}`,
        '到「微信」页「小助手与诊断」重启小助手并看小助手日志；确认已按 wechat-helper/requirements.txt 准备专用 Python 3.12 venv，且装有固定版本微信 4.2.0.53');
    } else if (helper.running !== true) {
      add('微信小助手', '微信', 'warn',
        helper.manualStopped === true
          ? '小助手已被手动停止：微信开关开着，但不会自动收发'
          : '已开启微信，但小助手还没跑起来',
        '到「微信」页「小助手与诊断」启动小助手；首次使用需自备 Python 3.12 venv、依赖与微信 4.2.0.53（本页不会下载或安装它们）');
    } else if (helper.simulated === true) {
      add('微信小助手', '微信', 'warn',
        `小助手在跑，但适配层是演示用的 fake（adapter=${helper.adapter || 'fake'}）：不会真的收发微信`,
        '到「微信」页改用真实适配层 vendor（需自备微信 4.2.0.53 与专用 Python 3.12 venv）；fake 只用于测试/演示');
    } else if (helper.loggedIn !== true) {
      add('微信小助手', '微信', 'warn',
        `小助手进程在跑，但微信还没登录 / 窗口没找到${helper.wechatVersion ? `（检测到微信 ${helper.wechatVersion}）` : ''}`,
        '打开并登录电脑版微信 4.2.0.53，再到「微信」页重启小助手；真实收发使用 vendor 适配层');
    } else {
      add('微信小助手', '微信', 'ok',
        `运行中 · 小助手已登录${helper.adapter ? `（适配层 ${helper.adapter}）` : ''}${helper.simulated === true ? ' · 注意：演示 fake 适配层，不会真的收发' : ''}`,
        '', { tone: helper.simulated === true ? 'warn' : 'good' });
    }
  }

  // ── QQ：主人 QQ / 白名单（只是配置建议，没开 QQ 时中性可选，永不判失败）───────────────────
  {
    const owner = String(ownerQQ || qqConfig?.ownerQQ || '').trim();
    const allow = qqConfig?.allow && typeof qqConfig.allow === 'object' ? qqConfig.allow : {};
    const groups = Array.isArray(allow.groups) ? allow.groups : [];
    const privates = Array.isArray(allow.private) ? allow.private : [];
    const allowCount = groups.length + privates.length;
    if (owner && allowCount > 0) {
      add('QQ 主人与白名单', 'QQ', 'ok',
        `已配置：主人 QQ 已设置（不回显）· 白名单 ${groups.length} 个群 / ${privates.length} 个私聊`, '', { tone: 'good' });
    } else if (!qqEnabled) {
      add('QQ 主人与白名单', 'QQ', 'optional',
        `未配置（可选）：${owner ? '主人 QQ 已设置' : '还没填主人 QQ'} · 白名单 ${groups.length} 个群 / ${privates.length} 个私聊；打开 QQ 前再补齐`,
        '到「QQ」页的管理员 / 白名单卡片填写；或在本页「新手安装（基础环境）」里写入主人 QQ 与要放行的群（不会覆盖已有 white 名单以外的配置）');
    } else {
      const missing = [!owner ? '主人 QQ' : '', allowCount === 0 ? '群/私聊白名单' : ''].filter(Boolean).join('、');
      add('QQ 主人与白名单', 'QQ', 'warn', `已开启 QQ，但还没配齐：${missing}（缺主人 QQ 时不知道谁是主人；白名单为空时谁都不理）`,
        '到「QQ」页的管理员 / 白名单卡片填写，或在本页「新手安装（基础环境）」里补上');
    }
  }

  // ── 唤醒额度（桥接运行态才有；额度用完只是提示，不判失败）────────────────────────────────
  {
    const guardRows = Array.isArray(bridgeObj.wakeGuard?.conversations) ? bridgeObj.wakeGuard.conversations : [];
    if (guardRows.length && bridgeObj.wakeGuard?.enabled === false) {
      add('唤醒额度', 'QQ', 'ok', 'Token 防爆破已关闭：不按次数拦唤醒（仍受每分钟/每小时限频与每日 token 额度约束）', '', { tone: '' });
    } else if (guardRows.length) {
      const keyLabel = (key) => {
        const text = String(key ?? '');
        const priv = /^private:(\d+)$/.exec(text);
        if (priv) return `私聊 ${priv[1]}`;
        const grp = /^group:(.+)$/.exec(text);
        if (grp) return `群 ${grp[1]}`;
        const cur = /^current:(.+)$/.exec(text);
        if (cur) return `当前角色（${cur[1]}）`;
        return text;
      };
      const blocked = guardRows.filter((row) => row?.blocked === true);
      if (blocked.length) {
        add('唤醒额度', 'QQ', 'warn',
          `今日已用完：${blocked.map((row) => `${keyLabel(row.key)} ${row.dayCount}/${row.maxDay}`).join('、')}——额度内不会再回消息`,
          '到「QQ → 详细设置 → 唤醒与收尾 → 唤醒次数保护」调高「私聊每天最多醒」；或等次日 00:00 自动重置');
      } else {
        add('唤醒额度', 'QQ', 'ok',
          `今日已用：${guardRows.map((row) => `${keyLabel(row.key)} ${row.dayCount}/${row.maxDay || '不限'}`).join('、')}`, '');
      }
    }
  }

  // ── 基础环境：预设文件 + DSH 注册（文件缺失/未注册才 fail；拿不到清单只 warn 无法确认）────
  const missing = PRESET_FILES
    .filter(([, rel]) => !fs.existsSync(path.join(repoRoot, rel)))
    .map(([label]) => label);
  const registered = Array.isArray(presetIds) ? new Set(presetIds.map((id) => String(id))) : null;
  const unregistered = registered
    ? PRESET_FILES.filter(([, , id]) => id && !registered.has(id)).map(([label]) => label)
    : [];
  if (missing.length) {
    add('DSH 预设文件', '基础环境', 'fail',
      `缺少：${missing.join('、')}`,
      '程序目录不完整：用发布包 dist/installer/install.bat 修复/重新安装，或从 git 恢复 dsh/agent-presets/；然后完全重启 DSH');
  } else if (registered === null) {
    add('DSH 预设文件', '基础环境', 'warn',
      `${PRESET_FILES.length} 个文件都在，但 DSH 没提供预设清单，无法确认是否已注册`,
      '完全重启 DSH 后点「重新体检」；仍无法确认时看「诊断 → 日志」', { tone: '' });
  } else if (unregistered.length) {
    add('DSH 预设文件', '基础环境', 'fail',
      `${PRESET_FILES.length} 个文件都在，DSH 未注册：${unregistered.join('、')}`,
      '在仓库根运行 node scripts/setup-dsh.mjs <profile>（或用本页「新手安装（基础环境）」补注册），然后完全重启 DSH');
  } else {
    add('DSH 预设文件', '基础环境', 'ok',
      `${PRESET_FILES.length} 个文件都在，DSH 已注册（主循环 / QQ / 微信 / B站 / 工作 3·2·1 级 / 画画）`);
  }

  // ── 提示词门禁（没有当前角色 / 读不到 → warn，不判 fail）──────────────────────────────────
  if (!character?.dir) {
    add('提示词门禁', '基础环境', 'warn', '还没有当前角色，无法读门禁',
      '先在「角色卡」页新建或选择一个角色，再回来点「重新体检」', { tone: '' });
  } else {
    let gateOk = true;
    let gateWarnText = '';
    let detail = '';
    try {
      const qqGate = readPromptGates(character.dir, 'qq');
      const mainGate = readPromptGates(character.dir, 'main');
      const qqRequired = Array.isArray(qqGate.requiredReads) ? qqGate.requiredReads : [];
      const qqOff = qqGate.enforceAt === 'off';
      // 只有「门禁开着、却引用了本板块未启用的段」才是需要处理的问题。
      let deadRequired = [];
      if (!qqOff && qqRequired.length) {
        const enabled = new Set((listPromptSegments(character.dir, 'qq').segments ?? [])
          .filter((item) => item.enabled === true).map((item) => item.id));
        deadRequired = qqRequired.filter((id) => !enabled.has(id));
      }
      detail = `QQ：${qqOff ? '已关闭（enforceAt=off，默认）' : qqRequired.length ? `收尾前必读 ${qqRequired.join('、')}` : '没有必读项（默认不挂）'}`
        + (deadRequired.length ? ` · 未启用：${deadRequired.join('、')}` : '')
        + ` · 主循环：${(mainGate.requiredReads ?? []).length ? (mainGate.requiredReads ?? []).join('、') : '无'}`
        + ` · 模块文件：${fs.existsSync(promptModulesPath(character.dir)) ? '已生成' : '用默认值'}`;
      if (deadRequired.length) {
        gateOk = false;
        gateWarnText = `门禁引用了本板块未启用的段：${deadRequired.join('、')}；去「QQ → 提示词模块」删掉或换成已启用段`;
      }
    } catch (error) {
      gateOk = false;
      detail = `读不到提示词门禁${error?.message ? `：${String(error.message).slice(0, 120)}` : ''}`;
      gateWarnText = '到「QQ → 提示词模块」重新保存一次，或看插件日志；读不到不代表门禁坏了';
    }
    add('提示词门禁', '基础环境', gateOk ? 'ok' : 'warn', detail, gateWarnText,
      { tone: gateOk ? 'good' : (detail.startsWith('读不到') ? '' : 'warn') });
  }

  // ── 子系统模型（信息项；只读配置，不判失败）────────────────────────────────────────────
  const modelRows = SUBSYSTEM_IDS.map((id) => {
    const model = subsystemModel(qqConfig, id);
    const text = modelSpecText(model);
    return `${SUBSYSTEM_LABELS[id]} ${text || '跟随默认'}${model.effort ? ` · ${model.effort}` : ''}`;
  });
  add('子系统模型', '平台 / 需自备', 'ok',
    `${modelRows.join(' ｜ ')}（未单独配置的跟随默认；单独配置的云端模型需自备对应凭据，不计失败）`, '', { tone: '' });

  // ── 工具通道：只在有依赖桥接的子系统启用时才要求 QQ 桥接 ─────────────────────────────────
  {
    const needsBridge = SUBSYSTEM_IDS.some((id) => id !== 'qq' && switches[id]?.enabled === true);
    const bridgeNeededBy = SUBSYSTEM_IDS.filter((id) => id !== 'qq' && switches[id]?.enabled === true)
      .map((id) => SUBSYSTEM_LABELS[id]).join('、');
    if (needsBridge && !bridgeRunningNow) {
      add('工具通道', 'QQ', 'warn',
        `已启用 ${bridgeNeededBy}，但 QQ 桥接没跑：home_* 工具与命令回写会失败（不要求 SnowLuma 在线）`,
        '到「开关 → 进程启动」启动 QQ 桥接；桥接是所有子系统的工具通道');
    } else {
      add('工具通道', 'QQ', 'ok',
        bridgeRunningNow ? 'QQ 桥接在跑，工具通道可用' : '没有启用依赖桥接的子系统，不要求桥接',
        '', { tone: bridgeRunningNow ? 'good' : '' });
    }
  }

  // ── 当前角色（没有只是提示，不判失败）────────────────────────────────────────────────────
  add('当前角色', '基础环境', character?.id ? 'ok' : 'warn',
    character?.id ? `${character.name || character.id} · ${character.dir || ''}` : '还没有当前角色',
    character?.id ? '' : '到「角色卡」页新建一个角色；没有角色时主循环/子系统不会被叫醒',
    { tone: character?.id ? 'good' : '' });

  // ── 工作命令表 / 归档（无角色 / 读不到 → warn，不判失败）────────────────────────────────
  if (!character?.dir) {
    add('工作命令表', '工作', 'warn', '没有当前角色，读不到命令表', '先在「角色卡」页选择或新建角色，再点「重新体检」', { tone: '' });
  } else {
    let items = null;
    let error = '';
    try { items = readCommands(character.dir).items; } catch (e) { error = String(e?.message ?? e); }
    if (!Array.isArray(items)) {
      add('工作命令表', '工作', 'warn', `读不到命令表${error ? `：${error}` : ''}`,
        '重启 DSH 后重试；持续失败看插件日志；读不到只是无法确认，不代表工作子系统坏了', { tone: '' });
    } else {
      const active = items.filter((item) => ['draft', 'reviewed', 'planned', 'main_approved', 'running', 'waiting_approval', 'owner_approved'].includes(item.state));
      const gates = active.reduce((sum, item) => sum + (Array.isArray(item.gates) ? item.gates.filter((gate) => gate.status === 'pending').length : 0), 0);
      const archive = readJson(archivePath(character.dir));
      const archived = Array.isArray(archive?.items) ? archive.items.length : 0;
      add('工作命令表', '工作', 'ok',
        `活跃 ${active.length} 条 · 待批关键节点 ${gates} 个 · 已归档 ${archived} 条`, '', { tone: 'good' });
    }
  }

  return checks;
}
