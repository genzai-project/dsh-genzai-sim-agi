#!/usr/bin/env node
/** 第四刀：bridge admin 路由工厂（presets/sessions/pending/whitelist/security）。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAdminRoutes } from '../src/bridge/routes/admin.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-admin-'));
try {
  const configFile = path.join(dir, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({ allow: { private: [], groups: [] }, deny: { users: [], private: [], groups: [] } }));
  const calls = [];
  const sendJson = (body, status = 200) => calls.push({ body, status });
  const cfg = { ownerQQ: 10001, allow: { private: [10001], groups: [20002] }, deny: { users: [], private: [], groups: [] }, security: { interceptNotify: true } };
  let hardened = false;
  let nextBody = {};
  const routes = createAdminRoutes({
    getCfg: () => cfg,
    getStateDirHardened: () => hardened,
    setStateDirHardened: (v) => { hardened = v; },
    api: { agentPresets: { list: async () => ({ presets: [{ id: 'standard', trust: 'system' }] }) } },
    unwrap: (v) => v,
    readBody: async () => nextBody,
    state: { sessions: { 'group:20002': 's1', 'private:10001': 's2' } },
    pending: new Map([['private:10001', { kind: 'question', sessionId: 's2', questions: [] }]]),
    STATE_DIR: path.join(dir, 'state'), ROOT: dir,
    readConfigObject: (file) => JSON.parse(fs.readFileSync(file, 'utf8')),
    atomicWriteJson: (file, value) => fs.writeFileSync(file, JSON.stringify(value)),
    normalizeOwnerQQ: (v) => Number(v),
    normalizeAllowlist: ({ allow }) => ({ allow, warnings: [] }),
    selfUserId: 10001,
    reconcileSessionPolicies() {},
    log() {},
    manualDirCommand: (p) => `icacls "${p}"`,
    hardenStateDirAcl() { hardened = true; },
    platform: 'win32',
  });

  await routes.presets({}, {}, {}, sendJson);
  assert.equal(calls.pop().body.presets[0].id, 'standard');
  routes.sessions({}, {}, {}, sendJson);
  assert.equal(calls.pop().body.sessions.length, 2);
  routes.pending({}, {}, {}, sendJson);
  assert.equal(calls.pop().body.pending[0].kind, 'question');
  routes.whitelistGet({}, {}, {}, sendJson);
  assert.equal(calls.pop().body.ownerQQ, 10001);

  nextBody = { allow: { private: [10001, 10001], groups: [20002] }, deny: { users: [30003] }, ownerQQ: 10001 };
  await routes.whitelistPost({}, {}, {}, sendJson);
  const wl = calls.pop().body;
  assert.deepEqual(wl.allow.private, [10001]);
  assert.deepEqual(wl.deny.users, [30003]);

  routes.securityGet({}, {}, {}, sendJson);
  assert.equal(calls.pop().body.stateDir.manualCommand.includes('icacls'), true);
  nextBody = { interceptNotify: false };
  await routes.securityPost({}, {}, {}, sendJson);
  assert.equal(calls.pop().body.security.interceptNotify, false);
  nextBody = { rehardenStateDir: true };
  await routes.securityPost({}, {}, {}, sendJson);
  assert.equal(calls.pop().body.hardened, true);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log('✓ test-bridge-admin-routes');
