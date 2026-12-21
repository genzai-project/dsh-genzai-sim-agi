#!/usr/bin/env node
/** 错误契约：宿主 JSON 兜底 code/hint；v2 角色之家错误码仍在；MCP 错误带 code。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const plugin = path.join(here, '..');
const root = path.join(plugin, '..', '..');
const read = (p) => fs.readFileSync(p, 'utf8');

const guard = read(path.join(plugin, 'lib', 'http-guard.js'));
assert.ok(guard.includes("fallbackCode") && guard.includes("code: value.code || fallbackCode"), 'http-guard 未给旧错误补 code');
assert.ok(guard.includes("hint: value.hint ||"), 'http-guard 未给旧错误补 hint');

const bridge = read(path.join(root, 'src', 'bridge.js'));
const homeTools = read(path.join(root, 'src', 'bridge', 'routes', 'social-v2-home-tools.js'));
const bridgeSources = `${bridge}\n${homeTools}`;
for (const code of ['CARD_NO_CHARACTER', 'CARD_DISABLED', 'CARD_FORCE_FORBIDDEN', 'CARD_FIELD_VISIBILITY', 'CARD_UNKNOWN_FIELD']) {
  assert.ok(bridgeSources.includes(code), `桥接/home-tools 缺少错误码 ${code}`);
}

const characterRoutes = read(path.join(plugin, 'lib', 'routes', 'characters.js'));
for (const code of ['CHARACTER_DELETE_CURRENT', 'CHARACTER_READ']) {
  assert.ok(characterRoutes.includes(code), `宿主缺少错误码 ${code}`);
}

const mcp = read(path.join(root, 'src', 'mcp-snowluma-safe.js'));
assert.ok(mcp.includes('codeSuffix') || mcp.includes('CODE'), 'MCP 错误没有 code 后缀');

console.log('✓ test-error-contracts');
