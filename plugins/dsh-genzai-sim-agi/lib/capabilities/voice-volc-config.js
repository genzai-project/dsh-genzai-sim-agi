/**
 * @file lib/capabilities/voice-volc-config.js
 * @role P76-FIX S3：发声页「火山引擎（备选）」= cloud.volcengine.tts 的正式主人配置入口与网关校验。
 * @exports VOLC_TTS_PROVIDER_ID, VOLC_CONFIG_ROUTE, VOLC_CONFIG_ALLOWED_KEYS, readVolcProviderConfig,
 *          validateVolcConfigBody, handleVolcProviderConfig
 * @note 存储不搬家：沿用 src/voice-cloud-config.js 的 <DATA_HOME>/state/voice-cloud.json（DPAPI 加密）。
 *       同一份文件同时被 cloud.volcengine.tts 适配器 hooks 与 QQ/微信旧发送链路读取，不会出现两份凭据。
 *       本模块只读写本机文件 + 校验字段：不联网、不试音、不调用任何 TTS；错误/返回值不含 AccessKey 或密文。
 *       主人鉴权/同源/JSON content-type 由路由层负责（isOwnerRequest 在 voice-pet.js 先判）。
 */
import {
  DEFAULT_RESOURCE, readVoiceCloudPublic, readVoiceCloudSettings, saveVoiceCloudSettings,
} from '../../../../src/voice-cloud-config.js';

export const VOLC_TTS_PROVIDER_ID = 'cloud.volcengine.tts';
export const VOLC_CONFIG_ROUTE = `/voice/providers/${VOLC_TTS_PROVIDER_ID}/config`;
export const VOLC_CONFIG_ALLOWED_KEYS = Object.freeze(['appId', 'accessKey', 'speaker', 'resource', 'clearAccessKey']);
export const VOLC_CONFIG_MAX_BODY_BYTES = 16 * 1024;

const APP_ID_RE = /^[A-Za-z0-9_-]{1,120}$/;
const SPEAKER_RE = /^[A-Za-z0-9_.:\-]{1,128}$/;
const RESOURCE_RE = /^[A-Za-z0-9._-]{1,60}$/;
const ACCESS_KEY_RE = /^[\x21-\x7E]{8,512}$/;

function defaultReadConfigured(file) {
  try { return readVoiceCloudSettings(file).configured === true; } catch { return false; }
}

/** 脱敏公开视图：只回布尔 hasAccessKey 与是否 configured；绝不回 AccessKey、打码值或密文。 */
export function readVolcProviderConfig(file, { readConfigured = defaultReadConfigured } = {}) {
  let pub = { appId: '', speaker: '', resource: DEFAULT_RESOURCE, hasAccessKey: false };
  try { pub = readVoiceCloudPublic(file); } catch { /* 读不到 = 未配置 */ }
  let configured = false;
  try { configured = readConfigured(file) === true; } catch { configured = false; }
  return {
    providerId: VOLC_TTS_PROVIDER_ID,
    role: 'backup',
    appId: String(pub.appId || ''),
    speaker: String(pub.speaker || ''),
    resource: String(pub.resource || DEFAULT_RESOURCE),
    resourceIsDefault: String(pub.resource || DEFAULT_RESOURCE) === DEFAULT_RESOURCE,
    hasAccessKey: pub.hasAccessKey === true,
    configured,
  };
}

function invalid(error, hint) {
  return { ok: false, code: 'VOICE_PROVIDER_INVALID_ARGS', error, hint };
}

/**
 * 纯函数校验 POST 请求体。
 * - 只接受 appId / accessKey / speaker / resource / clearAccessKey；未知字段一律 400（不静默忽略，不接收 updatedBy 之类）；
 * - accessKey 省略 = 不修改；显式空串或 clearAccessKey:true = 清除；
 * - 资源 ID 省略或空串 = 默认 seed-icl-2.0（与项目默认/旧 normalizeResource 一致）；
 * - 返回的 patch 只含要交给 saveVoiceCloudSettings 的字段（accessKey 仅在有新值或明确清除时出现）。
 */
export function validateVolcConfigBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return invalid('请求体必须是 JSON 对象', '只发送 appId / accessKey / speaker / resource / clearAccessKey');
  }
  const keys = Object.keys(body);
  const unknown = keys.filter((k) => !VOLC_CONFIG_ALLOWED_KEYS.includes(k));
  if (unknown.length) {
    return invalid('包含不支持的字段', `只接受 ${VOLC_CONFIG_ALLOWED_KEYS.join(' / ')}；不接受角色、渠道或审计字段`);
  }
  if (!keys.length) return invalid('没有要保存的字段', '至少提供一个字段；留空的字段保持原值');
  const patch = {};
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);

  if (has('clearAccessKey') && typeof body.clearAccessKey !== 'boolean') {
    return invalid('clearAccessKey 必须是布尔值', '要清除 AccessKey 传 clearAccessKey: true；不修改请不要传它');
  }
  if (has('appId')) {
    if (typeof body.appId !== 'string') return invalid('AppID 必须是字符串', '填火山引擎控制台里的 AppID（数字/字母）');
    const value = body.appId.trim();
    if (!APP_ID_RE.test(value)) return invalid('AppID 格式不合法', '1–120 位字母、数字、下划线或连字符；不要带空格或中文');
    patch.appId = value;
  }
  if (has('speaker')) {
    if (typeof body.speaker !== 'string') return invalid('音色 ID 必须是字符串', '形如 S_xxxxxxxx（控制台声音复刻训练后的音色 ID）');
    const value = body.speaker.trim();
    if (!SPEAKER_RE.test(value)) return invalid('音色 ID 格式不合法', '1–128 位字母、数字、下划线、点、冒号或连字符；形如 S_xxxxxxxx');
    patch.speaker = value;
  }
  if (has('resource')) {
    if (typeof body.resource !== 'string') return invalid('资源 ID 必须是字符串', `省略或留空使用默认 ${DEFAULT_RESOURCE}`);
    const value = body.resource.trim();
    if (!value) patch.resource = DEFAULT_RESOURCE;
    else if (!RESOURCE_RE.test(value)) return invalid('资源 ID 格式不合法', `1–60 位字母、数字、点、下划线或连字符；默认 ${DEFAULT_RESOURCE}`);
    else patch.resource = value;
  }
  if (has('accessKey')) {
    if (typeof body.accessKey !== 'string') return invalid('AccessKey 必须是字符串', '在密码框里粘贴新的 AccessKey；已保存时留空表示不修改');
    const value = body.accessKey.trim();
    if (value) {
      if (!ACCESS_KEY_RE.test(value)) return invalid('AccessKey 格式不合法', '需为 8–512 位不含空白的可打印 ASCII 字符；请从火山引擎控制台重新复制');
      if (body.clearAccessKey === true) return invalid('不能同时设置新 AccessKey 与 clearAccessKey', '要替换就只传 accessKey；要清除就只传 clearAccessKey: true');
      patch.accessKey = value;
    } else {
      patch.accessKey = '';
    }
  } else if (body.clearAccessKey === true) {
    patch.accessKey = '';
  }
  if (!Object.keys(patch).length) return invalid('没有要保存的字段', '只传 clearAccessKey:false 不会修改任何值');
  return { ok: true, patch };
}

function fail(status, code, error, hint) {
  return { status, body: { ok: false, code, error, hint } };
}

/**
 * 处理 GET/POST /voice/providers/cloud.volcengine.tts/config。
 * GET  → 200 { ok, providerId, state, config:{appId,speaker,resource,resourceIsDefault,hasAccessKey,configured} }
 * POST → 校验 JSON 对象 → saveSettings(file, patch) 落盘（不联网）→ 200 { ok, providerId, state, config, savedFields }
 * 不抛异常；错误只给脱敏后的 code/error/hint（不带路径、不带头、不带文件内容）。
 * @param {{req:object,file:string,readBody:Function,readConfigured?:Function,saveSettings?:Function}} args
 */
export async function handleVolcProviderConfig({ req, file, readBody, readConfigured = defaultReadConfigured, saveSettings = saveVoiceCloudSettings } = {}) {
  if (!file) return fail(500, 'VOICE_PROVIDER_CONFIG_UNAVAILABLE', '发声配置存储未装配', '重启 DSH 后再试');
  const method = String(req?.method || 'GET').toUpperCase();
  const view = () => readVolcProviderConfig(file, { readConfigured });
  const stateOf = (config) => (config.configured ? 'ready' : 'unconfigured');
  if (method === 'GET') {
    const config = view();
    return {
      status: 200,
      body: {
        ok: true, providerId: VOLC_TTS_PROVIDER_ID, role: 'backup', state: stateOf(config), config,
        note: '保存只写入本机 DPAPI 加密配置，不联网、不试音；已配置只表示凭据齐全，不代表余额/音质已验证。',
      },
    };
  }
  if (method !== 'POST') return fail(405, 'METHOD_NOT_ALLOWED', '只支持 GET / POST', '读取用 GET，保存用 POST application/json');
  let raw;
  try { raw = await readBody(req, VOLC_CONFIG_MAX_BODY_BYTES); } catch (e) {
    if (e && e.code === 'PAYLOAD_TOO_LARGE') return fail(413, 'PAYLOAD_TOO_LARGE', '请求体过大', '配置请求只含 AppID / AccessKey / 音色 ID / 资源 ID');
    return fail(400, 'VOICE_PROVIDER_BAD_BODY', '请求体读取失败', '重试；仍失败检查本机连接');
  }
  let body;
  try { body = JSON.parse(String(raw ?? '')); } catch { return fail(400, 'VOICE_PROVIDER_BAD_JSON', '请求体不是合法 JSON', '以 application/json 发送配置对象'); }
  const checked = validateVolcConfigBody(body);
  if (!checked.ok) return { status: 400, body: checked };
  try {
    await saveSettings(file, checked.patch);
  } catch {
    return fail(500, 'VOICE_PROVIDER_SAVE_FAILED', '保存失败（已脱敏）', '本机加密存储不可用；请确认在主人桌面账户下运行后重试');
  }
  const config = view();
  return {
    status: 200,
    body: {
      ok: true, providerId: VOLC_TTS_PROVIDER_ID, role: 'backup', state: stateOf(config), config,
      savedFields: Object.keys(checked.patch),
      note: '已保存到本机加密配置（未发送任何网络请求）；状态 ready 只表示 AppID/AccessKey/音色 ID 齐全，余额与音质未验证。',
    },
  };
}
