/**
 * @file src/bridge/send-chain.js
 * @role QQ 发送链路（唯一出口）：文本/语音/表情/附件发送、分段、节奏、脱敏、审计、outbox。
 *       P60-R6：main() 里的闭包改为工厂参数（只搬不改）。
 * @exports createSendChain
 * P74-S5 R15：computeGapsV2 在 send.pacing.enabled !== false 时走 src/pacing.js 的统一节奏（按前一条有效字数 + 抖动）。（工厂）+ escapeCqText / isSendToolName / isSilentMarker / unquoteJsonString（纯助手）
 * @depends ./channels.js、./split-long-segment.js、../qq-key.js、../md-to-plain.js、../outbox.js、../tool-scope.js
 * P79-S5：文本路径接回长消息分段（splitLongSegment + MAX_TEXT），超长回复按气泡顺序发；短消息零差异。
 * @note 依赖方向：bridge.js → bridge/send-chain.js → 更小的模块；本文件**不得** import ../bridge.js，
 *       也不得 import plugins/**（门禁 test-bridge-import-direction / test-bridge-send-exit）。
 * @note 发送链只通过 auditAndSend / sendToQQ / sendMessagesV2 等既有出口对外；onebotSend 是内部函数，
 *       **不导出**——门禁保证 onebotSend( 只出现在本文件里。
 * @note 可变状态一律注入：sendChains/nextSendSlotAt/lastSendFailed/outbox/voice* 表属于本模块；
 *       bot/primaryUin/channelBlockedCode/selfUserId/stickerEntries/state 由 bridge.js 用访问器晚绑定
 *       （不许启动时快照）。通道健康只走注入的 onSendSuccess/onSendFailure 回调，本文件不认识 channel-health。
 * @ai 改这里之前先读 _work/P60/R6.md：发送路径 / 分段规则 / 节奏 / 脱敏 / 审计 / 错误码 / 日志文案
 *       一律不许变。``` 改任何一处都要想清楚「QQ 只发一次」和「令牌不外泄」两条边界。
 */

import fs from 'node:fs';
import path from 'node:path';

import { MCP_PREFIX } from '../tool-scope.js';
import { createOutbox } from '../outbox.js';
import { parseSessionKey } from '../qq-key.js';
import { planBubbleDelays } from '../pacing.js';
import { splitForQQ, truncateText } from '../md-to-plain.js';
import { channelForCharacter, channelForSessionKey, primaryChannelOf } from './channels.js';
import { splitLongSegment } from './split-long-segment.js';
import { AUDIO_EXTS, describeAudio, inspectAudio, listAudioFiles, resolveAudioProcessing, resolveAudioSource, safeJoinLibrary } from '../send-voice-lib.js';
import { synthesizeToFile } from '../voice-tts.js';
import { synthesizeVolcToFile } from '../voice-volcengine.js';
import { appendVoiceCloudUsage, readVoiceCloudPublic, readVoiceCloudSettings, voiceCloudFile } from '../voice-cloud-config.js';
import { classifyVoiceError, pickFallbackRoute } from '../voice-diagnostics.js';
import { findSticker, markStickerUsed } from '../sticker-lib.js';

// DSH MCP 发送类工具：一旦 AI 在回合里调用过这些工具，说明消息已经由工具发出，
// 桥接应跳过该回合的自动转发，避免“工具发一条 + 自动转发一条”的重复。
const SEND_TOOL_RE = new RegExp(`^${MCP_PREFIX}qq_(send_group_message|send_private_message|reply|send_burst|send_message)$`);
export function isSendToolName(name) {
  return SEND_TOOL_RE.test(String(name ?? ''));
}

// 防止底层网关把文本中的 [CQ: 当作 CQ 码解析：替换为全角冒号。
export function escapeCqText(text) {
  return String(text ?? '').replace(/\[CQ:/gi, '[CQ：');
}

// P79-S5：QQ 单条文本安全长度。
// 平台/网关对单条消息有上限（群消息一般 ≤ 4500 字），超长会被截断或直接报错；
// 1500 是给聊天场景留足余量的经验阈值（正常一段长回复拆成 2–4 条气泡，观感也自然）。
// 需要校准时只改这一个常量 —— **不放进 config / UI**：这是协议侧安全值，不是用户可调策略。
// 只用 splitLongSegment 拆（标点优先、URL 不拆断、代理对不切断），不另写一套切分。
const MAX_TEXT = 1500;

// 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
export function unquoteJsonString(value) {
  if (typeof value !== 'string') return value;
  const t = value.trim();
  if (t.startsWith('"')) {
    try {
      const parsed = JSON.parse(t);
      if (typeof parsed === 'string') return parsed;
    } catch {}
  }
  return value;
}

// 静默标记：模型输出该标记时，桥接不把内容发到 QQ（bridge.js 里的 SILENT_MARKER 常量仍供 turn 服务使用）。
export function isSilentMarker(text) {
  return /^\s*\[SILENT\]\s*$/i.test(String(text ?? '').trim());
}

/**
 * 严格依赖注入：只接受显式白名单里的键。
 * 缺依赖立即 throw（报出缺的是哪个），避免 undefined 被当成「没有」继续跑。
 */
function strictDeps(deps) {
  const source = deps && typeof deps === 'object' ? deps : {};
  return new Proxy(source, {
    get(target, key) {
      if (typeof key === 'string' && !(key in target)) {
        throw new Error(`createSendChain: 缺少依赖 ${key}`);
      }
      return target[key];
    },
  });
}

export function createSendChain(deps) {
  const {
    cfg, log, appendActivity, SENSITIVE_RE, SECRET_TOKEN_RE, knownAgentTokens, channels, getState, getBot,
      getPrimaryUin, getChannelBlockedCode, getSelfUserId, getStickerEntries, setStickerEntries, voiceLastSpeaker,
      voiceOwnerAt, getSocialV2State, saveSocialV2State, readRoleState, sessionPolicy,
      isSessionAllowedInCurrentMode, recordFishWindow, recordSelfMemoryEvent, onSendSuccess, onSendFailure, sleep,
      withTimeout, randInt, text, fetch, safeFetchBuffer, processAudioVolume, cleanupTemp, MAX_MEDIA_BYTES,
      SEND_TIMEOUT_MS, readConfigObject, CONFIG_FILE, ROOT, STATE_DIR, syncStickerLibrary, saveStickerStoreSafe
  } = strictDeps(deps);

  // ── 语音发送（把准备好的音频当 QQ 语音条发出） ──────────────────────────────
  //
  // 链路：本地音频文件 → SnowLuma 的 record 段 → 网关自带 SILK 编码 → QQ 语音条。
  // 网关侧事实（v1.14.9 源码确认）：record 段的 file 接受本地路径 / file:// / http(s):// / base64://，
  // 非 SILK 的音频由网关的 native ffmpeg addon 自动转成 NT SILK，所以这里不做预转码。
  //
  // 两条通道，闸门不同（与 /api/send/* 的既有分层一致）：
  //   - agent=true ：QQ 群里的 AI 调用。必须带有效 agent token，且只能发它自己那个会话。
  //   - agent=false：操作者（CLI / 控制台，凭 consoleToken）。跳过会话/模式闸门，
  //                  但仍强制白名单 + 语音限流 + 敏感词审计。
  // 语音发送时间戳（scopeKey → number[]）：与文本发送分开计数，语音额度独立。
  const voiceSendTimes = new Map();
  // 本会话上一次语音发出的时间：用来保证「一条主人消息最多换一条语音」，
  // 否则主人说一句、AI 在 10 分钟窗口里可以连发到频率上限。
  const voiceLastSentAt = new Map(); // key -> ts

  /**
   * 出站语音的内容审计：与文本一致，凡是「疑似敏感信息 / 含会话令牌」的**文件名**
   * 都不允许外发（语音的音频内容本身无法审计，但文件名同样会泄露路径与项目信息）。
   */
  function assertOutboundAuditOk(key, subject) {
    const text = String(subject ?? '');
    const hasKnownToken = [...knownAgentTokens].some((t) => t && text.includes(t));
    if (shouldAuditKey(key) && (SENSITIVE_RE.test(text) || hasKnownToken)) {
      log(`⚠️ 语音发送被安全策略拦截 (${key})：${hasKnownToken ? '文件名含会话令牌' : '文件名疑似含敏感信息'}`);
      appendActivity(`${key} [voice] 发送被拦截（文件名疑似敏感信息${hasKnownToken ? '/会话令牌' : ''}）`);
      throw new Error('音频文件名疑似包含敏感信息（路径/凭据/会话令牌），已阻止发送；请重命名后再发');
    }
  }

  function voiceTriggerBlock(key, kind, id) {
    const cfgVoice = voiceCfg();
    const who = cfgVoice.trigger.who;
    if (who === 'anyone') return null;

    const owner = String(cfg.ownerQQ ?? '');
    if (kind === 'private') {
      // 私聊：对方就是主人才能触发（别人私聊机器人不该出声）
      if (who === 'owner' && String(id) !== owner) return '仅主人可触发语音（当前私聊对象不是主人）';
      if (who === 'list' && !cfgVoice.trigger.members.includes(String(id)) && String(id) !== owner) {
        return '该成员不在语音触发名单里';
      }
      return null;
    }

    // 群聊：只要主人在最近 10 分钟内开过口就放行。
    // 别人说话/发表情/转发**不会**取消这个授权（这是之前最反人类的一条）。
    const ownerAt = Number(voiceOwnerAt.get(String(key)) ?? 0);
    if (!ownerAt) return '仅主人可触发语音（这个群还没有主人发言记录）';
    const WINDOW = 10 * 60 * 1000;
    if (Date.now() - ownerAt > WINDOW) {
      return '最近 10 分钟主人都没说话，不能主动发语音';
    }
    // 一条主人消息最多换一条语音：发过之后要等主人再说一句
    if ((voiceLastSentAt.get(String(key)) ?? 0) >= ownerAt) {
      return '这条消息已经发过语音了，等主人再说一句';
    }
    if (who === 'list') {
      const ok = last.isOwner === true || cfgVoice.trigger.members.includes(String(last.userId));
      if (!ok) return '该成员不在语音触发名单里';
    }
    return null;
  }

  function freshVoiceSection() {
    // 语音设置要「保存即生效」：切本地/云端不能等桥接重启（route 以前读启动快照）。
    try {
      const fresh = readConfigObject(CONFIG_FILE);
      if (fresh?.socialV2?.voice) return fresh.socialV2.voice;
    } catch {}
    return cfg.socialV2?.voice ?? {};
  }

  function voiceCfg() {
    const v = freshVoiceSection();
    return {
      enabled: v.enabled !== false,
      dir: path.resolve(ROOT, String(v.dir ?? 'audio')),
      maxSeconds: Number(v.maxSeconds) > 0 ? Number(v.maxSeconds) : 300,
      maxBytes: Number(v.maxBytes) > 0 ? Number(v.maxBytes) : 20 * 1024 * 1024,
      maxPerMinute: Number(v.maxPerMinute) >= 0 ? Number(v.maxPerMinute) : 2,
      maxPerHour: Number(v.maxPerHour) >= 0 ? Number(v.maxPerHour) : 10,
      allowAbsolutePath: v.allowAbsolutePath === true,
      defaultVolume: Number(v.defaultVolume) > 0 ? Number(v.defaultVolume) : 1,
      loudness: v.loudness || 'normal',
      ffmpegPath: process.env.FFMPEG_PATH || v.ffmpegPath || null,
      autoReadback: v.autoReadback !== false,
      // 谁能触发 AI 发语音：owner（默认）/ anyone / list
      trigger: {
        who: ['owner', 'anyone', 'list'].includes(String(v.trigger?.who)) ? String(v.trigger.who) : 'owner',
        members: Array.isArray(v.trigger?.members) ? v.trigger.members.map(String) : [],
        groups: Array.isArray(v.trigger?.groups) ? v.trigger.groups.map(String) : []
      },
      // 文字直接合成语音（本地 voxd）。和「语音库文件」是两条来源：
      //   voice 参数 → 读 audio/ 里的现成音频；text 参数 → 现场合成。
      // 默认关闭：没装 voxd 时打开只会得到一串 502。
      tts: {
        enabled: v.tts?.enabled === true,
        baseUrl: String(v.tts?.baseUrl || 'http://127.0.0.1:8765'),
        timeoutMs: Number(v.tts?.timeoutMs) > 0 ? Number(v.tts.timeoutMs) : 60000,
        maxChars: Number(v.tts?.maxChars) > 0 ? Number(v.tts.maxChars) : 120,
        character: String(v.tts?.character || ''),
        // 走哪个语音服务：local（8765）/ cloud（8767）。单条消息可以用 body.route 临时覆盖。
        route: ['local', 'cloud'].includes(String(v.tts?.route)) ? String(v.tts.route) : 'local',
        // 云端不再走本地 8767 包，直接连火山 API；这里只保留本地 voxd 地址。
        endpoints: {
          local: String(v.tts?.endpoints?.local || 'http://127.0.0.1:8765')
        },
        // 音色映射变了就 +1，让旧音频失效（否则"换了声音还在放老的"）
        cacheVersion: Number(v.tts?.cacheVersion) || 0,
        dir: path.join(STATE_DIR, 'voice-tts')
      }
    };
  }

  /** 云端公开状态（不含明文密钥）；读失败按未配置处理，避免把语音主链路带崩。 */
  function voiceCloudStatus() {
    try {
      return readVoiceCloudPublic(voiceCloudFile(STATE_DIR));
    } catch {
      return { appId: '', hasAccessKey: false, accessKeyMasked: '', speaker: '', resource: 'seed-icl-2.0', configured: false };
    }
  }

  /** 云端运行时设置（含解密后的 AccessKey，只在合成时用）。 */
  function voiceCloudSettings() {
    try {
      return readVoiceCloudSettings(voiceCloudFile(STATE_DIR));
    } catch {
      return { appId: '', accessKey: '', speaker: '', resource: 'seed-icl-2.0', configured: false };
    }
  }

  /** 语音失败留痕（JSONL）：以前失败只抛一句人话、不进日志，事后无法判断谁的锅。 */
  function logVoiceError(record) {
    try {
      const file = path.join(STATE_DIR, 'voice-errors.log');
      fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), ...record }) + String.fromCharCode(10));
    } catch {}
  }

  /** 给错误补上 code/hint/stage，让上层接口能把「谁的锅」写清楚（AGENTS 1.7）。 */
  function codedVoiceError(error, info = null) {
    const message = error?.message ?? String(error);
    const meta = info ?? classifyVoiceError(message);
    const err = error instanceof Error ? error : new Error(message);
    err.code = meta.code;
    err.stage = meta.stage;
    err.hint = meta.hint;
    return err;
  }

  /**
   * text → 本地 wav。AI 通道与操作者通道共用，抛出的错误已经是可直接展示的句子。
   */
  async function synthesizeVoiceText(text, { character = '', voice = '', route = '' } = {}) {
    const vc = voiceCfg();
    const say = String(text ?? '').trim();
    if (!say) throw codedVoiceError(new Error('要合成的内容是空的'));
    if (!vc.tts.enabled) {
      const err = new Error('语音合成未开启（socialV2.voice.tts.enabled）');
      err.code = 'voice.tts-disabled'; err.stage = 'config';
      err.hint = '到「技能 · 语音」打开语音合成（TTS）';
      throw err;
    }
    if (say.length > vc.tts.maxChars) throw codedVoiceError(new Error(`要说的话最多 ${vc.tts.maxChars} 字（收到 ${say.length}）`));

    const primary = ['local', 'cloud'].includes(String(route)) ? String(route) : vc.tts.route;
    const cloud = voiceCloudStatus();
    const cloudSettings = primary === 'cloud' ? voiceCloudSettings() : null;
    const localEndpoint = String(vc.tts.endpoints?.local || vc.tts.baseUrl || 'http://127.0.0.1:8765').replace(/\/+$/, '');

    const attempt = (r) => {
      if (r === 'cloud') {
        if (!cloudSettings?.configured) {
          throw new Error('云端语音未配置：先在「语音」页填 AppID / AccessKey / 音色 ID');
        }
        return synthesizeVolcToFile({
          text: say,
          appId: cloudSettings.appId,
          accessKey: cloudSettings.accessKey,
          speaker: cloudSettings.speaker,
          resource: cloudSettings.resource,
          timeoutMs: vc.tts.timeoutMs,
          cacheVersion: vc.tts.cacheVersion ?? null,
          outDir: vc.tts.dir,
        });
      }
      return synthesizeToFile({
        text: say,
        character: voice ? '' : character || vc.tts.character,
        voice: voice || '',
        baseUrl: localEndpoint,
        timeoutMs: vc.tts.timeoutMs,
        cacheVersion: vc.tts.cacheVersion ?? null,
        outDir: vc.tts.dir
      });
    };

    let first = null;
    try {
      first = await attempt(primary);
      if (primary === 'cloud') void appendVoiceCloudUsage(voiceCloudFile(STATE_DIR), { chars: say.length });
    } catch (error) {
      const info = classifyVoiceError(error?.message ?? error);
      const fallback = pickFallbackRoute(primary, { local: localEndpoint, cloud: cloud.configured ? 'volcengine' : '' }, info.code);
      logVoiceError({
        scope: 'synth', route: primary, code: info.code, stage: info.stage,
        message: String(error?.message ?? error).slice(0, 400), fallback: fallback || '',
      });
      if (fallback) {
        // 云端抖动时换到本地另一条路（或反过来），别让整条语音失败。
        try {
          const second = await attempt(fallback);
          if (fallback === 'cloud') void appendVoiceCloudUsage(voiceCloudFile(STATE_DIR), { chars: say.length });
          logVoiceError({ scope: 'synth', route: fallback, code: 'voice.recovered', stage: 'fallback', message: `主路 ${primary} 失败后已用 ${fallback} 合成成功` });
          return { path: second.path, via: 'tts', ttsCached: second.cached, ttsDurationMs: second.durationMs, degraded: true, degradedFrom: primary, route: fallback };
        } catch (error2) {
          const info2 = classifyVoiceError(error2?.message ?? error2);
          logVoiceError({ scope: 'synth', route: fallback, code: info2.code, stage: info2.stage, message: String(error2?.message ?? error2).slice(0, 400), fallback: '' });
          const err = codedVoiceError(error2, info2);
          err.message = `${err.message}（主路 ${primary} 也失败：${String(error?.message ?? error).slice(0, 160)}）`;
          throw err;
        }
      }
      throw codedVoiceError(error, info);
    }
    return { path: first.path, via: 'tts', ttsCached: first.cached, ttsDurationMs: first.durationMs, route: primary };
  }

  function voiceLibrary() {
    const dir = voiceCfg().dir;
    const files = listAudioFiles(dir);
    return files.map((f) => {
      let stat = null;
      try { stat = fs.statSync(f); } catch {}
      return { name: path.relative(dir, f).split(path.sep).join('/'), bytes: stat?.size ?? 0, mtimeMs: stat?.mtimeMs ?? 0 };
    });
  }

  /**
   * 把「AI 给的语音引用」解析成可发送的本地绝对路径。
   *
   * 安全边界：**AI 只能从语音库目录里取文件**（防 prompt injection 拿任意本地文件当语音外发）。
   *
   * 历史坑（已修）：这里曾经在 `socialV2.voice.allowAbsolutePath: true` 时直接把 AI 给的
   * 绝对路径交给 resolveAudioSource 解析，于是「AI 传 C:\Users\x\Music\任意.mp3」
   * 就能把本机任意音频（< 20 MB）发到群里 —— 而 inspectAudio 对「没有音频流」或
   * ffprobe 不可用的情况是放行的，等于把开关变成了任意文件外发通道。
   * 现在即使开了这个开关，也要求绝对路径**必须落在语音库目录之内**；
   * 真要从库外发文件请走操作者通道（resolveVoicePathForOperator / CLI）。
   */
  function voicePathInsideLibrary(vc, absPath) {
    const rel = path.relative(vc.dir, absPath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) return null;
    return safeJoinLibrary(vc.dir, rel);
  }

  function resolveVoicePathForV2(input) {
    const vc = voiceCfg();
    const raw = String(input ?? '').trim();
    if (!raw) throw new Error('缺少音频：给语音库里的文件名（可用 qq_list_voices 查看）');
    if (/^(base64:\/\/|data:|https?:\/\/)/i.test(raw)) {
      throw new Error('语音只接受语音库里的本地文件；不接受 base64://、data: 或 http(s):// 来源');
    }
    const isAbs = path.isAbsolute(raw) || /^file:\/\//i.test(raw) || raw.startsWith('~');

    let resolved = null;
    if (isAbs) {
      const r = resolveAudioSource(raw, {});
      const confined = r.path ? voicePathInsideLibrary(vc, r.path) : null;
      if (confined) {
        resolved = { path: confined, via: `${r.via}+library-confined` };
      } else {
        // 只报目录名，不报绝对路径：这条消息会经 MCP 工具错误回给模型，
        // 而模型面对的是不可信的群聊内容（prompt injection 可能诱导它复述本机路径）。
        throw new Error(`语音只能从语音库取文件（语音库目录：${path.basename(vc.dir)}）；即使是绝对路径也必须位于语音库之内（socialV2.voice.allowAbsolutePath 已不再放宽 AI 通道）。请把音频放进语音库，或用操作者通道（CLI / 控制台）发送库外文件。`);
      }
    } else {
      // ⚠️ 安全关键：相对路径**只能**在语音库内解析。
      //
      // 不能直接丢给 resolveAudioSource —— 它会**先用 process.cwd() 解析相对路径**
      // （voice-core.js 的 cwd 分支），于是 AI 传 `..\..\某个\本机文件.mp3` 就能读库外文件，
      // 把 allowAbsolutePath=false 这个闸门整个绕过去（实测可复现）。
      // 相对路径一律先过 safeJoinLibrary（含 realpath 复核，挡 symlink 逃逸）。
      const joined = safeJoinLibrary(vc.dir, raw);
      if (joined && fs.existsSync(joined) && fs.statSync(joined).isFile()) {
        resolved = { path: joined, via: 'voice-dir-safe' };
      } else {
        // 允许省略扩展名：逐个补常见扩展名再在库内试一次（仍然不越出语音库）
        if (!path.extname(raw)) {
          for (const ext of AUDIO_EXTS) {
            const cand = safeJoinLibrary(vc.dir, `${raw}${ext}`);
            if (cand && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
              resolved = { path: cand, via: 'voice-dir-safe+ext' };
              break;
            }
          }
        }
        if (!resolved) {
          // 库内没找到：检查是不是"想读库外文件"（这条错误要说清楚，避免误以为是名字写错）
          const looksLikeEscape = /(^|[\\/])\.\.([\\/]|$)/.test(raw) || path.isAbsolute(raw);
          if (looksLikeEscape) {
            throw new Error('语音只能从语音库取文件：路径里出现了「..」或绝对路径，已拒绝（防止读到库外的本机文件）');
          }
        }
      }
    }

    if (resolved) return { path: resolved.path, via: resolved.via, resolvedFrom: raw };

    // 模糊提示：只列库内文件（绝不回显库外路径）
    const library = voiceLibrary();
    const hint = library.length
      ? `语音库里现有：${library.slice(0, 12).map((x) => x.name).join('、')}${library.length > 12 ? ` 等 ${library.length} 个` : ''}`
      : `语音库（${path.basename(vc.dir)}）目前是空的，先把音频文件放进去`;
    // 按 basename 去扩展名做近似匹配（只用于提示）
    const want = path.basename(raw).toLowerCase();
    const wantNoExt = want.replace(/\.[^.]+$/, '');
    const fuzzyHits = library
      .filter((x) => {
        const base = path.basename(x.name).toLowerCase();
        return base === want || base.replace(/\.[^.]+$/, '') === wantNoExt;
      })
      .map((x) => x.name);
    const fuzzy = fuzzyHits.length ? `；近似匹配：${fuzzyHits.join('、')}` : '';
    throw new Error(`语音库里找不到「${raw}」${fuzzy}。${hint}`);
  }

  /**
   * 操作者通道（CLI）的路径解析：允许绝对路径（操作者本来就能读本机文件），
   * 相对路径先按「语音库」解析，再按当前工作目录解析 —— 这样两种直觉写法都成立。
   * base64/http 来源仍然禁止：语音应来自本地文件，别让 CLI 变成任意 URL 的外发口子。
   */
  function resolveVoicePathForOperator(input) {
    const vc = voiceCfg();
    const raw = String(input ?? '').trim();
    if (!raw) throw new Error('缺少音频路径');
    if (/^(base64:\/\/|data:|https?:\/\/)/i.test(raw)) {
      throw new Error('语音只接受本地文件；不接受 base64://、data: 或 http(s):// 来源');
    }
    const r = resolveAudioSource(raw, { voiceDir: vc.dir });
    if (r.path) return { path: r.path, via: r.via, resolvedFrom: raw };
    const fuzzy = r.candidates?.length ? `；语音库近似匹配：${r.candidates.map((c) => path.basename(c.path)).join('、')}` : '';
    throw new Error(`找不到音频「${raw}」${fuzzy}`);
  }

  /**
   * 语音发送限流：与文本发送分开计数，避免语音吃掉聊天额度（也避免聊天把语音额度耗光）。
   *
   * 只**检查**不占额度：额度在真正发出去之后才由 voiceBudgetCommit 记账 ——
   * 这样参数错、被审计拦截、网关失败都不会白白吃掉配额（否则连失败几次就被假 429 卡住）。
   */
  function voiceBudgetCheck(scopeKey, cfgV) {
    const now = Date.now();
    const bucket = voiceSendTimes.get(scopeKey) ?? [];
    const inMinute = bucket.filter((t) => now - t < 60000);
    const inHour = bucket.filter((t) => now - t < 3600000);
    // 限流不是故障：带上 code/hint，避免被转述成“TTS 掉线”（2026-10-30 实测踩到）。
    const limited = (per, n) => {
      const err = new Error(`语音发送频率超限（每${per}最多 ${n} 条），请稍后再试`);
      err.code = 'voice.rate-limited';
      err.stage = 'send';
      err.hint = '这是发送限流，不是 TTS 故障：等一会儿再发，或调大 socialV2.voice.maxPerMinute / maxPerHour';
      return err;
    };
    if (cfgV.maxPerMinute > 0 && inMinute.length + 1 > cfgV.maxPerMinute) throw limited('分钟', cfgV.maxPerMinute);
    if (cfgV.maxPerHour > 0 && inHour.length + 1 > cfgV.maxPerHour) throw limited('小时', cfgV.maxPerHour);
  }

  /** 语音真正发出后记账（顺带裁掉超过 1 小时的旧时间戳，避免数组无界增长）。 */
  function voiceBudgetCommit(scopeKey, at = Date.now()) {
    const bucket = (voiceSendTimes.get(scopeKey) ?? []).filter((t) => at - t < 3600000);
    bucket.push(at);
    voiceSendTimes.set(scopeKey, bucket);
  }

  /**
   * 底层发送：把音频作为 record 段交给 SnowLuma。
   * guard=true（agent 通道）时，发送前必须通过 captureSendGuard —— 会话/模式/白名单任一变
   * 就放弃发送；guard=false（操作者通道）时不套会话闸门（操作者可能不在任何会话里）。
   *
   * audio 可传音量设置 { volume, normalize, loudness }：SnowLuma 的 record 段没有增益字段，
   * 所以音量必须在本地用 ffmpeg 调好再发（临时文件发完即删）。
   */
  async function sendVoiceV2(key, filePath, { guard = false, audit = true, audio = null } = {}) {
    const vc = voiceCfg();
    // 注意：这里**不检查** vc.enabled —— 那是「AI 能不能发语音」的开关，判定放在
    // AI 路由（/api/socialV2/send-voice）与 sendVoiceForV2 里。底层只管发，
    // 否则"默认不启用"会连操作者通道（CLI / 控制台面板 / 图形界面）一起封死。
    if (audit) assertOutboundAuditOk(key, `[语音:${path.basename(filePath)}]`);
    let info;
    try {
      info = await inspectAudio(filePath, { maxBytes: vc.maxBytes, maxSeconds: vc.maxSeconds });
    } catch (error) {
      throw new Error(`音频检查失败：${error?.message ?? error}`);
    }
    if (!info.ok) throw new Error(`音频不可发送：${info.error}`);

    // 音量处理（默认原样 → 不产生临时文件）
    let processed;
    try {
      processed = await processAudioVolume(filePath, {
        volume: audio?.volume ?? vc.defaultVolume,
        normalize: audio?.normalize === true,
        loudness: audio?.loudness ?? vc.loudness,
        ffmpegPath: vc.ffmpegPath
      });
    } catch (error) {
      throw new Error(`音量处理失败：${error?.message ?? error}`);
    }
    const sendPath = processed.path;

    const assertSendAllowed = guard ? captureSendGuard(key) : null;
    const parsedKey = parseSessionKey(key);
    const kind = parsedKey?.kind;
    const id = parsedKey?.id;
    const recordSegment = { type: 'record', data: { file: sendPath } };
    const target = resolveHttpTarget(key);
    let resolveSend;
    let rejectSend;
    const sendPromise = new Promise((resolve, reject) => { resolveSend = resolve; rejectSend = reject; });
    enqueueSend(key, async () => {
      try {
        if (assertSendAllowed) assertSendAllowed();
        // 语音条比图片大、要过一次 SILK 转码，给 60s 预算（同一会话的发送共用链，
        // 所以这条语音发完之前同会话后面的文本会自然排队，不会插队到语音前面）。
        const httpUrl = target.httpUrl;
        const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
        const params = kind === 'private'
          ? { user_id: Number(id), message: [recordSegment] }
          : { group_id: Number(id), message: [recordSegment] };
        const res = await fetch(`${httpUrl}/${action}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(target.httpToken ? { authorization: `Bearer ${target.httpToken}` } : {})
          },
          body: JSON.stringify(params),
          signal: AbortSignal.timeout(60000)
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok || body.status !== 'ok' || body.retcode !== 0) {
          const hint = res.status === 426 ? '（HTTP 426：snowluma.httpUrl 可能指向了 WebSocket 端口）' : '';
          throw new Error(`OneBot ${action} 失败: ${body.wording || body.retcode || res.status}${hint}`);
        }
        resolveSend(body.data);
      } catch (error) {
        rejectSend(error);
      }
    }).catch(() => {});
    try {
      const data = await sendPromise;
      return {
        messageId: data?.message_id ?? null,
        bytes: info.size,
        duration: info.duration ?? null,
        codec: info.codec ?? '',
        warnings: info.warnings ?? [],
        detail: describeAudio(info),
        // 音量处理信息：mode='original' 表示没动过（没产生临时文件）
        audioProcessing: processed.detail,
        volume: processed.volume,
        loudness: processed.loudness,
        audioMode: processed.mode
      };
    } finally {
      // 音量处理产物是一次性的：发完（或失败）就删，别把 temp 撑大
      cleanupTemp(sendPath, processed.converted);
    }
  }

  /** 把「我发了条语音」写进二代会话的 recentMessages，让 AI 自己知道刚发过什么。 */
  function recordVoiceSentV2(key, sent, label) {
    const st = getSocialV2State(key);
    const display = label || `[语音 ${sent.detail}]`;
    const entry = {
      messageId: sent.messageId ? String(sent.messageId) : null,
      sender: '我',
      text: truncateText(display, 200),
      plain: truncateText(display, 200),
      quoteTargetIsSelf: false,
      isOwner: true,
      ownerLabel: '我',
      isSelf: true,
      at: Date.now()
    };
    st.recentMessages.push(entry);
    if (st.recentMessages.length > 200) st.recentMessages = st.recentMessages.slice(-200);
    st.lastAiReplyAt = entry.at;
    st.lastActionAt = entry.at;
    st.wakeConfig.noActionCount = 0;
    saveSocialV2State();
  }

  /**
   * 发完语音后的**落地验证**：把这条消息从网关读回来，确认它真的带着 record 段。
   *
   * 为什么不用 fetch_ptt_text 做这件事：那个动作依赖 QQ 侧的语音转写结果，
   * 而**自己发出去的**语音根本不会产生转写（实测 retcode=100「消息中不包含语音」）。
   * 想让 AI 确认「语音真的发出去了」，唯一可靠的证据是 get_msg 回读到的 record 段。
   * 返回 { confirmed, file, duration } 或 null（读不回来不影响"已发送"这个事实）。
   */
  async function verifyVoiceMessageSent(messageId, key = '') {
    if (!messageId) return null;
    try {
      const target = resolveHttpTarget(key);
      const httpUrl = target.httpUrl;
      const res = await fetch(`${httpUrl}/get_msg`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(target.httpToken ? { authorization: `Bearer ${target.httpToken}` } : {})
        },
        body: JSON.stringify({ message_id: Number(messageId) }),
        signal: AbortSignal.timeout(30000)
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body.status !== 'ok' || body.retcode !== 0) return null;
      const segments = Array.isArray(body.data?.message) ? body.data.message : [];
      const record = segments.find((s) => s?.type === 'record');
      if (!record) return null;
      // 注意：只回报「确认成功 + 时长」，**不回传 file/url**。
      // 私聊消息里 get_msg 会把源文件路径塞进 url（如 D:\...\audio\xxx.mp3），
      // 回给 AI 就等于把本机路径写进模型上下文（也会被敏感信息审计拦）。
      return {
        confirmed: true,
        duration: record.data?.duration != null ? Number(record.data.duration) : null
      };
    } catch (error) {
      log(`[voice] 发送后回读校验失败（不影响已发送）：${error?.message ?? error}`);
      return null;
    }
  }

  /**
   * AI 通道入口：解析引用 → 限流 → 发送 → 记账 → 回读校验。
   * 返回 { messageId, detail, verified, readback }。
   */
  async function sendVoiceForV2(key, voiceRef, { label = '', verify = null, readback = false, audio = null, resolved = null } = {}) {
    const vc = voiceCfg();
    if (!vc.enabled) throw new Error('语音功能已关闭（socialV2.voice.enabled=false）');
    // resolved：调用方已经拿到文件（如 text→TTS），就跳过「语音库查找」这一步。
    const target = resolved ?? resolveVoicePathForV2(voiceRef);
    // 音量参数校验前置（AI 传错时给出可读错误，而不是让 ffmpeg 报奇怪的错）
    if (audio) resolveAudioProcessing({ volume: audio.volume ?? vc.defaultVolume, normalize: audio.normalize === true, loudness: audio.loudness ?? vc.loudness });
    voiceBudgetCheck(key, vc);
    const sent = await sendVoiceV2(key, target.path, { guard: true, audit: true, audio });
    voiceBudgetCommit(key);
    recordVoiceSentV2(key, sent, label);
    log(`[voice] ${key} 已发送语音 ${path.basename(target.path)} (${sent.detail}, messageId=${sent.messageId ?? '?'})`);
    appendActivity(`${key} [voice] 发送语音 ${path.basename(target.path)} (${sent.detail})`);
    let readbackText = null;
    const wantReadback = readback === true;
    if (wantReadback && sent.messageId) {
      try {
        const httpTarget = resolveHttpTarget(key);
        const httpUrl = httpTarget.httpUrl;
        const res = await fetch(`${httpUrl}/fetch_ptt_text`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(httpTarget.httpToken ? { authorization: `Bearer ${httpTarget.httpToken}` } : {})
          },
          body: JSON.stringify({ message_id: String(sent.messageId) }),
          signal: AbortSignal.timeout(30000)
        });
        const body = await res.json().catch(() => ({}));
        if (res.ok && body.status === 'ok' && body.retcode === 0) readbackText = body.data?.text ?? '';
      } catch (error) {
        log(`[voice] 语音转写回读失败（不影响已发送）：${error?.message ?? error}`);
      }
    }
    // 默认做「回读到 record 段」的落地校验；转写按需（自己发的语音通常没有转写）。
    const wantVerify = verify === true || (verify !== false && vc.autoReadback);
    const verification = wantVerify ? await verifyVoiceMessageSent(sent.messageId, key) : null;
    return { ...sent, key, file: target.path, via: target.via, verification, readback: readbackText };
  }

  // 发送一个收藏表情（按 emoji_id/url/md5 解析，发图片段）。
  async function sendStickerV2(key, stickerRef, options = {}) {
    const assertSendAllowed = captureSendGuard(key);
    // 发送前强制同步一次，确保“刚新增的表情能立即用、刚删除的表情不会继续发”。
    const synced = await syncStickerLibrary(true);
    const entry = findSticker(synced?.entries ?? getStickerEntries(), stickerRef);
    if (!entry) throw new Error(`找不到表情 ${stickerRef}，请先用 qq_list_stickers 获取有效 id（也可以直接用编号 "#01" 发送）`);
    const url = entry.url;
    if (!url) throw new Error(`表情 ${entry.id} 没有可发送的图片地址`);
    const parsedKey = parseSessionKey(key);
    const kind = parsedKey?.kind;
    const id = parsedKey?.id;
    const segments = [];
    const replyToMessageId = options.replyToMessageId;
    const atUserId = options.atUserId;
    // 仿真常识：一条消息只能是一张表情，不能在同一气泡里附带文字说明。
    // 想说的话请用 qq_send_message / qq_reply 作为单独气泡发送。
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
      const rid = String(replyToMessageId).trim();
      if (!/^-?[1-9]\d*$/.test(rid)) throw new Error('replyToMessageId 必须是非零整数（消息 id 可能为负数）');
      segments.push({ type: 'reply', data: { id: rid } });
    }
    if (atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '') {
      const at = String(atUserId).trim();
      if (!/^\d+$/.test(at)) throw new Error('atUserId 必须是正整数 QQ 号，且不能为 all');
      segments.push({ type: 'at', data: { qq: at } });
    }
    // 在桥接内完成带 DNS 固定、逐跳校验和大小限制的下载；不能把 URL 交给网关重新抓取。
    let image;
    try {
      image = await safeFetchBuffer(url, MAX_MEDIA_BYTES);
    } catch (error) {
      throw new Error(`表情 ${entry.id} 的图片下载失败（QQ CDN 网络异常或地址已失效）：${error?.message ?? error}`);
    }
    segments.push({ type: 'image', data: { file: 'base64://' + image.buffer.toString('base64') } });
    const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
    const params = kind === 'private' ? { user_id: Number(id), message: segments } : { group_id: Number(id), message: segments };
    const stickerTarget = resolveHttpTarget(key);
    // 与文本发送共用同一会话的发送链，保证“先文字后表情”的真人顺序不被并发工具调用打乱。
    let sendResolve;
    let sendReject;
    const sendResult = new Promise((resolve, reject) => {
      sendResolve = resolve;
      sendReject = reject;
    });
    enqueueSend(key, async () => {
      try {
        // 真人发表情前通常会有短暂停顿，避免“文字刚发完表情立刻跟上”的机械感。
        await sleep(randInt(800, 2000));
        assertSendAllowed();
        const res = await fetch(`${stickerTarget.httpUrl}/${action}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(stickerTarget.httpToken ? { authorization: `Bearer ${stickerTarget.httpToken}` } : {})
          },
          body: JSON.stringify(params),
          signal: AbortSignal.timeout(15000)
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok || body.status !== 'ok' || body.retcode !== 0) {
          const hint = res.status === 426 ? '（HTTP 426：snowluma.httpUrl 可能指向了 WebSocket 端口，请检查 config.json 的 snowluma.httpUrl 是否为 OneBot HTTP API 地址）' : '';
          throw new Error(`OneBot ${action} 失败: ${body.wording || body.retcode || res.status}${hint}`);
        }
        sendResolve(body.data);
      } catch (error) {
        sendReject(error);
      }
    }).catch(() => {});
    const data = await sendResult;
    // 更新本地使用统计
    const updated = markStickerUsed(getStickerEntries(), entry.id, 'sticker');
    setStickerEntries(updated.entries);
    saveStickerStoreSafe();
    return { entry: updated.entry, messageId: data?.message_id ?? null };
  }

  // QQ 发送队列（M-7）：**按会话 key** 维护独立链——同一会话严格保序，
  // 不同会话互不阻塞（旧实现是一条全局链，多群洪峰时“群 A 发完才轮到群 B”）。
  const sendChains = new Map(); // key -> tail promise
  /**
   * NF-4：跨 key 的全局最小发送间隔。
   *
   * M-7 把链拆成 per-key 后，`sendDelayMs` 只在**同一会话的链内**生效；
   * N 个活跃群可以同时连发，QQ 侧看起来像脚本（风控风险）。这里补一个只间隔
   * “开始发送”的全局闸：不等待前一条发送完成，所以 M-7 的“慢发送不阻塞其它群”
   * 仍然成立；同一会话的间隔由链内原有的 sleep(sendDelayMs) 保证，叠加后基本不变。
   * `sendDelayMs=0` 表示关闭全局闸。
   */
  let nextSendSlotAt = 0;
  async function awaitGlobalSendSlot() {
    const gap = Math.max(0, Number(cfg.sendDelayMs) || 0);
    if (!gap) return;
    const now = Date.now();
    const wait = Math.max(0, nextSendSlotAt - now);
    // 先占槽再等：并发调用会各自拿到递增的槽位，不会一起醒来。
    nextSendSlotAt = Math.max(now, nextSendSlotAt) + gap;
    if (wait > 0) await sleep(wait);
  }
  /**
   * 把一个发送任务排进该会话的链。
   * 前一条失败也继续执行下一条（发送失败不应该让整个会话卡死）；
   * 返回本次任务的 promise（调用方仍能感知本次结果）。
   */
  function enqueueSend(key, task) {
    const previous = sendChains.get(key) ?? Promise.resolve();
    const gated = async () => { await awaitGlobalSendSlot(); return task(); };
    const run = previous.then(gated, gated);
    const tail = run.catch(() => {});
    sendChains.set(key, tail);
    tail.finally(() => { if (sendChains.get(key) === tail) sendChains.delete(key); });
    return run;
  }
  function redactKnownTokensOnly(text) {
    let s = String(text ?? '');
    for (const token of knownAgentTokens) {
      if (token && s.includes(token)) s = s.split(token).join('***');
    }
    try { s = s.replace(new RegExp(SECRET_TOKEN_RE.source, 'g'), '***'); } catch {}
    return s;
  }

  // 最近一次发送是否全部成功（按 key）。调用方据此决定要不要刷新「我发过言了」的时间戳 ——
  // 旧实现把发送失败吞成一行日志后**照常 resolve**，于是调用方以为发言成功，
  // 更新 lastAiReplyAt / 活跃调度，实际群里什么都没收到，而且只有一行滚动日志能看出问题。
  const lastSendFailed = new Map(); // key -> true（下一次成功即清除）

  /**
   * 单条文本气泡的消息体。
   * 没有 reply/at 时**逐字保持原行为**（一个 text 段：`text(escapeCqText(part))`）；
   * 需要引用/艾特时拼成 OneBot 段数组，只挂当前这条气泡（长消息的后续段必须传 null）。
   * 参数校验与 onebotSend 同一口径：回复 id 是非零整数（可为负），艾特只能是正整数 QQ（禁止 @all）。
   */
  function textMessageBody(part, replyToMessageId = null, atUserId = null) {
    const body = text(escapeCqText(part));
    const extras = [];
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
      const rid = String(replyToMessageId).trim();
      if (!/^-?[1-9]\d*$/.test(rid)) throw new Error('replyToMessageId 必须是非零整数（消息 id 可能为负数）');
      extras.push({ type: 'reply', data: { id: rid } });
    }
    if (atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '') {
      const at = String(atUserId).trim();
      if (!/^\d+$/.test(at)) throw new Error('atUserId 必须是正整数 QQ 号，且不能为 all');
      extras.push({ type: 'at', data: { qq: at } });
    }
    return extras.length ? [...extras, body] : body;
  }

  /**
   * P79-S5：长消息分段发送（顺序、保序、失败即停）。
   * 与短消息路径的差别只有三点：
   *  1) 一段一条气泡；reply/at 只挂在第一段，后续段不带（否则每段都在“回复同一条消息”）；
   *  2) 任一段失败 → 停发后续段，抛错并带「已发 k/n 段」：部分补发拼不回原意，调用方还可能整条重试 → 重复；
   *  3) **不把整条原文塞进 outbox**：outbox 存的是“一条完整消息”，长消息塞进去重连后会整条再发一遍。
   * 每段仍走：会话守卫（assertSendAllowed）、CQ 转义、超时、onSendSuccess/onSendFailure 审计回调、限速。
   * 整批只占一个会话链槽位，所以同会话的其它消息不会插进这批气泡中间。
   */
  function sendLongText({ key, kind, id, channel, botClient, chunks, assertSendAllowed, replyToMessageId, atUserId }) {
    let sent = 0;
    return enqueueSend(key, async () => {
      for (let i = 0; i < chunks.length; i += 1) {
        const part = chunks[i];
        try {
          // 全局最小间隔按「条」算：第 2 段起重新占一个发送槽，长消息不能绕过 NF-4 的跨会话节流。
          if (i > 0) await awaitGlobalSendSlot();
          assertSendAllowed();
          const message = textMessageBody(part, i === 0 ? replyToMessageId : null, i === 0 ? atUserId : null);
          if (kind === 'private') await withTimeout(botClient.sendPrivateMessage(Number(id), message), SEND_TIMEOUT_MS, `QQ发送 ${kind}:${id}`);
          else await withTimeout(botClient.sendGroupMessage(Number(id), message), SEND_TIMEOUT_MS, `QQ发送 ${kind}:${id}`);
        } catch (error) {
          lastSendFailed.set(key, true);
          onSendFailure(key, error, channel);
          log(`QQ 发送失败 (${key}):`, error?.message ?? error);
          const wrapped = new Error(`QQ 长消息分段发送失败：已发 ${sent}/${chunks.length} 段（${error?.message ?? error}）`);
          wrapped.cause = error;
          wrapped.sent = sent;
          wrapped.total = chunks.length;
          throw wrapped;
        }
        onSendSuccess(key, channel);
        outbox.markSent(kind, id, part, channel?.uin || '');
        sent += 1;
        if (i < chunks.length - 1) await sleep(cfg.sendDelayMs);
      }
    });
  }

  function sendToQQ(key, msg, { replyToMessageId = null, atUserId = null } = {}) {
    const parsed = parseSessionKey(key);
    if (!parsed) {
      log(`QQ 发送跳过：无效会话 key ${String(key ?? '').slice(0, 80)}`);
      return Promise.resolve();
    }
    const kind = parsed.kind;
    const id = parsed.id;
    const channel = channelForSessionKey(channels, key, getPrimaryUin()) || primaryChannelOf(channels, getPrimaryUin());
    if (!channel && channels.size > 0) {
      lastSendFailed.set(key, true);
      log(`QQ 发送失败 (${key})：QQ_CHANNEL_NOT_SET（找不到该会话对应的通道）`);
      return Promise.resolve();
    }
    const botClient = channel?.bot || getBot();
    if (!botClient) {
      lastSendFailed.set(key, true);
      log(`QQ 发送失败 (${key})：QQ_CHANNEL_OFFLINE（通道还没建好）`);
      return Promise.resolve();
    }
    const assertSendAllowed = captureSendGuard(key);
    const safeMsg = redactKnownTokensOnly(msg);
    if (kind === 'group') recordFishWindow(key, '我', channel?.selfUserId || getSelfUserId(), { isSelf: true });
    // P79-S5：先按 MAX_TEXT 拆超长文本（splitLongSegment：标点优先 / URL 不拆断 / 代理对不切断）。
    // 只有真的拆成多段才走长消息路径；1 段（含空串、恰好 MAX_TEXT）继续走下面的原逻辑，行为零变化。
    const chunks = splitLongSegment(safeMsg, MAX_TEXT);
    if (chunks.length > 1) {
      lastSendFailed.delete(key);
      return sendLongText({ key, kind, id, channel, botClient, chunks, assertSendAllowed, replyToMessageId, atUserId });
    }
    const parts = splitForQQ(safeMsg);
    lastSendFailed.delete(key);
    let tail = Promise.resolve();
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      // 未传 reply/at 时 textMessageBody 与原实现完全一致；传了也只挂第一条气泡。
      const message = textMessageBody(part, i === 0 ? replyToMessageId : null, i === 0 ? atUserId : null);
      tail = enqueueSend(key, async () => {
        try {
          assertSendAllowed();
          if (kind === 'private') await withTimeout(botClient.sendPrivateMessage(Number(id), message), SEND_TIMEOUT_MS, `QQ发送 ${kind}:${id}`);
          else await withTimeout(botClient.sendGroupMessage(Number(id), message), SEND_TIMEOUT_MS, `QQ发送 ${kind}:${id}`);
          onSendSuccess(key, channel);
          outbox.markSent(kind, id, part, channel?.uin || '');
        } catch (error) {
          lastSendFailed.set(key, true);
          onSendFailure(key, error, channel);
          log(`QQ 发送失败 (${key}):`, error?.message ?? error);
          if (isConnectionSendError(error) && outbox.push(kind, id, part, { uin: channel?.uin || '' })) {
            log(`[outbox] 暂存待补发 1 条（${key}），累计 ${outbox.stats().count} 条`);
          }
        }
        await sleep(cfg.sendDelayMs);
      });
    }
    return tail;
  }

  /** 上一批发往该会话的消息是否全部成功。 */
  function lastSendSucceeded(key) {
    return lastSendFailed.get(key) !== true;
  }

  // ── 长消息安全分段：纯模块 ./split-long-segment.js ──────────────────────────
  // P75-R7 / D5-BE-L3：实现从本文件移出为纯模块（URL 占位符/标点优先/代理对不切断）；
  // P79-S5 / D6-BE-02：上面已把它接回文本路径（sendToQQ → splitLongSegment(safeMsg, MAX_TEXT) → sendLongText）。
  // 本文件只 **import** splitLongSegment：不重新定义、不导出、也不放进工厂返回对象（门禁 test-bridge-send-exit）。

  function isConnectionSendError(error) {
    const message = String(error?.message ?? error ?? '');
    return /ECONNREFUSED|ECONNRESET|EPIPE|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|fetch failed|socket hang up|network|WebSocket closed|closed before opening|timed? ?out|\b5\d\d\b|1006/i.test(message);
  }

  /**
   * P59-R10：按会话 key / 通道取 OneBot HTTP 端点与 token。
   * 没有通道（单号旧环境）回落到 cfg.snowluma；多通道下拿不到通道时返回的 channel=null，
   * 调用方应回 QQ_CHANNEL_NOT_SET（不要悄悄用主通道发到别的号）。
   */
  function resolveHttpTarget(keyOrChannel = null, explicit = null) {
    let channel = explicit || null;
    if (!channel && typeof keyOrChannel === 'string' && keyOrChannel) {
      channel = channelForSessionKey(channels, keyOrChannel, getPrimaryUin());
    } else if (!channel && keyOrChannel && typeof keyOrChannel === 'object') {
      channel = keyOrChannel;
    }
    if (!channel) channel = primaryChannelOf(channels, getPrimaryUin());
    return {
      channel,
      httpUrl: String(channel?.httpUrl || cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, ''),
      httpToken: channel?.httpToken || cfg.snowluma?.accessToken || '',
    };
  }

  async function onebotSend(kind, id, message, replyToMessageId, atUserId = null, { fromOutbox = false, channel = null, uin = '' } = {}) {
    const segments = [];
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
      const rid = String(replyToMessageId).trim();
      if (!/^-?[1-9]\d*$/.test(rid)) throw new Error('replyToMessageId 必须是非零整数（消息 id 可能为负数）');
      segments.push({ type: 'reply', data: { id: rid } });
    }
    if (atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '') {
      const at = String(atUserId).trim();
      // 只允许正整数 QQ 号，禁止 @all，避免被滥用成 @全体成员
      if (!/^\d+$/.test(at)) throw new Error('atUserId 必须是正整数 QQ 号，且不能为 all');
      segments.push({ type: 'at', data: { qq: at } });
    }
    const rawMessage = String(message ?? '');
    const hasKnownToken = [...knownAgentTokens].some((t) => t && rawMessage.includes(t));
    if (hasKnownToken) {
      log(`发送内容包含会话令牌，已阻止发送 (${kind}:${id})`);
      throw new Error('发送内容包含会话令牌，已阻止发送');
    }
    segments.push({ type: 'text', data: { text: escapeCqText(rawMessage) } });
    const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
    const params = kind === 'private' ? { user_id: Number(id), message: segments } : { group_id: Number(id), message: segments };
    // P59-R10：按通道取 HTTP 端点/token；拿不到通道时回旧 cfg（单号旧环境）。
    const resolved = channel
      || (uin ? channels.get(String(uin)) : null)
      || channelForSessionKey(channels, `${kind}:${id}`, getPrimaryUin())
      || primaryChannelOf(channels, getPrimaryUin());
    if (!resolved && channels.size > 0) {
      const error = new Error(`QQ_CHANNEL_NOT_SET：找不到 ${kind}:${id} 对应的 QQ 通道`);
      error.code = 'QQ_CHANNEL_NOT_SET';
      throw error;
    }
    if (!resolved && getChannelBlockedCode()) {
      const error = new Error(`${getChannelBlockedCode()}：QQ 通道配置未通过校验，已阻止发送（${kind}:${id}）`);
      error.code = getChannelBlockedCode();
      throw error;
    }
    const httpUrl = String(resolved?.httpUrl || cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    const httpToken = resolved?.httpToken || cfg.snowluma?.accessToken || '';
    const sendKey = `${kind}:${id}`;
    let res;
    try {
      res = await fetch(`${httpUrl}/${action}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(httpToken ? { authorization: `Bearer ${httpToken}` } : {})
        },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(15000)
      });
    } catch (error) {
      onSendFailure(sendKey, error, resolved);
      if (!fromOutbox && isConnectionSendError(error)) {
        if (outbox.push(kind, id, rawMessage, { replyToMessageId, atUserId, uin: resolved?.uin || uin || '' })) {
          log(`[outbox] 暂存待补发 1 条（${kind}:${id}），累计 ${outbox.stats().count} 条`);
        }
      }
      throw error;
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.status !== 'ok' || body.retcode !== 0) {
      const hint = res.status === 426 ? '（HTTP 426：snowluma.httpUrl 可能指向了 WebSocket 端口，请检查 config.json 的 snowluma.httpUrl 是否为 OneBot HTTP API 地址）' : '';
      const error = new Error(`OneBot ${action} 失败: ${body.wording || body.retcode || res.status}${hint}`);
      onSendFailure(sendKey, error, resolved);
      if (!fromOutbox && isConnectionSendError(error)) {
        if (outbox.push(kind, id, rawMessage, { replyToMessageId, atUserId, uin: resolved?.uin || uin || '' })) {
          log(`[outbox] 暂存待补发 1 条（${kind}:${id}），累计 ${outbox.stats().count} 条`);
        }
      }
      throw error;
    }
    onSendSuccess(sendKey, resolved);
    outbox.markSent(kind, id, rawMessage, resolved?.uin || uin || '');
    return body.data;
  }

  const outbox = createOutbox({
    file: path.join(STATE_DIR, 'outbox.json'),
    isConnectionError: isConnectionSendError,
    send: async (entry) => {
      await onebotSend(entry.kind, entry.id, entry.text, entry.replyToMessageId, entry.atUserId, { fromOutbox: true, uin: entry.uin || '' });
    },
    log,
  });
  // P59-R10：启动补发必须等通道建好后再跑（否则多号 outbox 会拿主通道的旧 HTTP 端点发出去）。
  // 真正的 flush 在 main() 末尾、channels 装配之后。

  // 直接发任意 OneBot 消息段（卡片/分享卡用）。文本发送仍走 sendToQQ，
  // 这样限速、审计和会话守卫不被绕过。
  async function onebotSendSegments(kind, id, segments, { timeoutMs = 20000, channel = null, uin = '' } = {}) {
    if (!Array.isArray(segments) || !segments.length) throw new Error('消息段为空');
    const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
    const params = kind === 'private' ? { user_id: Number(id), message: segments } : { group_id: Number(id), message: segments };
    const resolved = channel
      || (uin ? channels.get(String(uin)) : null)
      || channelForSessionKey(channels, `${kind}:${id}`, getPrimaryUin())
      || primaryChannelOf(channels, getPrimaryUin());
    if (!resolved && channels.size > 0) {
      const error = new Error(`QQ_CHANNEL_NOT_SET：找不到 ${kind}:${id} 对应的 QQ 通道`);
      error.code = 'QQ_CHANNEL_NOT_SET';
      throw error;
    }
    if (!resolved && getChannelBlockedCode()) {
      const error = new Error(`${getChannelBlockedCode()}：QQ 通道配置未通过校验，已阻止发送（${kind}:${id}）`);
      error.code = getChannelBlockedCode();
      throw error;
    }
    const httpUrl = String(resolved?.httpUrl || cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    const httpToken = resolved?.httpToken || cfg.snowluma?.accessToken || '';
    const res = await fetch(`${httpUrl}/${action}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(httpToken ? { authorization: `Bearer ${httpToken}` } : {})
      },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(Math.max(5000, Number(timeoutMs) || 20000))
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.status !== 'ok' || body.retcode !== 0) {
      throw new Error(`OneBot ${action} 失败: ${body.wording || body.retcode || res.status}`);
    }
    return body.data;
  }

  // P41：把一件成品发到主人私聊。
  // 图片 → image 段；视频 → video 段（失败降级文件）；其余 → upload_private_file（QQ 文件消息）。
  // 只允许桥接内部在“四道锁都过了”之后调用；不对外暴露成任意路径。
  async function sendOwnerAttachment({ kind, filePath, name } = {}) {
    const owner = String(cfg.ownerQQ ?? '').trim();
    const uin = Number(owner);
    if (!owner || !Number.isFinite(uin) || uin <= 0) {
      const error = new Error('没有配置管理员 QQ（ownerQQ）');
      error.code = 'DELIVERY_NO_OWNER';
      throw error;
    }
    const file = path.resolve(String(filePath ?? ''));
    if (!file) throw new Error('缺少文件路径');
    // P59-R10：交付走「当前角色」的通道；找不到角色通道时回主通道（单号行为不变）。
    const ownerChannel = channelForCharacter(channels, readCurrentCharacter()?.id || '') || primaryChannelOf(channels, getPrimaryUin());
    const ownerTarget = resolveHttpTarget(ownerChannel);
    const httpUrl = ownerTarget.httpUrl;
    const filename = String(name || path.basename(file)).slice(0, 120);
    if (kind === 'image') {
      const data = await onebotSendSegments('private', uin, [{ type: 'image', data: { file } }], { timeoutMs: 60000, channel: ownerChannel });
      return { messageId: data?.message_id ?? null, via: 'image' };
    }
    if (kind === 'video') {
      try {
        const data = await onebotSendSegments('private', uin, [{ type: 'video', data: { file } }], { timeoutMs: 180000, channel: ownerChannel });
        return { messageId: data?.message_id ?? null, via: 'video' };
      } catch (error) {
        log(`[交付] 视频段失败，降级为文件上传：${String(error?.message ?? error)}`);
      }
    }
    const fileUrl = `file:///${file.replace(/\\/g, '/')}`;
    const res = await fetch(`${httpUrl}/upload_private_file`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(ownerTarget.httpToken ? { authorization: `Bearer ${ownerTarget.httpToken}` } : {})
      },
      body: JSON.stringify({ user_id: uin, file: fileUrl, name: filename }),
      signal: AbortSignal.timeout(180000)
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.status !== 'ok' || body.retcode !== 0) {
      throw new Error(`OneBot upload_private_file 失败: ${body.wording || body.retcode || res.status}`);
    }
    return { messageId: body?.data?.message_id ?? null, fileId: body?.data?.file_id ?? null, via: 'file' };
  }


  function clampGapV2(ms, sendCfg) {
    const min = Math.max(100, Number(sendCfg.burstIntervalMinMs) || 300);
    const max = Math.max(min, Number(sendCfg.maxGapMs) || 10000);
    return Math.max(min, Math.min(max, Math.round(Number(ms) || min)));
  }

  function computeGapsV2(messages, gapMode, gapMs, gaps, sendCfg) {
    const delays = [];
    if (!messages || messages.length <= 1) return delays;
    const mode = gapMode === 'fixed' || gapMode === 'byLength' ? gapMode : 'auto';
    // P74-S5 R15：统一发送节奏（cfg.socialV2.send.pacing；有配置且未关闭时生效）。
    // 条间延迟 = 前一条有效字数 × 每字耗时 + 抖动，限制 1.2–15s；'fixed' 显式间隔仍优先（尊重调用方明确指定）。
    if (mode !== 'fixed' && sendCfg && sendCfg.pacing && sendCfg.pacing.enabled !== false) {
      const plan = planBubbleDelays(messages.map((text) => ({ kind: 'text', text: String(text ?? '') })), sendCfg.pacing, Math.random);
      for (let i = 0; i < messages.length - 1; i += 1) delays.push(plan[i + 1]);
      return delays;
    }
    if (mode === 'fixed') {
      if (Array.isArray(gaps) && gaps.length >= messages.length - 1) {
        for (let i = 0; i < messages.length - 1; i++) delays.push(clampGapV2(gaps[i], sendCfg));
      } else {
        const g = clampGapV2(Number(gapMs) || Number(sendCfg.burstIntervalMinMs) || 1000, sendCfg);
        for (let i = 0; i < messages.length - 1; i++) delays.push(g);
      }
    } else if (mode === 'byLength') {
      const base = Number(sendCfg.gapBaseMs) || 800;
      const perChar = Number(sendCfg.gapPerCharMs) || 20;
      for (let i = 0; i < messages.length - 1; i++) {
        const chars = Math.max(1, String(messages[i] || '').length);
        delays.push(clampGapV2(base + chars * perChar, sendCfg));
      }
    } else {
      const longProb = Math.min(1, Math.max(0, Number(sendCfg.longGapProbability) || 0));
      for (let i = 0; i < messages.length - 1; i++) {
        const useLong = longProb > 0 && Math.random() < longProb;
        const min = useLong ? (Number(sendCfg.longGapMinMs) || 5000) : (Number(sendCfg.burstIntervalMinMs) || 1000);
        const max = useLong ? (Number(sendCfg.longGapMaxMs) || 10000) : (Number(sendCfg.burstIntervalMaxMs) || 3000);
        delays.push(clampGapV2(randInt(Math.max(100, min), Math.max(100, max)), sendCfg));
      }
    }
    return delays;
  }

  function sendMessagesV2(key, messages, delays, replyToMessageId, atUserId = null) {
    const assertSendAllowed = captureSendGuard(key);
    const parsed = parseSessionKey(key);
    if (!parsed) throw new Error(`无效会话 key：${key}`);
    const kind = parsed.kind;
    const id = parsed.id;
    const channel = channelForSessionKey(channels, key, getPrimaryUin()) || primaryChannelOf(channels, getPrimaryUin());
    if (!channel && channels.size > 0) {
      const err = new Error(`QQ_CHANNEL_NOT_SET：找不到 ${key} 对应的 QQ 通道`);
      err.code = 'QQ_CHANNEL_NOT_SET';
      throw err;
    }
    const sent = [];
    const failed = [];
    let queued = 0;
    let tail = Promise.resolve();
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      const useReply = i === 0 ? replyToMessageId : null;
      const useAt = i === 0 ? atUserId : null;
      const delay = i < delays.length ? delays[i] : 0;
      tail = enqueueSend(key, async () => {
        try {
          assertSendAllowed();
          await onebotSend(kind, id, msg, useReply, useAt, { channel });
          sent.push(msg);
        } catch (error) {
          log(`QQ 发送失败 (${key}):`, error?.message ?? error);
          failed.push(error);
          // 断线类失败先暂存，重连后由 outbox 补发；否则这条回复会永久丢。
          if (isConnectionSendError(error) && outbox.push(kind, id, msg, { uin: channel?.uin || '' })) {
            queued += 1;
            log(`[outbox] 暂存待补发 1 条（${key}），累计 ${outbox.stats().count} 条`);
          }
        }
        if (delay > 0) await sleep(delay);
      });
    }
    return tail.then(() => {
      if (failed.length > 0) {
        const err = new Error(`QQ 发送失败 ${failed.length}/${messages.length} 条：${failed[0]?.message ?? '未知错误'}${queued ? `；${queued} 条已暂存，重连后自动补发` : ''}`);
        err.sent = sent.slice();
        err.queued = queued;
        throw err;
      }
      if (sent.length) recordSelfMemoryEvent(key, sent.join('\n'));
      return sent;
    });
  }

  // 审计范围：所有会话一律审计（旧 closed-agent「仅对 owner 私聊跳过」的分支已删）。
  function shouldAuditKey(key) {
    return true;
  }

  // 入队校验无法约束排队等待期间的权限变化，每条消息临近实际发送时再次校验。
  function captureSendGuard(key) {
    const policy = sessionPolicy(key);
    const sessionId = getState().sessions[key];
    return () => {
      if (!isSessionAllowedInCurrentMode(key) || policy !== sessionPolicy(key)
          || (sessionId && getState().sessions[key] !== sessionId)) {
        throw new Error('发送已取消：会话、模式或白名单已变化');
      }
    };
  }

  // 静默模式：除 owner 私聊外，不发送任何在途 AI 回复。
  function shouldBlockSilentReply(key) {
    const roleState = readRoleState();
    const owner = String(cfg.ownerQQ ?? '').trim();
    const parsed = parseSessionKey(key);
    const isOwnerPrivate = parsed?.kind === 'private' && Boolean(owner) && parsed.id === owner;
    return roleState.mode === 'silent' && !isOwnerPrivate;
  }

  // 统一出站消息：先完整文本审计，再发送。返回是否真的发出。
  async function auditAndSend(key, text) {
    const hasKnownToken = [...knownAgentTokens].some((t) => t && String(text ?? '').includes(t));
    if (shouldAuditKey(key) && (SENSITIVE_RE.test(text) || hasKnownToken)) {
      log(`⚠️ 回复被安全策略拦截 (${key})，疑似包含敏感信息${hasKnownToken ? '（含会话令牌）' : ''}`);
      appendActivity(`${key} agent 回复被拦截（疑似敏感信息${hasKnownToken ? '/会话令牌' : ''}）`);
      if (cfg.security?.interceptNotify !== false) {
        await sendToQQ(key, '⚠️ 本条回复因疑似包含敏感信息（路径/凭据/会话令牌）被安全策略拦截，已记录并通知管理员。');
      }
      return false;
    }
    await sendToQQ(key, text);
    if (lastSendSucceeded(key)) recordSelfMemoryEvent(key, text);
    return true;
  }

  return {
    assertOutboundAuditOk, auditAndSend, captureSendGuard, computeGapsV2, isConnectionSendError, lastSendFailed,
      lastSendSucceeded, onebotSendSegments, outbox, redactKnownTokensOnly, resolveHttpTarget,
      resolveVoicePathForOperator, resolveVoicePathForV2, sendMessagesV2, sendOwnerAttachment, sendStickerV2,
      sendToQQ, sendVoiceForV2, sendVoiceV2, shouldAuditKey, shouldBlockSilentReply, synthesizeVoiceText,
      verifyVoiceMessageSent, voiceBudgetCheck, voiceBudgetCommit, voiceCfg, voiceCloudSettings, voiceLastSentAt,
      voiceLibrary, voiceSendTimes, voiceTriggerBlock
  };
}
