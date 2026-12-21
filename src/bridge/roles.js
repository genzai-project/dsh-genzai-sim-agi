#!/usr/bin/env node
/**
 * @file src/bridge/roles.js
 * @role 人格提示词（roles/<名称>.md）与二代仿真预设（dsh/agent-presets/qq-chat-v2）的读写/清单/校验。
 *       `src/bridge.js` 只留 `createRoles({...})` 装配一次，再按原函数名解构。
 * @exports createRoles
 * @note 注入上限 role.maxInjectChars 由装配层持有（config-io 读配置时写入），这里通过 getRoleInjectMaxChars() 读。
 * @note 跨 realm：fs/path/os/process、role-card 解析、atomicWriteText、extractPresetPrefix 全部由 deps 注入。
 */
export function createRoles(deps) {
  const {
    fs, path, os, process,
    ROOT, STATE_DIR,
    roleCharStats, parseRoleSections, GEN1_ROLE_LINE_RE,
    sanitizeRoleName, atomicWriteText, extractPresetPrefix, getRoleInjectMaxChars,
  } = deps;

  function listRoles() {
    try {
      return fs.readdirSync(path.join(ROOT, 'roles'))
        .filter((f) => f.endsWith('.md') && f !== 'README.md')
        .map((f) => f.slice(0, -3))
        .sort((a, b) => a.localeCompare(b, 'zh-CN'));
    } catch {
      return [];
    }
  }

  // ── 人格文件读写 ────────────────────────────────────────────────────────────
  // 人格提示词 = roles/<名称>.md，由桥接在每条消息前注入（热生效，无需重启 DSH）。
  const ROLES_DIR = path.join(ROOT, 'roles');
  const ROLE_NAME_MAX = 40;
  const ROLE_CONTENT_MAX_BYTES = 64 * 1024;
  const ROLE_RESERVED_NAMES = new Set(['README']);
  // Windows 保留设备名：roles/CON.md 这类路径会被系统当成设备而不是文件，
  // 写入会失败甚至挂起，因此在人格名层面直接拒绝。
  const WINDOWS_RESERVED_NAMES = new Set([
    'CON', 'PRN', 'AUX', 'NUL',
    ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
    ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
  ]);

  function roleFilePath(name) {
    return path.join(ROLES_DIR, name + '.md');
  }

  function firstMeaningfulLine(content) {
    for (const line of String(content ?? '').split('\n')) {
      const t = line.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '').trim();
      if (t) return t.slice(0, 80);
    }
    return '';
  }

  function roleWarnings(content, mode = 'v2') {
    const text = String(content ?? '');
    const warnings = [];
    const stats = roleCharStats(text);
    const injected = mode === 'v1' ? stats.v1 : stats.v2;
    if (injected > getRoleInjectMaxChars()) {
      warnings.push(`超出注入上限：当前模式实际注入 ${injected} 字符，只有前 ${getRoleInjectMaxChars()} 字符会进入提示词（可在配置里调 role.maxInjectChars）`);
    }
    // 只在「没有用模式标记分开」的小节上提示兜底过滤，避免对已正确标记的卡片误报。
    const untagged = parseRoleSections(text)
      .filter((section) => section.mode === 'all')
      .map((section) => section.lines.join('\n'))
      .join('\n');
    if (GEN1_ROLE_LINE_RE.test(untagged)) {
      warnings.push('未标记的小节里含一代仿真专用指令（[SILENT] / 空格分句 / 自动转发…），二代下这些行会被兜底过滤——建议把它们移到带 〔一代〕 标记的小节里');
    }
    if (/回复示例/.test(untagged) && /[\u4e00-\u9fff]\s+[\u4e00-\u9fff]/.test(untagged)) {
      warnings.push('“回复示例”节里的中文空格会被自动改写成逗号（二代不用空格分条），建议直接写逗号，或把该节标记为 〔一代〕');
    }
    return warnings;
  }

  function roleSummaries() {
    return listRoles().map((name) => {
      const file = roleFilePath(name);
      try {
        const stat = fs.statSync(file);
        const content = fs.readFileSync(file, 'utf8');
        const stats = roleCharStats(content);
        return {
          name,
          bytes: stat.size,
          chars: content.length,
          lines: content.split('\n').length,
          mtime: stat.mtimeMs,
          excerpt: firstMeaningfulLine(content),
          // 两种模式各自实际会注入多少（已按 〔一代〕/〔二代〕 标记筛过）
          injectedV1: Math.min(stats.v1, getRoleInjectMaxChars()),
          injectedV2: Math.min(stats.v2, getRoleInjectMaxChars()),
          charsV1: stats.v1,
          charsV2: stats.v2,
          hasModeTags: stats.v1Only > 0 || stats.v2Only > 0,
          truncated: stats.v1 > getRoleInjectMaxChars() || stats.v2 > getRoleInjectMaxChars(),
          warnings: roleWarnings(content).length,
        };
      } catch {
        return { name, bytes: 0, chars: 0, lines: 0, mtime: 0, excerpt: '', injectedV1: 0, injectedV2: 0, charsV1: 0, charsV2: 0, hasModeTags: false, truncated: false, warnings: 0 };
      }
    });
  }

  function validateRoleName(raw) {
    const name = sanitizeRoleName(raw);
    if (!name) throw new Error('人格名不能为空（仅限中文 / 字母 / 数字 / 横线）');
    if (name.length > ROLE_NAME_MAX) throw new Error(`人格名过长（最多 ${ROLE_NAME_MAX} 字）`);
    if (ROLE_RESERVED_NAMES.has(name)) throw new Error(`「${name}」是保留名称`);
    if (WINDOWS_RESERVED_NAMES.has(name.toUpperCase())) throw new Error(`「${name}」是系统保留名称（Windows 设备名），请换一个`);
    return name;
  }

  function validateRoleContent(raw) {
    const content = String(raw ?? '').replace(/\r\n/g, '\n').trim();
    if (!content) throw new Error('人格内容不能为空');
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > ROLE_CONTENT_MAX_BYTES) {
      throw new Error(`人格内容过长（${(bytes / 1024).toFixed(1)} KB，上限 ${ROLE_CONTENT_MAX_BYTES / 1024} KB）`);
    }
    return content;
  }

  function readRoleContent(name) {
    return fs.readFileSync(roleFilePath(name), 'utf8');
  }

  function writeRoleContent(name, content) {
    fs.mkdirSync(ROLES_DIR, { recursive: true });
    atomicWriteText(roleFilePath(name), content + (content.endsWith('\n') ? '' : '\n'));
  }

  // ── 二代仿真预设提示词（「仿真」层）────────────────────────────────────────
  // 与「人格」层的边界：
  //   仿真提示词 = 预设内置，规定 AI 怎么调工具、怎么参与群聊（行为与协议）
  //   人格提示词 = roles/<名称>.md，规定 AI 是谁、什么性格（人设与语气）
  // 仿真层改完需要重启 DSH 才生效（preset 由 DSH 在会话创建时装配）；
  // 人格层由桥接每条消息注入，保存即生效。
  // 两代仿真各自有独立的预设提示词：一代 qq-chat（空格分条 / [SILENT]），
  // 二代 qq-chat-v2（一切皆工具）。控制台可分别查看与修改。
  const PRESET_NAMES = { v2: 'qq-chat-v2' };
  const PRESET_BACKUP_DIR = path.join(STATE_DIR, 'preset-backups');
  const PRESET_BACKUP_KEEP = 10;

  /**
   * 控制台的 preset 参数校验：只接受本项目这两个预置名（缺省 = 二代）。
   *
   * 为什么必须在拼路径**之前**校验：main() 里的 resolvePresetName() 在「DSH preset 清单为空」
   * （DSH 还没连上 / 正在启动）时会把调用方给的字符串**原样返回**。那四个 preset 控制台路由
   * 都拿它去 path.join(ROOT, 'dsh', 'agent-presets', name, 'agent.cordis.yml')，
   * 于是 `preset=..\..\..\x` 会读写/备份 <x>/agent.cordis.yml，越出仓库。
   * 返回 null 由调用方回 400。
   */
  function knownPresetName(raw) {
    const name = String(raw ?? '').trim();
    if (!name) return PRESET_NAMES.v2;
    return Object.values(PRESET_NAMES).includes(name) ? name : null;
  }

  function presetSourceYaml(name) {
    return path.join(ROOT, 'dsh', 'agent-presets', name, 'agent.cordis.yml');
  }

  function dshHomeDir() {
    return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  }

  function installedPresetYaml(name) {
    return path.join(dshHomeDir(), '.agent-presets', name, 'agent.cordis.yml');
  }

  // 这里**没有**模块级的 resolvePresetName —— 曾经有一个，但它被 main() 内部同名函数完全遮蔽
  // （函数声明提升到 main 作用域，main 里所有调用点都落到内部那个），是纯死代码。
  // 而且它的语义是错的：未知名字静默回退到 qq-chat-v2，等于 fail-OPEN —— 一旦哪天有人把它
  // "复活"成真正生效的实现，群聊会话就会在 preset 清单校验失败时照样建起来。
  // 真正在用的那个（main() 内，带 strict 开关）在名字不可用时返回 '' 让调用方拒绝建会话。
  // 同理不再保留 PRESET_NAME_SET：它只服务于那个死函数，留着只会诱惑下一个人去用它。

  function readPresetPromptText(name) {
    const file = presetSourceYaml(name);
    if (!fs.existsSync(file)) throw new Error(`找不到预设文件 ${path.relative(ROOT, file)}`);
    const text = fs.readFileSync(file, 'utf8');
    const prefix = extractPresetPrefix(text);
    if (prefix === null) throw new Error('预设里找不到 persona.prefix（结构可能已变化）');
    return { text, prefix };
  }

  // 备份文件名带上预设名：两个预设的主文件名都叫 agent.cordis.yml，
  // 不加前缀会让「还原」列到另一个预设的备份。
  function presetBackupPrefix(name) {
    return `${name}.${path.basename(presetSourceYaml(name))}`;
  }

  function backupPresetFile(name) {
    const file = presetSourceYaml(name);
    if (!fs.existsSync(file)) return null;
    fs.mkdirSync(PRESET_BACKUP_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dest = path.join(PRESET_BACKUP_DIR, `${presetBackupPrefix(name)}.${stamp}`);
    fs.copyFileSync(file, dest);
    const prefix = presetBackupPrefix(name) + '.';
    const backups = fs.readdirSync(PRESET_BACKUP_DIR).filter((f) => f.startsWith(prefix)).sort();
    for (const stale of backups.slice(0, Math.max(0, backups.length - PRESET_BACKUP_KEEP))) {
      try { fs.rmSync(path.join(PRESET_BACKUP_DIR, stale)); } catch {}
    }
    return dest;
  }

  function listPresetBackups(name) {
    try {
      const prefix = presetBackupPrefix(name) + '.';
      return fs.readdirSync(PRESET_BACKUP_DIR)
        .filter((f) => f.startsWith(prefix))
        .sort().reverse()
        .map((f) => ({ file: f, mtime: fs.statSync(path.join(PRESET_BACKUP_DIR, f)).mtimeMs }));
    } catch {
      return [];
    }
  }

  function presetStatus(name) {
    // 只回传控制台需要的信息：不回传 DSH_HOME / 安装副本的绝对路径，减少无谓的信息暴露
    // （路径已经写在服务端日志里，排查时看日志即可）。
    return {
      preset: name,
      label: '二代仿真（reserved2）',
      sourceFile: path.relative(ROOT, presetSourceYaml(name)),
      installed: fs.existsSync(installedPresetYaml(name)),
      requiresRestart: true,
    };
  }
  return {
    ROLES_DIR, ROLE_NAME_MAX, ROLE_CONTENT_MAX_BYTES, ROLE_RESERVED_NAMES, WINDOWS_RESERVED_NAMES,
    PRESET_NAMES, PRESET_BACKUP_DIR, PRESET_BACKUP_KEEP,
    listRoles, roleFilePath, firstMeaningfulLine, roleWarnings, roleSummaries, validateRoleName,
    validateRoleContent, readRoleContent, writeRoleContent, knownPresetName, presetSourceYaml,
    dshHomeDir, installedPresetYaml, readPresetPromptText, presetBackupPrefix, backupPresetFile,
    listPresetBackups, presetStatus,
  };
}
