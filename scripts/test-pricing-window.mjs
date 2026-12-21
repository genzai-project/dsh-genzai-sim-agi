#!/usr/bin/env node
// @domain dsh-model,bridge
/**
 * test-pricing-window.mjs —— 峰谷（错峰计价）纯逻辑门禁（P62-R7）。
 *
 * 口径来源：DeepSeek 官方价格页 https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
 *   · 高峰 = 北京时间 周一至周五 09:00–12:00、14:00–18:00；其余（夜间/周末/法定节假日）空闲半价。
 *   · 节假日只能在配置 `pricing.peak.holidays` 维护，默认空；没列出来的日期按普通工作日算
 *     （节假日未知时宁可按高峰，不少算折扣）。
 *
 * 钉住的事：
 *  1. 四个边界（09:00 / 12:00 / 14:00 / 18:00）左闭右开：09:00、14:00 算高峰，12:00、18:00 已算空闲；
 *  2. 周末整天空闲；配置里的节假日整天空闲；
 *  3. 手动覆盖 peak/offpeak 优先于规则，覆盖值非法时回到自动；
 *  4. 其他 provider 没规则时 `peak:false, known:false, discount:null`（不假装半价）；配了窗口就按窗口；
 *  5. 纯逻辑：不读盘、不联网、不写文件。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEEPSEEK_PEAK_WINDOWS, PEAK_DISCOUNT, PEAK_FULL_PRICE, PEAK_OVERRIDES, PEAK_TIME_ZONE,
  normalizeHolidays, normalizePeakOverride, normalizePeakWindows, parseHm, peakWindowFor,
} from '../src/pricing-window.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
let checks = 0;
const ok = (cond, message) => {
  checks += 1;
  assert.ok(cond, message);
};
const eq = (actual, expected, message) => {
  checks += 1;
  assert.deepEqual(actual, expected, message);
};
// 本地时间构造：实现按主机本地时间判定（本项目主机 Asia/Shanghai）。
const at = (year, month, day, hour, minute = 0) => new Date(year, month - 1, day, hour, minute, 0, 0);
const deepseekPeak = (now, config = null) => peakWindowFor({ provider: 'deepseek', now, config });

// ── 1. 时间解析 / 归一化 ────────────────────────────────────────────────────
ok(parseHm('09:00') === 540, 'parseHm 09:00 → 540');
ok(parseHm('9:00') === 540, 'parseHm 允许一位小时');
ok(parseHm('24:00') === 1440, 'parseHm 允许 24:00 当结束点');
ok(parseHm('25:00') === null && parseHm('12:60') === null && parseHm('noon') === null, 'parseHm 拒绝非法时间');
eq(normalizePeakWindows([{ start: '14:00', end: '18:00' }, { start: '09:00', end: '12:00' }]).map((w) => `${w.start}-${w.end}`),
  ['09:00-12:00', '14:00-18:00'], 'normalizePeakWindows 按开始时间排序并输出 HH:MM');
eq(normalizePeakWindows(['22:00-23:00', '10:00-11:00']).map((w) => `${w.start}-${w.end}`),
  ['10:00-11:00', '22:00-23:00'], 'normalizePeakWindows 接受字符串窗口');
ok(normalizePeakWindows([{ start: '12:00', end: '12:00' }, { start: 'bad', end: '18:00' }, {}]).length === 0,
  'normalizePeakWindows 丢弃空/倒置/非法窗口');
eq(normalizeHolidays(['2026-12-10', '2026-12-10', 'bad', '2026-13-01']), ['2026-12-10'], 'normalizeHolidays 去重并丢弃非法日期');
ok(PEAK_OVERRIDES.join('|') === '|peak|offpeak', 'PEAK_OVERRIDES 只有自动/peak/offpeak');
ok(normalizePeakOverride('offpeak') === 'offpeak' && normalizePeakOverride(' PEak ') === 'peak', 'normalizePeakOverride 大小写不敏感');
ok(normalizePeakOverride('auto') === '' && normalizePeakOverride(null) === '', 'normalizePeakOverride 非法规避回自动');

// ── 2. DeepSeek 默认窗口：工作日四边界（2026-12-10 是周四）─────────────────
{
  const early = deepseekPeak(at(2026, 12, 10, 8, 59));
  ok(early.peak === false && early.reason === 'outside-window' && early.discount === PEAK_DISCOUNT,
    '08:59 空闲（半价）');
  ok(early.source === 'default' && early.known === true && early.label === '空闲（半价）', '默认规则来源 = default、known=true');

  const start = deepseekPeak(at(2026, 12, 10, 9, 0));
  ok(start.peak === true && start.reason === 'peak-window', '09:00 整算高峰（左闭）');
  eq(start.window, { start: '09:00', end: '12:00' }, '09:00 命中第一段窗口');
  ok(start.discount === PEAK_FULL_PRICE && start.label === '高峰' && start.provider === 'deepseek', '高峰是全价');

  ok(deepseekPeak(at(2026, 12, 10, 11, 59)).peak === true, '11:59 仍是高峰');
  const noon = deepseekPeak(at(2026, 12, 10, 12, 0));
  ok(noon.peak === false && noon.reason === 'outside-window' && noon.window === null, '12:00 整已算空闲（右开）');
  ok(deepseekPeak(at(2026, 12, 10, 13, 0)).peak === false, '午休 13:00 空闲');

  const pm = deepseekPeak(at(2026, 12, 10, 14, 0));
  ok(pm.peak === true, '14:00 整算高峰');
  eq(pm.window, { start: '14:00', end: '18:00' }, '14:00 命中第二段窗口');
  ok(deepseekPeak(at(2026, 12, 10, 17, 59)).peak === true, '17:59 仍是高峰');
  const evening = deepseekPeak(at(2026, 12, 10, 18, 0));
  ok(evening.peak === false && evening.reason === 'outside-window', '18:00 整已算空闲（右开）');
  ok(deepseekPeak(at(2026, 12, 10, 23, 30)).peak === false, '深夜空闲（半价）');
}

// ── 3. 周末整天空闲 ────────────────────────────────────────────────────────
{
  const sat = deepseekPeak(at(2026, 12, 12, 10, 0));
  ok(sat.peak === false && sat.reason === 'weekend' && sat.discount === PEAK_DISCOUNT, '周六 10:00 空闲（周末）');
  ok(deepseekPeak(at(2026, 12, 13, 15, 0)).reason === 'weekend', '周日 15:00 也按周末');
  ok(deepseekPeak(at(2026, 12, 12, 10, 0), { pricing: { peak: { holidays: [] } } }).reason === 'weekend',
    '节假日列表为空时周末仍按周末（不误判成高峰）');
}

// ── 4. 节假日配置（整天空闲）───────────────────────────────────────────────
{
  const config = { pricing: { peak: { holidays: ['2026-12-10'] } } };
  const holiday = deepseekPeak(at(2026, 12, 10, 10, 0), config);
  ok(holiday.peak === false && holiday.reason === 'holiday' && holiday.discount === PEAK_DISCOUNT, '配置里的节假日整天空闲');
  ok(holiday.source === 'default', '只配 holidays、没配窗口时窗口仍来自内置规则（source=default）');
  ok(deepseekPeak(at(2026, 12, 10, 10, 0), { pricing: { peak: { peakWindows: ['08:00-19:00'], holidays: ['2026-12-10'] } } }).reason === 'holiday',
    '节假日优先于配置窗口（配了窗口也整天空闲）');
  const nextDay = deepseekPeak(at(2026, 12, 11, 10, 0), config);
  ok(nextDay.peak === true, '节假日列表之外的日期仍按工作日窗口（12-11 周五 10:00 高峰）');
  // 空列表 = 按工作日窗口算（保守，不猜节假日）
  ok(deepseekPeak(at(2026, 12, 10, 10, 0), { pricing: { peak: { holidays: [] } } }).source === 'default',
    '节假日列表为空时按内置工作日窗口（source=default）');
}

// ── 5. 手动覆盖 ────────────────────────────────────────────────────────────
{
  const forcedPeak = deepseekPeak(at(2026, 12, 12, 10, 0), { pricing: { peak: { override: 'peak' } } });
  ok(forcedPeak.peak === true && forcedPeak.source === 'override' && forcedPeak.reason === 'manual-peak',
    'override=peak 时周末也强制高峰');
  ok(forcedPeak.discount === PEAK_FULL_PRICE && forcedPeak.window === null && forcedPeak.label === '高峰',
    '强制高峰：全价、无窗口');
  const forcedOff = deepseekPeak(at(2026, 12, 10, 10, 0), { pricing: { peak: { override: 'offpeak' } } });
  ok(forcedOff.peak === false && forcedOff.source === 'override' && forcedOff.reason === 'manual-offpeak',
    'override=offpeak 时工作日高峰也强制空闲');
  ok(forcedOff.discount === PEAK_DISCOUNT, '强制空闲 = 半价');
  const auto = deepseekPeak(at(2026, 12, 10, 10, 0), { pricing: { peak: { override: 'whatever' } } });
  ok(auto.source === 'default' && auto.peak === true, '非法 override 回到自动规则');
}

// ── 6. 其他 provider：没规则不假装半价；配了窗口按窗口 ─────────────────────
{
  const none = peakWindowFor({ provider: 'my-relay', now: at(2026, 12, 10, 10, 0), config: null });
  ok(none.peak === false && none.known === false && none.source === 'none' && none.reason === 'no-rules',
    '其他 provider 没规则：peak=false、known=false、source=none');
  ok(none.discount === null && none.window === null && none.label === '', '没规则时 discount=null（不假装半价）');

  const windows = { pricing: { peak: { provider: 'my-relay', peakWindows: [{ start: '10:00', end: '11:00' }] } } };
  const hit = peakWindowFor({ now: at(2026, 12, 10, 10, 30), config: windows });
  ok(hit.peak === true && hit.source === 'config' && hit.provider === 'my-relay', '配置窗口命中 → 高峰，来源 config');
  eq(hit.window, { start: '10:00', end: '11:00' }, '返回命中的窗口');
  ok(peakWindowFor({ now: at(2026, 12, 10, 11, 0), config: windows }).peak === false, '窗口结束点算空闲');
  ok(peakWindowFor({ now: at(2026, 12, 10, 10, 30), config: windows, provider: 'deepseek' }).provider === 'deepseek',
    '显式 provider 参数优先于配置');
  // 直接传 pricing.peak 段也认（不要求整份配置）
  const section = { peakWindows: ['22:00-24:00'] };
  ok(peakWindowFor({ provider: 'relay', now: at(2026, 12, 10, 23, 30), config: section }).peak === true,
    '直接传 pricing.peak 段也认，24:00 结束点可用');
  ok(peakWindowFor({ provider: 'relay', now: at(2026, 12, 11, 0, 0), config: section }).peak === false, '24:00 之后空闲');
  // 配了非法窗口：DeepSeek 回到内置规则，其他 provider 视为没规则
  ok(peakWindowFor({ now: at(2026, 12, 10, 10, 0), config: { pricing: { peak: { peakWindows: ['bad'] } } } }).source === 'default',
    'DeepSeek 的非法窗口回内置规则');
  ok(peakWindowFor({ provider: 'relay', now: at(2026, 12, 10, 10, 0), config: { pricing: { peak: { peakWindows: ['bad'] } } } }).known === false,
    '其他 provider 的非法窗口 = 没规则');
}

// ── 7. 输入健壮性 / 口径常量 ───────────────────────────────────────────────
{
  ok(PEAK_TIME_ZONE === 'Asia/Shanghai', '口径时区写明 Asia/Shanghai');
  eq(DEEPSEEK_PEAK_WINDOWS.map((w) => `${w.start}-${w.end}`), ['09:00-12:00', '14:00-18:00'], '内置两段窗口');
  ok(peakWindowFor({ now: at(2026, 12, 10, 10, 0) }).provider === 'deepseek', '默认 provider = deepseek');
  ok(peakWindowFor({ now: at(2026, 12, 10, 10, 0) }).getTime === undefined, '返回纯数据（不返回 Date）');
  const asDate = deepseekPeak(at(2026, 12, 10, 10, 0).getTime());
  ok(asDate.peak === true, 'now 接受数字时间戳');
  ok(deepseekPeak(NaN).known === false, '非法 now 不抛错，按无规则处理');
  ok(deepseekPeak(at(2026, 12, 10, 10, 0), { pricing: { peak: { provider: '' } } }).provider === 'deepseek',
    '空 provider 回 deepseek');
}

// ── 8. 纯逻辑：不读盘 / 不联网 ─────────────────────────────────────────────
{
  const source = fs.readFileSync(path.join(HERE, '..', 'src', 'pricing-window.js'), 'utf8');
  ok(!/from 'node:fs'|require\('fs'\)|readFileSync|writeFileSync/.test(source), '不读盘/不写盘');
  ok(!/fetch\(|https?\.request|node:http/.test(source), '不联网');
  ok(!/process\.env/.test(source), '不依赖环境变量（时区按主机本地时间，口径写文档）');
}

console.log(`✅ test-pricing-window 通过（${checks} 项；${PEAK_DISCOUNT} 半价 / 边界 09:00-12:00、14:00-18:00）`);
