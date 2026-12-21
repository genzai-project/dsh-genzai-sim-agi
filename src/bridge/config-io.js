#!/usr/bin/env node
/**
 * @file src/bridge/config-io.js
 * @role 桥接配置 IO：读 JSON（容错 BOM）/ 原子写 / 写前备份 / 跨进程锁 + loadConfig（配置归一）。
 *       `src/bridge.js` 只留 `createConfigIo({...})` 装配并从返回值解构。
 * @exports createConfigIo
 * @note 写盘仍走这一套「临时文件 + renameWithRetry + 备份」，不新增写入口；
 *       `data/bridge.json` 的 DPAPI 密文仍由 readConfigFile / encodeConfigSecrets 处理，本文件不碰密文格式。
 * @note 跨 realm：fs/path/crypto/process、config-cache、config-lock、config-secrets 与 log 全部由 deps 注入，
 *       这样 harness 的 VM 夹具（临时 data home / 桩 process）继续生效。
 */
// D5-BE-M2：运行时兜底直接引用出厂默认树（src/config-defaults.js），config.example.json 也由同一棵树生成。
import { DEFAULT_CONFIG, clone as cloneDefaultConfig } from '../config-defaults.js';

/**
 * P73：顶层 wechat 配置块必须原样带进 bridge cfg——微信运行时（白名单/管理员/发送/朋友圈/语音）
 * 与助手托管（helper.pythonPath 等）都从 cfg.wechat 读。之前 loadConfig 漏了它，真实桥接下
 * 读到的是空默认（python 用了系统 Python、三名单为空）。
 * @param {object} file 已解析的 bridge.json
 * @returns {object|undefined}
 */
export function pickBridgeWechatConfig(file) {
  const wx = file && typeof file === 'object' && !Array.isArray(file) ? file.wechat : null;
  return wx && typeof wx === 'object' && !Array.isArray(wx) ? wx : undefined;
}

export function createConfigIo(deps) {
  const {
    fs, path, crypto, process,
    CONFIG_FILE, STATE_DIR,
    readConfigFile, withConfigLock, CONFIG_SECRET_PATHS, encodeConfigSecrets, invalidateConfigCache,
    normalizeOwnerQQ, normalizeIdList, normalizeQqFishGuard, normalizeClosureConfig, normalizeDeliveryConfig,
    normalizeHistoryConfig, normalizeThoughtConfig, normalizeCardMode, DEFAULT_PLAN_CAPS,
    normalizeReasoningEffort, REASONING_EFFORT_DEFAULT, discoverDshLaunchToken,
    ROLE_INJECT_MAX_CHARS_DEFAULT, applyRoleInjectLimit, getRoleInjectMaxChars, setRoleInjectMaxChars,
    log,
  } = deps;

  // 读取 JSON 文件并容错：Windows 下常见 UTF-8 BOM（\uFEFF）会令 JSON.parse 失败。
  // required=true 时文件缺失或解析失败直接抛错（用于启动必需配置，fail-fast）。
  function readJsonSafe(file, fallback, required = false) {
    try {
      let text = fs.readFileSync(file, 'utf8');
      if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
      return JSON.parse(text);
    } catch (error) {
      if (required) throw new Error(`配置文件读取/解析失败：${file}（${error?.message ?? error}）`);
      return fallback;
    }
  }

  /**
   * 读取 config.json，并保证拿到一个**可安全改写的普通对象**。
   *
   * 为什么不是 `readJsonSafe(file, null, true) ?? {}`：控制台这些端点都是
   * 「读整份 config → 改一个字段 → 原子写回」。JSON.parse 对字面量 `null` 是**成功**的，
   * 于是 `file` 可能是 null：`file.socialV2` 直接 TypeError（保存接口 500，且错误信息
   * 完全指不出"配置文件顶层是 null"）；而用 `?? {}` 兜底更糟 —— 回写会把整份配置替换成
   * 只含本次提交字段的新对象，用户的白名单、令牌、模式全被抹掉。
   * 所以：不是普通对象就抛错，让调用方的 try/catch 返回 500（与各端点注释里
   * "配置文件损坏时直接 500，绝不回写" 的既有约定一致）。
   */
  function readConfigObject(file) {
    const { raw, config } = readConfigFile(file);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      const kind = raw === null ? 'null' : Array.isArray(raw) ? '数组' : typeof raw;
      throw new Error(`config.json 顶层不是对象（实际是 ${kind}），已拒绝改写以免覆盖整份配置：${file}`);
    }
    // 旧明文照常读；dpapi:v1: 密文在 config-cache 里解密，后续调用方看到的都是明文。
    return config;
  }

  /** 写回 config 时把三个 token 加密；调用方始终操作解密后的普通对象。 */
  function writeConfigObjectUnlocked(file, obj) {
    atomicWriteJson(file, encodeConfigSecrets(obj));
  }

  /** 跨进程锁内的写入入口（读方在外面读也没关系，至少写不会互相踩）。 */
  function writeConfigObject(file, obj) {
    withConfigLock(file, () => writeConfigObjectUnlocked(file, obj));
  }

  /**
   * 配置的「锁内读 → 改 → 原子写」（M-2）。
   *
   * 为什么不能只在写上加锁：调用方若在锁外先读了一份旧快照，再拿着它去写，
   * 锁也救不了丢更新。所有 read-modify-write 的保存路径都必须走这里。
   *
   * @param {string} file config.json 路径
   * @param {(config: object) => (void|false)} mutate 直接改传入对象；返回 false 可取消写入
   * @returns {boolean} 是否真的写了
   */
  function updateConfigObject(file, mutate) {
    return withConfigLock(file, () => {
      const fileObj = readConfigObject(file);
      if (mutate(fileObj) === false) return false;
      writeConfigObjectUnlocked(file, fileObj);
      return true;
    });
  }

  /**
   * 保存一份「调用方已经改好」的 config（M-2）。
   *
   * 与 updateConfigObject 的区别：保留原来的计算流程，只在锁内**把磁盘上的三个 token 回填**，
   * 再原子写。这样控制台各页面的保存不会把 token 自愈刚写进去的新 token 覆盖回旧值；
   * 其它字段仍是“最后保存者赢”（跨进程窗口只剩同步读写的几微秒）。
   */
  function writeConfigFilePreservingSecrets(file, fileObj) {
    withConfigLock(file, () => {
      let disk = null;
      try { disk = readConfigObject(file); } catch {}
      if (disk) {
        for (const [section, key] of CONFIG_SECRET_PATHS) {
          const source = section ? disk?.[section] : disk;
          if (!source || !Object.prototype.hasOwnProperty.call(source, key)) continue;
          const target = section ? (fileObj[section] = fileObj[section] ?? {}) : fileObj;
          target[key] = source[key];
        }
      }
      writeConfigObjectUnlocked(file, fileObj);
    });
  }

  /**
   * 改 config.json 前先留一份**原始文件**（AGENTS 铁律 6：删除/覆盖前先备份）。
   *
   * 为什么按来源分目录：白名单自愈、端口回写都可能触发，混在一个目录里会互相挤掉；
   * 每个来源各自保留最近 `keep` 份。备份失败只记日志、不阻塞主写入——
   * 主写入本身已经是原子写，备份只是额外恢复点。
   */
  function backupConfigBeforeWrite(configFile, reason = 'config', keep = 5) {
    try {
      const dir = path.join(STATE_DIR, `${reason}-backups`);
      fs.mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      fs.copyFileSync(configFile, path.join(dir, `config.${stamp}.json`));
      const stale = fs.readdirSync(dir).filter((f) => f.startsWith('config.')).sort();
      for (const f of stale.slice(0, Math.max(0, stale.length - keep))) fs.rmSync(path.join(dir, f), { force: true });
    } catch (error) {
      log(`[config] 备份 config.json 失败（继续）：${error?.message ?? error}`);
    }
  }

  /**
   * 原子替换：`fs.renameSync` 覆盖一个「正被别人打开」的目标，在 Windows 上会抛 EPERM
   * （Defender / 编辑器 / 资源管理器预览 / 云同步都可能在这个窗口里碰它）。
   * 实测本机可复现。这里退避重试几次；实在不行才抛，让调用方决定怎么提示。
   */
  function renameWithRetry(from, to, attempts = 4) {
    let lastError;
    for (let i = 0; i < attempts; i += 1) {
      try {
        fs.renameSync(from, to);
        return;
      } catch (error) {
        lastError = error;
        if (error?.code !== 'EPERM' && error?.code !== 'EBUSY' && error?.code !== 'EACCES') throw error;
        // 同步忙等一小会儿：调用点大多在启动/收尾路径，不值得为它改成异步。
        try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * (i + 1)); } catch {}
      }
    }
    throw lastError;
  }

  // 原子写 JSON 文件：先写唯一临时文件再 rename，避免进程中断写坏配置，也避免固定临时名被并发/符号链接攻击利用。
  function atomicWriteJson(file, obj) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
      renameWithRetry(tmp, file);
      // 本进程刚写过：下一次读必须重新解析/解密，不能拿旧缓存。
      invalidateConfigCache(file);
    } catch (error) {
      // 失败时别把随机名临时文件留在 state/ 里当垃圾。
      try { fs.unlinkSync(tmp); } catch {}
      throw error;
    }
  }

  // 原子写文本文件。
  function atomicWriteText(file, text) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
      renameWithRetry(tmp, file);
    } catch (error) {
      try { fs.unlinkSync(tmp); } catch {}
      throw error;
    }
  }

  // 控制台鉴权 token：未配置时自动生成并持久化到 state/console-token，避免默认无鉴权。
  function loadOrCreateConsoleToken() {
    const tokenFile = path.join(STATE_DIR, 'console-token');
    try {
      const existing = fs.readFileSync(tokenFile, 'utf8').trim();
      if (existing) return existing;
    } catch {}
    const token = crypto.randomBytes(24).toString('hex');
    atomicWriteText(tokenFile, token);
    return token;
  }

  // ── 配置 ────────────────────────────────────────────────────────────────────
  function loadConfig() {
    const p = CONFIG_FILE;
    const { config: file } = readConfigFile(p);
    if (!file || typeof file !== 'object' || Array.isArray(file)) throw new Error(`配置格式错误：${p}`);
    const D = DEFAULT_CONFIG;
    const plainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
    const cfg = {
      dsh: {
        ...cloneDefaultConfig(D.dsh),
        ...(file.dsh ?? {})
      },
      snowluma: { ...cloneDefaultConfig(D.snowluma), ...(file.snowluma ?? {}) },
      // 空 => 每个会话在 state/agents/<key> 下建独立工作目录
      sessionCwd: file.sessionCwd ?? D.sessionCwd,
      // 旧值 qq-chat 仍映射到当前默认 preset（qq-chat-v2）；其他显式预设原样保留。
      agentPreset: file.agentPreset === 'qq-chat' ? D.agentPreset : (file.agentPreset || D.agentPreset),
      workspaceTitle: !file.workspaceTitle || file.workspaceTitle === 'QQ 聊天' ? D.workspaceTitle : file.workspaceTitle,
      ownerQQ: normalizeOwnerQQ(file.ownerQQ),
      // 管理员身份（QQ ⇄ B站 同一个人）的投影：由合体插件在保存时写入；
      // 旧配置没有这一段时 adminFromQqConfig 会回退到 ownerQQ。
      admin: file.admin && typeof file.admin === 'object' && !Array.isArray(file.admin) ? file.admin : null,
      allow: {
        private: normalizeIdList(file.allow?.private ?? file.allow?.privates ?? []),
        groups: normalizeIdList(file.allow?.groups ?? file.allow?.group ?? [])
      },
      deny: {
        // 人的黑名单（2026-10-23）：无论私聊还是哪个群，这个 QQ 号发来的消息一律不响应。
        // 与 private / groups 的区别：那两条按「会话」拦（会话本身进不来），这条按「人」拦
        // （会话仍在白名单里，只是这个人不触发、不进上下文）。见 senderBlocked()。
        users: [...new Set(normalizeIdList(file.deny?.users ?? file.deny?.people ?? file.deny?.persons ?? []))],
        private: normalizeIdList(file.deny?.private ?? file.deny?.privates ?? []),
        groups: normalizeIdList(file.deny?.groups ?? file.deny?.group ?? [])
      },
      // 私聊/群聊均未配置白名单时是否放行所有（true 时启动会打警告）
      allowAllWhenEmpty: file.allowAllWhenEmpty === true,
      // 显式空串必须保留（=关闭）；只有缺省/null 才取默认树（默认树为空串=关闭）。
      ackMessage: file.ackMessage ?? D.ackMessage,
      sendDelayMs: file.sendDelayMs ?? D.sendDelayMs,
      questionTimeoutMs: file.questionTimeoutMs ?? D.questionTimeoutMs,
      consolePort: file.consolePort ?? D.consolePort,
      consoleToken: file.consoleToken ?? D.consoleToken,
      // 价目表覆盖项（可选）。留空即用 src/model-prices.js 的官方默认价；
      // 默认树里的 pricing.models 是样例、不是运行时默认，所以这里不取 D.pricing。
      pricing: file.pricing ?? null,
      security: {
        ...cloneDefaultConfig(D.security),
        ...(file.security ?? {})
      },
      // P39：工具返回值默认精简；排障可在「参数中心」改回 full。
      context: {
        toolResultDetail: ['compact', 'full'].includes(file.context?.toolResultDetail)
          ? file.context.toolResultDetail
          : D.context.toolResultDetail,
      },
      // QQ 群「鱼群保护」：多个同类 bot 同群时避免集体刷屏（设置页可关）。
      fishGuard: normalizeQqFishGuard(file.fishGuard),
      // 旧「社交模式」（观望/活跃/试探/退场）已随 R4 删除；这里只留仍被 reserved2 入站
      // 「直接对话判定」使用的关键词。旧用户 config.json 里的其余 social.* 只不再读，不删。
      social: {
        mustReplyKeywords: ['deepseek', '小鲸鱼', '大肥鱼', '鲸鱼', 'd指导', '在吗'],
        ...(file.social ?? {})
      },
      socialV2: {
        // 二代会话的全部出厂默认来自默认树；用户显式写在 socialV2 里的字段随后覆盖默认。
        ...cloneDefaultConfig(D.socialV2),
        ...(file.socialV2 ?? {})
      }
    };

    // D5-BE-M2：以下子块以默认树为底与用户显式值合并（不再是手抄字面量）。
    // tools：旧 config.json 若缺少新增工具开关，不能因为外层 spread 覆盖而丢失默认开关；
    // 显式 false/true 原样保留（包括默认关闭的 setStickerRemark/sendVoice 不会被重新打开）。
    const fileTools = plainObject(cfg.socialV2.tools) ? cfg.socialV2.tools : {};
    cfg.socialV2.tools = { ...cloneDefaultConfig(D.socialV2.tools), ...fileTools };

    // wait：旧配置只写了一个上限时，其余上限仍取默认树；显式值（含 0/自定义）原样保留。
    const fileWait = plainObject(cfg.socialV2.wait) ? cfg.socialV2.wait : {};
    cfg.socialV2.wait = { ...cloneDefaultConfig(D.socialV2.wait), ...fileWait };

    // ── 对话收尾判断（2026-10-24）────────────────────────────────────────────
    // 用户要求：「一次对话总是有结束的，结束不是终止，而是一段信息输出的合理结束，
    // 和下次更好的开始」。这里只保存策略参数；判断本身在 conversation-closure.js，
    // 最终「收不收」由模型调用 qq_close_conversation 决定。
    // 默认开、旧 config 没有这一块也生效。
    cfg.socialV2.closure = normalizeClosureConfig(cfg.socialV2.closure ?? {});
    // P52-R5：口头承诺守卫默认开；只有显式 false 才关。
    cfg.socialV2.promiseGuard = cfg.socialV2.promiseGuard !== false;

    // socialV2.voice：语音发送（把准备好的音频文件当 QQ 语音发出去）。
    // dir 为相对仓库根目录的语音库路径；AI 的 qq_send_voice 默认只能从这个目录取文件，
    // 绝对路径需要显式开 allowAbsolutePath（默认关，避免 prompt injection 读到任意本地文件）。
    //
    // 默认**关闭**（enabled/sendVoice 均为 false）：语音是"开口说话"的强表达，且需要你先准备好
    // 语音库内容。没放音频就让 AI 发语音只会得到一串错误。把音频放进 audio/ 后，
    // 在控制台「二代仿真 → 语音库与语音发送」里打开开关即可。
    const fileVoice = plainObject(cfg.socialV2.voice) ? cfg.socialV2.voice : {};
    cfg.socialV2.voice = { ...cloneDefaultConfig(D.socialV2.voice), ...fileVoice };

    // socialV2.delivery：QQ 交付（P41）。
    // 待发清单 = 画画/工作命令的 result.artifacts；本配置只管类型之外的“多大/多快/留多久”。
    // 类型白名单、只发主人私聊、只从清单取、路径锁都写死在 src/owner-delivery.js，不在这里放宽。
    cfg.socialV2.delivery = normalizeDeliveryConfig(cfg.socialV2?.delivery ?? {});

    // sticker：match / collect 子块也按默认树补齐；用户显式覆盖（如 match.minScore=0.2 或 topK=1）优先。
    const fileSticker = plainObject(cfg.socialV2.sticker) ? cfg.socialV2.sticker : {};
    cfg.socialV2.sticker = {
      ...cloneDefaultConfig(D.socialV2.sticker),
      ...fileSticker,
      match: {
        ...cloneDefaultConfig(D.socialV2.sticker.match),
        ...(plainObject(fileSticker.match) ? fileSticker.match : {}),
      },
      collect: {
        ...cloneDefaultConfig(D.socialV2.sticker.collect),
        ...(plainObject(fileSticker.collect) ? fileSticker.collect : {}),
      },
    };

    const fileVision = plainObject(cfg.socialV2.vision) ? cfg.socialV2.vision : {};
    cfg.socialV2.vision = { ...cloneDefaultConfig(D.socialV2.vision), ...fileVision };
    cfg.socialV2.vision.imageInput = ['auto', 'true', 'false'].includes(String(cfg.socialV2.vision.imageInput).toLowerCase())
      ? String(cfg.socialV2.vision.imageInput).toLowerCase()
      : D.socialV2.vision.imageInput;

    // socialV2.media：图片/表情的数量与体积上限。旧配置没有这一段，必须深度合并出默认值，
    // 否则 `{...defaults, ...file.socialV2}` 里缺失的 media 会取到 undefined（等于无上限判断）。
    const fileMedia = plainObject(cfg.socialV2.media) ? cfg.socialV2.media : {};
    cfg.socialV2.media = { ...cloneDefaultConfig(D.socialV2.media), ...fileMedia };

    // socialV2.history：上线补历史消息。旧 config.json 没有这一段时必须落默认值（默认开启），
    // 手写坏值（字符串/负数）也要收敛，不能把「没配」解释成「关闭」。
    cfg.socialV2.history = normalizeHistoryConfig(cfg.socialV2?.history);

    // socialV2.initialPromptMaxChars：会话「初始提示词」的字数上限。config.json 是用户可编辑的，
    // 手工写进字符串/负数/超大值时要收敛到安全区间，否则要么保存接口永远报"过长"，要么等于没上限。
    {
      const raw = Number(cfg.socialV2?.initialPromptMaxChars);
      cfg.socialV2.initialPromptMaxChars = Number.isFinite(raw) && raw > 0
        ? Math.min(8000, Math.max(100, Math.round(raw)))
        : D.socialV2.initialPromptMaxChars;
    }

    // DSH 0.1.7 起 launch token 是**每进程现生成的 32 字节随机数，只存在内存里**，
    // 不落盘、不可推导；只有启动器把 `dsh web` 的 stdout 重定向到文件时才能从日志读到。
    // 所以这里发现的 token 只是兜底，主路径是客户端用 ~/.dsh 里持久化的签名密钥
    // 离线铸造会话 Cookie（见 dsh-client 的 mintBrowserSessionCookie）。
    // authTokenExplicit 记录「token 是用户填的还是这里猜的」，客户端据此排优先级。
    cfg.dsh.authTokenExplicit = Boolean(cfg.dsh.authToken);
    if (!cfg.dsh.authToken) cfg.dsh.authToken = discoverDshLaunchToken();

    // 思考强度可能被手工改成非法值（config.json 是用户可编辑的）。DeepSeek 适配器对非法值
    // 会硬拒绝，若直接透传会让每个会话的 selectModel 每次都失败；这里统一规范化并告警。
    try {
      cfg.dsh.reasoningEffort = normalizeReasoningEffort(cfg.dsh.reasoningEffort ?? REASONING_EFFORT_DEFAULT);
    } catch (error) {
      log(`⚠️ config.json 的 dsh.reasoningEffort「${cfg.dsh.reasoningEffort}」非法，已回退 ${REASONING_EFFORT_DEFAULT}（${error?.message ?? error}）`);
      cfg.dsh.reasoningEffort = REASONING_EFFORT_DEFAULT;
    }

    // 人格卡注入上限（字符）。历史硬编码 6000，现在可配：每条约 4~6k token 的成本护栏。
    cfg.role = { maxInjectChars: ROLE_INJECT_MAX_CHARS_DEFAULT, ...(file.role ?? {}) };
    setRoleInjectMaxChars(applyRoleInjectLimit(cfg.role.maxInjectChars));
    if (getRoleInjectMaxChars() !== cfg.role.maxInjectChars) {
      log(`人格注入上限已按范围校正为 ${getRoleInjectMaxChars()} 字符（配置值 ${cfg.role.maxInjectChars}，允许 1000~20000）`);
    }

    // 旧 chat 模式的「最近聊天窗口 / 别人之间过滤 / 群聊生物钟 / 主动搭话」已随 R4 删除；
    // 用户 config.json 里的 chat.* 旧键只不再读，不删（写回时由各 handler 忽略）。

    // 角色之家 V2：角色卡/内心活动/技巧/四层记忆的注入与开关。旧 config 没有这一段时用默认值。
    {
      const ch = file.characterHome && typeof file.characterHome === 'object' && !Array.isArray(file.characterHome) ? file.characterHome : {};
      const legacyMemoryCard = ch.legacyMemoryCard === true || ch.memoryEnabled === false;
      const clamp = (value, fallback, min, max) => {
        const n = Number(value);
        return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
      };
      const clampFloat = (value, fallback, min, max) => {
        const n = Number(value);
        return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n * 10) / 10)) : fallback;
      };
      cfg.characterHome = {
        enabled: ch.enabled !== false,
        // 旧字段 memoryEnabled=false 迁移为显式 legacyMemoryCard；新代码只读 legacyMemoryCard 的旧引擎语义。
        legacyMemoryCard,
        memoryEnabled: !legacyMemoryCard && ch.memoryEnabled !== false,
        // 指针模式：提示词只给地址与工具，不注入角色卡/记忆正文；false 回退全文注入。
        pointerMode: ch.pointerMode !== false,
        shortTermHours: clamp(ch.shortTermHours, 48, 1, 168),
        shortTermMaxEvents: clamp(ch.shortTermMaxEvents, 200, 20, 500),
        emotionBaseline: clamp(ch.emotionBaseline, 300, 0, 1000),
        autoRefreshDays: clamp(ch.autoRefreshDays, 30, 0, 365),
        // 三档规划进行中上限：100/80/60，可在「内心活动 · 规划 · 详细设置」改。
        planCaps: {
          short: clamp(ch.planCaps?.short, DEFAULT_PLAN_CAPS.short, 1, 200),
          medium: clamp(ch.planCaps?.medium, DEFAULT_PLAN_CAPS.medium, 1, 200),
          long: clamp(ch.planCaps?.long, DEFAULT_PLAN_CAPS.long, 1, 200),
        },
        // 规划闹钟：到点只叫醒模型，不自动发消息。
        planAlarms: {
          enabled: ch.planAlarms?.enabled !== false,
          quietStart: /^([01]?\d|2[0-3]):[0-5]\d$/.test(String(ch.planAlarms?.quietStart ?? '')) ? String(ch.planAlarms.quietStart) : '23:30',
          quietEnd: /^([01]?\d|2[0-3]):[0-5]\d$/.test(String(ch.planAlarms?.quietEnd ?? '')) ? String(ch.planAlarms.quietEnd) : '08:30',
          dailyMax: clamp(ch.planAlarms?.dailyMax, 8, 0, 24),
        },
        // 心念：置顶槽位 1–10（默认 3）、总量预算 200–20000 token（默认 2000）；超了淘汰最旧流水。
        thoughts: normalizeThoughtConfig(ch.thoughts),
        // 程序技巧：默认关；即使单条技巧启用，总开关也必须开。
        skills: { programsEnabled: ch.skills?.programsEnabled === true },
        // 记忆页显示上限：只影响页面，不影响提示词注入预算。
        memoryUi: {
          transientLines: clamp(ch.memoryUi?.transientLines, 40, 10, 200),
          transientSpeed: clampFloat(ch.memoryUi?.transientSpeed, 2, 0.5, 4),
          shortGapMinutes: clamp(ch.memoryUi?.shortGapMinutes, 30, 5, 240),
          shortMaxRounds: clamp(ch.memoryUi?.shortMaxRounds, 40, 10, 200),
          // P52-R6：同一天同一场景 1–2 条小轮次默认并入「当日流水」；旧配置没有按开处理。
          shortCompact: ch.memoryUi?.shortCompact !== false,
          longMaxEntries: clamp(ch.memoryUi?.longMaxEntries, 80, 10, 300),
          criticalMaxEntries: clamp(ch.memoryUi?.criticalMaxEntries, 120, 10, 500),
        },
        inject: {
          shortTermChars: clamp(ch.inject?.shortTermChars, 1500, 200, 6000),
          longTermChars: clamp(ch.inject?.longTermChars, 1200, 200, 6000),
          criticalChars: clamp(ch.inject?.criticalChars, 600, 100, 3000),
          skillsIndexChars: clamp(ch.inject?.skillsIndexChars, 900, 200, 3000),
          innerChars: clamp(ch.inject?.innerChars, 800, 200, 2000),
        },
        // P25：清晰度/容量/摘要预算。旧 inject.* 保留兼容，不再驱动新 digest。
        memory: {
          digestEnabled: ch.memory?.digestEnabled !== false,
          shortDecayDays: clamp(ch.memory?.shortDecayDays, 1, 1, 30),
          longDecayDays: clamp(ch.memory?.longDecayDays, 7, 1, 90),
          shortSessionCapChars: clamp(ch.memory?.shortSessionCapChars, 200000, 1000, 2000000),
          longCharacterCapChars: clamp(ch.memory?.longCharacterCapChars, 200000, 1000, 2000000),
          shortInjectChars: clamp(ch.memory?.shortInjectChars, 30000, 1000, 60000),
          longInjectChars: clamp(ch.memory?.longInjectChars, 10000, 1000, 30000),
          longCatalogChars: clamp(ch.memory?.longCatalogChars, 7000, 500, 20000),
          longRecallChars: clamp(ch.memory?.longRecallChars, 3000, 500, 15000),
          longRecallEntryChars: clamp(ch.memory?.longRecallEntryChars, 800, 100, 4000),
          criticalInjectChars: clamp(ch.memory?.criticalInjectChars, 10000, 100, 20000),
          previewChars: clamp(ch.memory?.previewChars, 300, 50, 1000),
          autoRecall: ch.memory?.autoRecall !== false,
          maxRecallEntries: clamp(ch.memory?.maxRecallEntries, 3, 1, 10),
          forgetClarity: clamp(ch.memory?.forgetClarity, 3, 0, 10),
          restoreClarity: clamp(ch.memory?.restoreClarity, 8, 0, 10),
          digestMaxChars: clamp(ch.memory?.digestMaxChars, 50000, 1000, 100000),
        },
        // P52-R10：整理层草稿。默认每周 3 点；本地模型 0 元，失败下周再试，不回退云端。
        // maxChars 受本地服务 num_ctx=8192 限制，默认 4800 字，别照 12k 塞。
        memoryConsolidation: {
          enabled: ch.memoryConsolidation?.enabled !== false,
          everyDays: clamp(ch.memoryConsolidation?.everyDays, 7, 1, 30),
          hour: clamp(ch.memoryConsolidation?.hour, 3, 0, 23),
          maxExperiences: clamp(ch.memoryConsolidation?.maxExperiences, 8, 1, 20),
          maxChars: clamp(ch.memoryConsolidation?.maxChars, 4800, 2000, 8000),
          timeoutMs: clamp(ch.memoryConsolidation?.timeoutMs, 120000, 30000, 180000),
          keepDays: clamp(ch.memoryConsolidation?.keepDays, 30, 7, 180),
        },
      };
    }

    // B站记忆 / 动态同步 / 每日分享（config.json → biliBridge，全部可选，默认开启）。
    {
      const b = file.biliBridge && typeof file.biliBridge === 'object' && !Array.isArray(file.biliBridge) ? file.biliBridge : {};
      const clampMs = (value, fallback, min, max) => {
        const n = Number(value);
        return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
      };
      const rawTimes = Array.isArray(b.share?.times) ? b.share.times : null;
      const times = (rawTimes && rawTimes.length ? rawTimes : ['07:00', '11:00', '13:00', '15:00', '17:00', '19:00', '21:00', '23:00'])
        .map((t) => {
          const m = /^(\d{1,2}):(\d{2})$/.exec(String(t ?? '').trim());
          if (!m) return '';
          return `${String(Math.min(23, Number(m[1]))).padStart(2, '0')}:${String(Math.min(59, Number(m[2]))).padStart(2, '0')}`;
        })
        .filter(Boolean);
      // 卡片样式：link（默认，普通分享卡）/ miniapp（B站小程序已下架，opt-in）/ off。
      // 旧配置只有 card:boolean，normalizeCardMode 会把它收敛掉。
      const shareCardMode = normalizeCardMode(b.share ?? {});
      cfg.biliBridge = {
        enabled: b.enabled !== false,
        memory: {
          enabled: b.memory?.enabled !== false,
          refreshIntervalMs: clampMs(b.memory?.refreshIntervalMs, 10 * 60 * 1000, 60 * 1000, 60 * 60 * 1000)
        },
        dynamics: {
          enabled: b.dynamics?.enabled !== false,
          pollIntervalMs: clampMs(b.dynamics?.pollIntervalMs, 3 * 60 * 1000, 60 * 1000, 60 * 60 * 1000),
          groups: normalizeIdList(b.dynamics?.groups)
        },
        share: {
          enabled: b.share?.enabled !== false && times.length > 0,
          times,
          groups: normalizeIdList(b.share?.groups),
          gapMs: clampMs(b.share?.gapMs, 4000, 0, 60_000),
          cardMode: shareCardMode,
          card: shareCardMode !== 'off'
        }
      };
    }

    // 四子系统开关：需要原样带进 bridge cfg，否则 home_subsystem.status 永远显示默认全关，
    // start/stop 也会被“总开关关着”拒绝。具体默认值由 subsystemsConfig() 归一化。
    cfg.subsystems = file.subsystems && typeof file.subsystems === 'object' && !Array.isArray(file.subsystems)
      ? file.subsystems
      : undefined;
    // P73 微信：与 subsystems 同理，必须原样带进 bridge cfg（上层会用 normalizeWechatConfig 补默认）。
    cfg.wechat = pickBridgeWechatConfig(file);

    // 提示词门禁：2026-11-17 起默认关闭（先用提示词工程验证）。
    // 代码与数据结构保留；config.json 写 promptGate.enabled=true 并重启桥接即可恢复。
    cfg.promptGate = file.promptGate && typeof file.promptGate === 'object' && !Array.isArray(file.promptGate)
      ? { enabled: file.promptGate.enabled === true }
      : cloneDefaultConfig(D.promptGate);

    // DSH 每次重启可能换 Web 端口（GUI URL 是动态的）。DSH 启动的子进程会带
    // DSH_WEB_URL；优先用它，避免桥接还指着上一次的端口。手动从 Explorer 启动时
    // 没有这个环境变量，就回退 config.json。
    const dshWebUrl = String(process.env.DSH_WEB_URL ?? '').trim();
    if (dshWebUrl) cfg.dsh.baseUrl = dshWebUrl;

    return cfg;
  }
  return {
    readJsonSafe, readConfigObject, writeConfigObjectUnlocked, writeConfigObject, updateConfigObject,
    writeConfigFilePreservingSecrets, backupConfigBeforeWrite, renameWithRetry, atomicWriteJson,
    atomicWriteText, loadOrCreateConsoleToken, loadConfig,
  };
}
