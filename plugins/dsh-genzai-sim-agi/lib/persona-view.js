/**
 * @file lib/persona-view.js
 * @role 人格四层的读写与「实际注入预览」：核心 / 语气 / 日常 / 场景(4)。
 * @exports personaLayerSnapshot, savePersonaLayer, personaTemplate, LAYERS
 * @depends character-persona(src), persona-layers(src), privacy, store, paths
 * @note 人格文件是用户内容：写入前必须过 privacy.scanText（命中密钥/身份证/住址直接拒绝），
 *       并且必须先备份。层文件与 character-persona.characterPaths() 一一对应，不要自己拼路径。
 * @ai 加一层：往 LAYERS 里加一项，并确保 characterPaths() 有对应文件；前端会自动出现编辑框。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  PERSONA_SCENES, PERSONA_SCENE_LABELS, composePersonaLayers,
} from '../../../src/persona-layers.js';
import { characterPaths, readCurrentCharacter, readManifest } from '../../../src/character-persona.js';
import { scanText } from './privacy.js';
import { backupFile, readQqConfig, writeTextAtomic } from './store.js';
import { QQBOT_ROOT, maskPath } from './paths.js';

/** 四层 + 四个场景。id 是前端与接口的稳定标识，不要再改。 */
export const LAYERS = [
  { id: 'core', label: '人格核心', hint: 'ta 是谁：身份、性格、背景。私聊与群聊都带这一层。' },
  { id: 'tone', label: '人格语气', hint: '怎么说话。切到「语气模式」时用它替代核心，省 token。' },
  { id: 'daily', label: '人格日常', hint: '生活习惯、日常细节；不影响身份判断。' },
  ...PERSONA_SCENES.map((scene) => ({
    id: `scene:${scene}`,
    label: `场景人格 · ${PERSONA_SCENE_LABELS[scene] ?? scene}`,
    hint: '只在该场景注入：进群、私聊、B站、桌宠各一份。',
    scene,
  })),
];

const MAX_PERSONA_BYTES = 64 * 1024;

function fileOf(paths, layerId) {
  if (layerId.startsWith('scene:')) {
    const scene = layerId.slice('scene:'.length);
    if (!PERSONA_SCENES.includes(scene)) throw new Error(`未知场景：${scene}`);
    return { file: paths.personaScenes[scene], dir: paths.personaScenesDir };
  }
  if (layerId === 'core') return { file: paths.persona, dir: paths.dir };
  if (layerId === 'tone') return { file: paths.personaTone, dir: paths.dir };
  if (layerId === 'daily') return { file: paths.personaDaily, dir: paths.dir };
  throw new Error(`未知人格层：${layerId}`);
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

function resolveTarget(id) {
  const current = readCurrentCharacter();
  const targetId = String(id ?? '').trim() || current?.id;
  if (!targetId) return { error: { ok: false, code: 'NO_CHARACTER', error: '还没有角色', hint: '先在「人格」页新建一个角色' } };
  const manifest = readManifest(targetId);
  if (!manifest) return { error: { ok: false, code: 'NO_CHARACTER', error: `角色不存在：${targetId}`, hint: '刷新页面后重新选择角色' } };
  return { id: targetId, manifest, paths: characterPaths(targetId), isCurrent: current?.id === targetId };
}

/**
 * 读取一个角色的四层文本 + 两种模式的「实际注入预览」。
 * @param {string} [id] 角色 id；省略时用当前角色
 */
export function personaLayerSnapshot(id) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const layers = LAYERS.map((layer) => {
    const { file } = fileOf(target.paths, layer.id);
    const text = readText(file);
    return {
      id: layer.id,
      label: layer.label,
      hint: layer.hint,
      text,
      chars: text.length,
      exists: text.trim().length > 0,
      file: maskPath(file),
    };
  });
  const byId = Object.fromEntries(layers.map((layer) => [layer.id, layer.text]));
  const maxChars = Number(readQqConfig().config?.role?.maxInjectChars) || 6000;
  const build = (sceneId, personaMode) => composePersonaLayers({
    core: byId.core,
    tone: byId.tone,
    daily: byId.daily,
    scene: byId[`scene:${sceneId}`] ?? '',
    personaMode,
    mode: 'v2',
    maxChars,
    sceneId,
  });
  const previews = {
    // 群聊走「语气模式」（bridge 的约定），私聊走 full；两者都带上对应场景层。
    'qq-group': build('qq-group', 'tone'),
    'qq-private': build('qq-private', 'full'),
    bili: build('bili', 'full'),
    pet: build('pet', 'full'),
  };
  return {
    ok: true,
    character: {
      id: target.id,
      name: target.manifest.name,
      isCurrent: target.isCurrent,
      personaChars: byId.core.length,
    },
    layers,
    maxChars,
    previews,
    // 让界面能解释「为什么有时只注入语气层」：群聊 tone / 私聊 full 是桥接的既有约定。
    modes: {
      'qq-group': { mode: 'tone', label: '群聊：语气模式（不带核心，省 token）' },
      'qq-private': { mode: 'full', label: '私聊：完整模式（核心 + 语气 + 日常）' },
      bili: { mode: 'full', label: 'B站：完整模式 + 场景层' },
      pet: { mode: 'full', label: '桌宠：完整模式 + 场景层' },
    },
  };
}

/**
 * 写入一层人格。会先做隐私扫描与备份，再原子写。
 * @param {string} id 角色 id
 * @param {string} layerId core | tone | daily | scene:<scene>
 * @param {string} text
 */
export function savePersonaLayer(id, layerId, text) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const body = String(text ?? '');
  if (Buffer.byteLength(body, 'utf8') > MAX_PERSONA_BYTES) {
    return { ok: false, code: 'PERSONA_TOO_LARGE', error: '这一层超过 64KB', hint: '拆到其它层，或精简表述' };
  }
  const scan = scanText(body);
  const severe = scan.secrets.length > 0 || scan.pii.some((hit) => hit.severe);
  if (severe) {
    return {
      ok: false,
      code: 'PERSONA_PRIVACY',
      error: `命中隐私规则：${[...new Set([...scan.secrets, ...scan.pii].filter((h) => h.severe).map((h) => h.label))].join('、')}`,
      hint: '人格卡会被注入提示词，请删掉密钥/证件/住址后再保存',
    };
  }
  const { file, dir } = fileOf(target.paths, layerId);
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (fs.existsSync(file)) backupFile(file, `persona-${layerId.replace(/[^\w-]/g, '_')}`);
    writeTextAtomic(file, body, { mode: 0o600 });
  } catch (error) {
    return { ok: false, code: 'PERSONA_WRITE', error: `写入失败：${String(error?.message ?? error)}`, hint: '检查角色目录是否可写' };
  }
  return { ok: true, layer: layerId, chars: body.length, ...personaLayerSnapshot(target.id) };
}

/** 内置人格模板：优先 roles/小鲸鱼.md（随包示例），找不到就给一段最小骨架。 */
export function personaTemplate() {
  const rolesDir = path.join(QQBOT_ROOT, 'roles');
  const candidates = ['小鲸鱼.md', '小咪.md', '傲娇助手.md'];
  for (const name of candidates) {
    const file = path.join(rolesDir, name);
    const text = readText(file);
    if (text.trim()) {
      return { ok: true, id: name.replace(/\.md$/, ''), name: name.replace(/\.md$/, ''), text, source: maskPath(file) };
    }
  }
  return {
    ok: true,
    id: 'blank',
    name: '空白模板',
    text: '# 角色卡：名字\n\n## 身份\n\n## 性格\n\n## 说话风格\n\n## 边界\n',
    source: '(builtin)',
  };
}
