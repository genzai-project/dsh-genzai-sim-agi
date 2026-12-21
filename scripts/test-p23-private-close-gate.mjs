// P23-R4：私聊收尾护栏——主人刚说完/刚开话题时不许 close；明确道别/过 2 分钟才放开。
import {
  PRIVATE_CLOSE_MIN_IDLE_MS, normalizeClosureConfig, closeGate, closurePromptBlock,
} from '../src/conversation-closure.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const cfg = normalizeClosureConfig({});
ok(cfg.privateCloseMinIdleMs === PRIVATE_CLOSE_MIN_IDLE_MS && PRIVATE_CLOSE_MIN_IDLE_MS === 120000, '默认私聊护栏 2 分钟');

function assessment(overrides = {}) {
  return {
    kind: 'private',
    verdict: 'close',
    score: 0.8,
    signals: {
      lastOtherKind: 'substantive',
      lastSelfKind: 'ack',
      ownIntent: 0.1,
      theirIntent: 0.2,
      topicClosure: 0.85,
      fatigue: 0.1,
      openLoops: 0,
      explicitEnd: false,
      directAddress: true,
      awaitingTheirAnswer: false,
      turns: 2,
      sinceLastOtherMs: 30000,
      sinceLastSelfMs: 5000,
      thoughtCount: 0,
      pendingQuestionCount: 0,
      ...overrides,
    },
  };
}

const soon = closeGate(assessment(), {}, { kind: 'private' });
ok(soon.blocked === true && soon.reason === 'private-too-soon', '刚说完 30 秒 → 拦住', JSON.stringify(soon));
ok(String(soon.error).includes('2 分钟') && soon.nextStep === 'wait', '错误里给出 2 分钟/下一步 wait');
ok(soon.retryAfterMs > 0, '给出 retryAfterMs');

const later = closeGate(assessment({ sinceLastOtherMs: 130000 }), {}, { kind: 'private' });
ok(later.blocked === false, '超过 2 分钟 → 放行');

const bye = closeGate(assessment({ explicitEnd: true }), {}, { kind: 'private' });
ok(bye.blocked === false, '明确道别 → 立即放行');

const group = closeGate(assessment(), {}, { kind: 'group' });
ok(group.blocked === false, '群聊不受私聊护栏影响');

const off = closeGate(assessment(), { privateCloseMinIdleMs: 0 }, { kind: 'private' });
ok(off.blocked === false, '可配置关闭护栏');

const open = closeGate(assessment({ awaitingTheirAnswer: true }), {}, { kind: 'private' });
ok(open.blocked === true && open.reason === 'open-question', '未答提问优先拦');

const prompt = closurePromptBlock(assessment(), { record: null, now: Date.now(), config: {} });
ok(prompt === '', '私聊刚说完不注入收尾块（护栏静默）');
const promptLater = closurePromptBlock(assessment({ sinceLastOtherMs: 130000 }), { record: null, now: Date.now(), config: {} });
ok(promptLater.includes('【对话收尾判断】'), '超过 2 分钟正常注入收尾块');

if (failures) {
  console.error(`\n❌ test-p23-private-close-gate 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p23-private-close-gate 通过');
