// P23：relay ask 到 90 秒——取消 ask、退出接管、信箱留言；B站 ask 不受影响。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSubsystemRoutes } from '../src/bridge/routes/subsystems.js';
import { issuePrincipalToken, principalForKey } from '../src/subsystems/principal.js';
import {
  createCommand, dispatchCommand, readCommands, commandsPath,
} from '../src/subsystems/commands.js';
import { readRelayTakeover } from '../src/relay-takeover.js';
import { listMailbox } from '../src/subsystems/mailbox.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

function makeOld(dir, id, ms) {
  const file = commandsPath(dir);
  const store = JSON.parse(fs.readFileSync(file, 'utf8'));
  const item = store.items.find((entry) => entry.id === id);
  item.createdAt = new Date(Date.now() - ms).toISOString();
  fs.writeFileSync(file, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-qq-relay-timeout-'));
const stateDir = path.join(tmp, 'state');
fs.mkdirSync(stateDir, { recursive: true });
try {
  const mainToken = issuePrincipalToken(tmp, 'main');
  const qqToken = 'qq-fake-token';
  const cfg = { ownerQQ: '10001', subsystems: { main: { enabled: true }, qq: { enabled: true } } };
  const routes = createSubsystemRoutes({
    readBody: async (req) => (typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {})),
    readCurrentCharacter: () => ({ id: 'c1', name: '测试' }),
    currentCharacterDir: () => tmp,
    principalFor: (key, token) => principalForKey(key, token, {
      characterDir: tmp,
      qqTokenOk: (k, t) => k === 'private:10001' && t === qqToken,
    }),
    getCfg: () => cfg,
    stateDir,
  });
  const responses = [];
  const sendJson = (body, status = 200) => responses.push({ body, status });
  const last = () => responses[responses.length - 1];
  const url = () => ({ searchParams: new URLSearchParams() });

  const created = createCommand(tmp, {
    target: 'main', kind: 'ask', goal: '主人问：在吗', question: '主人问：在吗',
    payload: { kind: 'takeover', platform: 'qq', key: 'private:10001', owner: '主人', takeover: true },
  }, { by: 'qq', characterId: 'c1' });
  dispatchCommand(tmp, created.command.id, { by: 'qq' });
  makeOld(tmp, created.command.id, 95_000);

  await routes.command({
    method: 'POST', headers: { 'x-agent-token': mainToken },
    body: { key: 'subsystem:main', action: 'wait', id: created.command.id, timeoutMs: 5000 },
  }, {}, url(), sendJson);
  ok(last().status === 200 && last().body.relayUnreachable === true, '90 秒后返回 relayUnreachable', JSON.stringify(last()));
  ok(String(last().body.hint).includes('联系不上主循环了'), 'hint 要求说联系不上');
  const store = readCommands(tmp);
  ok(store.items.find((item) => item.id === created.command.id)?.state === 'cancelled', 'ask 已被 system 取消');
  const relay = readRelayTakeover(stateDir, { platform: 'qq', key: 'private:10001', characterId: 'c1' });
  ok(relay?.active === false && relay?.reason === 'unreachable', '接管状态退出/unreachable', JSON.stringify(relay));
  const mail = listMailbox(tmp, { to: 'main', status: 'unread' }).items;
  ok(mail.some((item) => String(item.text).includes('接不上')), '给主循环留了信');

  // B站 ask 不受 relay 90 秒影响：旧命令仍返回普通 timeout，不会被取消。
  const bili = createCommand(tmp, {
    target: 'main', kind: 'ask', goal: 'B站问：这轮结束了吗', question: 'B站问：这轮结束了吗',
    payload: { kind: 'takeover', platform: 'bili', key: 'bili', takeover: true },
  }, { by: 'bili', characterId: 'c1' });
  dispatchCommand(tmp, bili.command.id, { by: 'bili' });
  makeOld(tmp, bili.command.id, 95_000);
  await routes.command({
    method: 'POST', headers: { 'x-agent-token': mainToken },
    body: { key: 'subsystem:main', action: 'wait', id: bili.command.id, timeoutMs: 1000 },
  }, {}, url(), sendJson);
  ok(last().status === 200 && last().body.timeout === true && last().body.relayUnreachable === undefined, 'B站 ask 不走 relay 截止');
  ok(readCommands(tmp).items.find((item) => item.id === bili.command.id)?.state === 'planned', 'B站 ask 仍是 planned');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-qq-relay-timeout 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-qq-relay-timeout 通过');
