#!/usr/bin/env node
// @domain voice-pet
// @fast
/**
 * P67-S3-R10：15 分钟桌面摘要回归（配置默认/夹紧、摘要归一、标题脱敏、15 分钟节流、不落盘）。
 * 全部假依赖 + 临时目录；不抓屏、不启动 PowerShell、不碰 data/pet。
 *
 * 运行：node scripts/test-pet-desktop-summary.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  createPetDesktopService, buildDesktopBrief, publicDesktopBrief, formatDesktopBriefLines,
} from '../plugins/dsh-genzai-sim-agi/lib/pet-desktop.js';
import { createPetBrainService } from '../plugins/dsh-genzai-sim-agi/lib/pet-brain.js';
import {
  normalizePetSettings, DEFAULT_PET_SETTINGS, readPetSettings, writePetSettings,
} from '../plugins/dsh-genzai-sim-agi/lib/pet-config.js';

const require = createRequire(import.meta.url);
const petAppDesktop = require('../plugins/dsh-genzai-sim-agi/pet-app/src/desktop.js');

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
};

const dirs = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeDesktop({ stateDir, clock, focus = () => false }) {
  return createPetDesktopService({
    stateDir,
    petRuntime: {
      settings: () => readPetSettings(stateDir),
      status: () => ({ installed: true, running: true }),
    },
    getFocus: () => focus() === true,
    pluginLog: () => {},
    now: () => clock(),
  });
}

function makeBrain({ stateDir, clock, desktop }) {
  return createPetBrainService({
    stateDir,
    petRuntime: { settings: () => readPetSettings(stateDir), status: () => ({ running: true }) },
    petDesktop: desktop,
    gateEvents: { snapshot: () => ({ events: [] }) },
    getSupervisor: () => ({ status: () => ({ main: { running: true, waiting: true }, work: {}, paint: {} }), mainStatus: () => ({ running: true, waiting: true }) }),
    getPetApi: () => null,
    now: () => clock(),
    pluginLog: () => {},
    desktopDir: '',
  });
}

function findSettingsFiles(dir) {
  const root = path.join(dir, 'pet');
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).sort();
}

try {
  console.log('## 1. eyes.summaryIntervalMs 默认 15 分钟 / 夹紧');
  {
    ok(DEFAULT_PET_SETTINGS.eyes.summaryIntervalMs === 900000, '默认 summaryIntervalMs=900000');
    ok(normalizePetSettings({}).eyes.summaryIntervalMs === 900000, '空设置回 900000');
    ok(normalizePetSettings({ eyes: { summaryIntervalMs: 1000 } }).eyes.summaryIntervalMs === 60000, '下限 1 分钟');
    ok(normalizePetSettings({ eyes: { summaryIntervalMs: 99999999 } }).eyes.summaryIntervalMs === 3600000, '上限 1 小时');
    ok(normalizePetSettings({ eyes: { summaryIntervalMs: 1800000 } }).eyes.summaryIntervalMs === 1800000, '合法值保留');
    ok(normalizePetSettings({}).eyes.intervalMs === 300000, '旧 foreground intervalMs 仍是 5 分钟');
    const petApp = petAppDesktop.normalizeEyes({});
    ok(petApp.summaryIntervalMs === 900000 && petApp.intervalMs === 300000, 'pet-app normalizeEyes 同步（宿主不会把字段丢掉）');
    ok(petAppDesktop.normalizeEyes({ summaryIntervalMs: 1 }).summaryIntervalMs === 60000, 'pet-app 侧同样夹紧');
  }

  console.log('## 2. 纯摘要：应用名/时间/全屏/专注/锁屏 + 标题开关');
  {
    const empty = buildDesktopBrief({});
    ok(empty.ok === false && empty.code === 'PET_FOREGROUND_EMPTY', '没有前台摘要 → PET_FOREGROUND_EMPTY');
    const at = new Date(2026, 11, 13, 14, 32, 0).getTime();
    const brief = buildDesktopBrief({
      summary: { process: 'Code.exe', title: '机密标题', pid: 9, fullscreen: true },
      focus: true,
      locked: true,
      at,
    });
    ok(brief.ok === true && brief.app === 'Code.exe' && brief.atText === '14:32', '归一应用名/时间');
    ok(brief.fullscreen === true && brief.focus === true && brief.locked === true, '全屏/专注/锁屏透传');
    ok(brief.title === '机密标题', '内部快照保留标题（只给宿主采样）');
    const lines = formatDesktopBriefLines(brief, { showTitle: false });
    ok(lines.length === 1 && /Code\.exe/.test(lines[0]) && /全屏、专注、锁屏/.test(lines[0]), `默认 1 行且带状态（${lines[0]}）`);
    ok(!lines.join(' ').includes('机密标题'), '默认不出现标题');
    const shown = formatDesktopBriefLines(brief, { showTitle: true });
    ok(shown.length === 2 && shown[1].includes('机密标题'), '打开 showTitle 才出第二行标题');
    const pubHidden = publicDesktopBrief(brief, { showTitle: false });
    ok(pubHidden.title === '' && pubHidden.titleAvailable === true, '对外快照：标题置空但标记“有标题”');
    const pubShown = publicDesktopBrief(brief, { showTitle: true });
    ok(pubShown.title === '机密标题' && pubShown.lines.length === 2, 'showTitle 打开才给标题与 2 行');
  }

  console.log('## 3. 服务：stateForPage 带 desktopBrief（默认不暴露标题）');
  {
    const dir = tempDir('genzai-pet-summary-service-');
    let clock = new Date(2026, 11, 13, 12, 0, 0).getTime();
    let focused = false;
    const desktop = makeDesktop({ stateDir: dir, clock: () => clock, focus: () => focused });
    desktop.ingestForeground({
      ok: true, changed: true, process: 'Code.exe', title: '机密标题', pid: 9,
      fullscreen: true, locked: true, checkedAt: clock,
    });
    focused = true;
    const page = desktop.stateForPage();
    ok(page.ok === true && page.desktopBrief?.ok === true, 'stateForPage 有 desktopBrief');
    ok(page.desktopBrief.app === 'Code.exe' && page.desktopBrief.fullscreen === true, '摘要带应用/全屏');
    ok(page.desktopBrief.focus === true && page.desktopBrief.locked === true, '摘要带专注/锁屏');
    ok(!('title' in page.desktopBrief) || page.desktopBrief.title === '', '页面默认不给标题');
    ok(page.desktopBrief.titleAvailable === true, '页面知道“有标题但被隐藏”');
    ok(page.summaryIntervalMs === 900000 && desktop.stateForPet().summaryIntervalMs === 900000,
      '页面/桌宠两侧都带 summaryIntervalMs');
    ok(desktop.desktopBriefSnapshot().title === '机密标题', '内部快照仍保留标题（brain 采样用）');

    writePetSettings(dir, { eyes: { showTitle: true } });
    const shown = desktop.stateForPage();
    ok(shown.desktopBrief.title === '机密标题' && shown.desktopBrief.lines.length === 2,
      '打开 showTitle 后页面才显示标题');
  }

  console.log('## 4. brain：15 分钟节流、只存内存、不派指令、不落盘');
  {
    const dir = tempDir('genzai-pet-summary-brain-');
    let clock = new Date(2026, 11, 13, 9, 0, 0).getTime();
    // P71-S6：主动开口默认开；本节只测「桌面摘要不派 directive/不写审计」，显式关掉主动开口与自主。
    writePetSettings(dir, { talk: { proactive: false }, autonomy: { enabled: false } });
    const desktop = makeDesktop({ stateDir: dir, clock: () => clock });
    const brain = makeBrain({ stateDir: dir, clock: () => clock, desktop });
    desktop.ingestForeground({
      ok: true, changed: true, process: 'Code.exe', title: '机密标题', pid: 1,
      fullscreen: false, checkedAt: clock,
    });
    brain.tick();
    const page1 = brain.stateForPage();
    ok(page1.desktopBrief?.ok === true && page1.desktopBrief.app === 'Code.exe', '首次 tick 立即采样');
    ok(page1.desktopBriefAt === clock && page1.desktopBriefNextAt === clock + 900000, '下一次 = 15 分钟后');
    ok(page1.desktopBriefIntervalMs === 900000, '状态里带摘要间隔');
    ok(!JSON.stringify(page1).includes('机密标题'), 'stateForPage 默认不含标题原文');
    ok(brain.pendingDirective() === null, '摘要不派 directive（不打断主循环）');

    // 第 10 分钟换了应用：还没到 15 分钟，摘要保持旧值。
    clock += 10 * 60 * 1000;
    desktop.ingestForeground({
      ok: true, changed: true, process: 'chrome.exe', title: '另一个标题', pid: 2,
      fullscreen: true, checkedAt: clock,
    });
    brain.tick();
    ok(brain.stateForPage().desktopBrief.app === 'Code.exe', '未到间隔不重采样');
    // 到 15 分钟：重采样。
    clock += 5 * 60 * 1000 + 1000;
    brain.tick();
    const page2 = brain.stateForPage();
    ok(page2.desktopBrief.app === 'chrome.exe' && page2.desktopBrief.fullscreen === true, '到间隔后重采样');
    ok(page2.desktopBrief.sampledAt === clock, '带采样时间');
    ok(page2.desktopBriefNextAt === clock + 900000, '下一次顺延 15 分钟');

    // 打开 showTitle 后第二次采样才带标题（内部快照一直有）。
    writePetSettings(dir, { eyes: { showTitle: true } });
    clock += 15 * 60 * 1000;
    brain.tick();
    ok(brain.stateForPage().desktopBrief.title === '另一个标题', 'showTitle 打开后状态里才有标题');

    // 只存内存：没有 shots 目录、没有审计文件（桌面摘要不写盘）。
    const files = findSettingsFiles(dir);
    ok(!fs.existsSync(path.join(dir, 'pet', 'shots')), '没有 shots 目录');
    ok(!fs.existsSync(path.join(dir, 'pet', 'audit.jsonl')), `桌面摘要不写审计（现有 ${files.join(',')}）`);
  }

  console.log('## 5. 空摘要 / 失败不抛');
  {
    const dir = tempDir('genzai-pet-summary-empty-');
    let clock = new Date(2026, 11, 13, 9, 0, 0).getTime();
    const desktop = makeDesktop({ stateDir: dir, clock: () => clock });
    const brain = makeBrain({ stateDir: dir, clock: () => clock, desktop });
    let threw = null;
    try { brain.tick(); } catch (error) { threw = error; }
    ok(threw === null, '没有前台数据时 tick 不抛');
    const page = brain.stateForPage();
    ok(page.desktopBrief?.ok === false && page.desktopBrief.code === 'PET_FOREGROUND_EMPTY', '空摘要明确失败 code');
    ok(page.desktopBriefNextAt === clock + 900000, '空摘要也等到下一轮（不刷屏）');
  }

  console.log('## 6. P67-S3-hotfix：首包丢失后，心跳带完整摘要能恢复 last');
  {
    const dir = tempDir('genzai-pet-summary-recover-');
    let clock = new Date(2026, 11, 13, 10, 0, 0).getTime();
    const desktop = makeDesktop({ stateDir: dir, clock: () => clock });
    // 宿主刚重启/第一包 changed:true 丢了：last 为空，但桌宠下一次心跳带了完整摘要。
    const recovered = desktop.ingestForeground({
      ok: true, changed: false, process: 'Code.exe', title: '恢复标题', pid: 7,
      fullscreen: true, locked: false, checkedAt: clock,
    });
    ok(recovered.ok === true && recovered.changed === true && recovered.recovered === true,
      'changed:false + 完整摘要 + last 为空 → 建 last（recovered）');
    const brief = desktop.desktopBriefSnapshot();
    ok(brief.ok === true && brief.app === 'Code.exe' && brief.fullscreen === true, '恢复后的 desktopBrief 可用');
    ok(desktop.stateForPage().last?.app === 'Code.exe', '页面 last 恢复');
    const summary = desktop.eyeSummary();
    ok(summary.ok === true && summary.text.includes('Code.exe'), 'eyeSummary 不再 409/EMPTY');
    ok(!summary.text.includes('恢复标题'), '默认仍不回标题原文');
    ok(!fs.existsSync(path.join(dir, 'pet', 'shots')), '恢复过程不写 shots');

    // 只有 empty 心跳：不制造空摘要，也不清掉已有 brief。
    const emptyBeat = desktop.ingestForeground({ ok: true, changed: false, checkedAt: clock + 1000 });
    ok(emptyBeat.ok === true && emptyBeat.changed === false, '空心跳只当心跳');
    ok(desktop.desktopBriefSnapshot().app === 'Code.exe', '空心跳不覆盖已有摘要');

    // 先记一次失败再恢复：lastError 清掉，摘要仍可读。
    desktop.ingestForeground({ ok: false, code: 'PET_FOREGROUND_error', checkedAt: clock + 2000 });
    ok(desktop.stateForPage().lastError === 'PET_FOREGROUND_error', '失败有 lastError');
    const again = desktop.ingestForeground({
      ok: true, changed: false, process: 'Code.exe', title: '恢复标题', pid: 7,
      fullscreen: false, checkedAt: clock + 3500,
    });
    ok(again.ok === true && desktop.stateForPage().lastError === '', '心跳恢复清掉 lastError');
  }
} finally {
  for (const dir of dirs) {
    const resolved = path.resolve(dir);
    if (path.dirname(resolved) === path.resolve(os.tmpdir()) && path.basename(resolved).startsWith('genzai-pet-summary-')) {
      try { fs.rmSync(resolved, { recursive: true, force: true }); } catch {}
    }
  }
}

if (failures) {
  console.error(`\n❌ test-pet-desktop-summary 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-pet-desktop-summary 通过');
