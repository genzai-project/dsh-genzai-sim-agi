// D2 live：真 Windows DPAPI（CurrentUser）加密/解密往返。不进 audit。
import assert from 'node:assert/strict';
import { isDpapiSupported, protectString, unprotectString } from '../src/windows-dpapi.js';

if (!isDpapiSupported()) {
  console.log('SKIP test-windows-dpapi：非 Windows');
  process.exit(0);
}

const value = `dpapi-smoke-${Date.now()}-${Math.random().toString(16).slice(2)}`;
const blob = protectString(value);
assert.equal(typeof blob, 'string');
assert.ok(blob.length > 0);
assert.equal(blob.includes(value), false, '密文里不能出现明文');
const back = unprotectString(blob);
assert.equal(back, value);
console.log('✅ Windows DPAPI CurrentUser 加密/解密往返通过');
