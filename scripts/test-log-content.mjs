// 日志内容开关（P15-R3，纯逻辑）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeLogContentMode, redactForLog, readLogContentMode, writeLogContentMode,
  logContentLabel, logContentPath, resetLogContentCache, LOG_CONTENT_MODES,
} from '../src/log-content-policy.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

// 归一化：默认 off，坏值也回 off
ok(normalizeLogContentMode(undefined) === 'off', '默认 off');
ok(normalizeLogContentMode('FULL') === 'full', '大写也认');
ok(normalizeLogContentMode('summary') === 'summary', 'summary 保留');
ok(normalizeLogContentMode('怪值') === 'off', '坏值回 off');
ok(LOG_CONTENT_MODES.length === 3, '三种模式');
ok(logContentLabel('off').includes('不记原文'), 'off 标签说人话');
ok(logContentLabel('full') === '完整内容', 'full 标签');

// redactForLog
const text = '今天她说：我们去吃饭吧';
ok(redactForLog(text, 'full') === text, 'full 原样');
ok(redactForLog(text, 'off') === `[内容已隐藏 ${[...text].length} 字]`, 'off 只留长度');
ok(redactForLog(text, 'summary').length <= 60, 'summary 有截断');
ok(redactForLog('', 'off') === '', '空文本不产生占位');
ok(redactForLog(null, 'off') === '', 'null 安全');
ok(redactForLog('x'.repeat(50), 'summary').includes('共 50 字'), 'summary 带总长');
ok(redactForLog('x'.repeat(10), 'summary') === 'x'.repeat(10), '短文本 summary 不截断');

// 读写
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-logmode-'));
const state = path.join(tmp, 'state');
fs.mkdirSync(state, { recursive: true });
resetLogContentCache();
ok(readLogContentMode(state) === 'off', '文件不存在时默认 off（不创建文件）');
ok(!fs.existsSync(logContentPath(state)), '只读不创建文件');

ok(writeLogContentMode(state, 'summary') === 'summary', '写入 summary');
resetLogContentCache();
ok(readLogContentMode(state) === 'summary', '读回 summary');
const disk = JSON.parse(fs.readFileSync(logContentPath(state), 'utf8'));
ok(disk.logContent === 'summary' && disk.updatedAt, '文件结构 {logContent, updatedAt}');

ok(writeLogContentMode(state, '怪值') === 'off', '写坏值归一成 off');
resetLogContentCache();
ok(readLogContentMode(state) === 'off', '坏值读回 off');

// 文件坏了也不崩
fs.writeFileSync(logContentPath(state), '{not json', 'utf8');
resetLogContentCache();
ok(readLogContentMode(state) === 'off', '坏文件回默认 off');

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`✅ test-log-content：${passed} 项断言通过`);
