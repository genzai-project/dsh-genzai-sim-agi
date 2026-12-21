// E1：DPAPI 解密缓存（secret-codec 按密文 + config 按 mtime）与深拷贝隔离。
//
// 关键断言：「第二次解码不再 spawn PowerShell」在纯逻辑层的等价形式是
// “同一密文第二次不再调用 unprotect” —— unprotectString 是唯一 spawn 点，
// 注入计数函数即可在 gate 里稳定验证，不需要真 DPAPI。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PREFIX, clearSecretCache, decodeSecret, secretCacheSize } from '../src/secret-codec.js';
import { decodeConfigSecrets } from '../src/config-secrets.js';
import { clearConfigCache, configCacheStats, invalidateConfigCache, readConfigFile } from '../src/config-cache.js';

// ── 1. secret-codec：按密文缓存 ─────────────────────────────────────────────
clearSecretCache();
let unprotectCalls = 0;
const unprotect = (payload) => { unprotectCalls += 1; return `plain:${payload}`; };
const envelopeA = `${PREFIX}payload-A`;

assert.equal(decodeSecret(envelopeA, { unprotect, cache: true }), 'plain:payload-A');
assert.equal(decodeSecret(envelopeA, { unprotect, cache: true }), 'plain:payload-A');
assert.equal(unprotectCalls, 1, '同一密文第二次解码不能再调用 unprotect（即不再 spawn PowerShell）');
assert.equal(secretCacheSize(), 1);

// 不同密文仍要解。
assert.equal(decodeSecret(`${PREFIX}payload-B`, { unprotect, cache: true }), 'plain:payload-B');
assert.equal(unprotectCalls, 2);

// 测试注入 mock 时默认不缓存（避免 mock 污染生产缓存）；显式 cache:true 才缓存。
const envelopeC = `${PREFIX}payload-C`;
decodeSecret(envelopeC, { unprotect });
decodeSecret(envelopeC, { unprotect });
assert.equal(unprotectCalls, 4, '未显式 cache:true 的 mock 不缓存');
assert.equal(secretCacheSize(), 2);

// 失败不缓存：两次都必须重新调用（换 Windows 用户后重试仍有明确报错）。
let failures = 0;
const throwing = () => { failures += 1; throw Object.assign(new Error('bad'), { code: 'DPAPI_FAILED' }); };
for (let i = 0; i < 2; i += 1) {
  assert.throws(() => decodeSecret(`${PREFIX}payload-bad`, { unprotect: throwing, cache: true }),
    (error) => error.code === 'SECRET_DECODE_FAILED');
}
assert.equal(failures, 2, '失败结果不能缓存');
// 明文不进缓存，也不调用 unprotect。
assert.equal(decodeSecret('plain-token', { unprotect: throwing, cache: true }), 'plain-token');
assert.equal(failures, 2);
assert.equal(secretCacheSize(), 2);

// ── 2. config-cache：按文件 mtime/size/ctime 命中 ──────────────────────────
clearSecretCache();
clearConfigCache();
assert.deepEqual(configCacheStats(), { size: 0, limit: 8 });

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'config-cache-'));
const file = path.join(temp, 'config.json');
let clock = Date.now();
function writeConfig(config) {
  fs.writeFileSync(file, JSON.stringify(config, null, 2), 'utf8');
  clock += 2000;
  const stamp = new Date(clock);
  fs.utimesSync(file, stamp, stamp);
}

let decodes = 0;
let unprotects = 0;
const countingUnprotect = (payload) => { unprotects += 1; return `plain:${payload}`; };
const decode = (raw) => {
  decodes += 1;
  return decodeConfigSecrets(raw, { unprotect: countingUnprotect, cache: true });
};

writeConfig({
  dsh: { authToken: `${PREFIX}AA` },
  snowluma: { accessToken: `${PREFIX}BB` },
  consoleToken: `${PREFIX}CC`,
  allow: { private: ['1'] },
});

const first = readConfigFile(file, { decode });
assert.equal(first.config.dsh.authToken, 'plain:AA');
assert.equal(decodes, 1);
assert.equal(unprotects, 3);

const second = readConfigFile(file, { decode });
assert.equal(decodes, 1, '文件没变时第二次读取不能再 decode（更不能再 spawn）');
assert.equal(unprotects, 3);
assert.deepEqual(first.config, second.config);
assert.notEqual(first.config, second.config, '每次必须返回新对象');
assert.notEqual(first.config.allow, second.config.allow, '嵌套对象也不能共享引用');

// 调用方改返回对象不能污染缓存。
first.config.dsh.authToken = 'mutated';
first.config.allow.private.push('2');
const third = readConfigFile(file, { decode });
assert.equal(third.config.dsh.authToken, 'plain:AA', '缓存不能被调用方改坏');
assert.deepEqual(third.config.allow.private, ['1']);
assert.equal(decodes, 1);
assert.equal(configCacheStats().size, 1);

// 只改一个密文：文件层要重 decode，但未变的两个密文必须命中 secret 缓存。
writeConfig({
  dsh: { authToken: `${PREFIX}AA` },
  snowluma: { accessToken: `${PREFIX}BB2` },
  consoleToken: `${PREFIX}CC`,
  allow: { private: ['1'] },
});
const fourth = readConfigFile(file, { decode });
assert.equal(decodes, 2);
assert.equal(unprotects, 4, '只有变化的密文要再 unprotect');
assert.equal(fourth.config.snowluma.accessToken, 'plain:BB2');

// 主动失效：只重 decode，secret 缓存仍命中。
invalidateConfigCache(file);
const fifth = readConfigFile(file, { decode });
assert.equal(decodes, 3);
assert.equal(unprotects, 4, '密文没变，失效 config 缓存也不该重新 spawn');
assert.equal(fifth.config.consoleToken, 'plain:CC');

// 清掉两层缓存后，同样的文件要重新解 3 个密文。
clearSecretCache();
clearConfigCache();
const sixth = readConfigFile(file, { decode });
assert.equal(decodes, 4);
assert.equal(unprotects, 7);
assert.equal(sixth.config.dsh.authToken, 'plain:AA');

// 文件缺失 / JSON 损坏给稳定 code，且不缓存错误。
const missing = path.join(temp, 'missing.json');
assert.throws(() => readConfigFile(missing), (error) => error.code === 'CONFIG_FILE_ERROR');
fs.writeFileSync(file, '{ broken json', 'utf8');
assert.throws(() => readConfigFile(file, { decode }), (error) => error.code === 'CONFIG_FILE_ERROR');
// 修好后还能正常读（失败没有把缓存卡死）。
writeConfig({ consoleToken: `${PREFIX}DD` });
const recovered = readConfigFile(file, { decode });
assert.equal(recovered.config.consoleToken, 'plain:DD');

clearConfigCache();
assert.equal(configCacheStats().size, 0);
fs.rmSync(temp, { recursive: true, force: true });

clearSecretCache();
console.log('✅ config-cache：按密文/按 mtime 缓存、深拷贝隔离、写后失效、失败不缓存 通过');
