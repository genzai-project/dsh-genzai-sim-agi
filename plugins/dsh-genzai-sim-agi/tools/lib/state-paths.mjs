/**
 * B站 工具链的路径解析：
 *   · 账号级（全局）：cookie、表情包、ffmpeg/bin、语音素材 —— 换角色不换账号；
 *   · 角色级（每个角色独立）：额度账本、评分、收藏、日记、动态状态、私信状态、待审…
 *     落在 `~/.dsh/surfcore/characters/<id>/bili/`。
 *
 * 每次进程启动读一次 `characters/current.json`；P59-R13-fix2 起若设置了 `GENZAI_CHARACTER_ID`
 * （B站 账号主人），优先按该角色解析（目录里有 character.json 才认，否则回退 current.json）。
 * 长命令在开始时捕获目录即可，中途切换角色不会把旧角色的行为记到新角色账上。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveDataHome, dataPaths, userHome } from '../../../../src/data-home.js'

const DATA = dataPaths(resolveDataHome())
export const HOME = userHome()
export const DSH_HOME = DATA.dshHome
/** 用户数据根（迁移前 ~/.dsh/surfcore，迁移后 <程序目录>/data）。 */
export const SURFCORE_DIR = DATA.home
export const ACCOUNT_BILI_DIR = DATA.bili
export const CHARACTERS_DIR = DATA.characters
export const CURRENT_FILE = path.join(CHARACTERS_DIR, 'current.json')

let cached = null
let cachedKey = ''
const CHARACTER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}

/**
 * P59-R13-fix2：B站 面可能不是「当前角色」，而是「账号主人」。
 * `runBiliCli` 由 MCP 注入 `GENZAI_CHARACTER_ID`（严格 id + 目录里有 character.json 才认）；
 * 没注入/非法/目录不在 → 回退 `characters/current.json`（单角色行为逐字不变）。
 */
function characterFromEnv() {
  const id = String(process.env.GENZAI_CHARACTER_ID ?? '').trim()
  if (!id || !CHARACTER_ID_RE.test(id)) return null
  const dir = path.join(CHARACTERS_DIR, id)
  const manifest = readJson(path.join(dir, 'character.json'), null)
  if (!manifest) return null
  const envName = String(process.env.GENZAI_CHARACTER_NAME ?? '').trim()
  return {
    id,
    name: envName || String(manifest.name ?? id),
    epoch: 1,
    biliDir: path.join(dir, 'bili'),
    videoDir: path.join(dir, 'video'),
  }
}

export function currentCharacter() {
  // 环境变量优先；cache key 必须带 env id/name，同进程换角色不能读旧值。
  const fromEnv = characterFromEnv()
  if (fromEnv) {
    const envKey = `env:${fromEnv.id}:${fromEnv.name}`
    if (cachedKey === envKey) return cached
    cached = fromEnv
    cachedKey = envKey
    return cached
  }
  let key = 'missing'
  try {
    const stat = fs.statSync(CURRENT_FILE)
    key = `${stat.mtimeMs}:${stat.size}`
  } catch {
    cached = null
    cachedKey = key
    return null
  }
  if (cachedKey === key) return cached
  const raw = readJson(CURRENT_FILE, null)
  if (!raw || !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(String(raw.id ?? ''))) {
    cached = null
  } else {
    const dir = path.join(CHARACTERS_DIR, raw.id, 'bili')
    const videoDir = path.join(CHARACTERS_DIR, raw.id, 'video')
    cached = fs.existsSync(path.join(CHARACTERS_DIR, raw.id, 'character.json'))
      ? { id: raw.id, name: String(raw.name ?? raw.id), epoch: Number(raw.epoch) || 1, biliDir: dir, videoDir }
      : null
  }
  cachedKey = key
  return cached
}

/** 当前角色的 B站 行为目录；没有角色系统时回退旧目录。 */
export function biliStateDir() {
  return currentCharacter()?.biliDir || ACCOUNT_BILI_DIR
}

export function biliState(...parts) {
  return path.join(biliStateDir(), ...parts)
}

/** 当前角色的视频目录（P53-R4：`<角色>/video/`）；没有角色时回退账号 bili 目录。 */
export function videoStateDir() {
  return currentCharacter()?.videoDir || ACCOUNT_BILI_DIR
}

export function videoState(...parts) {
  return path.join(videoStateDir(), ...parts)
}

/** 账号级文件（cookie / 表情包 / 二进制）永远走旧目录，不进角色包。 */
export function accountBili(...parts) {
  return path.join(ACCOUNT_BILI_DIR, ...parts)
}

export const BILI_CONFIG = process.env.SURFCORE_BILI_CONFIG || path.join(SURFCORE_DIR, 'bili.config.json')
