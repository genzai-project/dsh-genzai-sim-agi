/**
 * @file src/bridge/routes/voice.js
 * @role 语音管理：自检 / 触发规则 / 语音包安装启停与配置
 * @exports createVoiceRoutes
 * @note 语音发送（/api/voice/send、/api/send/voice、/api/socialV2/send-voice）仍在 bridge，
 *       等 socialV2 工具面一起拆。
 */
import path from 'node:path';
import { ImportError } from '../../voice-pack-import.js';
import { DEFAULT_RESOURCE } from '../../voice-cloud-config.js';
import { VOLC_TTS_URL } from '../../voice-volcengine.js';

export function createVoiceRoutes(deps) {
  const {
    getCfg, readBody, ROOT, CONFIG_FILE = path.join(ROOT ?? '', 'config.json'), readConfigObject, atomicWriteJson, writeConfigFile = (f, o) => atomicWriteJson(f, o),
    voiceCfg, synthesizeVoiceText, classifyVoiceError, voiceSendTimes,
    getVoicePacksCached, fetchImpl = globalThis.fetch, STATE_DIR, updateConfigObject, voiceCloudSettings,
  } = deps;
  for (const [name, value] of Object.entries({
    getCfg, readBody, readConfigObject, atomicWriteJson, writeConfigFile, voiceCfg,
    synthesizeVoiceText, classifyVoiceError, voiceSendTimes, getVoicePacksCached,
    STATE_DIR, updateConfigObject, voiceCloudSettings,
  })) {
    if (!value) throw new Error(`createVoiceRoutes: 缺少依赖 ${name}`);
  }

  async function ttsCheck(req, res, url, sendJson) {
    const vc = voiceCfg();
    const route = ['local', 'cloud'].includes(String(vc.tts.route)) ? vc.tts.route : 'local';
    const localEndpoint = String(vc.tts.endpoints?.local || vc.tts.baseUrl || '').replace(/\/+$/, '');
    const endpoint = route === 'cloud' ? VOLC_TTS_URL : localEndpoint;
    const stages = [];
    // 1) 服务可达：本地探 /v1/health；云端只检查凭据是否齐全（真正合成在 stage 2）。
    if (route === 'cloud') {
      const cloud = voiceCloudSettings();
      stages.push({
        name: 'service',
        ok: Boolean(cloud.configured),
        ms: 0,
        detail: cloud.configured
          ? `火山引擎 API（已配置 · ${cloud.resource || DEFAULT_RESOURCE}）`
          : '云端未配置：先在「语音」页填 AppID / AccessKey / 音色 ID',
        code: cloud.configured ? '' : 'voice.cloud-unconfigured',
        hint: cloud.configured ? '' : '打开火山引擎控制台 → 语音技术 → 声音复刻，拿到三件套后保存',
      });
    } else {
      const t0 = Date.now();
      try {
        const r = await fetchImpl(`${localEndpoint}/v1/health`, { signal: AbortSignal.timeout(3000) });
        const body = await r.json().catch(() => null);
        stages.push({ name: 'service', ok: r.ok, ms: Date.now() - t0, detail: r.ok ? `HTTP ${r.status} · ${String(body?.engine || route)}` : `HTTP ${r.status}` });
      } catch (error) {
        stages.push({ name: 'service', ok: false, ms: Date.now() - t0, code: 'voice.service-down', detail: String(error?.message ?? error).slice(0, 160) });
      }
    }
    // 2) 实际合成（走与 QQ 相同的 synthesizeVoiceText，含换路重试）
    {
      const t0 = Date.now();
      try {
        const r = await synthesizeVoiceText('语音自检', { route });
        stages.push({
          name: 'synth', ok: true, ms: Date.now() - t0,
          detail: `${r.degraded ? `已换路 ${r.degradedFrom}→${r.route}` : `route=${r.route}`} · ${r.ttsCached ? '缓存' : '实时合成'} · ${Math.round((r.ttsDurationMs || 0))}ms`,
        });
      } catch (error) {
        const info = classifyVoiceError(error?.message ?? error);
        stages.push({ name: 'synth', ok: false, ms: Date.now() - t0, code: info.code, hint: info.hint, detail: String(error?.message ?? error).slice(0, 220) });
      }
    }
    // 3) 发送前置（不真的发消息）：总闸、工具、限流额度
    {
      const v = voiceCfg();
      const cfg = getCfg();
      const toolOn = Boolean(v?.enabled) && cfg.socialV2?.tools?.sendVoice !== false;
      const bucket = voiceSendTimes.get('selftest') ?? [];
      const now = Date.now();
      const perMin = bucket.filter((t) => now - t < 60000).length;
      const perHour = bucket.filter((t) => now - t < 3600000).length;
      stages.push({
        name: 'send', ok: toolOn && v.enabled,
        detail: `${v.enabled ? '语音可用' : '语音总闸已关'} · 工具${cfg.socialV2?.tools?.sendVoice === false ? '关' : '开'} · 本分钟已发 ${perMin}/${v.maxPerMinute} · 本小时 ${perHour}/${v.maxPerHour}`,
        code: toolOn && v.enabled ? '' : 'voice.tool-disabled',
        hint: toolOn && v.enabled ? '' : 'QQ · 详细设置 → 工具与媒体 → 语音：打开「启用语音发送」与工具面的「发语音」，保存后完全退出 DSH 再打开',
      });
    }
    sendJson({ ok: stages.every((x) => x.ok), route, endpoint, stages });
  }

  async function rules(req, res, url, sendJson) {
    const cfgFile = CONFIG_FILE;
    try {
      if (req.method === 'GET') {
        const c = readConfigObject(cfgFile);
        const v = c.socialV2?.voice || {};
        sendJson({
          ok: true,
          triggerWho: v.trigger?.who || 'owner',
          maxPerMinute: v.maxPerMinute ?? 2,
          maxPerHour: v.maxPerHour ?? 10,
          aiEnabled: v.tts?.enabled === true,
          route: ['local', 'cloud'].includes(String(v.tts?.route)) ? String(v.tts.route) : 'local',
          pricePerKChar: Number(v.cloud?.pricePerKChar) || 0,
          monthlyQuota: Number(v.cloud?.monthlyQuota) || 0
        });
        return;
      }
      if (req.method === 'POST') {
        const body = await readBody(req);
        const c = readConfigObject(cfgFile);
        c.socialV2 = c.socialV2 || {};
        c.socialV2.voice = c.socialV2.voice || {};
        const v = c.socialV2.voice;
        const who = ['owner', 'anyone', 'list'].includes(String(body.triggerWho)) ? String(body.triggerWho) : 'owner';
        v.trigger = { ...(v.trigger || {}), who };
        if (Number.isFinite(Number(body.maxPerMinute))) v.maxPerMinute = Math.max(1, Math.min(60, Number(body.maxPerMinute)));
        if (Number.isFinite(Number(body.maxPerHour))) v.maxPerHour = Math.max(1, Math.min(600, Number(body.maxPerHour)));
        v.tts = v.tts || {};
        v.tts.enabled = body.aiEnabled === true;
        if (['local', 'cloud'].includes(String(body.route))) v.tts.route = String(body.route);
        v.cloud = v.cloud || {};
        if (Number.isFinite(Number(body.pricePerKChar))) v.cloud.pricePerKChar = Math.max(0, Number(body.pricePerKChar));
        if (Number.isFinite(Number(body.monthlyQuota))) v.cloud.monthlyQuota = Math.max(0, Number(body.monthlyQuota));
        writeConfigFile(cfgFile, c);
        sendJson({ ok: true });
        return;
      }
      sendJson({ ok: false, error: '方法不允许' }, 405);
    } catch (e) {
      sendJson({ ok: false, error: String(e?.message || e) }, 500);
    }
  }

  async function packs(req, res, url, sendJson) {
    // 配置热生效 + 实例复用都要：按 config.json 的 mtime 缓存实例。
    // ⚠️ 每次请求都 createVoicePacks 会把 activeInstalls（安装进度）随实例丢掉 →
    // 前端只能看到"开始安装…"、永远没有进度条（2026-10-28 用户反馈）。
    const vp = getVoicePacksCached();
    try {
      if (req.method === 'GET' && url.pathname === '/api/voice/packs') {
        sendJson(await vp.list());
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/voice/packs/import-inspect') {
        const body = await readBody(req);
        sendJson(await vp.inspectImport(String(body.id || ''), String(body.sourceDir || '')));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/voice/packs/import') {
        const body = await readBody(req);
        sendJson(await vp.startImport(String(body.id || ''), {
          sourceDir: String(body.sourceDir || ''),
          allowUnverified: body.allowUnverified === true,
        }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/voice/packs/import-cancel') {
        const body = await readBody(req);
        sendJson(vp.cancelImport(String(body.id || '')));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/voice/packs/import-delete-source') {
        const body = await readBody(req);
        sendJson(await vp.deleteImportSource(String(body.id || ''), String(body.sourceDir || '')));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/voice/packs/import-delete-backup') {
        const body = await readBody(req);
        sendJson(await vp.deleteImportBackup(String(body.id || ''), String(body.backupDir || '')));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/voice/packs/remove') {
        const body = await readBody(req);
        sendJson(await vp.remove(String(body.id || '')));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/voice/packs/activate') {
        const body = await readBody(req);
        sendJson(await vp.activate(String(body.id || '')));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/voice/packs/start') {
        const body = await readBody(req);
        sendJson(await vp.start(String(body.id || '')));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/voice/packs/stop') {
        const body = await readBody(req);
        sendJson(await vp.stop(String(body.id || '')));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/voice/packs/enable') {
        const body = await readBody(req);
        sendJson(await vp.setEnabled(String(body.id || ''), body.enabled !== false));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/voice/packs/test') {
        const body = await readBody(req);
        sendJson(await vp.test(String(body.id || ''), { text: body.text }));
        return;
      }
      sendJson({ ok: false, error: '未知的语音包操作' }, 404);
    } catch (e) {
      if (e instanceof ImportError) {
        sendJson(e.toJSON(), e.status || 400);
        return;
      }
      sendJson({ ok: false, error: String(e?.message || e) }, 400);
    }
  }

  /**
   * 旧云端语音发送链路（QQ/微信旧「发语音」）：只保留 /activate。
   * P76-FIX S3：旧发声页已退役，UI 专用的 /config、/usage、/test 一并退役（410）。
   * - 配置改走宿主主人接口 /dsh-genzai-sim-agi/api/voice/providers/cloud.volcengine.tts/config（同一份 DPAPI 文件）；
   * - 适配器 cloud.volcengine.tts 直接用同一份文件，不再经过这里；
   * - /test 会真实合成并可能计费，不再对外提供；
   * - /activate 仍被插件 launch.js 的 QQ/微信旧语音启动调用（只把旧发送路由切到 cloud），保留。
   */
  async function cloud(req, res, url, sendJson) {
    const method = String(req.method || 'GET').toUpperCase();
    const sub = url.pathname.slice('/api/voice/cloud'.length) || '/config';
    try {
      if (['/config', '/usage', '/test'].includes(sub)) {
        sendJson({
          ok: false, code: 'VOICE_CLOUD_ENDPOINT_RETIRED',
          error: '旧云端语音接口已退役；请在发声页的「云端发声 · 火山引擎备选」里管理配置（同一份本机加密凭据）',
          hint: '新接口：/dsh-genzai-sim-agi/api/voice/providers/cloud.volcengine.tts/config（仅主人控制台）；旧发送链路的 /activate 保留',
        }, 410);
        return;
      }
      if (sub === '/activate' && method === 'POST') {
        const settings = voiceCloudSettings();
        if (!settings.configured) {
          sendJson({ ok: false, code: 'VOICE_CLOUD_UNCONFIGURED', error: '云端还没配置：先在发声页 →「云端发声 · 火山引擎备选」填 AppID / AccessKey / 音色 ID 并保存', hint: '或改用本地免费说话' }, 400);
          return;
        }
        const wrote = updateConfigObject(CONFIG_FILE, (c) => {
          c.socialV2 = c.socialV2 || {};
          c.socialV2.voice = c.socialV2.voice || {};
          c.socialV2.voice.tts = c.socialV2.voice.tts || {};
          c.socialV2.voice.tts.route = 'cloud';
          c.socialV2.voice.tts.enabled = true;
        });
        sendJson({ ok: wrote !== false, route: 'cloud' });
        return;
      }
      sendJson({ ok: false, error: '未知的云端语音操作' }, 404);
    } catch (error) {
      sendJson({ ok: false, error: String(error?.message || error).slice(0, 300) }, 400);
    }
  }

  return { ttsCheck, rules, packs, cloud };
}
