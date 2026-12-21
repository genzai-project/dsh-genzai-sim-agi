#!/usr/bin/env node
/**
 * 路径命名与单一来源：插件用 DATA_HOME（SURFCORE_DIR 只是旧名），桥接用 DATA_PATHS；
 * 数据位置只由 src/data-home.js 解析，paths.js / bridge.js 不许再自己拼 `.dsh/surfcore`。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const plugin = path.join(here, '..');
const root = path.join(plugin, '..', '..');
const paths = fs.readFileSync(path.join(plugin, 'lib', 'paths.js'), 'utf8');
const store = fs.readFileSync(path.join(plugin, 'lib', 'store.js'), 'utf8');
const bridge = fs.readFileSync(path.join(root, 'src', 'bridge.js'), 'utf8');

assert.ok(paths.includes('export const DATA_ROOT = DATA_HOME'), 'paths.js 缺少 DATA_ROOT');
assert.ok(paths.includes('export const SURFCORE_DIR = DATA_ROOT'), 'paths.js 缺少 SURFCORE_DIR 兼容别名');
assert.ok(paths.includes('export const STATE_DIR = DATA_HOME'), 'paths.js 缺少 STATE_DIR 兼容别名');
assert.ok(paths.includes("from '../../../src/data-home.js'"), 'paths.js 必须从 data-home 取数据根');
assert.ok(paths.includes('resolveDataHome('), 'paths.js 缺少 resolveDataHome');
assert.ok(!/path\.join\((?:DSH_HOME|HOME)[^)]*'surfcore'\)/.test(paths), 'paths.js 不许再自己拼 ~/.dsh/surfcore');
assert.ok(store.includes('dataRoot: DATA_HOME'), 'pathSummary 缺少 dataRoot');
assert.ok(store.includes('bridgeStateDir:'), 'pathSummary 缺少 bridgeStateDir');

assert.ok(bridge.includes("from './data-home.js'"), 'bridge.js 必须从 data-home 取路径');
assert.ok(bridge.includes('const BRIDGE_STATE_DIR = DATA_PATHS.state'), 'bridge 缺少 BRIDGE_STATE_DIR');
assert.ok(bridge.includes('const CONFIG_FILE = DATA_PATHS.bridgeConfig'), 'bridge 缺少 CONFIG_FILE');
assert.ok(bridge.includes('const STATE_DIR = BRIDGE_STATE_DIR'), 'bridge 缺少兼容别名');
assert.ok(!bridge.includes("path.join(ROOT, 'config.json')"), 'bridge 不许再自己拼程序根 config.json');

console.log('✅ test-paths');
