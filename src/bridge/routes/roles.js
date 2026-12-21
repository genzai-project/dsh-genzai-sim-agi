/**
 * @file src/bridge/routes/roles.js
 * @role 桥接人格（roles/）管理：当前角色/静默模式/列表/内容/上限/增删改
 * @exports createRoleRoutes
 */
import fs from 'node:fs';
import path from 'node:path';

export function createRoleRoutes(deps) {
  const {
    getCfg, readBody, ROOT, STATE_DIR, CONFIG_FILE = path.join(ROOT ?? '', 'config.json'),
    readRoleState, writeRoleState, sanitizeRoleName, roleSummaries,
    validateRoleName, validateRoleContent, roleFilePath, readRoleContent, writeRoleContent,
    roleWarnings,
    roleCharStats, roleSectionReport, applyRoleInjectLimit,
    ROLE_NAME_MAX, ROLE_CONTENT_MAX_BYTES,
    getRoleInjectMaxChars, setRoleInjectMaxChars,
    readConfigObject, atomicWriteJson, writeConfigFile = (f, o) => atomicWriteJson(f, o), log,
  } = deps;

  return {
    async role(req, res, url, sendJson) {
      const body = await readBody(req);
      const rs = readRoleState();
      if (body.role && typeof body.role === 'string') {
        const name = sanitizeRoleName(body.role);
        if (!fs.existsSync(path.join(ROOT, 'roles', name + '.md'))) {
          sendJson({ ok: false, error: `角色「${name}」不存在（roles/${name}.md）` }, 400);
          return;
        }
        writeRoleState(name, rs.mode);
        log(`控制台：角色已设置为 ${name}`);
        sendJson({ ok: true, role: name });
      } else {
        writeRoleState(null, rs.mode);
        log('控制台：角色已清除');
        sendJson({ ok: true, role: null });
      }
    },

    async roleMode(req, res, url, sendJson) {
      const body = await readBody(req);
      const rs = readRoleState();
      const mode = body.mode === 'silent' ? 'silent' : 'active';
      writeRoleState(rs.role, mode);
      log(`控制台：静默模式 ${mode === 'silent' ? '开启' : '关闭'}`);
      sendJson({ ok: true, roleMode: mode });
    },

    roles(req, res, url, sendJson) {
      const rs = readRoleState();
      const summaries = roleSummaries();
      sendJson({
        roles: summaries.map((role) => role.name),
        summaries,
        current: rs.role ?? null,
        limits: { nameMax: ROLE_NAME_MAX, contentMaxBytes: ROLE_CONTENT_MAX_BYTES, injectMaxChars: getRoleInjectMaxChars() },
      });
    },

    async rolesContent(req, res, url, sendJson) {
      let name;
      try { name = validateRoleName(url.searchParams.get('name')); } catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
      if (!fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」不存在` }, 404); return; }
      const content = readRoleContent(name);
      sendJson({
        ok: true,
        name,
        content,
        chars: content.length,
        bytes: Buffer.byteLength(content, 'utf8'),
        warnings: roleWarnings(content),
        limits: { injectMaxChars: getRoleInjectMaxChars() },
        stats: roleCharStats(content),
        sections: { v1: roleSectionReport(content, 'v1'), v2: roleSectionReport(content, 'v2') },
      });
    },

    async rolesLimit(req, res, url, sendJson) {
      const body = await readBody(req);
      const next = applyRoleInjectLimit(body.maxInjectChars);
      const configFile = CONFIG_FILE;
      const file = readConfigObject(configFile);
      file.role = { ...(file.role ?? {}), maxInjectChars: next };
      writeConfigFile(configFile, file);
      const cfg = getCfg();
      cfg.role = { ...(cfg.role ?? {}), maxInjectChars: next };
      setRoleInjectMaxChars(next);
      log(`控制台：人格注入上限已设为 ${next} 字符（下一条消息生效）`);
      sendJson({ ok: true, maxInjectChars: next, limits: { injectMaxChars: next } });
    },

    async rolesCreate(req, res, url, sendJson) {
      const body = await readBody(req);
      let name; let content;
      try { name = validateRoleName(body.name); content = validateRoleContent(body.content); }
      catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
      if (fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」已存在` }, 400); return; }
      writeRoleContent(name, content);
      log(`控制台：创建人格「${name}」（${content.length} 字符）`);
      sendJson({ ok: true, role: name, warnings: roleWarnings(content) });
    },

    async rolesUpdate(req, res, url, sendJson) {
      const body = await readBody(req);
      let name; let content;
      try { name = validateRoleName(body.name); content = validateRoleContent(body.content); }
      catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
      if (!fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」不存在` }, 404); return; }
      writeRoleContent(name, content);
      log(`控制台：更新人格「${name}」（${content.length} 字符）`);
      sendJson({ ok: true, role: name, chars: content.length, warnings: roleWarnings(content) });
    },

    async rolesRename(req, res, url, sendJson) {
      const body = await readBody(req);
      let from; let to;
      try { from = validateRoleName(body.from); to = validateRoleName(body.to); }
      catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
      if (from === to) { sendJson({ ok: true, role: to, renamed: false }); return; }
      if (!fs.existsSync(roleFilePath(from))) { sendJson({ ok: false, error: `人格「${from}」不存在` }, 404); return; }
      if (fs.existsSync(roleFilePath(to))) { sendJson({ ok: false, error: `人格「${to}」已存在` }, 400); return; }
      fs.renameSync(roleFilePath(from), roleFilePath(to));
      const rs = readRoleState();
      const switched = rs.role === from;
      if (switched) writeRoleState(to, rs.mode);
      log(`控制台：人格重命名「${from}」→「${to}」${switched ? '（当前启用中，已跟随切换）' : ''}`);
      sendJson({ ok: true, role: to, renamed: true, currentFollowed: switched });
    },

    async rolesDelete(req, res, url, sendJson) {
      const body = await readBody(req);
      let name;
      try { name = validateRoleName(body.name); } catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
      if (!fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」不存在` }, 404); return; }
      const trashDir = path.join(STATE_DIR, 'role-trash');
      fs.mkdirSync(trashDir, { recursive: true });
      const trash = path.join(trashDir, `${name}.${new Date().toISOString().replace(/[:.]/g, '-')}.md`);
      fs.renameSync(roleFilePath(name), trash);
      const rs = readRoleState();
      const cleared = rs.role === name;
      if (cleared) writeRoleState(null, rs.mode);
      log(`控制台：删除人格「${name}」（已移到回收站 ${trash}）${cleared ? '，已同时清除当前人格' : ''}`);
      sendJson({ ok: true, deleted: name, clearedCurrent: cleared, trash });
    },
  };
}
