/**
 * @file src/bridge/routes/voice-send.js
 * @role 语音发送：操作者通道 / AI 通道 / 语音库列表
 * @exports createVoiceSendRoutes
 * @note 音色合成/发送/额度/审计 helper 仍留在 bridge，通过 deps 注入。
 */
import { parseSessionKey, sessionKind } from '../../qq-key.js';
import path from 'node:path';

export function createVoiceSendRoutes(deps) {
  const {
    getCfg, getCurrentMode, readBody, log, appendActivity,
    voiceCfg, synthesizeVoiceText, resolveVoicePathForOperator, resolveAudioProcessing,
    inspectAudio, describeAudio, sendVoiceV2, voiceBudgetCheck, voiceBudgetCommit,
    verifyVoiceMessageSent, parseTargetKey, modeAllowed,
    agentTokenOk, v2ToolEnabled, v2SessionAllowed, shouldBlockSilentReply,
    voiceTriggerBlock, auditOwner, getSocialV2State,
    fishGuardSendBlock, tokenGuardSendBlock, resolveVoicePathForV2, sendVoiceForV2,
    voiceLastSentAt, listAudioFiles,
    fetchImpl = globalThis.fetch,
  } = deps;
  for (const [name, value] of Object.entries({
    getCfg, getCurrentMode, readBody, voiceCfg, synthesizeVoiceText,
    resolveVoicePathForOperator, resolveAudioProcessing, inspectAudio, describeAudio,
    sendVoiceV2, voiceBudgetCheck, voiceBudgetCommit, verifyVoiceMessageSent,
    parseTargetKey, modeAllowed, agentTokenOk, v2ToolEnabled, v2SessionAllowed,
    shouldBlockSilentReply, voiceTriggerBlock, auditOwner, getSocialV2State,
    fishGuardSendBlock, tokenGuardSendBlock, resolveVoicePathForV2, sendVoiceForV2,
    voiceLastSentAt, listAudioFiles,
  })) {
    if (!value) throw new Error(`createVoiceSendRoutes: 缺少依赖 ${name}`);
  }

  async function operatorSend(req, res, url, sendJson) {
    const cfg = getCfg();
    const body = await readBody(req);
    const agentToken = String(req.headers['x-agent-token'] ?? '').trim();
    const voice = voiceCfg();
    // 注意：这里是**操作者通道**（CLI / 控制台面板 / 图形界面），由控制台令牌鉴权。
    // socialV2.voice.enabled 是「AI 能不能发语音」的总闸，不该连你手动试发一起关掉——
    // 否则"默认不启用"会变成"谁都发不了"，连放音频试一下都做不到。
    // AI 通道的开关在 /api/socialV2/send-voice 里单独判定。
    // /api/send/voice 是 AI 工具入口：带 agent token 时一律按 agent 规则走，
    // 避免 AI 借用操作者通道绕过「只能发自己会话」的限制。
    if (url.pathname === '/api/send/voice' && agentToken) {
      sendJson({
        ok: false,
        error: 'AI 请改用 /api/socialV2/send-voice（带 key + token）'
      }, 403);
      return;
    }
    const key = String(body.target ?? body.key ?? '').trim();
    const parsedTarget = parseTargetKey(key);
    if (!parsedTarget) { sendJson({ ok: false, error: 'target 格式应为 group:群号 或 private:QQ号' }, 400); return; }
    if (!modeAllowed(key, parsedTarget.kind, Number(parsedTarget.id), cfg, getCurrentMode())) {
      const a = cfg.allow ?? {};
      sendJson({
        ok: false,
        error: `目标 ${key} 不在白名单内（config.json allow.groups / allow.private：群 ${(a.groups ?? []).join(', ') || '空'}；私聊 ${(a.private ?? []).join(', ') || '空'}）`
      }, 403);
      return;
    }
    const opText = String(body.text ?? '').trim();
    let resolved;
    try {
      resolved = opText
        ? await synthesizeVoiceText(opText, {
            character: body.character ? String(body.character) : '',
            voice: body.voice ? String(body.voice) : '',
            route: body.route ? String(body.route) : ''
          })
        : resolveVoicePathForOperator(body.file ?? body.path ?? '');
    } catch (error) {
      const msg = error?.message ?? String(error);
      sendJson({ ok: false, code: error?.code || '', hint: error?.hint || '', error: msg }, /语音合成|TTS|voice\./.test(msg) ? 502 : 400);
      return;
    }
    // 音量参数先校验（写错了当场告诉你，不要等到发的时候才炸）
    try {
      resolveAudioProcessing({
        volume: body.volume ?? voice.defaultVolume,
        normalize: body.normalize === true,
        loudness: body.loudness ?? voice.loudness
      });
    } catch (error) {
      sendJson({ ok: false, error: error.message }, 400);
      return;
    }
    const probe = await inspectAudio(resolved.path, { maxBytes: voice.maxBytes, maxSeconds: voice.maxSeconds });
    if (!probe.ok) { sendJson({ ok: false, error: probe.error }, 400); return; }
    const preview = {
      key,
      file: resolved.path,
      via: resolved.via,
      bytes: probe.size,
      duration: probe.duration,
      codec: probe.codec,
      detail: describeAudio(probe),
      warnings: probe.warnings ?? [],
      limits: { maxSeconds: voice.maxSeconds, maxBytes: voice.maxBytes, maxPerMinute: voice.maxPerMinute, maxPerHour: voice.maxPerHour }
    };
    if (body.dryRun === true) { sendJson({ ok: true, dryRun: true, ...preview }); return; }
    const now = Date.now();
    try {
      voiceBudgetCheck('operator:cli', voice);
      const sent = await sendVoiceV2(key, resolved.path, {
        guard: false,
        audit: true,
        audio: {
          volume: body.volume ?? voice.defaultVolume,
          normalize: body.normalize === true,
          loudness: body.loudness ?? voice.loudness
        }
      });
      voiceBudgetCommit('operator:cli', now);
      log(`[voice] (操作者) ${key} 已发送语音 ${path.basename(resolved.path)} (${sent.detail}${sent.audioMode === 'original' ? '' : '，' + sent.audioProcessing}, messageId=${sent.messageId ?? '?'})`);
      appendActivity(`${key} [voice] (操作者) 发送语音 ${path.basename(resolved.path)} (${sent.detail})`);
      // CLI 默认要落地校验（--verify 之外也能给出可信证据）；readback 仅在做"收到的语音"实验时用。
      const verification = body.verify === false ? null : await verifyVoiceMessageSent(sent.messageId);
      let readbackText = null;
      if (body.readback === true && sent.messageId) {
        try {
          const httpUrl = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
          const res = await fetchImpl(`${httpUrl}/fetch_ptt_text`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(cfg.snowluma?.accessToken ? { authorization: `Bearer ${cfg.snowluma.accessToken}` } : {})
            },
            body: JSON.stringify({ message_id: String(sent.messageId) }),
            signal: AbortSignal.timeout(30000)
          });
          const rb = await res.json().catch(() => ({}));
          if (res.ok && rb.status === 'ok' && rb.retcode === 0) readbackText = rb.data?.text ?? '';
        } catch (error) {
          log(`[voice] 转写回读失败：${error?.message ?? error}`);
        }
      }
      sendJson({
        ok: true,
        ...preview,
        messageId: sent.messageId,
        verified: verification?.confirmed === true,
        readback: readbackText,
        audioProcessing: sent.audioProcessing,
        volume: sent.volume,
        loudness: sent.loudness
      });
    } catch (error) {
      sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
    }
  }

  async function agentSend(req, res, url, sendJson) {
    const cfg = getCfg();
    const currentMode = getCurrentMode();
    const body = await readBody(req);
    const token = String(body.token ?? req.headers['x-agent-token'] ?? '').trim();
    const key = String(body.key ?? body.target ?? '').trim();
    const voice = voiceCfg();
    if (!voice.enabled) {
      sendJson({
        ok: false, code: 'VOICE_DISABLED',
        error: '语音功能已关闭（总闸）',
        hint: 'QQ · 详细设置 → 工具与媒体 → 语音：打开「启用语音发送」，保存后完全退出 DSH 再打开',
      }, 403);
      return;
    }
    if (!key) { sendJson({ ok: false, error: 'key 不能为空（格式 group:群号 或 private:QQ号）' }, 400); return; }
    if (currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return; }
    if (!token) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return; }
    if (!agentTokenOk(key, token)) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (!v2ToolEnabled('sendVoice')) {
      sendJson({
        ok: false, code: 'VOICE_TOOL_DISABLED',
        error: '工具开关未启用：qq_send_voice',
        hint: 'QQ · 详细设置 → 工具与媒体 → 语音：打开工具面的「发语音」，保存后完全退出 DSH 再打开',
      }, 403);
      return;
    }
    if (!v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403); return; }
    {
      const parsedTrigger = parseSessionKey(key);
      const block = parsedTrigger ? voiceTriggerBlock(key, parsedTrigger.kind, Number(parsedTrigger.id)) : 'key 格式不对';
      if (block) { sendJson({ ok: false, error: block }, 403); return; }
      // 语音触发是 owner 授权的特权操作：过闸即记审计（实际发送失败不影响这条授权记录）。
      auditOwner('voice.trigger', {
        actor: { id: String(cfg.ownerQQ ?? ''), isOwner: true },
        rule: 'voice.trigger',
        decision: 'allow',
        ref: { session: key },
      });
    }
    const parsedKey = parseSessionKey(key);
    if (!parsedKey) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
    const kind = parsedKey.kind;
    const id = Number(parsedKey.id);
    if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
      sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
      return;
    }
    const st = getSocialV2State(key);
    const fishBlock = fishGuardSendBlock(key, st);
    if (fishBlock) { sendJson({ ok: false, ...fishBlock }, 403); return; }
    const tokenBlock = body.dryRun === true ? null : tokenGuardSendBlock(key, st, 1);
    if (tokenBlock) { sendJson({ ok: false, ...tokenBlock }, 429); return; }
    // 两条来源：text（现场合成，需要本地 voxd）与 voice/file（语音库现成音频）。二选一。
    const sayText = String(body.text ?? '').trim();
    const libRef = body.voice ?? body.file ?? '';
    if (sayText && libRef) { sendJson({ ok: false, error: 'text 和 voice 只能传一个' }, 400); return; }
    if (!sayText && !libRef) { sendJson({ ok: false, error: '缺少 text 或 voice（二选一）' }, 400); return; }

    let resolved = null;
    if (sayText) {
      // 先查额度再合成：超限就别白烧一次 GPU
      try {
        voiceBudgetCheck(key, voice);
        resolved = await synthesizeVoiceText(sayText, {
          character: body.character ? String(body.character) : '',
          route: body.route ? String(body.route) : ''
        });
      } catch (error) {
        const msg = error?.message ?? String(error);
        const code = /频率超限/.test(msg) ? 429 : /语音合成|TTS/.test(msg) ? 502 : 400;
        sendJson({ ok: false, code: error?.code || '', hint: error?.hint || '', error: msg }, code);
        return;
      }
    } else {
      try {
        resolved = resolveVoicePathForV2(libRef);
      } catch (error) {
        sendJson({ ok: false, error: error?.message ?? String(error) }, 400);
        return;
      }
    }
    try {
      voiceBudgetCheck(key, voice);
      if (body.dryRun === true) {
        const probe = await inspectAudio(resolved.path, { maxBytes: voice.maxBytes, maxSeconds: voice.maxSeconds });
        if (!probe.ok) { sendJson({ ok: false, error: probe.error }, 400); return; }
        sendJson({ ok: true, dryRun: true, key, file: resolved.path, detail: describeAudio(probe) });
        return;
      }
      const sent = await sendVoiceForV2(key, libRef || sayText, {
        label: body.label ? String(body.label).slice(0, 100) : '',
        verify: body.verify,
        readback: body.readback === true,
        resolved,
        // AI 也可以调音量（默认走 config 的 defaultVolume）
        audio: (body.volume !== undefined || body.normalize === true || body.loudness !== undefined)
          ? { volume: body.volume, normalize: body.normalize === true, loudness: body.loudness }
          : null
      });
      voiceLastSentAt.set(String(key), Date.now());
      sendJson({
        ok: true,
        key,
        messageId: sent.messageId,
        file: path.basename(sent.file),
        source: sayText ? 'tts' : 'library',
        tts: sayText ? { cached: resolved.ttsCached, durationMs: resolved.ttsDurationMs } : null,
        detail: sent.detail,
        audioProcessing: sent.audioProcessing,
        // verified=true 表示已用 get_msg 回读到这条消息的 record 段（"真的发出去了"的硬证据）
        verified: sent.verification?.confirmed === true,
        readback: sent.readback,
        warnings: sent.warnings
      });
    } catch (error) {
      // 额度只在真正发出后才记账（voiceBudgetCommit），所以失败路径无需回滚。
      sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
    }
  }

  async function voices(req, res, url, sendJson) {
    const key = String(url.searchParams.get('key') ?? '').trim();
    const voice = voiceCfg();
    const agentCall = Boolean(req.headers['x-agent-token']);
    // 与发送接口同样的分层：voice.enabled 只关 AI 通道；操作者（控制台面板）仍可列语音库。
    if (agentCall && !voice.enabled) {
      sendJson({
        ok: false,
        code: 'VOICE_DISABLED',
        error: '语音功能已关闭（总闸）',
        hint: 'QQ · 详细设置 → 工具与媒体 → 语音：打开「启用语音发送」，保存后完全退出 DSH 再打开，工具列表才会刷新',
      }, 403);
      return;
    }
    if (agentCall && !key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (agentCall && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (agentCall && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (agentCall && !v2ToolEnabled('sendVoice')) {
      sendJson({
        ok: false,
        code: 'VOICE_TOOL_DISABLED',
        error: '工具未启用：qq_list_voices / qq_send_voice',
        hint: 'QQ · 详细设置 → 工具与媒体 → 语音：打开工具面的「发语音」，保存后完全退出 DSH 再打开',
      }, 403);
      return;
    }
    const wantProbe = url.searchParams.get('probe') !== '0';
    try {
      const files = listAudioFiles(voice.dir);
      const items = [];
      for (const f of files.slice(0, 100)) {
        const entry = { name: path.relative(voice.dir, f).split(path.sep).join('/') };
        if (wantProbe) {
          const info = await inspectAudio(f, { maxBytes: voice.maxBytes, maxSeconds: voice.maxSeconds });
          entry.ok = info.ok;
          entry.bytes = info.size;
          entry.detail = info.ok ? describeAudio(info) : null;
          entry.seconds = info.duration ?? null;
          if (!info.ok) entry.error = info.error;
        }
        items.push(entry);
      }
      sendJson({
        ok: true,
        key: key || null,
        dir: agentCall ? undefined : voice.dir,
        count: items.length,
        voices: items,
        limits: { maxSeconds: voice.maxSeconds, maxBytes: voice.maxBytes, maxPerMinute: voice.maxPerMinute, maxPerHour: voice.maxPerHour },
        // ⚠️ 提示语里也不能出现绝对路径：AI 通道下同样要脱敏（dir 字段已经抑制了，
        // 但这里的模板字符串曾无条件插值 voice.dir —— 等于从旁边的字段又漏出去一次）。
        hint: items.length
          ? '用 qq_send_voice 传 name 即可把其中一个当语音发出去'
          : (agentCall ? '语音库为空：请让管理员先把音频放进语音库' : `语音库为空：把音频文件放进 ${voice.dir} 后重试`)
      });
    } catch (error) {
      sendJson({ ok: false, error: `读取语音库失败：${error?.message ?? error}` }, 500);
    }
  }

  return { operatorSend, agentSend, voices };
}
