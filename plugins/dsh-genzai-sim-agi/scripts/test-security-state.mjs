// 安全模式的落盘与审计（P15-R1）。
//
// 全部在系统临时目录里跑：DSH_HOME / SURFCORE_ROOT 指向 tmp，
// 绝不碰真实的 ~/.dsh/surfcore 与项目 state/。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-security-state-'));
process.env.DSH_HOME = tmp;
process.env.SURFCORE_ROOT = tmp;
process.env.SURFCORE_BILI_CONFIG = path.join(tmp, 'surfcore', 'bili.config.json');

// paths.js 用「config.json + src/bridge.js」认仓库根，两个都要造，否则会回落到真实仓库。
fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
fs.writeFileSync(path.join(tmp, 'src', 'bridge.js'), '// fixture\n', 'utf8');
fs.writeFileSync(path.join(tmp, 'config.json'), '{"ownerQQ":"10001"}\n', 'utf8');
fs.mkdirSync(path.join(tmp, 'surfcore'), { recursive: true });

const state = await import('../lib/security-state.js');

const MODE = path.join(tmp, 'state', 'security-mode.json');
const EVENTS = path.join(tmp, 'state', 'security-events.jsonl');

// ── 默认值：文件不存在也能读 ──────────────────────────────────────────────
const initial = state.readMode();
ok(initial.developerMode.enabled === false, '默认不开开发者模式');
ok(initial.exposureAck.until === 0, '默认没有临时放行');
ok(!fs.existsSync(MODE), '只读不会创建文件');

// ── 开启开发者模式：写文件 + 记事件 ──────────────────────────────────────
const on = state.setDeveloperMode({ enabled: true, note: '调手机端', at: Date.UTC(2026, 10, 21, 12, 0, 0) });
ok(on.developerMode.enabled === true, '开启后 mode 里是 true');
ok(on.developerMode.note === '调手机端', '理由落盘');
ok(typeof on.developerMode.enabledAt === 'string' && on.developerMode.enabledAt.startsWith('2026-11-21'), '记了开启时间');
ok(fs.existsSync(MODE), '模式文件已创建');
ok(fs.existsSync(EVENTS), '事件文件已创建');
const events1 = state.eventsTail(10);
ok(events1.length === 1 && events1[0].action === 'dev-mode-on', '事件里有 dev-mode-on');
ok(events1[0].note === '调手机端', '事件里带理由');
assert.equal(state.readMode().developerMode.enabled, true, '读回来仍是开启');

// 文件里不能出现临时文件残留（原子写）
const leftovers = fs.readdirSync(path.dirname(MODE)).filter((name) => name.includes('.tmp-'));
ok(leftovers.length === 0, `原子写不留临时文件：${leftovers.join(',')}`);

// ── 理由太短：拒绝，且不能改动原文件 ─────────────────────────────────────
const beforeBad = fs.readFileSync(MODE, 'utf8');
let badCode = '';
try { state.setDeveloperMode({ enabled: true, note: '短' }); } catch (error) { badCode = error.code || ''; }
ok(badCode === 'DEV_MODE_NOTE_REQUIRED', `理由太短被拒（${badCode}）`);
ok(fs.readFileSync(MODE, 'utf8') === beforeBad, '被拒时不改动模式文件');

// ── 关闭：enabledAt 归 null，事件继续追加 ────────────────────────────────
const off = state.setDeveloperMode({ enabled: false, note: '开发完了' });
ok(off.developerMode.enabled === false, '关闭生效');
ok(off.developerMode.enabledAt === null, '关闭后没有开启时间');
const events2 = state.eventsTail(10);
ok(events2.length === 2 && events2[1].action === 'dev-mode-off', '事件里追加 dev-mode-off');

// ── 临时放行：until 按小时算 ─────────────────────────────────────────────
const now = Date.UTC(2026, 10, 21, 12, 0, 0);
const ack = state.setExposureAck({ hours: 2, note: '看一眼页面', at: now });
ok(ack.exposureAck.until === now + 2 * 60 * 60 * 1000, 'until = 现在 + 小时数');
ok(ack.exposureAck.hours === 2, '小时数落盘');
ok(state.eventsTail(10).some((e) => e.action === 'exposure-ack'), '事件里有 exposure-ack');

let ackCode = '';
try { state.setExposureAck({ hours: 999, note: '太久' }); } catch (error) { ackCode = error.code || ''; }
ok(ackCode === 'EXPOSURE_ACK_RANGE', `超上限被拒（${ackCode}）`);

let ackNote = '';
try { state.setExposureAck({ hours: 1, note: '' }); } catch (error) { ackNote = error.code || ''; }
ok(ackNote === 'EXPOSURE_ACK_NOTE_REQUIRED', `没理由被拒（${ackNote}）`);

// ── 事件尾巴：新的在后、limit 生效、坏行跳过 ─────────────────────────────
for (let i = 0; i < 5; i += 1) state.recordEvent({ action: `probe-${i}`, note: `第 ${i} 条` });
const tail = state.eventsTail(3);
ok(tail.length === 3, 'limit 生效');
ok(tail[2].action === 'probe-4', '最新的在最后');
fs.appendFileSync(EVENTS, '{坏行}\n', 'utf8');
const afterBad = state.eventsTail(10);
ok(afterBad.length >= 1 && afterBad[afterBad.length - 1].action === 'probe-4', '坏行被跳过，最后一条有效事件仍能读到');

// ── 事件字段清洗：超长理由截断、meta 键/值收敛 ───────────────────────────
state.recordEvent({
  action: 'sanitize',
  note: 'x'.repeat(500),
  meta: { ok: 1, bad: { nested: true }, '非法 键!': 'v', note: 'y'.repeat(400), a: 'b', c: 'd', e: 'f', g: 'h', i: 'j' },
});
const last = state.eventsTail(1)[0];
ok(last.note.length <= 200, '理由截断到 200 字');
ok(Object.keys(last.meta).length <= 8, 'meta 最多 8 个键');
ok(Object.values(last.meta).every((v) => ['string', 'number', 'boolean'].includes(typeof v)), 'meta 值只留基础类型');
ok(!('非法 键!' in last.meta), '非法键名被丢弃');

// ── 路径脱敏 ────────────────────────────────────────────────────────────
ok(/^(%USERPROFILE%|\$DSH_HOME|\$GENZAI_DATA|\$GENZAI_PROGRAM)/.test(state.modePathMasked()), '模式路径已脱敏');
ok(!state.eventsPathMasked().includes(tmp), '事件路径不含真实临时目录');

// ── 模板坏文件：读回来必须仍是默认值，不能崩 ─────────────────────────────
fs.writeFileSync(MODE, '{不是 JSON', 'utf8');
state.resetSecurityStateCache();
const broken = state.readMode();
ok(broken.developerMode.enabled === false && broken.exposureAck.until === 0, '坏文件收敛成默认值');

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`✅ test-security-state：${passed} 项断言通过`);
