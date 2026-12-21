/**
 * @file src/bridge/routes/admin.js
 * @role 桥接管理面：presets / sessions / pending / whitelist / security
 * @exports createAdminRoutes
 */
import path from 'node:path';

export function createAdminRoutes(deps) {
  const {
    getCfg, getStateDirHardened, setStateDirHardened,
    api, unwrap, readBody, state, pending, STATE_DIR, ROOT, CONFIG_FILE = path.join(ROOT ?? '', 'config.json'),
    readConfigObject, atomicWriteJson, writeConfigFile = (f, o) => atomicWriteJson(f, o),
    normalizeOwnerQQ, normalizeAllowlist, selfUserId,
    reconcileSessionPolicies, log, manualDirCommand, hardenStateDirAcl,
    platform = process.platform,
  } = deps;

  return {
    async presets(req, res, url, sendJson) {
      let presets = [];
      try {
        const { presets: list } = unwrap(await api.agentPresets.list({}), 'agentPreset.list');
        presets = list.map((p) => ({ id: p.id, trust: p.trust ?? 'system' }));
      } catch {}
      sendJson({ presets });
    },

    sessions(req, res, url, sendJson) {
      const cfg = getCfg();
      const list = [];
      for (const [key, sessionId] of Object.entries(state.sessions)) {
        list.push({ key, sessionId, owner: key === `private:${String(cfg.ownerQQ ?? '')}` });
      }
      sendJson({ sessions: list });
    },

    pending(req, res, url, sendJson) {
      const list = [];
      for (const [key, p] of pending.entries()) {
        list.push({
          key,
          kind: p.kind,
          sessionId: p.sessionId,
          ...(p.kind === 'approval' ? { toolName: p.toolName, reason: p.reason, approvalId: p.approvalId } : {}),
          ...(p.kind === 'question' ? { questions: p.questions } : {})
        });
      }
      sendJson({ pending: list });
    },

    whitelistGet(req, res, url, sendJson) {
      const cfg = getCfg();
      sendJson({ allow: cfg.allow ?? { private: [], groups: [] }, deny: cfg.deny ?? { users: [], private: [], groups: [] }, ownerQQ: cfg.ownerQQ ?? null });
    },

    async whitelistPost(req, res, url, sendJson) {
      const cfg = getCfg();
      const body = await readBody(req);
      const toNum = (arr) => Array.isArray(arr) ? [...new Set(arr.map((x) => Number(String(x).trim())).filter((n) => Number.isFinite(n)))] : undefined;
      const configFile = CONFIG_FILE;
      const file = readConfigObject(configFile);
      const allow = {
        private: toNum(body.allow?.private) ?? (file.allow?.private ?? []),
        groups: toNum(body.allow?.groups) ?? (file.allow?.groups ?? [])
      };
      const deny = {
        users: toNum(body.deny?.users) ?? (file.deny?.users ?? []),
        private: toNum(body.deny?.private) ?? (file.deny?.private ?? []),
        groups: toNum(body.deny?.groups) ?? (file.deny?.groups ?? [])
      };
      let ownerQQ = cfg.ownerQQ ?? null;
      if (body.ownerQQ !== undefined) {
        try {
          ownerQQ = normalizeOwnerQQ(body.ownerQQ);
        } catch (error) {
          sendJson({ ok: false, error: error?.message ?? 'ownerQQ 无效' }, 400);
          return;
        }
      }
      const normalized = normalizeAllowlist({ allow, ownerQQ, selfUserId });
      allow.private = normalized.allow.private;
      allow.groups = normalized.allow.groups;
      file.allow = allow;
      file.deny = deny;
      file.ownerQQ = ownerQQ;
      writeConfigFile(configFile, file);
      cfg.allow = { private: allow.private, groups: allow.groups };
      cfg.deny = { users: deny.users, private: deny.private, groups: deny.groups };
      cfg.ownerQQ = ownerQQ;
      reconcileSessionPolicies();
      log(`控制台：白名单已更新（群: ${allow.groups.join(',') || '无'}，私聊: ${allow.private.join(',') || '无'}，黑名单人: ${deny.users.join(',') || '无'}，管理员: ${ownerQQ ?? '未设置'}）`);
      sendJson({ ok: true, allow, deny, ownerQQ, warnings: normalized.warnings });
    },

    securityGet(req, res, url, sendJson) {
      const cfg = getCfg();
      sendJson({
        security: cfg.security ?? { interceptNotify: true },
        stateDir: {
          hardened: getStateDirHardened(),
          path: STATE_DIR,
          manualCommand: platform === 'win32' ? manualDirCommand(STATE_DIR) : `chmod 700 "${STATE_DIR}"`
        }
      });
    },

    async securityPost(req, res, url, sendJson) {
      const cfg = getCfg();
      const body = await readBody(req);
      if (body.rehardenStateDir === true) {
        setStateDirHardened(null);
        hardenStateDirAcl();
        sendJson({ ok: getStateDirHardened() === true, hardened: getStateDirHardened(), path: STATE_DIR });
        return;
      }
      const configFile = CONFIG_FILE;
      const file = readConfigObject(configFile);
      const next = { ...(file.security ?? {}), ...body };
      if (typeof next.interceptNotify === 'boolean') next.interceptNotify = next.interceptNotify;
      else if (next.interceptNotify !== undefined) next.interceptNotify = Boolean(next.interceptNotify);
      file.security = next;
      writeConfigFile(configFile, file);
      cfg.security = { ...(cfg.security ?? {}), ...next };
      log(`控制台：安全拦截通知已更新（interceptNotify=${cfg.security.interceptNotify}）`);
      sendJson({ ok: true, security: cfg.security });
    },
  };
}
