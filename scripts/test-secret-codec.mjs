// D2：秘密信封（dpapi:v1:）纯逻辑，不调用真实 DPAPI。
import assert from 'node:assert/strict';
import { PREFIX, decodeSecret, encodeSecret, isSecretEnvelope } from '../src/secret-codec.js';

const protect = (plain) => `FAKE:${Buffer.from(String(plain), 'utf8').toString('base64')}`;
const unprotect = (blob) => Buffer.from(String(blob).replace(/^FAKE:/, ''), 'base64').toString('utf8');

assert.equal(encodeSecret('abc', { protect }), `${PREFIX}FAKE:YWJj`);
assert.equal(decodeSecret(`${PREFIX}FAKE:YWJj`, { unprotect }), 'abc');
assert.equal(isSecretEnvelope(`${PREFIX}FAKE:YWJj`), true);
assert.equal(isSecretEnvelope('abc'), false);

// 旧明文原样兼容；空值不加密。
assert.equal(decodeSecret('plain-token', { unprotect }), 'plain-token');
assert.equal(encodeSecret('', { protect }), '');
assert.equal(encodeSecret(null, { protect }), null);
assert.equal(decodeSecret('', { unprotect }), '');

// 已加密的不二次加密。
const once = encodeSecret('abc', { protect });
assert.equal(encodeSecret(once, { protect }), once);

// 解密失败给稳定 code，不把密文塞进错误。
assert.throws(() => decodeSecret(`${PREFIX}not-valid-base64`, {
  unprotect: () => { throw Object.assign(new Error('bad'), { code: 'DPAPI_FAILED' }); },
}), (error) => error.code === 'SECRET_DECODE_FAILED' && !String(error.message).includes('not-valid-base64'));

// 解密结果为空也要拒绝。
assert.throws(() => decodeSecret(`${PREFIX}x`, { unprotect: () => '' }), (error) => error.code === 'SECRET_DECODE_FAILED');

console.log('✅ secret-codec：明文兼容/加密/解密/不二次加密/失败 code 通过');
