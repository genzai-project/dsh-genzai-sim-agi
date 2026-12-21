#!/usr/bin/env node
/**
 * P58-R7：最近记忆的分层窗口（src/memory-window.js）。
 *
 * 钉住：间隔 119/120/121 分钟、跨天、lastPromptAt=0/缺省、配置缺省与坏值、
 *       宽窄字数与轮数上限、maxRounds 硬顶保护（= 渲染器上限，防配置把提示词撑爆）、
 *       以及 tick/resume 的总长上限表（tick 窄 1200/宽 2400，resume 窄 2500/宽 3200）。
 * 运行：node plugins/dsh-genzai-sim-agi/scripts/test-memory-window.mjs
 */
import assert from 'node:assert/strict';
import {
  RECENT_WINDOW_DEFAULTS, RECENT_WINDOW_MAX_ROUNDS,
  normalizeRecentWindowConfig, recentWindowFor, recentWindowMaxChars,
} from '../../../src/memory-window.js';
import { RECENT_MEMORY_MAX_ROUNDS } from '../../../src/memory-digest.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

try {
  const min = 60_000;
  // 2026-12-08 12:00 本地（周三）；跨天用例再用次日 00:30。
  const now = new Date(2026, 11, 8, 12, 0, 0).getTime();
  const at = (minutesAgo) => now - minutesAgo * min;

  // ── 1. 间隔判定：119 / 120 / 121 分钟 ─────────────────────────────────
  const w119 = recentWindowFor({ lastPromptAt: at(119), now });
  const w120 = recentWindowFor({ lastPromptAt: at(120), now });
  const w121 = recentWindowFor({ lastPromptAt: at(121), now });
  ok(w119.mode === 'narrow', '间隔 119 分钟 = 窄窗', w119.mode);
  ok(w120.mode === 'wide', '间隔 120 分钟 = 宽窗（含边界）', w120.mode);
  ok(w121.mode === 'wide', '间隔 121 分钟 = 宽窗', w121.mode);
  ok(w119.limitChars === RECENT_WINDOW_DEFAULTS.narrowLimitChars, '窄窗字数用窄默认', String(w119.limitChars));
  ok(w119.maxRounds === RECENT_WINDOW_DEFAULTS.narrowMaxRounds, '窄窗轮数用窄默认', String(w119.maxRounds));
  ok(w120.limitChars === RECENT_WINDOW_DEFAULTS.wideLimitChars, '宽窗字数用宽默认', String(w120.limitChars));
  ok(w120.maxRounds === RECENT_WINDOW_DEFAULTS.wideMaxRounds, '宽窗轮数用宽默认', String(w120.maxRounds));
  ok(w120.gapMs === 120 * min, 'gapMs 回填真实间隔', String(w120.gapMs));
  ok(w120.reason === 'gap', '宽窗原因标 gap', w120.reason);
  ok(w119.reason === 'recent', '窄窗原因标 recent', w119.reason);

  // ── 2. 跨天：只隔 40 分钟但跨了本地日历天 → 宽 ────────────────────────
  const nextMorning = new Date(2026, 11, 9, 0, 30, 0).getTime();
  const overnight = recentWindowFor({ lastPromptAt: new Date(2026, 11, 8, 23, 50, 0).getTime(), now: nextMorning });
  ok(overnight.mode === 'wide', '跨天（只隔 40 分钟）也给宽窗', overnight.mode);
  ok(overnight.reason === 'crossed-day', '跨天原因标 crossed-day', overnight.reason);
  const sameDay = recentWindowFor({ lastPromptAt: new Date(2026, 11, 9, 0, 5, 0).getTime(), now: nextMorning });
  ok(sameDay.mode === 'narrow', '同一日历天且间隔短 = 窄窗', sameDay.mode);

  // ── 3. lastPromptAt 缺失 / 0 / 坏值 / 未来 ────────────────────────────
  const never = recentWindowFor({ lastPromptAt: 0, now });
  ok(never.mode === 'wide' && never.reason === 'no-last-prompt', '没有上次提示词 → 宽窗', `${never.mode}/${never.reason}`);
  ok(recentWindowFor({ now }).mode === 'wide', 'lastPromptAt 缺省 → 宽窗');
  ok(recentWindowFor({ lastPromptAt: null, now }).mode === 'wide', 'null → 宽窗');
  ok(recentWindowFor({ lastPromptAt: 'abc', now }).mode === 'wide', '坏字符串 → 宽窗');
  ok(recentWindowFor({ lastPromptAt: NaN, now }).mode === 'wide', 'NaN → 宽窗');
  const future = recentWindowFor({ lastPromptAt: now + 5 * min, now });
  ok(future.mode === 'narrow', '上次时间在未来（时钟漂移）→ 窄窗，不放宽', future.mode);
  const nowMissing = recentWindowFor({ lastPromptAt: Date.now() - 300 * min });
  ok(nowMissing.mode === 'wide', 'now 缺省不崩，按现在算');

  // ── 4. 配置缺省 / 覆盖 / 坏值 ────────────────────────────────────────
  const d = normalizeRecentWindowConfig({});
  ok(d.gapMinutes === 120, '缺省间隔 120 分钟', String(d.gapMinutes));
  ok(d.wideLimitChars === 1500, '缺省宽 1500 字');
  ok(d.narrowLimitChars === 300, '缺省窄 300 字');
  ok(d.narrowMaxRounds === 6, '缺省窄 6 轮');

  const custom = normalizeRecentWindowConfig({
    characterHome: { memory: { recent: { gapMinutes: 90, wideLimitChars: 1200, wideMaxRounds: 9, narrowLimitChars: 240, narrowMaxRounds: 4 } } },
  });
  ok(custom.gapMinutes === 90 && custom.wideLimitChars === 1200 && custom.wideMaxRounds === 9, '整份配置能读到 recent 覆盖值');
  ok(custom.narrowLimitChars === 240 && custom.narrowMaxRounds === 4, '窄窗覆盖值生效');
  const customWindow = recentWindowFor({ lastPromptAt: at(90), now, config: { characterHome: { memory: { recent: { gapMinutes: 90 } } } } });
  ok(customWindow.mode === 'wide', '自定义间隔 90 分钟在 90 分钟时进宽窗', customWindow.mode);

  const nested = normalizeRecentWindowConfig({ characterHome: { memory: { recent: { wide: { limitChars: 900, maxRounds: 5 }, narrow: { limitChars: 200, maxRounds: 3 } } } } });
  ok(nested.wideLimitChars === 900 && nested.wideMaxRounds === 5, '也认 recent.wide 嵌套写法');
  ok(nested.narrowLimitChars === 200 && nested.narrowMaxRounds === 3, '也认 recent.narrow 嵌套写法');

  const broken = normalizeRecentWindowConfig({
    characterHome: { memory: { recent: { gapMinutes: 'abc', wideLimitChars: -1, wideMaxRounds: 'x', narrowLimitChars: null, narrowMaxRounds: {} } } },
  });
  ok(broken.gapMinutes === 120 && broken.wideLimitChars === 1500, '坏字符串/负数回默认', JSON.stringify(broken));
  ok(broken.narrowLimitChars === 300 && broken.narrowMaxRounds === 6, 'null/对象也回默认');
  ok(normalizeRecentWindowConfig(null).gapMinutes === 120, 'config=null 不崩');
  ok(normalizeRecentWindowConfig('nope').wrap === undefined, 'config 是字符串也不崩');
  ok(normalizeRecentWindowConfig({ characterHome: { memory: { recent: 'x' } } }).gapMinutes === 120, 'recent 不是对象回默认');

  // ── 5. 字数 / 轮数上限（含 maxRounds 硬顶） ───────────────────────────
  const huge = normalizeRecentWindowConfig({
    characterHome: { memory: { recent: { gapMinutes: 1e9, wideLimitChars: 999999, wideMaxRounds: 999, narrowLimitChars: 999999, narrowMaxRounds: 999 } } },
  });
  ok(huge.gapMinutes <= 24 * 60, '间隔夹到 ≤1 天', String(huge.gapMinutes));
  ok(huge.wideLimitChars <= 6000 && huge.narrowLimitChars <= 2000, '字数夹到上限', `${huge.wideLimitChars}/${huge.narrowLimitChars}`);
  ok(huge.wideMaxRounds === RECENT_WINDOW_MAX_ROUNDS, '宽窗轮数夹到硬顶', String(huge.wideMaxRounds));
  ok(huge.narrowMaxRounds === RECENT_WINDOW_MAX_ROUNDS, '窄窗轮数夹到硬顶', String(huge.narrowMaxRounds));
  ok(RECENT_WINDOW_MAX_ROUNDS === RECENT_MEMORY_MAX_ROUNDS,
    '窗口硬顶 = 渲染器硬顶（两个常量必须一致）', `${RECENT_WINDOW_MAX_ROUNDS}/${RECENT_MEMORY_MAX_ROUNDS}`);
  ok(RECENT_WINDOW_MAX_ROUNDS <= 24, '硬顶不超过 24 轮（提示词不能被配置撑爆）', String(RECENT_WINDOW_MAX_ROUNDS));
  const tinyCfg = normalizeRecentWindowConfig({
    characterHome: { memory: { recent: { wideLimitChars: 1, wideMaxRounds: 0, narrowLimitChars: 1, narrowMaxRounds: 0.4 } } },
  });
  ok(tinyCfg.wideLimitChars === 200 && tinyCfg.narrowLimitChars === 80, '字数下限夹到 200/80', `${tinyCfg.wideLimitChars}/${tinyCfg.narrowLimitChars}`);
  ok(tinyCfg.wideMaxRounds === RECENT_WINDOW_DEFAULTS.wideMaxRounds, '轮数 0 视为配错，回默认', String(tinyCfg.wideMaxRounds));
  ok(tinyCfg.narrowMaxRounds === 1, '轮数小数夹到下限 1', String(tinyCfg.narrowMaxRounds));

  // ── 6. 宽窗一定要比窄窗宽（别把两档配反） ─────────────────────────────
  const win = recentWindowFor({ lastPromptAt: 0, now });
  ok(win.limitChars >= 300 && win.limitChars > RECENT_WINDOW_DEFAULTS.narrowLimitChars, '宽窗字数明显大于窄窗');
  ok(recentWindowMaxChars('tick', 'wide') === 2400, 'tick 宽窗总长 2400');
  ok(recentWindowMaxChars('tick', 'narrow') === 1200, 'tick 窄窗总长 1200');
  ok(recentWindowMaxChars('resume', 'wide') === 3200, 'resume 宽窗总长 3200');
  ok(recentWindowMaxChars('resume', 'narrow') === 2500, 'resume 窄窗总长 2500');
  ok(recentWindowMaxChars('nope', 'wide') === 2400, '未知 face 回 tick 的默认');
} catch (error) {
  failures += 1;
  console.error('❌ 测试抛错：', error);
}

if (failures) {
  console.error(`\n❌ test-memory-window 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-memory-window 通过');
