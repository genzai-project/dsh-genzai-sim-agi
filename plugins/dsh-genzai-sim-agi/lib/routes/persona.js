import { readJsonObject } from '../plugin-utils.js';

/**
 * @file lib/routes/persona.js
 * @role 人格四层 / 模板 / 智能拆分 / 群策略 / 限流静音
 * @exports createPersonaHandlers
 */
import fs from 'node:fs';
import path from 'node:path';

export function createPersonaHandlers(deps) {
  const {
    json, readBody, callBridge, personaClassifier,
    personaLayerSnapshot, personaTemplate: personaTemplateData, savePersonaLayer,
    activePersonaLayers, resolvePersonaFile, readTextFile, mtimeIso,
    listBackups, BACKUP_DIR, safeBackupName, backupFile, writeTextAtomic,
    readCurrentCharacter, touchCharacter, scanText,
    readUnified, readQqConfig, adminSummary,
  } = deps;
  for (const [name, value] of Object.entries({
    json, readBody, personaLayerSnapshot, savePersonaLayer, activePersonaLayers,
    resolvePersonaFile, readTextFile, listBackups, backupFile, writeTextAtomic,
    readCurrentCharacter, touchCharacter, scanText,
  })) {
    if (!value) throw new Error(`createPersonaHandlers: 缺少依赖 ${name}`);
  }

  function personaIdentityLine() {
    const cur = readCurrentCharacter();
    const name = String(cur?.name || '').trim() || '这个角色';
    let admin = {};
    try {
      const unified = readUnified();
      const qq = readQqConfig();
      admin = adminSummary(unified?.config?.admin ?? qq?.config?.admin);
    } catch {}
    const owner = String(admin?.displayName || '').trim() || '主人';
    return `你是${name}；你的主人是${owner}。`;
  }

  function withDailyIdentity(text, identity = personaIdentityLine()) {
    const body = String(text ?? '').trim();
    if (!body) return identity;
    if (body.includes(identity)) return body;
    if (/你是|我是/.test(body) && /主人/.test(body)) return body;
    return `${identity}\n\n${body}`;
  }

  async function groupPolicy(req, res) {
    try {
      if (req.method === 'GET') {
        const r = await callBridge('/api/socialV2/group-policy');
        if (!r.ok) {
          json(res, 502, { ok: false, code: 'GROUP_POLICY_BRIDGE', error: r.error || '桥接不可用', hint: '先启动 QQ 桥接，再刷新设置页' });
          return;
        }
        json(res, 200, r.data);
        return;
      }
      if (req.method === 'POST') {
        const body = await readJsonObject(readBody, req);
        const r = await callBridge('/api/socialV2/group-policy', { method: 'POST', body });
        if (!r.ok) {
          json(res, 502, { ok: false, code: 'GROUP_POLICY_SAVE', error: r.error || '保存失败', hint: '检查桥接是否运行，再重试' });
          return;
        }
        json(res, 200, r.data);
        return;
      }
      json(res, 405, { ok: false, code: 'GROUP_POLICY_METHOD', error: '只支持 GET/POST' });
    } catch (error) {
      json(res, 400, { ok: false, code: 'GROUP_POLICY_FAILED', error: String(error?.message ?? error), hint: '检查桥接与配置' });
    }
  }

  async function personaClassify(req, res) {
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'PERSONA_CLASSIFY_METHOD', error: '只支持 POST', hint: '用角色页的「智能拆分」按钮' });
      return;
    }
    try {
      const body = await readJsonObject(readBody, req);
      const text = String(body.text ?? '');
      const drafts = await personaClassifier.classify(text);
      drafts.daily = withDailyIdentity(drafts.daily);
      json(res, 200, { ok: true, drafts, note: '这是草稿；请检查/编辑后逐层保存。' });
    } catch (error) {
      const code = String(error?.code || 'PERSONA_CLASSIFY_FAILED');
      const message = String(error?.message ?? error);
      const unavailable = code.includes('UNAVAILABLE') || code.includes('NO_MODEL');
      const internal = error instanceof ReferenceError || /is not defined|is not a function|Cannot read|undefined is not/i.test(message);
      const hint = internal
        ? '这是插件内部错误，不是人格卡内容问题；请把错误码/报错发给作者，或手动填写各层'
        : code === 'PERSONA_CLASSIFY_EMPTY_INPUT'
          ? '先写一点人格内容（核心/语气/日常/场景）再拆分'
          : code === 'PERSONA_CLASSIFY_TOO_LARGE'
            ? '人格卡超过 64KB，先精简或手动分层'
            : code === 'PERSONA_CLASSIFY_BAD_JSON'
              ? '模型输出不是可解析的 JSON；可以重试，或手动填写各层'
              : unavailable
                ? '确认 DSH 模型服务已就绪；也可以手动填写各层'
                : '检查人格卡内容，或手动填写各层';
      json(res, 400, {
        ok: false,
        code: internal ? 'PERSONA_CLASSIFY_INTERNAL' : code,
        error: internal ? `人格拆分内部错误：${message}` : message,
        hint,
      });
    }
  }

  async function limitMute(req, res) {
    if (req.method !== 'POST') { json(res, 405, { ok: false, code: 'LIMIT_MUTE_METHOD', error: '只支持 POST' }); return; }
    try {
      const body = await readJsonObject(readBody, req);
      const r = await callBridge('/api/socialV2/limit-mute', { method: 'POST', body });
      if (!r.ok) { json(res, 502, { ok: false, code: 'LIMIT_MUTE_BRIDGE', error: r.error || '桥接不可用', hint: '先启动/重启 QQ 桥接' }); return; }
      json(res, 200, r.data);
    } catch (error) {
      json(res, 400, { ok: false, code: 'LIMIT_MUTE_FAILED', error: String(error?.message ?? error), hint: '刷新错误报告后重试' });
    }
  }

  async function personaLayers(req, res) {
    if (req.method === 'GET') {
      const id = String(new URL(req.url, 'http://127.0.0.1').searchParams.get('id') ?? '').trim();
      const snapshot = personaLayerSnapshot(id || undefined);
      json(res, snapshot.ok === false ? 404 : 200, snapshot);
      return;
    }
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'PERSONA_LAYER_METHOD', error: '只支持 GET / POST', hint: '刷新页面后重试' });
      return;
    }
    let body = {};
    try { body = JSON.parse(await readBody(req, 128 * 1024) || '{}'); } catch {
      json(res, 400, { ok: false, code: 'PERSONA_LAYER_BODY', error: '请求体不是合法 JSON', hint: '刷新页面后重试' });
      return;
    }
    try {
      const result = savePersonaLayer(String(body.id ?? '').trim(), String(body.layer ?? '').trim(), body.text ?? '');
      json(res, result.ok === false ? 400 : 200, result);
    } catch (error) {
      json(res, 400, { ok: false, code: 'PERSONA_LAYER_FAILED', error: String(error?.message ?? error), hint: '刷新后重试；若持续失败请检查角色目录权限' });
    }
  }

  async function personaTemplate(req, res) {
    if (req.method !== 'GET') {
      json(res, 405, { ok: false, code: 'PERSONA_TEMPLATE_METHOD', error: '只支持 GET', hint: '刷新页面后重试' });
      return;
    }
    json(res, 200, personaTemplateData());
  }

  async function persona(req, res) {
    const layerPaths = () => {
      const layers = activePersonaLayers();
      return layers ? {
        core: layers.core || resolvePersonaFile(),
        daily: layers.daily,
        tone: layers.tone,
        scenes: layers.scenes,
        scenesDir: layers.scenesDir,
      } : { core: resolvePersonaFile(), daily: '', tone: '', scenes: {}, scenesDir: '' };
    };
    const sceneLabels = { 'qq-group': 'QQ 群聊', 'qq-private': 'QQ 私聊', bili: 'B站', pet: '桌宠' };
    if (req.method === 'GET') {
      const paths = layerPaths();
      const core = readTextFile(paths.core);
      const daily = paths.daily ? withDailyIdentity(readTextFile(paths.daily)) : withDailyIdentity('');
      const scenes = {};
      for (const [id, file] of Object.entries(paths.scenes || {})) {
        scenes[id] = { path: file, text: readTextFile(file), chars: readTextFile(file).length };
      }
      const backups = listBackups(120).filter((item) => /^persona(?:-|$)/.test(item.name));
      json(res, 200, {
        ok: true,
        path: paths.core,
        text: core,
        chars: core.length,
        mtime: mtimeIso(paths.core),
        layers: {
          core: { path: paths.core, text: core, chars: core.length },
          tone: { path: paths.tone, text: readTextFile(paths.tone), chars: readTextFile(paths.tone).length },
          daily: { path: paths.daily, text: daily, chars: daily.length },
          scenes,
        },
        sceneLabels,
        backups,
        note: '人格卡分层：persona.md 是核心；persona.tone.md 是语气；persona.daily.md 是日常；persona.scenes/* 是场景。所有层都手动编辑，不会自动改写。',
      });
      return;
    }
    const body = await readJsonObject(readBody, req);
    if (body.action === 'restore') {
      const name = safeBackupName(body.name);
      if (!name) { json(res, 400, { ok: false, error: '备份名非法' }); return; }
      const source = path.join(BACKUP_DIR, name);
      if (!fs.existsSync(source)) { json(res, 404, { ok: false, code: 'PERSONA_BACKUP_MISSING', error: '备份不存在', hint: '刷新备份列表后重试' }); return; }
      const paths = layerPaths();
      let target = paths.core;
      let label = 'persona';
      if (name.startsWith('persona-daily-')) { target = paths.daily; label = 'persona-daily'; }
      else if (name.startsWith('persona-tone-')) { target = paths.tone; label = 'persona-tone'; }
      else if (name.startsWith('persona-scene-')) {
        const scene = Object.keys(sceneLabels).find((id) => name.startsWith(`persona-scene-${id}-`));
        if (!scene) { json(res, 400, { ok: false, code: 'PERSONA_SCENE_UNKNOWN', error: '备份对应的场景未知', hint: '检查备份文件名' }); return; }
        target = paths.scenes?.[scene] || '';
        label = `persona-scene-${scene}`;
      }
      if (!target) { json(res, 400, { ok: false, code: 'PERSONA_LAYER_UNAVAILABLE', error: '这个层在当前角色里没有路径（可能未启用角色系统）', hint: '先创建/加载角色' }); return; }
      backupFile(target, label);
      fs.copyFileSync(source, target);
      const cur = readCurrentCharacter();
      if (cur) touchCharacter(cur.id);
      json(res, 200, { ok: true, restored: name, target, text: readTextFile(target), layers: layerPaths() });
      return;
    }
    const layer = String(body.layer || 'core');
    const scene = String(body.scene || '');
    const paths = layerPaths();
    let target = paths.core;
    let label = 'persona';
    if (layer === 'tone') {
      target = paths.tone;
      label = 'persona-tone';
    } else if (layer === 'daily') {
      target = paths.daily;
      label = 'persona-daily';
    } else if (layer === 'scene') {
      if (!sceneLabels[scene]) { json(res, 400, { ok: false, code: 'PERSONA_SCENE_UNKNOWN', error: `未知场景：${scene}`, hint: '只支持 qq-group / qq-private / bili / pet' }); return; }
      target = paths.scenes?.[scene] || '';
      label = `persona-scene-${scene}`;
    }
    if (!target) {
      json(res, 400, { ok: false, code: 'PERSONA_LAYER_UNAVAILABLE', error: '这个层在当前角色里没有路径（可能未启用角色系统）', hint: '先创建/加载角色' });
      return;
    }
    const text = String(body.text ?? '');
    if (layer === 'core' && text.length < 50) { json(res, 400, { ok: false, code: 'PERSONA_CORE_TOO_SHORT', error: '人格核心太短（至少 50 字）', hint: '核心卡是每次注入的底座，不能留空' }); return; }
    if (text.length > 64 * 1024) { json(res, 400, { ok: false, code: 'PERSONA_TOO_LARGE', error: '人格内容超过 64KB', hint: '拆成核心/场景/日常层，或精简内容' }); return; }
    const scan = scanText(text);
    const severe = scan.secrets.length > 0 || scan.pii.some((hit) => hit.severe);
    if (severe) {
      json(res, 400, {
        ok: false,
        code: 'PERSONA_SENSITIVE',
        error: '人格内容里命中密钥/密码/身份证/住址规则，拒绝保存',
        hint: '删掉这些内容后再保存；人格卡不应包含凭据',
        labels: [...new Set([...scan.secrets, ...scan.pii.filter((h) => h.severe)].map((h) => h.label))],
      });
      return;
    }
    const backup = backupFile(target, label);
    writeTextAtomic(target, text.endsWith('\n') ? text : `${text}\n`);
    const cur = readCurrentCharacter();
    if (cur) touchCharacter(cur.id);
    json(res, 200, { ok: true, layer, scene: layer === 'scene' ? scene : '', chars: text.length, backup, path: target, layers: layerPaths() });
  }

  return { persona, personaLayers, personaTemplate, personaClassify, limitMute, groupPolicy };
}
