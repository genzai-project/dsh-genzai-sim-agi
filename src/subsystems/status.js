/**
 * @file src/subsystems/status.js
 * @role P77-S7 子系统状态真值表（CONTRACT §1.2）的**唯一服务端纯函数**：
 *       关闭 / 启动中 / 待任务 / 运行中 / 已开启未跑 / 真实失败 / 无法确认 / 选装未配置，
 *       顶栏药丸、开关页、诊断页共用同一结论（前端镜像在 src-ui/03b-status.js，测试对拍）。
 * @exports normalizeStatusTone, deriveSubsystemStatus, deriveQqStatus, deriveWechatStatus,
 *          STATUS_TONES, STATUS_KEYS
 * @depends 无（纯函数：不读文件、不探端口、不看时间）
 * @note 口径（不许为了好看改）：
 *   · 关闭（enabled!==true）永远中性、永不告警、不进失败统计 —— 不看残留 running/error；
 *   · 只有「启用 + error 非空（真实失败/确认断线）」才是 red/bad；
 *   · 启动中 / 待任务 / 无法确认 / 选装未配置 都是中性（不算失败）；
 *   · 启用但没跑起来 = warn（提示色，不是失败，可给下一步）；
 *   · 颜色词表只有 good | warn | bad | ""，normalizeStatusTone 复用 03-primitives 同义口径。
 * @ai 改这个文件前：① 七子系统每个状态都要能在这里推导；② 禁止把 !running 直接判红；
 *     ③ 修改任何分支必须同步 src-ui/03b-status.js 镜像与 scripts/test-p77-s7-status-diagnostics.mjs 的逐行矩阵；
 *     ④ 不要在这里读磁盘/调运行时（诊断的 I/O 在 lib/diag-subsystems.js 与路由里）。
 */

/** 唯一颜色词表（与 src-ui/03-primitives.js normalizeStatusTone 同义）。 */
export const STATUS_TONES = Object.freeze(['good', 'warn', 'bad', '']);

/** 状态机键（契约 §1.2 的九种情况）。 */
export const STATUS_KEYS = Object.freeze([
  'off', 'starting', 'pending', 'running', 'warn', 'error', 'unknown', 'optional',
]);

/** good|ok→good，warn→warn，bad→bad；off/idle/unknown/missing/none/空 一律中性灰 ""。 */
export function normalizeStatusTone(tone) {
  const value = String(tone ?? '').trim();
  if (value === 'good' || value === 'ok') return 'good';
  if (value === 'warn' || value === 'bad') return value;
  return '';
}

function text(value) {
  return String(value ?? '').trim();
}

function result(key, tone, label, extra = {}) {
  return {
    key,
    state: key,
    tone: normalizeStatusTone(tone),
    label,
    /** 只有真实失败（bad）才计入「要处理 / 失败统计」。warn 只是提示。 */
    countsAsIssue: tone === 'bad',
    countsAsFailure: tone === 'bad',
    ...extra,
  };
}

/**
 * 契约 §1.2 真值表（子系统通用）。
 * @param {object} input
 * @param {boolean} [input.enabled] 配置 subsystems.<id>.enabled
 * @param {boolean} [input.running] 宿主实时运行态
 * @param {boolean} [input.armed] 已就绪待任务（work/paint）
 * @param {boolean} [input.starting] 启动请求已发 / 尚未拿到首个运行态
 * @param {string} [input.error] 非空 = 真实失败
 * @param {boolean} [input.unknown] 读不到运行态 / 超时 / 接口失败
 * @param {boolean} [input.optional] 选装 / 需自备能力
 * @param {boolean} [input.configured] 选装是否已配置（仅 optional=true 时有意义）
 * @returns {{key:string,state:string,tone:string,label:string,detail:string,countsAsIssue:boolean,countsAsFailure:boolean,active:boolean,lingering?:boolean}}
 */
export function deriveSubsystemStatus(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const enabled = src.enabled === true;
  const running = src.running === true;
  const armed = src.armed === true;
  const starting = src.starting === true;
  const unknown = src.unknown === true;
  const error = text(src.error);
  const optional = src.optional === true;
  const configured = src.configured === true;

  // ① 选装 / 需自备未配置：中性 + optional，永不进失败统计（comfyui、云端语音/模型、ffmpeg 等）。
  if (optional && configured !== true) {
    return result('optional', '', text(src.optionalLabel) || '未配置（可选）', {
      detail: text(src.optionalDetail) || '需自备；想用对应能力时再补，不影响其它功能',
      active: false,
      needsSelfProvided: true,
    });
  }
  // ② 关闭：无论残留 running / error，都是中性灰「已关闭」，永不告警、不进失败数。
  if (!enabled) {
    return result('off', '', '已关闭', {
      detail: text(src.offDetail) || '',
      active: false,
      lingering: running || Boolean(error),
    });
  }
  // ③ 无法确认：读不到运行态 —— 中性灰，不判失败、也不假装通过。
  if (unknown) {
    return result('unknown', '', '无法确认', {
      detail: text(src.unknownDetail) || '读不到运行态；稍后刷新重试',
      active: true,
    });
  }
  // ④ 启用 + 真实失败（error 非空 / 确认断线 / 启动失败）→ 红。
  if (error) {
    return result('error', 'bad', `出错：${error}`, { detail: error, reason: error, active: true });
  }
  // ⑤ 启用 + 启动中 → 中性（不黄不红）。
  if (starting && !running) {
    return result('starting', '', '启动中…', {
      detail: text(src.startingDetail) || '启动请求已发，等首个运行态',
      active: true,
    });
  }
  // ⑥ 启用 + 待任务/待命（armed 且无 error）→ 中性 / 信息色。
  if (armed && !running) {
    return result('pending', '', text(src.pendingLabel) || '已开启，待任务', {
      detail: text(src.pendingDetail) || '已就绪，等主循环派任务；待命不烧 token',
      active: true,
    });
  }
  // ⑦ 启用 + 运行中 + 无 error → 绿。
  if (running) {
    return result('running', 'good', text(src.runningLabel) || '运行中', {
      detail: text(src.runningDetail) || '运行中',
      active: true,
    });
  }
  // ⑧ 启用 + 已开但还没跑起来 → 黄（提示色，不是失败）。
  return result('warn', 'warn', text(src.warnLabel) || '已开启，还没跑起来', {
    detail: text(src.warnDetail) || '',
    active: true,
  });
}

/**
 * QQ 子系统（桥接进程 + SnowLuma + QQ 开关）复合状态。
 * 与顶栏 QQ 药丸 / 开关页 QQ 卡 / 诊断 QQ 行同源：
 *  · 关闭 → 中性（不看残留桥接/残留错误）；
 *  · 启用 + 桥接没跑 → 黄（提示，怎么补）；
 *  · 启用 + 桥接运行但状态异常（ok=false / error）→ 红；
 *  · 启用 + 桥接在跑 + SnowLuma 曾连上后掉线 → 红（确认的链路断开）；
 *  · 启用 + 桥接在跑 + SnowLuma 未配置 / 从未连上 → 黄（可处理；未配置/从未连上不算断线，更不判核心坏）；
 *  · 启用 + 桥接在跑 + SnowLuma 已连 → 绿。
 * @param {object} input { enabled, bridgeRunning, bridgeOk, bridgeError, snowConnected, snowEverConnected, snowConfigured, unknown }
 */
export function deriveQqStatus(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const enabled = src.enabled === true;
  const bridgeRunning = src.bridgeRunning === true;
  const bridgeOk = src.bridgeOk !== false;
  const bridgeError = text(src.bridgeError);
  const snowConnected = src.snowConnected === true;
  const snowEver = src.snowEverConnected === true;
  const snowConfigured = src.snowConfigured === true;

  if (!enabled) {
    return result('off', '', '已关闭', {
      detail: bridgeRunning ? '开关关着；桥接进程仍在跑（工具通道），不当作 QQ 告警' : '已关闭；QQ 收发与唤醒都不会用',
      active: false,
      lingering: bridgeRunning || Boolean(bridgeError),
    });
  }
  if (src.unknown === true) {
    return result('unknown', '', '无法确认', { detail: '读不到桥接 / SnowLuma 运行态；稍后刷新重试', active: true });
  }
  if (!bridgeRunning) {
    return result('warn', 'warn', '已开启，桥接没在跑', {
      detail: '到「开关 → 进程启动」启动 QQ 桥接；桥接是所有子系统的工具通道',
      active: true,
    });
  }
  if (!bridgeOk) {
    return result('error', 'bad', `出错：${bridgeError || '桥接状态异常'}`, {
      detail: bridgeError || '桥接在跑但状态接口异常：看「诊断」或重启桥接',
      reason: bridgeError,
      active: true,
    });
  }
  if (!snowConnected) {
    if (snowEver) {
      return result('error', 'bad', '出错：SnowLuma 掉线', {
        detail: 'QQ 消息收发不可用；启动 / 重启 SnowLuma 并扫码登录（恢复后看护事件会自动失效）',
        reason: 'SnowLuma 曾连上后掉线',
        active: true,
      });
    }
    if (!snowConfigured) {
      return result('warn', 'warn', '已开启，还没配置 SnowLuma', {
        detail: 'QQ 收发需要第三方 SnowLuma（不随包分发、需自备）：到「QQ → 详细设置 → SnowLuma 连接与启动」填地址/令牌，或启动它后点自动发现',
        active: true,
      });
    }
    return result('warn', 'warn', '已开启，SnowLuma 还没连上', {
      detail: '启动 SnowLuma 并扫码登录；从未连上不算断线，只作可处理提示',
      active: true,
    });
  }
  return result('running', 'good', '运行中', {
    detail: '桥接在跑 · SnowLuma 已连（QQ 收发通道可用）',
    active: true,
  });
}

/**
 * 微信子系统（桥接托管的调度 + 微信开关）复合状态。
 * 小助手 / 适配层 / 登录是 QQ 组之外的独立依赖检查（诊断里单列）；这里只回答微信子系统自己有没有跑起来。
 * @param {object} input { enabled, bridgeRunning, bridgeOk, bridgeError, dispatchError, unknown }
 */
export function deriveWechatStatus(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const enabled = src.enabled === true;
  const bridgeRunning = src.bridgeRunning === true;
  const bridgeOk = src.bridgeOk !== false;
  const bridgeError = text(src.bridgeError);
  const dispatchError = text(src.dispatchError);

  if (!enabled) {
    return result('off', '', '已关闭', {
      detail: bridgeRunning ? '开关关着；小助手 / 微信运行时是否在跑不影响开关结论' : '已关闭（默认）；微信收发与唤醒都不会用',
      active: false,
      lingering: bridgeRunning || Boolean(dispatchError),
    });
  }
  if (src.unknown === true) {
    return result('unknown', '', '无法确认', { detail: '读不到桥接 / 微信运行态；稍后刷新重试', active: true });
  }
  if (dispatchError) {
    return result('error', 'bad', `出错：${dispatchError}`, { detail: dispatchError, reason: dispatchError, active: true });
  }
  if (!bridgeRunning) {
    return result('warn', 'warn', '已开启，桥接没在跑', {
      detail: '微信运行时由桥接托管：到「开关 → 进程启动」启动 QQ 桥接',
      active: true,
    });
  }
  if (!bridgeOk) {
    return result('error', 'bad', `出错：${bridgeError || '桥接状态异常'}`, {
      detail: bridgeError || '桥接在跑但状态接口异常：看「诊断」或重启桥接',
      reason: bridgeError,
      active: true,
    });
  }
  return result('running', 'good', '运行中', {
    detail: '桥接在跑，微信运行时由桥接托管；小助手 / 登录状态见「微信」页或诊断的「微信小助手」项',
    active: true,
  });
}
