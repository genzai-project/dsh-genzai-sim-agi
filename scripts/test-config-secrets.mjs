// D2：config 三个 token 的编解码（纯逻辑，不改入参）。
import assert from 'node:assert/strict';
import { CONFIG_SECRET_PATHS, decodeConfigSecrets, encodeConfigSecrets, plaintextSecretLabels } from '../src/config-secrets.js';
import { PREFIX } from '../src/secret-codec.js';

const protect = (plain) => `FAKE:${Buffer.from(String(plain), 'utf8').toString('base64')}`;
const unprotect = (blob) => Buffer.from(String(blob).replace(/^FAKE:/, ''), 'base64').toString('utf8');

const config = {
  dsh: { baseUrl: 'http://127.0.0.1:9203', authToken: 'dsh-token' },
  snowluma: { httpUrl: 'http://127.0.0.1:3000', accessToken: 'snow-token' },
  consoleToken: 'console-token',
  allow: { private: ['1'] },
};
const encoded = encodeConfigSecrets(config, { protect });
assert.equal(encoded.dsh.authToken.startsWith(PREFIX), true);
assert.equal(encoded.snowluma.accessToken.startsWith(PREFIX), true);
assert.equal(encoded.consoleToken.startsWith(PREFIX), true);
assert.equal(encoded.dsh.baseUrl, config.dsh.baseUrl, '非秘密字段必须原样');
assert.deepEqual(encoded.allow, config.allow);
assert.equal(config.dsh.authToken, 'dsh-token', '不能改入参');

const decoded = decodeConfigSecrets(encoded, { unprotect });
assert.equal(decoded.dsh.authToken, 'dsh-token');
assert.equal(decoded.snowluma.accessToken, 'snow-token');
assert.equal(decoded.consoleToken, 'console-token');
assert.notEqual(decoded, encoded, '返回新对象');

// 旧明文原样；空值/缺字段不被凭空加上。
const plain = decodeConfigSecrets({ dsh: { authToken: 'x' }, consoleToken: '' }, { unprotect });
assert.equal(plain.dsh.authToken, 'x');
assert.equal(plain.consoleToken, '');
assert.equal('snowluma' in plain, false);
const reencoded = encodeConfigSecrets({ dsh: { authToken: 'x' }, consoleToken: '' }, { protect });
assert.equal(reencoded.dsh.authToken.startsWith(PREFIX), true);
assert.equal(reencoded.consoleToken, '');

assert.deepEqual(CONFIG_SECRET_PATHS.map((p) => p.filter(Boolean).join('.')), ['dsh.authToken', 'snowluma.accessToken', 'consoleToken']);
assert.equal(decodeConfigSecrets(null), null);
assert.equal(encodeConfigSecrets([], { protect }).length, 0);

// 体检用的明文扫描：只看原始 JSON，空值/缺失/已加密都不算。
assert.deepEqual(plaintextSecretLabels(config), ['dsh.authToken', 'snowluma.accessToken', 'consoleToken']);
assert.deepEqual(plaintextSecretLabels(encoded), []);
assert.deepEqual(plaintextSecretLabels({ dsh: { authToken: '' }, snowluma: { accessToken: `${PREFIX}AA` }, consoleToken: 'x' }), ['consoleToken']);
assert.deepEqual(plaintextSecretLabels({}), []);
assert.deepEqual(plaintextSecretLabels(null), []);

console.log('✅ config-secrets：三字段/不可变/旧明文/缺字段 通过');
