#!/usr/bin/env node
// @domain voice-pet
// @fast
/**
 * P67-S3-R11：`home_eye` 工具面回归。
 *  - 客户端 requestEye：动作/令牌/摘要/图片/OCR 降级/错误透传（假 fetch，不联网）；
 *  - 工具面：只 main、工具代际 9、其它 profile/QQ 看不到；
 *  - MCP 注册：home_eye + summary/shot + 无路径参数 + 图片块只在有图时追加；
 *  - 宿主限额/摘要：summary 30/h、shot 6/h、视觉 1/30 秒、审计不含标题、不写 shots。
 *
 * 运行：node scripts/test-pet-eye-tool.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { requestEye } from '../src/pet-eye-tool.js';
import {
  TOOL_GENERATION, HOME_TOOL_NAMES, allowedToolFor, qqAllowedToolFor, hiddenToolsFor,
} from '../src/tool-scope.js';
import {
  createPetDesktopService,
} from '../plugins/dsh-genzai-sim-agi/lib/pet-desktop.js';
import { readPetSettings, writePetSettings } from '../plugins/dsh-genzai-sim-agi/lib/pet-config.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_SOURCE = fs.readFileSync(path.join(ROOT, 'src', 'mcp-snowluma-safe.js'), 'utf8');

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
};

const hosts = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  hosts.push(dir);
  return dir;
}

function makeDesktop({ stateDir, clock, running = true }) {
  return createPetDesktopService({
    stateDir,
    petRuntime: {
      settings: () => readPetSettings(stateDir),
      status: () => ({ installed: true, running }),
    },
    getFocus: () => false,
    pluginLog: () => {},
    now: () => clock(),
  });
}

function fakeFetch({ status = 200, data = null, capture = null } = {}) {
  return async (url, init) => {
    if (capture) capture(url, init);
    return { ok: status >= 200 && status < 300, status, json: async () => data };
  };
}

try {
  console.log('## 1. requestEye 客户端：动作/令牌/摘要');
  {
    let badAction = null;
    try { await requestEye({ host: { baseUrl: 'http://x', token: 't', api: '/api' }, action: 'look' }); } catch (error) { badAction = error; }
    ok(badAction?.code === 'PET_EYE_ACTION', '未知 action → PET_EYE_ACTION');
    let noHost = null;
    try { await requestEye({ host: null, action: 'summary' }); } catch (error) { noHost = error; }
    ok(noHost?.code === 'PET_NOT_READY', '没有 host.json → PET_NOT_READY');

    let seen = null;
    const summary = await requestEye({
      host: { baseUrl: 'http://127.0.0.1:1/', token: 'tok', api: '/dsh-genzai-sim-agi/pet-api' },
      action: 'summary',
      fetchImpl: fakeFetch({ data: { ok: true, text: '桌面：code.exe · 12:00', remaining: 29 }, capture: (url, init) => { seen = { url, init }; } }),
    });
    ok(summary.ok === true && summary.action === 'summary' && summary.text.includes('code.exe'), 'summary 回 1 行摘要');
    ok(summary.remaining === 29, 'summary 带剩余额度');
    ok(seen?.url === 'http://127.0.0.1:1/dsh-genzai-sim-agi/pet-api/eye/summary', `POST /eye/summary（${seen?.url}）`);
    ok(seen?.init?.method === 'POST' && seen?.init?.headers?.['x-pet-token'] === 'tok', '带 x-pet-token，令牌不进 URL');
    ok(Boolean(seen?.init?.signal), 'BE-41：请求带中止信号（超时兜底）');

    // BE-41：超时/网络错误翻成 PET_TOOL_TIMEOUT（不无限等）。
    const timeoutFetch = async () => {
      const error = new Error('The operation was aborted due to timeout');
      error.name = 'TimeoutError';
      throw error;
    };
    let timedOut = null;
    try {
      await requestEye({
        host: { baseUrl: 'http://x', token: 't', api: '/api' }, action: 'summary',
        timeoutMs: 20, fetchImpl: timeoutFetch,
      });
    } catch (error) { timedOut = error; }
    ok(timedOut?.code === 'PET_TOOL_TIMEOUT' && Boolean(timedOut?.hint), '超时 → PET_TOOL_TIMEOUT + hint');

    // 真 AbortSignal：pet-api 一直不回，1 秒后由 AbortSignal.timeout 中止（外面挂 ref 计时器保活）。
    const hangingFetch = (url, init) => new Promise((resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const error = new Error('The operation was aborted due to timeout');
        error.name = 'TimeoutError';
        reject(error);
      }, { once: true });
    });
    const keepAlive = setTimeout(() => {}, 1500);
    let aborted = null;
    try {
      await requestEye({
        host: { baseUrl: 'http://x', token: 't', api: '/api' }, action: 'summary',
        timeoutMs: 1000, fetchImpl: hangingFetch,
      });
    } catch (error) { aborted = error; } finally { clearTimeout(keepAlive); }
    ok(aborted?.code === 'PET_TOOL_TIMEOUT', '挂起的请求会被 AbortSignal 中止（不是永远 pending）');
  }

  console.log('## 2. requestEye：错误 code/hint 原样透传；图片/OCR 降级');
  {
    let limited = null;
    try {
      await requestEye({
        host: { baseUrl: 'http://x', token: 't', api: '/api' }, action: 'summary',
        fetchImpl: fakeFetch({ status: 429, data: { ok: false, code: 'PET_EYE_RATE_LIMIT', error: '摘要额度用完了', hint: '等一会儿' } }),
      });
    } catch (error) { limited = error; }
    ok(limited?.code === 'PET_EYE_RATE_LIMIT' && limited?.hint === '等一会儿', '宿主 code/hint 原样抛给模型');

    const image = await requestEye({
      host: { baseUrl: 'http://x', token: 't', api: '/api' }, action: 'shot',
      fetchImpl: fakeFetch({ data: { ok: true, text: '看到代码窗口', mode: 'image', degraded: false, maskedCount: 3, image: { mimeType: 'image/png', data: 'iVBORw0KGgo=' }, remaining: 5 } }),
    });
    ok(image.mode === 'image' && image.image?.mimeType === 'image/png' && image.maskedCount === 3, '图片模式带打码图');
    const ocr = await requestEye({
      host: { baseUrl: 'http://x', token: 't', api: '/api' }, action: 'shot',
      fetchImpl: fakeFetch({ data: { ok: true, text: '只看到文字', mode: 'ocr-text', degraded: true, maskedCount: 1, image: null, remaining: 4 } }),
    });
    ok(ocr.mode === 'ocr-text' && ocr.degraded === true && ocr.image === null, 'OCR 降级不带图');
    const failed = await requestEye({
      host: { baseUrl: 'http://x', token: 't', api: '/api' }, action: 'shot',
      fetchImpl: fakeFetch({ status: 503, data: { ok: false, code: 'PET_EYE_NO_VISION', error: '模型不支持图片，也没认出文字', hint: '换一张屏幕再试' } }),
    }).catch((error) => error);
    ok(failed?.code === 'PET_EYE_NO_VISION' && /换一张/.test(failed?.hint), 'PET_EYE_NO_VISION 带 hint');
  }

  console.log('## 3. 工具面：home_eye 只给 main、代际 9');
  {
ok(TOOL_GENERATION === 17, '工具代际 = 17（P80-S6 第七子系统「游戏」新增 home_game + 独立 mcp__game__*；上代 16 为 P76-S2 home_capability）');
    ok(HOME_TOOL_NAMES.includes('mcp__genzai__home_eye'), 'home_eye 在 HOME_TOOL_NAMES');
    ok(allowedToolFor('main', 'mcp__genzai__home_eye') === true, 'main 放行 home_eye');
    for (const profile of ['bili', 'paint', 'work', 'work-safe', 'work-danger', 'dev']) {
      ok(allowedToolFor(profile, 'mcp__genzai__home_eye') === false, `${profile} 拒绝 home_eye`);
      ok(hiddenToolsFor(profile).includes('mcp__genzai__home_eye'), `${profile} schema 隐藏 home_eye`);
    }
    ok(qqAllowedToolFor('mcp__genzai__home_eye') === false, 'QQ 拒绝 home_eye');
    ok(!hiddenToolsFor('main').includes('mcp__genzai__home_eye'), 'main schema 不隐藏 home_eye');
  }

  console.log('## 4. MCP 注册：description/动作/无路径/图片块');
  {
    const match = /server\.tool\(\s*['"]home_eye['"]\s*,\s*'([^']*)'/.exec(MCP_SOURCE);
    ok(Boolean(match), 'MCP 注册了 home_eye');
    ok(match && match[1].length >= 6 && match[1].length <= 220, `home_eye 描述 ${match?.[1]?.length ?? 0} 字（≤220）`);
    ok(MCP_SOURCE.includes("action: z.enum(['summary', 'shot'])"), 'home_eye 两动作 summary/shot');
    ok(MCP_SOURCE.includes('readPetHost(dataPaths().home)'), 'home_eye 读 pet host.json 用数据根');
    ok(MCP_SOURCE.includes('requestEye({ host, action })'), 'home_eye 走 requestEye');
    const block = MCP_SOURCE.slice(MCP_SOURCE.indexOf("'home_eye'"), MCP_SOURCE.indexOf("'home_prompt'"));
    ok(!/path:\s*z\.string\(\)/.test(block), 'home_eye 没有路径参数（不接受图片路径）');
    ok(/data\.image\?\.data/.test(block) && /type: 'image'/.test(block), '有打码图时才追加 image 内容块');
  }

  console.log('## 5. 宿主限额：summary 30/h、shot 6/h、视觉 1/30s');
  {
    const dir = tempDir('genzai-pet-eye-tool-');
    let clock = new Date(2026, 11, 13, 10, 0, 0).getTime();
    const desktop = makeDesktop({ stateDir: dir, clock: () => clock });
    const noData = desktop.eyeSummary();
    ok(noData.ok === false && noData.code === 'PET_EYE_NO_DESKTOP', '没有前台摘要 → PET_EYE_NO_DESKTOP（不扣额度）');
    ok(desktop.eyeLimits().summary.used === 0, '失败不扣摘要额度');

    desktop.ingestForeground({
      ok: true, changed: true, process: 'Code.exe', title: '机密标题', pid: 1, fullscreen: false, checkedAt: clock,
    });
    const first = desktop.eyeSummary();
    ok(first.ok === true && first.lines.length === 1 && first.text.includes('Code.exe'), 'summary 回 1 行');
    ok(!first.text.includes('机密标题') && first.showTitle === false, '默认不回标题原文');
    ok(first.remaining === 29 && desktop.eyeLimits().summary.used === 1, 'summary 扣 1 次，剩余 29');
    const auditFile = path.join(dir, 'pet', 'audit.jsonl');
    const auditText = fs.readFileSync(auditFile, 'utf8');
    ok(auditText.includes('"action":"summary"') && !auditText.includes('机密标题'), '审计只有事件，不含标题');
    ok(!fs.existsSync(path.join(dir, 'pet', 'shots')), 'summary 不写 shots');

    writePetSettings(dir, { eyes: { showTitle: true } });
    const titled = desktop.eyeSummary();
    ok(titled.lines.length === 2 && titled.text.includes('机密标题'), 'showTitle 打开后 summary 才带标题');
    ok(desktop.eyeLimits().summary.used === 2, '第二次也计数');

    // 用完 30 次。
    for (let i = desktop.eyeLimits().summary.used; i < 30; i += 1) {
      const r = desktop.eyeSummary();
      if (!r.ok) { ok(false, `第 ${i + 1} 次 summary 失败：${r.code}`); break; }
    }
    const overflow = desktop.eyeSummary();
    ok(overflow.ok === false && overflow.code === 'PET_EYE_RATE_LIMIT' && /30/.test(overflow.error), '第 31 次 → PET_EYE_RATE_LIMIT');

    // shot 6/h；视觉 1/30s。
    const dir2 = tempDir('genzai-pet-eye-shot-');
    let clock2 = clock;
    const shotDesk = makeDesktop({ stateDir: dir2, clock: () => clock2 });
    const gates = [];
    for (let i = 0; i < 6; i += 1) {
      clock2 += 31000;
      const gate = shotDesk.eyeGate('shot');
      gates.push(gate.ok);
      if (gate.ok) shotDesk.noteEyeAction('shot');
    }
    ok(gates.every(Boolean), '前 6 次 shot 闸门放行（每次隔 31 秒）');
    clock2 += 31000;
    const shotOverflow = shotDesk.eyeGate('shot');
    ok(shotOverflow.ok === false && shotOverflow.code === 'PET_EYE_RATE_LIMIT' && /6/.test(shotOverflow.error), '第 7 次 → PET_EYE_RATE_LIMIT');
    const dir3 = tempDir('genzai-pet-eye-cooldown-');
    const cooldownDesk = makeDesktop({ stateDir: dir3, clock: () => clock2 });
    cooldownDesk.eyeGate('shot');
    cooldownDesk.noteEyeAction('shot');
    cooldownDesk.noteVisionStart();
    const cooldown = cooldownDesk.eyeGate('shot');
    ok(cooldown.ok === false && cooldown.code === 'PET_EYE_RATE_LIMIT' && /30/.test(`${cooldown.error}${cooldown.hint}`), '视觉 1/30 秒内再 shot → 限流');
  }

  console.log('## 6. 打码图体积闸：只回能过 DSH MCP 图片准入的图');
  {
    const dir = tempDir('genzai-pet-eye-image-');
    const clock = new Date(2026, 11, 13, 10, 0, 0).getTime();
    const desktop = makeDesktop({ stateDir: dir, clock: () => clock });
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16, 1)]);
    desktop.ingestShot({ masked: true, png: png.toString('base64'), width: 10, height: 10, maskedCount: 1 });
    const image = desktop.eyeShotImage();
    ok(image && image.mimeType === 'image/png' && image.data === png.toString('base64'), '小图 → 打码 PNG 图片块');
    ok(!image.data.includes('original') && image.bytes === png.length, '只回打码图字节，不带原图');

    const huge = Buffer.alloc(2_500_000, 0);
    Buffer.from([0x89, 0x50, 0x4e, 0x47]).copy(huge, 0);
    desktop.ingestShot({ masked: true, png: huge.toString('base64'), width: 10, height: 10, maskedCount: 1 });
    ok(desktop.eyeShotImage() === null, '超过图片块上限 → 不塞图（只回文字，不缩图不落盘）');
  }
} finally {
  for (const dir of hosts) {
    const resolved = path.resolve(dir);
    if (path.dirname(resolved) === path.resolve(os.tmpdir()) && path.basename(resolved).startsWith('genzai-pet-eye-')) {
      try { fs.rmSync(resolved, { recursive: true, force: true }); } catch {}
    }
  }
}

if (failures) {
  console.error(`\n❌ test-pet-eye-tool 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-pet-eye-tool 通过');
