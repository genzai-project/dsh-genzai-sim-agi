// @domain main
// 本地时间：固定时间戳、时区偏移、非法时区回退。
import assert from 'node:assert/strict';
import {
  DEFAULT_TIMEZONE, resolveTimezone, localParts, localTimeBlock,
  formatLocal, localIso, localDay,
} from '../src/local-time.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const fixed = Date.parse('2026-11-15T07:23:35Z');
const p = localParts(fixed, 'Asia/Shanghai');
ok(p?.date === '2026-11-15', '日期按 +08:00', p?.date);
ok(p?.time === '15:23:35', '时间按 +08:00', p?.time);
ok(p?.offset === '+08:00', '偏移 +08:00', p?.offset);
ok(p?.weekday === '周日', '星期正确', p?.weekday);
ok(localTimeBlock(fixed, 'Asia/Shanghai').includes('2026-11-15 15:23:35 +08:00'), '时间块格式');
ok(formatLocal(fixed, 'Asia/Shanghai') === '2026-11-15 15:23:35 +08:00', 'formatLocal');
ok(localIso(fixed, 'Asia/Shanghai') === '2026-11-15T15:23:35+08:00', 'localIso');
ok(localDay(fixed, 'Asia/Shanghai') === '2026-11-15', 'localDay');

ok(resolveTimezone({ timezone: 'Nope/Nowhere' }) === DEFAULT_TIMEZONE, '非法时区回退');
ok(resolveTimezone({ timezone: 'UTC' }) === 'UTC', '合法时区保留');
ok(localParts(fixed, 'UTC')?.time === '07:23:35', 'UTC 对照');
ok(localParts('not-a-date') === null, '非法时间返回 null');

if (failures) {
  console.error(`\n❌ test-local-time 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-local-time 通过');
