// @domain qq
// 通知通道回归：桌面 toast 脚本不能再用反斜杠转义；QQ 推送只能走控制台专用端点。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildDesktopToastScript } from '../plugins/dsh-genzai-sim-agi/tools/lib/desktop-toast.mjs';

const script = buildDesktopToastScript();
assert.ok(!script.includes('\\"'), 'PowerShell 脚本不能含 \\" 转义');
assert.ok(script.includes('[System.Security.SecurityElement]::Escape'), '标题/正文必须做 XML 转义');
assert.ok(script.includes('ToastGeneric'), '必须仍是 toast XML');
assert.ok(!script.includes('DW_XML'), '不再写临时 XML 文件');
assert.ok(script.includes('DW_TITLE') && script.includes('DW_TEXT'));

const notify = fs.readFileSync(path.resolve('plugins/dsh-genzai-sim-agi/tools/commands/notify.mjs'), 'utf8');
assert.ok(notify.includes("type === 'qq'"), '必须有 QQ 推送分支');
assert.ok(notify.includes('/api/notify/owner'), 'QQ 推送必须走专用端点');
assert.ok(notify.includes("stdio: ['ignore', 'ignore', 'pipe']"), '桌面通知必须捕获 stderr');
assert.ok(notify.includes('桌面通知仅支持 Windows'), '非 Windows 不能假装成功');
// 端点行为（NOTIFY_CONSOLE_ONLY / OWNER_MISSING / SENSITIVE、超时静音）由
// test-bridge-aux-routes.mjs 直接调 createNotificationRoutes 断言（B3 去脆化）。
console.log('✅ 通知通道测试通过');
