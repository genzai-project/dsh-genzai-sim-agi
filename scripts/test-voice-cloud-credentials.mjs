// 云端语音（火山引擎直连）凭据边界（纯离线：临时目录 + 注入的加解密，不碰真实 DPAPI）。
//
// 2026-11-12（R3）：云端从「280MB 云端语音包」改成桥接直连火山 API。
// 凭据不再写进语音包的 config.toml，而是独立 state/voice-cloud.json：
//   - AccessKey 用 secret-codec 加密落盘，磁盘上不能出现明文；
//   - 接口/公开状态只给 hasAccessKey / 打码，不返回明文；
//   - 三项齐全才算 configured；空串可清除；资源 id 有白名单兜底。
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const {
  DEFAULT_RESOURCE,
  readVoiceCloudPublic,
  readVoiceCloudSettings,
  readVoiceCloudUsage,
  saveVoiceCloudSettings,
  voiceCloudFile,
} = await import(pathToFileURL(path.join(REPO_ROOT, 'src', 'voice-cloud-config.js')).href);

let failures = 0;
const ok = (cond, label) => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}`); }
};

const { PREFIX } = await import(pathToFileURL(path.join(REPO_ROOT, 'src', 'secret-codec.js')).href);
const encode = (plain) => `${PREFIX}${Buffer.from(String(plain), 'utf8').toString('base64')}`;
const decode = (blob) => Buffer.from(String(blob).replace(new RegExp(`^${PREFIX}`), ''), 'base64').toString('utf8');

const temp = await fsp.mkdtemp(path.join(os.tmpdir(), 'voice-cloud-cred-'));
try {
  const stateDir = path.join(temp, 'state');
  const file = voiceCloudFile(stateDir);
  ok(file.endsWith('voice-cloud.json'), '凭据文件固定在 state/voice-cloud.json');

  console.log('## 1. 保存：AccessKey 加密落盘，不出现明文');
  {
    const pub = await saveVoiceCloudSettings(file, { appId: 'app-123', accessKey: 'AK-secret-123456', speaker: 'S_test', resource: 'seed-icl-2.0' }, { encode });
    ok(pub.configured === true, '三项齐全 → configured=true');
    ok(pub.hasAccessKey === true, '公开状态只报 hasAccessKey');
    ok(!Object.prototype.hasOwnProperty.call(pub, 'accessKey'), '公开状态不返回明文 AccessKey');
    const raw = fs.readFileSync(file, 'utf8');
    ok(raw.includes(PREFIX), '磁盘上是加密信封');
    ok(!raw.includes('AK-secret-123456'), '磁盘上没有明文 AccessKey');
    ok(raw.includes('S_test') && raw.includes('app-123'), 'AppID/音色 id 可明文（不是密钥）');
  }

  console.log('## 2. 读取：运行时能解密；公开状态始终打码');
  {
    const settings = readVoiceCloudSettings(file, { decode });
    ok(settings.accessKey === 'AK-secret-123456', '运行时读到明文 AccessKey');
    ok(settings.configured === true, '运行时 configured');
    const pub = readVoiceCloudPublic(file);
    ok(pub.hasAccessKey === true && pub.configured === true, '公开状态 configured');
    ok(!JSON.stringify(pub).includes('AK-secret-123456'), '公开状态 JSON 不含明文');
  }

  console.log('## 3. 局部更新/清除：空串=清除，省略=保留');
  {
    const kept = await saveVoiceCloudSettings(file, { speaker: 'S_new' }, { encode });
    ok(kept.configured === true && kept.speaker === 'S_new', '只改音色时 AccessKey 保留');
    const cleared = await saveVoiceCloudSettings(file, { accessKey: '' }, { encode });
    ok(cleared.configured === false && cleared.hasAccessKey === false, '空串清除 AccessKey');
    ok(!fs.readFileSync(file, 'utf8').includes(PREFIX), '清除后磁盘上不再有密钥');
    // 重新填回来，供后面 totals 使用。
    await saveVoiceCloudSettings(file, { accessKey: 'AK-again-123456' }, { encode });
  }

  console.log('## 4. 资源 id 白名单：非法值回默认，不把任意字符串拼进请求');
  {
    await saveVoiceCloudSettings(file, { resource: 'bad resource/$' }, { encode });
    const pub = readVoiceCloudPublic(file);
    ok(pub.resource === DEFAULT_RESOURCE, `非法 resource 回默认 ${DEFAULT_RESOURCE}`);
  }

  console.log('## 5. 用量：坏行跳过、按日/月汇总');
  {
    const usageFile = path.join(stateDir, 'voice-cloud-usage.jsonl');
    const now = new Date();
    const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    fs.writeFileSync(usageFile, [
      `{"t":"${day}T01:00:00.000Z","chars":10}`,
      'not-json',
      `{"t":"${day}T02:00:00.000Z","chars":5}`,
      '',
    ].join('\n'), 'utf8');
    const usage = readVoiceCloudUsage(usageFile, { now });
    ok(usage.todayChars === 15 && usage.todayCalls === 2, `今日汇总跳过坏行（${usage.todayChars}）`);
    ok(usage.monthChars >= 15, '本月汇总包含今日');
  }

  console.log('## 6. 源码边界：云端不再读写语音包 config.toml / 8767');
  {
    const source = fs.readFileSync(path.join(REPO_ROOT, 'src', 'voice-cloud-config.js'), 'utf8');
    ok(!source.includes('8767'), '凭据模块不引用 8767 云端包');
    ok(!source.includes('cloud_app_id'), '凭据模块不写语音包 config.toml 的 cloud_* 键');
    ok(source.includes('dpapi') || source.includes('secret-codec'), 'AccessKey 走 secret-codec 加密');
  }

  console.log(failures === 0 ? '\n✅ 云端凭据边界回归通过' : `\n❌ ${failures} 项失败`);
} finally {
  await fsp.rm(temp, { recursive: true, force: true }).catch(() => {});
}
process.exit(failures === 0 ? 0 : 1);
