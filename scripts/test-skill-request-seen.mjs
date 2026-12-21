// P27-R4：申请结果已读标记——按 requesterKey 隔离、重复标记幂等、过期裁剪。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  readSkillRequestSeen, markSkillRequestSeen, isSkillRequestSeen, seenKey,
} from '../src/skill-request-seen.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p27-seen-'));
let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { console.error(`❌ ${label} ${extra}`); process.exitCode = 1; }
}

try {
  ok(isSkillRequestSeen(readSkillRequestSeen(tmp), 'group:1', 'cmd-1') === false, '初始未读');
  const now = Date.now();
  const store = markSkillRequestSeen(tmp, 'group:1', ['cmd-1', 'cmd-2', 'cmd-1'], now);
  ok(isSkillRequestSeen(store, 'group:1', 'cmd-1') && isSkillRequestSeen(store, 'group:1', 'cmd-2'), '标记两条');
  ok(!isSkillRequestSeen(store, 'group:2', 'cmd-1'), '别的 key 看不到');
  ok(Object.keys(store.seen).length === 2, '重复 id 幂等');
  ok(seenKey('group:1', 'cmd-1') === 'group:1|cmd-1', 'key 格式');

  const again = markSkillRequestSeen(tmp, 'group:1', ['cmd-1'], now + 1000);
  ok(Object.keys(again.seen).length === 2, '再次标记不新增');

  // 过期：100 天前的标记会被裁掉
  const old = markSkillRequestSeen(tmp, 'group:1', ['cmd-old'], now - 100 * 24 * 60 * 60 * 1000);
  const after = markSkillRequestSeen(tmp, 'group:1', ['cmd-new'], now);
  ok(!Object.keys(after.seen).some((key) => key.endsWith('cmd-old')), '过期标记被裁');
  ok(Object.keys(after.seen).some((key) => key.endsWith('cmd-new')), '新标记保留');

  const file = path.join(tmp, 'skills', 'request-seen.json');
  ok(fs.existsSync(file), '落盘 request-seen.json');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (process.exitCode) console.error('\n❌ test-skill-request-seen 失败');
else console.log(`\n✅ test-skill-request-seen 通过（${passed} 项）`);
