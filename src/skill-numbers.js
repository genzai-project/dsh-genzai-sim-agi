/**
 * @file src/skill-numbers.js
 * @role 技巧书号分配与持久化（每角色一份，稳定、不复用）
 * @exports skillNumbersPath, emptySkillNumbers, normalizeSkillNumbers, readSkillNumbers,
 *          writeSkillNumbers, assignSkillNumbers, formatSkillNo, parseSkillNo
 * @depends node:fs, node:path
 * @note 书号存在 `skills/numbers.json`：`{version,nextNo,map:{id:no}}`。
 *       map 里保留已归档的 id，保证书号不会被后来者复用；nextNo 只增不减。
 * @ai 改这个文件前：① 书号绝不重排；② 索引里的 no 和 map 不一致时以 map 为准；
 *     ③ 写盘用原子写（临时文件 + rename）。
 */
import fs from 'node:fs';
import path from 'node:path';

export function skillNumbersPath(skillsDir) {
  return path.join(String(skillsDir ?? ''), 'numbers.json');
}

export function emptySkillNumbers() {
  return { version: 1, nextNo: 1, map: {} };
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

export function normalizeSkillNumbers(raw) {
  const base = emptySkillNumbers();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const map = {};
  let nextNo = Math.max(1, Math.round(Number(raw.nextNo) || 1));
  for (const [key, value] of Object.entries(raw.map && typeof raw.map === 'object' ? raw.map : {})) {
    const id = String(key ?? '').trim();
    const no = Math.round(Number(value) || 0);
    if (!id || no <= 0) continue;
    map[id] = no;
    if (no >= nextNo) nextNo = no + 1;
  }
  return { version: 1, nextNo, map };
}

export function readSkillNumbers(skillsDir) {
  return normalizeSkillNumbers(readJson(skillNumbersPath(skillsDir), null));
}

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

export function writeSkillNumbers(skillsDir, data) {
  const normalized = normalizeSkillNumbers(data);
  atomicWrite(skillNumbersPath(skillsDir), `${JSON.stringify(normalized, null, 2)}\n`);
  return normalized;
}

/**
 * 给条目补齐书号（纯函数，不改入参）。
 * 规则：已有且不冲突的 no 保留；否则按 id 在 map 里的旧号恢复；再否则按 createdAt 先后发新号。
 * @returns {{entries:object[], store:object, changed:boolean}}
 */
export function assignSkillNumbers(entries, store) {
  const normalized = normalizeSkillNumbers(store);
  const map = { ...normalized.map };
  let nextNo = normalized.nextNo;
  const used = new Set();
  let changed = false;
  const list = (Array.isArray(entries) ? entries : []).map((entry) => ({ ...entry }));

  // 1) 保留有效、不冲突的书号。
  for (const entry of list) {
    const no = Math.round(Number(entry?.no) || 0);
    if (no > 0 && !used.has(no)) {
      used.add(no);
      map[entry.id] = no;
      if (no >= nextNo) nextNo = no + 1;
    } else if (entry) {
      entry.no = 0;
    }
  }

  // 2) 索引丢了 no，但 map 里还有旧号：恢复。
  for (const entry of list) {
    if (!entry || entry.no > 0) continue;
    const old = Math.round(Number(map[entry.id]) || 0);
    if (old > 0 && !used.has(old)) {
      entry.no = old;
      used.add(old);
      if (old >= nextNo) nextNo = old + 1;
      changed = true;
    }
  }

  // 3) 剩下的按 createdAt 发新号。
  const plain = (value) => String(value ?? '');
  const missing = list
    .filter((entry) => entry && entry.no <= 0)
    .sort((a, b) => {
      const at = plain(a.createdAt);
      const bt = plain(b.createdAt);
      if (at !== bt) return at < bt ? -1 : 1;
      const ai = plain(a.id);
      const bi = plain(b.id);
      return ai === bi ? 0 : (ai < bi ? -1 : 1);
    });
  for (const entry of missing) {
    entry.no = nextNo;
    used.add(nextNo);
    map[entry.id] = nextNo;
    nextNo += 1;
    changed = true;
  }

  for (const entry of list) {
    if (!entry) continue;
    const old = Math.round(Number(map[entry.id]) || 0);
    if (old !== entry.no) {
      map[entry.id] = entry.no;
      changed = true;
    }
  }

  return { entries: list, store: { version: 1, nextNo, map }, changed };
}

export function formatSkillNo(no) {
  const value = Math.round(Number(no) || 0);
  if (value <= 0) return '';
  return `#${String(value).padStart(3, '0')}`;
}

/** `#003` / `003` / 3 → 3；不是书号返回 0。 */
export function parseSkillNo(value) {
  const match = /^#?(\d{1,4})$/.exec(String(value ?? '').trim());
  return match ? Math.round(Number(match[1])) : 0;
}
