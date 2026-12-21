// 云端语音（火山引擎）凭据与用量：独立文件，不进 config.json，也不读写语音包目录。
//
// 为什么单独一个文件（2026-11-12）：
// - config.json 的密钥编解码只支持两层路径，把 AccessKey 塞进 socialV2.voice.cloud 需要
//   改密钥编解码/迁移脚本/配置键门禁，爆炸半径大；
// - 云端凭据要「保存即生效」，不能像 config.json 那样等桥接重启；
// - 语音包会被卸载/换目录，凭据不能被一起删掉。
//
// 文件：<state>/voice-cloud.json，AccessKey 用 secret-codec（Windows DPAPI）加密落盘，
// 文件尽量 0600；任何日志/错误/接口都只暴露 hasAccessKey / 打码值。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { decodeSecret, encodeSecret, isSecretEnvelope } from './secret-codec.js';

export const VOICE_CLOUD_FILE = 'voice-cloud.json';
export const DEFAULT_RESOURCE = 'seed-icl-2.0';
export const DEFAULT_TEST_TEXT = '你好，我是小语。';

/** 状态文件路径（桥接 STATE_DIR / 插件 QQ_STATE_DIR 是同一个目录）。 */
export function voiceCloudFile(stateDir) {
  return path.join(String(stateDir || '.'), VOICE_CLOUD_FILE);
}

function text(value, max = 200) {
  return String(value ?? '').trim().slice(0, max);
}

function normalizeResource(value) {
  const resource = text(value, 60) || DEFAULT_RESOURCE;
  // 只允许官方资源 id 的字符集；换错 resource 会被上游 403。
  return /^[A-Za-z0-9._-]{1,60}$/.test(resource) ? resource : DEFAULT_RESOURCE;
}

function maskKey(value) {
  const key = String(value ?? '');
  if (!key) return '';
  if (key.length <= 8) return '********';
  return `${key.slice(0, 4)}****${key.slice(-4)}`;
}

function readRaw(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

/** 只读公开状态：不返回明文 AccessKey（插件/UI/日志都用这个）。 */
export function readVoiceCloudPublic(file) {
  const raw = readRaw(file);
  const appId = text(raw.appId, 120);
  const speaker = text(raw.speaker, 120);
  const resource = normalizeResource(raw.resource);
  const accessKey = String(raw.accessKey ?? '');
  return {
    appId,
    hasAccessKey: Boolean(accessKey),
    accessKeyMasked: maskKey(accessKey.startsWith('dpapi:') ? '' : accessKey),
    speaker,
    resource,
    configured: Boolean(appId && accessKey && speaker),
  };
}

/** 运行时读取：把 AccessKey 解出来（只在真正合成时调用）。 */
export function readVoiceCloudSettings(file, { decode = decodeSecret } = {}) {
  const raw = readRaw(file);
  const pub = readVoiceCloudPublic(file);
  let accessKey = String(raw.accessKey ?? '');
  if (accessKey && isSecretEnvelope(accessKey)) {
    try { accessKey = decode(accessKey); } catch { accessKey = ''; }
  }
  return {
    appId: pub.appId,
    accessKey,
    speaker: pub.speaker,
    resource: pub.resource,
    configured: Boolean(pub.appId && accessKey && pub.speaker),
  };
}

/**
 * 局部保存：只接受 appId / accessKey / speaker / resource。
 * - accessKey 省略 = 不修改；空串 = 清除；非空 = 重新加密。
 * - 其余字段空串也按清除处理。
 */
export async function saveVoiceCloudSettings(file, patch = {}, { encode = encodeSecret } = {}) {
  const raw = readRaw(file);
  const next = {
    appId: text(raw.appId, 120),
    accessKey: String(raw.accessKey ?? ''),
    speaker: text(raw.speaker, 120),
    resource: normalizeResource(raw.resource),
  };
  const has = (key) => Object.prototype.hasOwnProperty.call(patch || {}, key);
  if (has('appId')) next.appId = text(patch.appId, 120);
  if (has('speaker')) next.speaker = text(patch.speaker, 120);
  if (has('resource')) next.resource = normalizeResource(patch.resource);
  if (has('accessKey')) {
    const key = String(patch.accessKey ?? '').trim();
    next.accessKey = key ? encode(key) : '';
  }
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try { await fsp.chmod(tmp, 0o600); } catch {}
  try {
    await fsp.rename(tmp, file);
  } catch (error) {
    try { await fsp.rm(tmp, { force: true }); } catch {}
    throw error;
  }
  return readVoiceCloudPublic(file);
}

/** 追加一条云端用量（JSONL）；超过 2MB 时只保留最近约 500KB 的行。 */
export async function appendVoiceCloudUsage(file, { chars = 0, ok = true } = {}) {
  const row = { t: new Date().toISOString(), chars: Math.max(0, Number(chars) || 0), ok: ok !== false };
  try {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.appendFile(file, `${JSON.stringify(row)}\n`, 'utf8');
    const st = await fsp.stat(file);
    if (st.size > 2 * 1024 * 1024) {
      const buf = await fsp.readFile(file);
      const tail = buf.subarray(Math.max(0, buf.length - 500 * 1024)).toString('utf8');
      const keep = tail.slice(tail.indexOf('\n') + 1);
      const tmp = `${file}.${process.pid}.tmp`;
      await fsp.writeFile(tmp, keep, 'utf8');
      await fsp.rename(tmp, file);
    }
  } catch {
    // 用量只是统计，写失败不能影响"这条语音能不能发出去"。
  }
}

/** 汇总今日/本月用量；坏行跳过，不抛错。
 * @test-only P79-S6：只有 test-voice-cloud-credentials 引用；保留。 */
export function readVoiceCloudUsage(file, { now = new Date() } = {}) {
  let textValue = '';
  try { textValue = fs.readFileSync(file, 'utf8'); } catch { return { todayChars: 0, todayCalls: 0, monthChars: 0, monthCalls: 0, totalChars: 0, totalCalls: 0 }; }
  const monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const dayKey = `${monthKey}-${String(now.getDate()).padStart(2, '0')}`;
  let todayChars = 0; let todayCalls = 0; let monthChars = 0; let monthCalls = 0;
  let totalChars = 0; let totalCalls = 0;
  for (const line of textValue.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const chars = Math.max(0, Number(row?.chars) || 0);
    const t = String(row?.t || '');
    totalChars += chars; totalCalls += 1;
    if (t.startsWith(monthKey)) { monthChars += chars; monthCalls += 1; }
    if (t.startsWith(dayKey)) { todayChars += chars; todayCalls += 1; }
  }
  return { todayChars, todayCalls, monthChars, monthCalls, totalChars, totalCalls };
}
