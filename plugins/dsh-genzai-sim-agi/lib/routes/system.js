import { readJsonObject } from '../plugin-utils.js';

/**
 * @file lib/routes/system.js
 * @role 预设代理 / 身份对齐 / 模式 / 安全中心 / 关于
 * @exports createSystemHandlers
 */
import fs from 'node:fs';
import path from 'node:path';

export function createSystemHandlers(deps) {
  const {
    API_PREFIX, json, readBody, callBridge, ctx, pluginLog,
    listLinks, listCandidates, alignStats, platforms,
    readTextFile, QQ_ALIGNMENT_BRIEF, BILI_ALIGNMENT_FILE,
    scanQqFeedForCandidates, scanBiliFeedForCandidates,
    addLink, updateLink, removeLink, approveCandidate, rejectCandidate,
    importAlignments, exportAlignments,
    unwrapSchemaValue, parseModeState,
    readQqConfig, saveQqConfig,
    securityReport, hardenSecrets, rebaselineIntegrity, archivePluginLog, securityRuntime, updates,
    QQBOT_ROOT, PLUGIN_ROOT, VERSION, pluginName, maskPath,
  } = deps;

  async function preset(req, res, url) {
    const suffix = url.pathname.slice(`${API_PREFIX}/preset`.length) || '/sim-prompt';
    const method = String(req.method || 'GET').toUpperCase();
    let body;
    if (method === 'POST') {
      try { body = JSON.parse(await readBody(req, 256 * 1024) || '{}'); } catch {
        json(res, 400, { ok: false, code: 'PRESET_BODY', error: '请求体不是合法 JSON', hint: '刷新页面后重试' });
        return;
      }
    }
    try {
      const remote = await callBridge(`/api/preset${suffix}${url.search}`, { method, body, timeoutMs: 15000 });
      if (!remote || remote.ok === false) {
        json(res, 502, {
          ok: false, code: 'PRESET_BRIDGE',
          error: remote?.error || 'QQ 桥接不可用',
          hint: '先启动 QQ 桥接，再保存群友版提示词；保存后需要重启 DSH 才会刷新已打开的会话',
        });
        return;
      }
      json(res, remote.status || 200, remote.data ?? {});
    } catch (error) {
      json(res, 502, { ok: false, code: 'PRESET_BRIDGE', error: String(error?.message ?? error), hint: '先启动 QQ 桥接，再重试' });
    }
  }

  async function align(req, res) {
    if (req.method === 'GET') {
      json(res, 200, {
        ok: true,
        labelsSupported: true,
        links: listLinks(),
        candidates: listCandidates(),
        stats: alignStats(),
        platforms: platforms.list(),
        briefs: {
          qqChars: readTextFile(QQ_ALIGNMENT_BRIEF).length,
          biliChars: readTextFile(BILI_ALIGNMENT_FILE).length,
        },
      });
      return;
    }
    const body = await readJsonObject(readBody, req);
    const action = String(body.action ?? '');
    if (action === 'add') { json(res, 200, { ok: true, link: addLink(body.link ?? body) }); return; }
    if (action === 'update') { json(res, 200, { ok: true, link: updateLink(String(body.id), body.link ?? body.patch ?? {}) }); return; }
    if (action === 'remove') { json(res, 200, { ok: true, ...removeLink(String(body.id)) }); return; }
    if (action === 'approve') { json(res, 200, { ok: true, link: approveCandidate(String(body.id), body.overrides ?? {}) }); return; }
    if (action === 'reject') { json(res, 200, { ok: true, ...rejectCandidate(String(body.id)) }); return; }
    if (action === 'scan') {
      const qq = scanQqFeedForCandidates({ maxMessages: 1200 });
      const bili = await scanBiliFeedForCandidates({ maxPages: 2 });
      json(res, 200, { ok: true, qq, bili, candidates: listCandidates() });
      return;
    }
    if (action === 'import') { json(res, 200, { ok: true, state: importAlignments(body.payload ?? body.data, { merge: body.merge !== false }) }); return; }
    if (action === 'export') { json(res, 200, { ok: true, ...exportAlignments() }); return; }
    json(res, 400, { ok: false, error: '未知 action' });
  }

  async function mode(req, res) {
    if (req.method === 'GET') {
      let dshSetting = null;
      try {
        const settings = ctx.get('settings');
        if (settings?.describe) {
          const rows = settings.describe({ redactSecrets: true });
          const row = rows.find((item) => item.ns === 'qq-mode');
          if (row) {
            const raw = row.value ?? {};
            dshSetting = {
              ...raw,
              mode: unwrapSchemaValue(raw.mode),
              ownerQQ: unwrapSchemaValue(raw.ownerQQ),
            };
          }
        }
      } catch {}
      json(res, 200, { ok: true, ...parseModeState(), dshSetting });
      return;
    }
    const body = await readJsonObject(readBody, req);
    const modeValue = body.mode ? String(body.mode) : null;
    const ownerQQ = body.ownerQQ === undefined ? undefined : (body.ownerQQ === '' || body.ownerQQ === null ? null : String(body.ownerQQ));
    // P55-R3：运行模式固定为工具仿真（reserved2），这里不再写 mode.json / DSH mode。
    // 旧值只回明确错误（桥接启动时会一次性迁移并备份），ownerQQ 仍然可改。
    if (modeValue && modeValue !== 'reserved2' && modeValue !== 'simulation') {
      const retired = ['chat', 'reserved', 'closed-agent'].includes(modeValue);
      json(res, retired ? 409 : 400, {
        ok: false,
        code: retired ? 'MODE_RETIRED' : 'MODE_INVALID',
        error: retired
          ? `${modeValue} 已退役；运行模式固定为工具仿真（reserved2）`
          : `mode 只能是 reserved2（simulation 是它的历史拼写），收到 ${modeValue}`,
        hint: retired ? '到「开关」页使用工具仿真；需要全工具执行请用「工作」子系统' : '刷新页面后重试',
      });
      return;
    }
    const settings = ctx.get('settings');
    if (settings?.update && ownerQQ !== undefined) {
      try {
        await settings.update('qq-mode', { ownerQQ: ownerQQ ?? '' });
      } catch (error) {
        pluginLog('写 DSH qq-mode 设置失败：', error?.message ?? error);
      }
    }
    if (ownerQQ !== undefined) {
      const qq = readQqConfig().config;
      qq.ownerQQ = ownerQQ;
      saveQqConfig(qq);
    }
    if (modeValue) {
      // 桥接的模式接口已只读：转发一次拿统一答复，失败不影响本响应。
      try { await callBridge('/api/mode', { method: 'POST', body: { mode: modeValue } }); } catch {}
    }
    json(res, 200, {
      ok: true,
      mode: 'reserved2',
      readonly: true,
      ownerQQ: ownerQQ ?? null,
      note: '运行模式固定为工具仿真（reserved2），旧值由桥接启动时一次性迁移；这里只保存 ownerQQ。',
    });
  }

  async function security(req, res, url) {
    if (req.method === 'GET') {
      // ?fresh=1 只跳过 ACL 结论缓存（点「重新检测」时用）；外网可达另有 recheck 动作。
      const freshAcl = String(url?.searchParams?.get('fresh') ?? '') === '1';
      json(res, 200, securityReport({ freshAcl }));
      return;
    }
    if (req.method === 'POST') {
      let body = {};
      try { body = await readJsonObject(readBody, req); } catch { json(res, 400, { ok: false, code: 'SECURITY_BODY', error: '请求体不是合法 JSON', hint: '刷新页面后重试' }); return; }
      const action = String(body.action ?? '');
      if (action === 'harden') {
        const result = hardenSecrets();
        pluginLog(`[security] 加固完成：${result.applied.filter((r) => r.ok).length}/${result.applied.length} 项`);
        json(res, 200, { ...result, hint: result.hint || (result.ok ? '' : '有项目加固失败：检查文件是否被别的进程占用。') });
        return;
      }
      // 本体文件基线：显式 + 二次确认；只写相对路径与哈希，不碰文件本身。
      if (action === 'rebaseline') {
        if (body.confirm !== true) {
          json(res, 400, {
            ok: false, code: 'INTEGRITY_CONFIRM',
            error: '重建基线需要确认',
            hint: '先确认当前代码是你自己改的；确认后把当前状态记为新的基线。',
          });
          return;
        }
        const result = rebaselineIntegrity();
        pluginLog(`[security] 本体基线已重建：${result.files} 个文件（v${result.version || '?'}）`);
        json(res, 200, {
          ok: true,
          integrity: result,
          hint: `已记录 ${result.files} 个文件；之后代码/预设/启动器被改动会在这里显示。`,
        });
        return;
      }
      // P15-R1：外网可达重测。探测有超时（最多几百毫秒/地址），是显式动作，不进热路径。
      if (action === 'recheck-exposure') {
        const exposure = await securityRuntime.exposureSnapshot({ force: true });
        json(res, 200, { ok: true, exposure, gate: securityRuntime.securityGate(), summary: securityRuntime.securitySummary() });
        return;
      }
      // 开发者模式：二次确认 + 必填理由 + 审计（见 src/security-policy.js 的校验）。
      if (action === 'set-dev-mode') {
        try {
          const saved = securityRuntime.applyDevMode({ enabled: body.enabled === true, note: body.note });
          json(res, 200, {
            ok: true,
            developerMode: saved.developerMode,
            gate: securityRuntime.securityGate(),
            hint: saved.developerMode.enabled
              ? '开发者模式已开：只在开发机上用；关掉后「外网可达」这条硬闸会重新生效。'
              : '开发者模式已关。',
          });
        } catch (error) {
          json(res, 400, {
            ok: false,
            code: String(error?.code ?? 'DEV_MODE_INVALID'),
            error: String(error?.message ?? error),
            hint: String(error?.hint ?? '检查理由后再试'),
          });
        }
        return;
      }
      // 临时放行：1–72 小时，到期自动重新拦截。
      if (action === 'ack-exposure') {
        try {
          const saved = securityRuntime.applyExposureAck({ hours: body.hours, note: body.note });
          json(res, 200, {
            ok: true,
            exposureAck: saved.exposureAck,
            gate: securityRuntime.securityGate(),
            hint: '临时放行已生效；到期后如果仍然外网可达，会重新拦截。',
          });
        } catch (error) {
          json(res, 400, {
            ok: false,
            code: String(error?.code ?? 'EXPOSURE_ACK_INVALID'),
            error: String(error?.message ?? error),
            hint: String(error?.hint ?? '检查小时数与理由后再试'),
          });
        }
        return;
      }
      // 日志归档：只移走旧 plugin.log，新日志从空开始；可恢复。
      if (action === 'archive-log') {
        if (body.confirm !== true) {
          json(res, 400, {
            ok: false, code: 'LOG_ARCHIVE_CONFIRM',
            error: '归档日志需要确认',
            hint: '确认后把 plugin.log 移到「我的数据 → 归档」；不会动角色/记忆/配置。',
          });
          return;
        }
        if (typeof archivePluginLog !== 'function') {
          json(res, 503, { ok: false, code: 'LOG_ARCHIVE_UNAVAILABLE', error: '日志归档服务没接好', hint: '重启 DSH 后重试' });
          return;
        }
        const result = archivePluginLog({ reason: '安全页手动归档' });
        if (result.ok === false) {
          json(res, 409, result);
          return;
        }
        json(res, 200, result);
        return;
      }
      json(res, 400, {
        ok: false, code: 'SECURITY_ACTION',
        error: `未知 action：${action || '(空)'}`,
        hint: '可用 action: harden / rebaseline / recheck-exposure / set-dev-mode / ack-exposure / archive-log',
      });
      return;
    }
    json(res, 405, {
      ok: false, code: 'SECURITY_METHOD', error: '只支持 GET / POST',
      hint: 'GET 读取报告；POST 支持 harden / rebaseline / recheck-exposure / set-dev-mode / ack-exposure / archive-log',
    });
  }

  async function about(req, res) {
    if (req.method !== 'GET') {
      json(res, 405, { ok: false, code: 'ABOUT_METHOD', error: '只支持 GET', hint: '刷新页面后重试' });
      return;
    }
    const readTail = (file, maxLines) => {
      try {
        const text = fs.readFileSync(file, 'utf8');
        const lines = text.split(/\r?\n/);
        return { text: lines.slice(0, maxLines).join('\n'), totalLines: lines.length, truncated: lines.length > maxLines };
      } catch (error) {
        return { text: '', totalLines: 0, truncated: false, error: String(error?.message ?? error) };
      }
    };
    const changelog = readTail(path.join(QQBOT_ROOT, 'CHANGELOG.md'), 120);
    // P15-R4：版本时间线。把 CHANGELOG 的 `## [版本] - 日期 · 标题` 解析成条目，
    // 供「更新与关于」页画时间线；`[未发布]` 单独标出来，不算正式版本。
    const parseHistory = (text) => {
      const entries = [];
      let current = null;
      for (const line of String(text ?? '').split(/\r?\n/)) {
        const heading = /^##\s+\[?([^\]]+?)\]?\s*(?:-\s*(.+))?$/.exec(line.trim());
        if (heading) {
          if (current) entries.push(current);
          const raw = String(heading[1] ?? '').trim();
          const rest = String(heading[2] ?? '').trim();
          const unreleased = raw === '未发布' || raw === 'Unreleased';
          const dateMatch = /(\d{4}-\d{2}-\d{2})/.exec(rest);
          current = {
            version: unreleased ? '' : raw.replace(/^v/i, ''),
            unreleased,
            date: dateMatch ? dateMatch[1] : '',
            title: rest.replace(/\d{4}-\d{2}-\d{2}\s*·?\s*/, '').trim(),
            items: [],
          };
          continue;
        }
        const bullet = /^[-*]\s+(.+)$/.exec(line.trim());
        if (bullet && current && current.items.length < 8) {
          current.items.push(bullet[1].replace(/\s+/g, ' ').trim().slice(0, 160));
        }
        if (entries.length >= 300) break;
      }
      if (current && entries.length < 300) entries.push(current);
      return entries;
    };
    let historyText = '';
    try { historyText = fs.readFileSync(path.join(QQBOT_ROOT, 'CHANGELOG.md'), 'utf8'); } catch {}
    const historyEntries = parseHistory(historyText);
    const released = historyEntries.filter((entry) => !entry.unreleased);
    let docs = [];
    try {
      docs = fs.readdirSync(path.join(PLUGIN_ROOT, '..', '..', 'docs'))
        .filter((name) => name.endsWith('.md'))
        .map((name) => ({ name, title: name.replace(/\.md$/, '') }));
    } catch {}
    json(res, 200, {
      ok: true,
      version: VERSION,
      plugin: pluginName,
      // P77-S11：关于页右栏的许可摘要；真正约束以仓库根 LICENSE / NOTICE 与随包声明为准。
      license: 'Apache-2.0',
      copyright: 'The GENZAI Project Authors',
      notice: 'NOTICE',
      // P15-R4：版本唯一真相是根 package.json；这里明确告诉页面"版本从哪来"。
      versionSource: 'package.json',
      changelog,
      // 版本时间线（新→旧）。同一版本出现多次（1.0.0 有历史与正式发布两条）时原样保留，
      // 页面用「日期 + 标题」区分，不做合并。
      history: {
        entries: historyEntries,
        total: historyEntries.length,
        releasedCount: released.length,
        latest: released[0] ?? null,
      },
      localInbox: (() => { try { return updates.status().localInbox ?? null; } catch { return null; } })(),
      developerMode: (() => { try { return securityRuntime.securitySummary().developerMode === true; } catch { return false; } })(),
      docs,
      guides: [
        { id: 'start', title: '第一次使用', detail: '先到「开关」页配置启动，再到「角色卡」页填六维。' },
        { id: 'platform', title: '接入 QQ / bilibili', detail: '「平台」里先启动 SnowLuma 与桥接；bilibili 扫码在「bilibili」页。' },
        { id: 'safety', title: '安全与额度', detail: '「安全与隐私」看密钥与权限；「用量与额度」设每日上限，0 表示不限。' },
      ],
      paths: { root: maskPath(QQBOT_ROOT), plugin: maskPath(PLUGIN_ROOT) },
    });
  }

  return { preset, align, mode, security, about };
}
