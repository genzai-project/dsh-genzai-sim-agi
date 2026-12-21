/**
 * @file lib/orchestrator.js
 * @role 角色之家主编排宿主服务：总开关状态、平台目录、B站/桌宠内联紧凑块
 * @exports createOrchestratorService
 * @depends src/character-persona.js, src/character-card-store.js, src/skills.js,
 *          src/home-orchestrator.js, store.js
 * @note 这是「主编排」不是新的模型进程：QQ 仍用桥接的 home_* 工具；B站/桌宠由本服务
 *       把角色卡/内心/技巧摘要拼进各自提示词。总开关复用 characterHome.enabled。
 * @ai 改这个文件前：① 四步/平台目录只在 src/home-orchestrator.js；
 *     ② inlineBlock 读取失败必须返回 ''，不能让 B站 tick/桌宠对话崩；
 *     ③ 不把卡内容/密钥写日志；④ 平台判断不要散到 scheduler/pet。
 */
import fs from 'node:fs';
import { characterPaths, readCurrentCharacter } from '../../../src/character-persona.js';
import { readCharacterCard } from '../../../src/character-card-store.js';
import {
  HOME_LOOP_STEPS, HOME_PLATFORM_ADAPTERS, buildInlineBlock, orchestratorEnabled,
} from '../../../src/home-orchestrator.js';
import { readQqConfig } from './store.js';

function safeConfig() {
  try { return readQqConfig().config ?? {}; } catch { return {}; }
}

function currentTarget() {
  try {
    const cur = readCurrentCharacter();
    if (!cur?.id) return null;
    return { id: cur.id, name: cur.name || '', dir: cur.dir || characterPaths(cur.id).dir, paths: characterPaths(cur.id) };
  } catch {
    return null;
  }
}

function readInnerState(paths) {
  try { return JSON.parse(fs.readFileSync(paths.innerState, 'utf8')); } catch { return null; }
}

export function createOrchestratorService({ log = () => {} } = {}) {
  function enabled() {
    return orchestratorEnabled(safeConfig());
  }

  /** B站/桌宠用：把当前角色的紧凑上下文拼成一段文本；任何失败都降级为空串。 */
  function inlineBlock(platform) {
    const id = String(platform ?? '').trim();
    if (id !== 'bili' && id !== 'pet') return '';
    if (!enabled()) return '';
    const target = currentTarget();
    if (!target) return '';
    try {
      const card = readCharacterCard(target.dir, { name: target.name, characterId: target.id });
      const innerState = readInnerState(target.paths);
      // P27：提示词只给技巧入口，不注入书单/正文；本入口没有 home_* 工具时不要假装调用。
      const skillsIndex = '【技巧 · 入口】需要时用 home_skill(list/search/read)；本入口若没有 home_* 工具，不要假装调用。';
      return buildInlineBlock({ platform: id, card, innerState, skillsIndex });
    } catch (error) {
      log(`[orchestrator] ${id} 内联块生成失败：${String(error?.message ?? error).slice(0, 160)}`);
      return '';
    }
  }

  /** 开关页卡片用：只读状态，不渲染正文。 */
  function status({ bridgeRunning = false, schedulerRunning = false, petRunning = false } = {}) {
    const config = safeConfig();
    const on = orchestratorEnabled(config);
    const target = currentTarget();
    const running = {
      qq: bridgeRunning === true,
      bili: schedulerRunning === true,
      pet: petRunning === true,
    };
    return {
      enabled: on,
      ready: Boolean(target),
      character: target ? { id: target.id, name: target.name } : null,
      steps: HOME_LOOP_STEPS,
      platforms: HOME_PLATFORM_ADAPTERS.filter((adapter) => adapter.hidden !== true).map((adapter) => ({
        ...adapter,
        running: running[adapter.id] === true,
        active: on && running[adapter.id] === true,
      })),
      hint: target ? '' : '先在「角色卡」页新建一个角色',
    };
  }

  return { enabled, status, inlineBlock };
}
