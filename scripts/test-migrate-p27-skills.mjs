// P27-R2：v3→v4 迁移脚本——默认预演不写、apply 备份/书号/读者/标签/书单、check、幂等。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'p27-migrate-data-'));
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'p27-migrate-home-'));
const BACKUP = fs.mkdtempSync(path.join(os.tmpdir(), 'p27-migrate-backup-'));
const CHARACTER = 'test-char';

let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { console.error(`❌ ${label} ${extra}`); process.exitCode = 1; }
}

const charDir = path.join(DATA, 'characters', CHARACTER);
const skillsDir = path.join(charDir, 'skills');
fs.mkdirSync(path.join(skillsDir, 'prog-skill'), { recursive: true });
fs.writeFileSync(path.join(skillsDir, '.defaults-v1'), '{}\n');

function writeMd(id, title, summary, body) {
  fs.writeFileSync(path.join(skillsDir, `${id}.md`), `# ${title}\n> ${summary}\n\n${body}\n`);
}
writeMd('qq-rule', 'QQ 规则', '群聊先看气氛', '正文 A');
writeMd('global-note', '通用笔记', '所有系统可见', '正文 B');
writeMd('pet-behavior', '桌宠怎么说话', '桌宠规则', '正文 C');
writeMd('lang-sim-owner', '语言模式 · 仿真（主人）', '语言模式正文', '正文 D');
fs.writeFileSync(path.join(skillsDir, 'prog-skill', 'main.js'), 'module.exports = () => ({ ok: true });\n');
fs.writeFileSync(path.join(skillsDir, 'prog-skill', 'skill.json'), JSON.stringify({
  id: 'prog-skill', title: '程序技巧', summary: '纯计算', tags: ['程序'], scope: 'bili',
  kind: 'program', text: false, program: true, runtime: 'js', permissions: 1, enabled: true,
  source: 'owner', createdAt: '2026-11-20T00:00:00.000Z', updatedAt: '2026-11-20T00:00:00.000Z', useCount: 2,
}, null, 2));

const v3 = {
  version: 3,
  updatedAt: '2026-11-22T10:53:41.824Z',
  entries: [
    { id: 'qq-rule', title: 'QQ 规则', summary: '群聊先看气氛', tags: ['群聊'], scope: 'qq-group', kind: 'text', text: true, program: false, path: 'skills/qq-rule.md', enabled: false, permissions: 0, source: 'owner', createdAt: '2026-11-10T00:00:00.000Z', updatedAt: '2026-11-22T00:00:00.000Z', useCount: 9 },
    { id: 'global-note', title: '通用笔记', summary: '所有系统可见', tags: [], scope: 'global', kind: 'text', text: true, program: false, path: 'skills/global-note.md', enabled: false, permissions: 0, source: 'owner', createdAt: '2026-11-11T00:00:00.000Z', updatedAt: '2026-11-22T00:00:00.000Z', useCount: 3 },
    { id: 'pet-behavior', title: '桌宠怎么说话', summary: '桌宠规则', tags: ['桌宠'], scope: 'pet', kind: 'text', text: true, program: false, path: 'skills/pet-behavior.md', enabled: false, permissions: 0, source: 'owner', createdAt: '2026-11-12T00:00:00.000Z', updatedAt: '2026-11-22T00:00:00.000Z', useCount: 2 },
    { id: 'lang-sim-owner', title: '语言模式 · 仿真（主人）', summary: '语言模式正文', tags: ['语言模式'], scope: 'global', kind: 'text', text: true, program: false, path: 'skills/lang-sim-owner.md', enabled: false, permissions: 0, source: 'owner', createdAt: '2026-11-13T00:00:00.000Z', updatedAt: '2026-11-22T00:00:00.000Z', useCount: 1 },
    { id: 'prog-skill', title: '程序技巧', summary: '纯计算', tags: ['程序'], scope: 'bili', kind: 'program', text: false, program: true, runtime: 'js', path: 'skills/prog-skill/main.js', enabled: true, permissions: 1, source: 'owner', createdAt: '2026-11-20T00:00:00.000Z', updatedAt: '2026-11-20T00:00:00.000Z', useCount: 2 },
  ],
};
fs.writeFileSync(path.join(skillsDir, 'index.json'), JSON.stringify(v3, null, 2));
const beforeMd = fs.readFileSync(path.join(skillsDir, 'qq-rule.md'), 'utf8');
const beforeCode = fs.readFileSync(path.join(skillsDir, 'prog-skill', 'main.js'), 'utf8');

function run(extra = []) {
  const result = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'migrate-p27-skills.mjs'), '--character', CHARACTER, ...extra], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 120000,
    env: {
      ...process.env,
      GENZAI_DATA_HOME: DATA,
      GENZAI_PROGRAM_ROOT: ROOT,
      GENZAI_P27_BACKUP_ROOT: BACKUP,
      USERPROFILE: HOME,
      DSH_HOME: path.join(HOME, '.dsh'),
    },
  });
  return { code: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

try {
  // 1) dry-run 不写盘
  const dry = run();
  ok(dry.code === 0, 'dry-run exit 0', dry.stderr.slice(0, 400));
  ok(JSON.parse(fs.readFileSync(path.join(skillsDir, 'index.json'), 'utf8')).version === 3, 'dry-run 不改 index');
  ok(!fs.existsSync(path.join(skillsDir, 'numbers.json')), 'dry-run 不写 numbers.json');
  ok(/DRY-RUN/.test(dry.stdout) && /5 条/.test(dry.stdout), 'dry-run 报告条数');

  // 2) apply
  const applied = run(['--apply']);
  ok(applied.code === 0, 'apply exit 0', applied.stderr.slice(0, 400));
  const v4 = JSON.parse(fs.readFileSync(path.join(skillsDir, 'index.json'), 'utf8'));
  ok(v4.version === 4, 'apply 后 version=4');
  ok(v4.entries.length === 5, '条目数不变');
  ok(new Set(v4.entries.map((entry) => entry.no)).size === 5, '书号唯一');
  ok(v4.entries.every((entry) => Array.isArray(entry.readers)), '每条都有 readers');
  const qq = v4.entries.find((entry) => entry.id === 'qq-rule');
  ok(qq.readers.join(',') === 'qq-group', 'qq-group 映射正确');
  const global = v4.entries.find((entry) => entry.id === 'global-note');
  ok(global.readers.sort().join(',') === 'bili,paint,pet,qq-group,qq-private', 'global 映射成五读者');
  const pet = v4.entries.find((entry) => entry.id === 'pet-behavior');
  ok(pet.readers.join(',') === 'pet' && pet.tags.includes('功能:桌宠'), 'pet 映射 + 功能标签');
  const lang = v4.entries.find((entry) => entry.id === 'lang-sim-owner');
  ok(lang.tags.includes('功能:语言模式') && lang.tags.includes('模式:仿真') && lang.tags.includes('对象:主人'), '语言模式功能标签');
  ok(fs.readFileSync(path.join(skillsDir, 'qq-rule.md'), 'utf8') === beforeMd, '正文 .md 一个字节没动');
  ok(fs.readFileSync(path.join(skillsDir, 'prog-skill', 'main.js'), 'utf8') === beforeCode, '程序 main.js 一个字节没动');
  const progMeta = JSON.parse(fs.readFileSync(path.join(skillsDir, 'prog-skill', 'skill.json'), 'utf8'));
  ok(progMeta.no > 0 && progMeta.readers.join(',') === 'bili', '程序 skill.json 同步书号/读者');
  ok(fs.existsSync(path.join(skillsDir, 'numbers.json')) && fs.existsSync(path.join(skillsDir, 'meta.json')) && fs.existsSync(path.join(skillsDir, 'shelves.json')), 'numbers/meta/shelves 落盘');
  ok(fs.readdirSync(BACKUP).length === 1, 'apply 写了 _work 备份根');
  ok(fs.existsSync(path.join(DATA, 'backups')) && fs.readdirSync(path.join(DATA, 'backups')).length === 1, 'apply 写了 data/backups');

  // 3) check
  const checked = run(['--check']);
  ok(checked.code === 0, 'check exit 0', `${checked.stdout} ${checked.stderr}`.slice(0, 800));

  // 4) 幂等：再 apply 不重排书号
  const beforeNumbers = fs.readFileSync(path.join(skillsDir, 'numbers.json'), 'utf8');
  const again = run(['--apply']);
  ok(again.code === 0, '二次 apply exit 0');
  ok(fs.readFileSync(path.join(skillsDir, 'numbers.json'), 'utf8') === beforeNumbers, '二次 apply 不重排书号');
} finally {
  fs.rmSync(DATA, { recursive: true, force: true });
  fs.rmSync(HOME, { recursive: true, force: true });
  fs.rmSync(BACKUP, { recursive: true, force: true });
}

if (process.exitCode) console.error('\n❌ test-migrate-p27-skills 失败');
else console.log(`\n✅ test-migrate-p27-skills 通过（${passed} 项）`);
