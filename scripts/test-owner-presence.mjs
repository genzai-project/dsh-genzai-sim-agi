// @domain qq
// P18-R5：主人私聊在场状态——touch/read/TTL/角色隔离/损坏容错/清理。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  OWNER_PRESENCE_TTL_MS, ownerPresencePath, touchOwnerPresence, readOwnerPresence,
  isOwnerPresenceActive, clearExpiredOwnerPresence,
} from '../src/owner-presence.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-owner-presence-'));
const file = ownerPresencePath(tmp);
try {
  const now = Date.now();
  const touched = touchOwnerPresence(tmp, {
    platform: 'qq', key: 'private:10001', ownerId: '10001', characterId: 'c1', now,
  });
  ok(touched.ok === true, 'touch 成功', touched.error || '');
  ok(fs.existsSync(file), '状态文件落盘');
  const active = readOwnerPresence(tmp, { platform: 'qq', key: 'private:10001', characterId: 'c1', now: now + 1000 });
  ok(active?.ownerId === '10001' && active?.expiresAt === now + OWNER_PRESENCE_TTL_MS, '读到活跃条目');
  ok(isOwnerPresenceActive(tmp, { platform: 'qq', key: 'private:10001', characterId: 'c1', now: now + 1000 }) === true, 'isActive=true');

  ok(readOwnerPresence(tmp, { platform: 'qq', key: 'private:10001', characterId: 'c1', now: now + OWNER_PRESENCE_TTL_MS + 1 }) === null, '过期后读不到');
  ok(readOwnerPresence(tmp, { platform: 'qq', key: 'private:10001', characterId: 'c2', now: now + 1000 }) === null, '换角色读不到');
  ok(readOwnerPresence(tmp, { platform: 'qq', key: 'private:20002', characterId: 'c1', now: now + 1000 }) === null, '别的会话读不到');
  ok(readOwnerPresence(tmp, { platform: 'bili', key: 'bili', characterId: 'c1', now: now + 1000 }) === null, '别的平台读不到');

  // 损坏文件当空；touch 能重写
  fs.writeFileSync(file, '{bad json', 'utf8');
  ok(readOwnerPresence(tmp, { platform: 'qq', key: 'private:10001', characterId: 'c1', now: now + 1000 }) === null, '损坏文件当空');
  ok(touchOwnerPresence(tmp, { platform: 'qq', key: 'private:10001', ownerId: '10001', characterId: 'c1', now: now + 2000 }).ok === true, '损坏后可重写');
  ok(readOwnerPresence(tmp, { platform: 'qq', key: 'private:10001', characterId: 'c1', now: now + 3000 })?.at === now + 2000, '重写后读到新时间');

  // 清理过期
  const cleared = clearExpiredOwnerPresence(tmp, { characterId: 'c1', now: now + OWNER_PRESENCE_TTL_MS + 10_000 });
  ok(cleared.ok === true, '清理成功');
  ok(readOwnerPresence(tmp, { platform: 'qq', key: 'private:10001', characterId: 'c1', now: now + OWNER_PRESENCE_TTL_MS + 10_000 }) === null, '清理后读不到');

  // 空参数/无 stateDir 安全返回
  ok(touchOwnerPresence('', { platform: 'qq', key: 'x' }).ok === false, '无 stateDir 拒绝');
  ok(readOwnerPresence('', { platform: 'qq', key: 'x' }) === null, '无 stateDir 读空');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-owner-presence 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-owner-presence 通过');
