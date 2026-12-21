/**
 * @file src/bridge/routes/presets.js
 * @role 仿真预设提示词读取/保存/备份/还原
 * @exports createPresetRoutes
 */
import fs from 'node:fs';
import path from 'node:path';

export function createPresetRoutes(deps) {
  const {
    readBody, PRESET_NAMES, PRESET_BACKUP_DIR,
    knownPresetName, readPresetPromptText, renderPresetPromptYaml,
    presetPromptWarnings, presetPromptBlockers, presetStatus,
    presetSourceYaml, installedPresetYaml, extractPresetPrefix,
    backupPresetFile, listPresetBackups, atomicWriteText, log,
  } = deps;

  const unknown = (sendJson) => sendJson({
    ok: false,
    error: `未知预设（只支持 ${Object.values(PRESET_NAMES).join(' / ')}）`
  }, 400);

  return {
    getPrompt(req, res, url, sendJson) {
      const preset = knownPresetName(url.searchParams.get('preset'));
      if (!preset) { unknown(sendJson); return; }
      try {
        const { prefix } = readPresetPromptText(preset);
        sendJson({
          ok: true,
          content: prefix,
          chars: prefix.length,
          bytes: Buffer.byteLength(prefix, 'utf8'),
          warnings: presetPromptWarnings(prefix),
          status: presetStatus(preset),
          presets: Object.values(PRESET_NAMES).map((n) => presetStatus(n)),
        });
      } catch (error) {
        sendJson({ ok: false, error: error?.message ?? '读取预设失败', status: presetStatus(preset) }, 500);
      }
    },

    async savePrompt(req, res, url, sendJson) {
      const body = await readBody(req);
      const preset = knownPresetName(body.preset);
      if (!preset) { unknown(sendJson); return; }
      let nextText;
      try {
        const { text, prefix } = readPresetPromptText(preset);
        const normalized = String(body.content ?? '').replace(/\r\n/g, '\n').replace(/\n+$/, '');
        if (normalized === prefix) {
          sendJson({ ok: true, unchanged: true, chars: prefix.length, warnings: presetPromptWarnings(prefix), synced: fs.existsSync(installedPresetYaml(preset)), requiresRestart: false, status: presetStatus(preset) });
          return;
        }
        nextText = renderPresetPromptYaml(text, body.content, 'v2');
      } catch (error) {
        sendJson({ ok: false, error: error?.message ?? '校验失败' }, 400);
        return;
      }
      const warnings = presetPromptWarnings(body.content);
      let sourceBackup = null;
      try {
        sourceBackup = backupPresetFile(preset);
        atomicWriteText(presetSourceYaml(preset), nextText);
        const installed = installedPresetYaml(preset);
        if (fs.existsSync(installed)) fs.copyFileSync(presetSourceYaml(preset), installed);
      } catch (error) {
        if (sourceBackup && fs.existsSync(sourceBackup)) {
          try { fs.copyFileSync(sourceBackup, presetSourceYaml(preset)); } catch {}
        }
        sendJson({ ok: false, error: `写入失败：${error?.message ?? error}` }, 500);
        return;
      }
      log(`控制台：${preset} 仿真提示词已更新（${String(body.content ?? '').length} 字符）${warnings.length ? `，${warnings.length} 条警告` : ''}；需重启 DSH 生效`);
      sendJson({
        ok: true,
        chars: String(body.content ?? '').length,
        warnings,
        synced: fs.existsSync(installedPresetYaml(preset)),
        requiresRestart: true,
        status: presetStatus(preset),
      });
    },

    backups(req, res, url, sendJson) {
      const preset = knownPresetName(url.searchParams.get('preset'));
      if (!preset) { unknown(sendJson); return; }
      try {
        sendJson({ ok: true, backups: listPresetBackups(preset) });
      } catch (error) {
        sendJson({ ok: false, error: error?.message ?? '读取备份失败' }, 500);
      }
    },

    async restore(req, res, url, sendJson) {
      const body = await readBody(req);
      const preset = knownPresetName(body.preset);
      if (!preset) { unknown(sendJson); return; }
      try {
        const requested = String(body.file ?? '').trim();
        const candidates = listPresetBackups(preset).map((b) => b.file);
        const target = requested || candidates[0];
        if (!target || !candidates.includes(target)) { sendJson({ ok: false, error: '没有可用的备份' }, 400); return; }
        const backupPath = path.join(PRESET_BACKUP_DIR, target);
        const restored = fs.readFileSync(backupPath, 'utf8');
        const restoredPrefix = extractPresetPrefix(restored);
        if (restoredPrefix === null) { sendJson({ ok: false, error: '备份内容不是有效的预设文件' }, 400); return; }
        const blockers = presetPromptBlockers(restoredPrefix, 'v2');
        if (blockers.length) {
          sendJson({ ok: false, error: `该备份不满足当前的安全不变量，拒绝还原：${blockers.join('；')}` }, 400);
          return;
        }
        backupPresetFile(preset);
        atomicWriteText(presetSourceYaml(preset), restored);
        const installed = installedPresetYaml(preset);
        if (fs.existsSync(installed)) fs.copyFileSync(presetSourceYaml(preset), installed);
        log(`控制台：${preset} 仿真提示词已还原自备份 ${target}；需重启 DSH 生效`);
        sendJson({ ok: true, restoredFrom: target, requiresRestart: true });
      } catch (error) {
        sendJson({ ok: false, error: error?.message ?? '还原失败' }, 500);
      }
    },
  };
}
