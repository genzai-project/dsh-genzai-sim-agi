/**
 * @file lib/subsystems/paint-runtime.js
 * @role 画画子系统提示词：任务单/参数/收件箱/回写（按提示词段 v4 合成）
 * @exports buildPaintTaskPrompt
 * @depends ../../../../src/local-time.js, ../../../../src/prompt-compose.js, ../../../../src/prompt-plan.js
 * @note 只服务画画会话；不带验证码/密钥。任务参数来自命令 payload，工具细节在 paint-tools 段。
 */
import { localTimeBlock, resolveTimezone } from '../../../../src/local-time.js';
import { composePrompt } from '../../../../src/prompt-compose.js';
import { planFor } from '../../../../src/prompt-plan.js';
import { SPINE_SEGMENTS, spinePaintLayout } from '../../../../src/prompt-modules.js';
import { spineEnabledFor } from '../../../../src/subsystems/config.js';
import { normalizePaintCommand, paintKindLabel } from '../../../../src/paint-media.js';

/** P45-R6：画画提示词是否走脊梁；空布局按“不使用 overlay”处理，避免任务单变成空串。 */
function paintSpineOverlay(characterDir, config) {
  try {
    if (!spineEnabledFor(config, 'paint')) return { layout: null, extraDefs: [] };
    const layout = spinePaintLayout(characterDir);
    if (!Array.isArray(layout) || layout.length === 0) return { layout: null, extraDefs: [] };
    return { layout, extraDefs: SPINE_SEGMENTS };
  } catch {
    return { layout: null, extraDefs: [] };
  }
}

function idsFor(characterDir, stage, overlay = {}, turn = '') {
  try {
    const plan = planFor({
      characterDir, platform: 'paint', stage, turn,
      layout: overlay.layout ?? null, extraDefs: overlay.extraDefs ?? [],
    });
    return plan.ok ? plan.ids : null;
  } catch {
    return null;
  }
}

function kindText(kind) {
  return paintKindLabel(kind);
}

function paramsText(payload = {}) {
  const parts = [];
  const media = String(payload.media ?? payload.mediaType ?? '').trim();
  if (media) parts.push(`media=${media}`);
  if (payload.model) parts.push(`model=${payload.model}`);
  if (payload.mode) parts.push(`mode=${payload.mode}`);
  if (payload.size) parts.push(`size=${typeof payload.size === 'object' ? `${payload.size.width}x${payload.size.height}` : payload.size}`);
  if (payload.ratio) parts.push(`ratio=${payload.ratio}`);
  if (payload.count) parts.push(`count=${payload.count}`);
  if (payload.seed) parts.push(`seed=${payload.seed}`);
  if (payload.scale) parts.push(`scale=${payload.scale}`);
  if (payload.style) parts.push(`style=${payload.style}`);
  if (payload.seconds) parts.push(`seconds=${payload.seconds}`);
  if (payload.duration) parts.push(`duration=${payload.duration}s`);
  if (payload.instrumental !== undefined) parts.push(`instrumental=${payload.instrumental !== false}`);
  if (payload.bpm) parts.push(`bpm=${payload.bpm}`);
  if (payload.language) parts.push(`language=${payload.language}`);
  if (payload.keyscale) parts.push(`keyscale=${payload.keyscale}`);
  if (payload.lyrics) parts.push(`lyrics=${String(payload.lyrics).length} 字`);
  if (payload.outpaint && typeof payload.outpaint === 'object') {
    const { left = 0, top = 0, right = 0, bottom = 0 } = payload.outpaint;
    parts.push(`outpaint=${left}/${top}/${right}/${bottom}`);
  }
  if (payload.angle && typeof payload.angle === 'object') {
    const { horizontal = 0, pitch = 0, distance = 5, mode = 'scene' } = payload.angle;
    parts.push(`angle=${horizontal}°/${pitch}°/${distance}（${mode}）`);
  }
  if (payload.params && typeof payload.params === 'object') parts.push(`params=${JSON.stringify(payload.params).slice(0, 600)}`);
  return parts.join(' ｜ ') || '（未指定；按画画默认值）';
}

/**
 * P52-R3：画画短续接（≤1700 字）。任务四要素 + 回写/安全；不重发 15 段框架。
 * 纯函数；primed 由 supervisor 判断。
 */
export function buildPaintResumePrompt({
  command,
  characterName = '（未命名角色）',
  owner = '主人',
  token = '',
  characterDir = '',
  config = {},
  now = Date.now(),
  timeZone = '',
} = {}) {
  if (!command) return '';
  const payload = command.payload && typeof command.payload === 'object' ? command.payload : {};
  const parsed = normalizePaintCommand(payload);
  const kind = parsed.ok ? parsed.kind : 'image';
  const timeLine = localTimeBlock(now, resolveTimezone({ timezone: timeZone || config?.timezone }));
  const promptText = String(payload.prompt ?? '').trim() || '（未给提示词；先问主循环）';
  const images = Array.isArray(payload.images) ? payload.images.map(String).filter(Boolean) : [];
  const outputDir = String(config?.subsystems?.paint?.outputDir ?? config?.paint?.outputDir ?? '').trim() || '（未配置）';
  const lyricsText = kind === 'music'
    ? (String(payload.lyrics ?? '').trim().slice(0, 800) || (payload.instrumental === false ? '（未给歌词；先问主循环）' : '（纯音乐，无歌词）'))
    : '';
  const fallback = [
    `【画画 · 续接】${characterName}；主人：${owner}`,
    timeLine,
    `【会话令牌】${token || '（缺失）'}`,
    `【任务】${command.id}｜${kindText(kind)}（${kind}）｜${command.state === 'planned' ? '待开始' : '执行中'}`,
    `【目标】${String(command.goal ?? '').slice(0, 600)}`,
    `【提示词】${promptText.slice(0, 800)}`,
    lyricsText ? `【歌词】${lyricsText}` : '',
    `【参数】${paramsText(payload).slice(0, 400)}`,
    `【参考图】${images.length ? images.slice(0, 8).join('\n') : '（无）'}`,
    `【成片目录】${outputDir}`,
    '【回写】成片核对存在后回写 home_command(key="subsystem:paint", action="update")：done 带 summary+artifacts，failed 带 state:"failed"+error。',
    '【提醒】按接单→执行→验收→回写走；失败看 code/hint，失败不伪装 done；只按派单出图/视频/音乐。',
  ].filter(Boolean).join('\n\n').slice(0, 1700);
  // P55-R9：续接走段清单（turn=continue）；骨架段不重发。
  try {
    const overlay = paintSpineOverlay(characterDir, config);
    const providers = {
      'paint-time': timeLine,
      'paint-head': { characterName, owner },
      'paint-token': `【会话令牌】${token || '（缺失）'}`,
      'paint-task': {
        commandId: command.id,
        kind: `${kindText(kind)}（${kind}）`,
        statusText: command.state === 'planned' ? '待开始' : '执行中',
        goal: String(command.goal ?? '').slice(0, 1200),
        promptText: promptText.slice(0, 800),
        lyricsText,
        paramsText: paramsText(payload),
        imagesText: images.length ? images.slice(0, 8).join('\n') : '（无）',
      },
      'paint-inbox': { inboxText: '（续接不重发收件箱；需要参考图再 paint_status/收件箱）', outputDir, recentOutputs: '（续接不重发）' },
      'paint-now': { nowText: '我按接单→执行→验收→回写走；失败看 code/hint，失败不伪装 done。' },
    };
    const composed = composePrompt({
      characterDir, scope: 'paint', variant: 'command', turn: 'continue',
      providers,
      ctx: { characterName, owner, commandId: command.id, kind, goal: String(command.goal ?? ''), promptText, lyricsText, paramsText: paramsText(payload) },
      ids: idsFor(characterDir, 'command', overlay, 'continue'),
      layout: overlay.layout,
      extraDefs: overlay.extraDefs,
      budget: { maxChars: 1700 },
    });
    if (composed.ok !== false && composed.text) {
      const header = `【画画 · 续接】${characterName}；主人：${owner}`;
      const tail = '【回写】成片核对存在后回写 home_command(key="subsystem:paint", action="update")：done 带 summary+artifacts；failed 带 state:"failed"+error；失败不伪装 done。';
      return [header, composed.text, tail].filter(Boolean).join('\n\n').slice(0, 1700);
    }
  } catch {}
  return fallback;
}

export function buildPaintTaskPrompt({
  command,
  characterName = '（未命名角色）',
  owner = '主人',
  token = '',
  characterDir = '',
  config = {},
  now = Date.now(),
  timeZone = '',
  inboxText = '',
  recentOutputs = '',
  skillHintBlock = '',
} = {}) {
  if (!command) return '';
  const payload = command.payload && typeof command.payload === 'object' ? command.payload : {};
  const parsed = normalizePaintCommand(payload);
  const kind = parsed.ok ? parsed.kind : 'image';
  const timeLine = localTimeBlock(now, resolveTimezone({ timezone: timeZone || config?.timezone }));
  const promptText = String(payload.prompt ?? '').trim() || '（未给提示词；先问主循环）';
  const images = Array.isArray(payload.images) ? payload.images.map(String).filter(Boolean) : [];
  const outputDir = String(config?.subsystems?.paint?.outputDir ?? config?.paint?.outputDir ?? '').trim() || '（未配置）';
  const lyricsText = kind === 'music'
    ? (String(payload.lyrics ?? '').trim().slice(0, 4000) || (payload.instrumental === false ? '（未给歌词；先问主循环）' : '（纯音乐，无歌词）'))
    : '（无）';
  const nowText = '我按接单→执行→验收→回写走：先 paint_status 看工作流/队列；图片 paint_image、视频 paint_video、音乐 paint_music，任一时刻只跑一个；成片核对存在后回写 home_command(key="subsystem:paint", action="update")（done 带 summary+artifacts，failed 带 state:"failed"+error）；失败看 code/hint，失败不伪装 done。';
  const providers = {
    'paint-time': timeLine,
    'paint-head': { characterName, owner },
    'paint-token': `【会话令牌】${token || '（缺失）'}`,
    'paint-task': {
      commandId: command.id,
      kind: `${kindText(kind)}（${kind}）`,
      statusText: command.state === 'planned' ? '待开始' : '执行中',
      goal: String(command.goal ?? '').slice(0, 1200),
      promptText,
      lyricsText,
      paramsText: paramsText(payload),
      imagesText: images.length ? images.slice(0, 8).join('\n') : '（无；文生图不需要；改图/重绘/扩图/角度/放大要收件箱或成片图；视频没图会自动出首帧；音乐不需要）',
    },
    'paint-inbox': {
      inboxText: inboxText || '（还没有参考图；可让主人上传或 QQ 私聊发图说“存/参考/画这个”）',
      outputDir,
      recentOutputs: recentOutputs || '（暂无）',
    },
    'paint-now': { nowText },
  };
  const ctx = {
    characterName,
    owner,
    commandId: command.id,
    kind,
    goal: String(command.goal ?? ''),
    promptText,
    lyricsText,
    paramsText: paramsText(payload),
    imagesText: providers['paint-task'].imagesText,
    inboxText: providers['paint-inbox'].inboxText,
    outputDir,
    recentOutputs: providers['paint-inbox'].recentOutputs,
    nowText,
  };
  const fallback = [
    timeLine,
    `【GENZAI · 画画子系统】\n我是「${characterName}」的画画这一面；主人：${owner}。我只按我的主循环的派单出图/视频/音乐；没有单就结束回合。`,
    `【会话令牌】${token || '（缺失）'}`,
    `【任务】${command.id}｜${kindText(kind)}｜${command.state}`,
    `【目标】${String(command.goal ?? '').slice(0, 1200)}`,
    `【提示词】${promptText}`,
    `【歌词】${lyricsText}`,
    `【参数】${paramsText(payload)}`,
    `【参考图】${providers['paint-task'].imagesText}`,
    `【成片目录】${outputDir}`,
    `【现在】${nowText}`,
  ].filter(Boolean).join('\n\n');
  try {
    const overlay = paintSpineOverlay(characterDir, config);
    const composed = composePrompt({
      characterDir, scope: 'paint', variant: 'command', providers, ctx,
      turn: 'first',
      ids: idsFor(characterDir, 'command', overlay, 'first'),
      layout: overlay.layout,
      extraDefs: overlay.extraDefs,
    });
    const text = composed.ok === false ? fallback : composed.text;
    // P58-R5：首轮补 ≤3 本书单（由 supervisor 按 paint 书单算；空书单就是空串）。
    const hint = String(skillHintBlock ?? '').trim().slice(0, 400);
    return hint ? `${text}\n\n${hint}` : text;
  } catch {
    const hint = String(skillHintBlock ?? '').trim().slice(0, 400);
    return hint ? `${fallback}\n\n${hint}` : fallback;
  }
}
