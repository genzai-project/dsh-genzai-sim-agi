/**
 * @file src/skill-reports.js
 * @role 高风险技巧汇报记录（主循环通过后私聊主人 + 安全页留痕）
 * @exports skillReportsPath, readSkillReports, appendSkillReport
 * @depends node:fs, node:path
 * @note 存 `data/characters/<id>/skills/reports.json`：只记书号/标题/时间/汇报人/说明，
 *       不存正文/代码/密钥。上限 200 条，超出丢最旧。
 * @ai 改这个文件前：① 不要把技巧正文写进报告；② 原子写；③ 安全页只读，不改历史。
 */
import fs from 'node:fs';
import path from 'node:path';

const MAX_REPORTS = 200;

export function skillReportsPath(characterDir) {
  return path.join(String(characterDir ?? ''), 'skills', 'reports.json');
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function normalize(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    version: 1,
    updatedAt: String(src.updatedAt ?? ''),
    entries: (Array.isArray(src.entries) ? src.entries : []).slice(-MAX_REPORTS).map((item) => ({
      id: String(item?.id ?? '').slice(0, 60),
      at: String(item?.at ?? '').slice(0, 40),
      by: String(item?.by ?? '').slice(0, 20),
      skillNo: String(item?.skillNo ?? '').slice(0, 10),
      title: String(item?.title ?? '').slice(0, 60),
      commandId: String(item?.commandId ?? '').slice(0, 60),
      note: String(item?.note ?? '').slice(0, 300),
    })),
  };
}

export function readSkillReports(characterDir) {
  return normalize(readJson(skillReportsPath(characterDir), null));
}

export function appendSkillReport(characterDir, input = {}, now = Date.now()) {
  const store = readSkillReports(characterDir);
  const at = new Date(Number(now) || Date.now()).toISOString();
  const entry = {
    id: `sr-${Number(now) || Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    at,
    by: String(input.by ?? 'main').slice(0, 20),
    skillNo: String(input.skillNo ?? '').slice(0, 10),
    title: String(input.title ?? '').slice(0, 60),
    commandId: String(input.commandId ?? '').slice(0, 60),
    note: String(input.note ?? '').slice(0, 300),
  };
  store.entries = [...store.entries, entry].slice(-MAX_REPORTS);
  store.updatedAt = at;
  const file = skillReportsPath(characterDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
  return { ok: true, entry, store };
}
