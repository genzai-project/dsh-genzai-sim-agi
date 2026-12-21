// @domain character
/**
 * P76-S7（R22/R23）：桌宠通用软件任务后的技巧沉淀——沿用现有技巧系统（无新页面/新存储），
 * 只在保存前/检索侧加确定性敏感串校验与脱敏（临时角色目录；不读写真实 data/）。
 *
 * 覆盖：
 *  - 纯函数 skill-sanitize：密码/验证码/token/Authorization/聊天原文 等明显敏感串被识别；普通技巧说明不误伤；
 *    redactSkillText 脱敏保留周围正文；inspectSkillPayload/describeSkillProblems 不回显原文；
 *  - saveSkill 保存一个通用软件操作技巧（适用软件/窗口特征、whenToUse、步骤、验证点、注意事项、tags、readers=['pet']）→
 *    索引/读者（main/pet 可读，qq-group 不可读）/读回/whenToUse/tags/书号/更新/归档全部正确；正文不被整篇注入索引；
 *  - 保存前拒绝：标题/摘要/whenToUse/正文/程序代码/tags/inputExample/reason 任一含明显敏感串 → 抛 SKILL_SENSITIVE，
 *    错误文案不含原文，角色目录下不生成任何技巧文件（不落盘）；
 *  - 读侧脱敏：手工放置的旧技巧（索引元数据/正文含敏感串）读出/渲染/搜索都不泄露原文，索引重写后盘上元数据也干净；
 *  - 旧技巧/程序技巧回归：无敏感串的文本/程序技巧照常保存、启用标记/权限/书号/读回不变；默认 seed 不受影响；
 *  - 接线契约：home_skill MCP schema 透传 whenToUse；路由 write/approve 先 inspectSkillPayload；persona/home_skill 描述含
 *    「先查已有→按步骤做→成功后保存/更新」「不保存密码/验证码/密钥/聊天原文」「技巧不替代租约/审批/额度」。
 *
 * 运行：node scripts/test-pet-skill-sediment.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
};
const eq = (actual, expected, label) => ok(actual === expected, label, `（实际 ${JSON.stringify(actual)}）`);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
const tempDirs = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const sanitize = await import('../src/skill-sanitize.js');
const skills = await import('../src/skills.js');
const perms = await import('../src/skill-permissions.js');
const search = await import('../src/skill-search.js');
const requests = await import('../src/skill-requests.js');

const STEP_BODY = [
  '适用软件/窗口特征：记事本类文本编辑器；窗口标题含「记事本」/「Notepad」，菜单栏有「文件」。',
  '步骤：',
  '1. 看当前窗口，确认是要保存的文档。',
  '2. 按 Ctrl+Shift+S（或菜单「文件」→「另存为」）。',
  '3. 在文件名框填入目标文件夹路径和文件名，点「保存」。',
  '验证点：窗口标题/状态栏变成新文件名，资源管理器里目标文件存在。',
  '注意事项：路径先确认再覆盖；覆盖已有文件属于删除/替换类，先停下问主人。',
].join('\n');

const SENSITIVE_SAMPLES = [
  ['password', '登录密码：hunter2', 'hunter2'],
  ['password', '我的密码是 abc12345', 'abc12345'],
  ['password', 'password: hunter2', 'hunter2'],
  ['verification_code', '验证码：123456', '123456'],
  ['verification_code', '验证码 654321', '654321'],
  ['verification_code', 'OTP is 123456', '123456'],
  ['token', 'token=abcd1234', 'abcd1234'],
  ['token', 'api_key=abc123def456', 'abc123def456'],
  ['authorization', 'Authorization: Bearer abcdefgh12345678', 'abcdefgh12345678'],
  ['authorization', 'Authorization: Basic dXNlcjpwYXNz', 'dXNlcjpwYXNz'],
  ['token', 'Bearer abcdefgh12345678', 'abcdefgh12345678'],
  ['secret', 'sk-1234567890abcdefghij', 'sk-1234567890abcdefghij'],
  ['token', '令牌：abcd1234ef', 'abcd1234ef'],
  ['chat_transcript', '聊天原文：小明说今晚八点老地方见', '今晚八点老地方见'],
  ['chat_transcript', '聊天记录：小红说她明天不上班', '小红说她明天不上班'],
  ['chat_transcript', '小明：今晚八点老地方见\n小红：好的，我准时到', '今晚八点老地方见'],
  ['chat_transcript', '她说：“今晚别等我了，加班到很晚”', '加班到很晚'],
];

try {
  console.log('## 1. 纯函数：明显敏感串识别（密码/验证码/token/Authorization/聊天原文）');
  {
    for (const [expectedKind, sample, raw] of SENSITIVE_SAMPLES) {
      const kinds = sanitize.findSkillSensitivity(sample);
      ok(kinds.length > 0, `识别敏感串（${expectedKind}）：${raw.slice(0, 6)}…`);
      ok(kinds.some((k) => expectedKind === 'secret' ? ['secret', 'token', 'authorization'].includes(k) : k === expectedKind),
        `类别命中 ${expectedKind}（实际 ${kinds.join(',')}）`);
      const redacted = sanitize.redactSkillText(sample);
      ok(!redacted.includes(raw), `脱敏后不含原文（${expectedKind}）`);
      ok(redacted.includes('[已隐去]'), `脱敏后留下 [已隐去] 标记（${expectedKind}）`);
    }
    const header = sanitize.redactSkillText('Authorization: Bearer abcdefgh12345678\n下一步点保存');
    ok(!header.includes('abcdefgh12345678') && !header.includes('Authorization') && header.includes('下一步点保存'), 'Authorization 头被整段隐去，后续正文保留');
    const pw = sanitize.redactSkillText('先看窗口，登录密码：hunter2，然后点保存');
    ok(!pw.includes('hunter2') && pw.includes('先看窗口') && pw.includes('然后点保存'), '密码脱敏后保留上下文');
    const chat = sanitize.redactSkillText('步骤：\n小明：今晚八点老地方见\n小红：好的，我准时到\n验证点：文件出现');
    ok(!chat.includes('今晚八点') && !chat.includes('我准时到') && chat.includes('步骤：') && chat.includes('验证点：文件出现'), '聊天转写行被脱敏，技术说明行仍保留');
    const labeled = sanitize.redactSkillText('注意：聊天原文：小明说今晚八点见\n下一步：保存');
    ok(!labeled.includes('小明说今晚八点见') && labeled.includes('下一步：保存'), '带标签的聊天原文整行隐去');

    ok(sanitize.findSkillSensitivity('注意：先保存再关闭').length === 0, '技术说明「注意：先保存再关闭」不误伤');
    ok(sanitize.findSkillSensitivity('验证：文件出现在列表里').length === 0, '验证点不误伤');
    ok(sanitize.findSkillSensitivity('授权：先让主人点「允许这一步」').length === 0, '授权说明不误伤');
    ok(sanitize.findSkillSensitivity('密码输入框在登录页，别自己填').length === 0, '只提“密码输入框”不误伤（没有密码值）');
    ok(sanitize.findSkillSensitivity(STEP_BODY).length === 0, '通用软件操作技巧正文（含适用软件/步骤/验证点/注意事项）不误伤');
    ok(sanitize.findSkillSensitivity('软件：记事本\n窗口特征：标题栏含记事本\n步骤：\n1. 打开文件菜单\n2. 点另存为\n验证点：新文件名出现\n注意事项：先备份').length === 0,
      '「软件：/窗口特征：/注意事项：」等结构化标签不当作聊天转写');

    const inspectBad = sanitize.inspectSkillPayload({ title: '登录做法', summary: 'ok', body: '先打开页面，登录密码：hunter2，再点确定' });
    eq(inspectBad.ok, false, 'inspectSkillPayload 发现正文敏感串');
    ok(inspectBad.problems.some((p) => p.field === 'body' && p.kinds.includes('password')), 'problems 指向 body + password');
    const badJson = JSON.stringify(inspectBad);
    const described = sanitize.describeSkillProblems(inspectBad.problems);
    eq(described.code, 'SKILL_SENSITIVE', 'describeSkillProblems code=SKILL_SENSITIVE');
    ok(!badJson.includes('hunter2') && !described.error.includes('hunter2') && !described.hint.includes('hunter2'), 'problems/错误文案不回显敏感原文');
    ok(described.error.includes('正文') && described.error.includes('密码/口令'), '错误文案点明字段和类别');
    ok(described.hint.includes('不要保存密码') && described.hint.includes('验证码') && described.hint.includes('聊天原文'), 'hint 说明不要保存哪些内容');
    eq(sanitize.inspectSkillPayload({ title: '通用技巧', body: STEP_BODY, tags: ['通用软件', '记事本'] }).ok, true, '正常 payload 通过 inspectSkillPayload');
    eq(sanitize.inspectSkillPayload({ tags: ['正常', 'token=abcd1234'] }).ok, false, 'tags 里的敏感串也会被抓到');
  }

  console.log('## 2. 保存通用软件技巧 → 索引/读者/读回/whenToUse/tags 正确（临时角色目录）');
  {
    const dir = tempDir('genzai-skill-sediment-');
    const saved = skills.saveSkill(dir, {
      id: 'notepad-save-as',
      title: '记事本另存为文件',
      summary: '通用软件操作：把当前文档另存到指定文件夹',
      whenToUse: '需要把记事本内容另存为文件时',
      tags: ['通用软件', '记事本', '文件整理'],
      readers: ['pet'],
      kind: 'text',
      createdBy: 'main',
      body: STEP_BODY,
    }, 1_800_000_000_000);
    eq(saved.ok, true, 'saveSkill 成功');
    eq(saved.entry.id, 'notepad-save-as', 'id 正确');
    eq(saved.entry.title, '记事本另存为文件', '标题读回正确');
    eq(saved.entry.summary, '通用软件操作：把当前文档另存到指定文件夹', '摘要正确');
    eq(saved.entry.whenToUse, '需要把记事本内容另存为文件时', 'whenToUse 正确落索引');
    ok(saved.entry.tags.includes('通用软件') && saved.entry.tags.includes('记事本') && saved.entry.tags.includes('文件整理'), 'tags 正确落索引');
    ok(saved.entry.readers.includes('pet'), 'readers 含 pet');
    eq(saved.entry.kind, 'text', 'kind=text');
    eq(saved.entry.text, true, 'text=true');
    eq(saved.entry.program, false, 'program=false');
    ok(saved.entry.no >= 1, '分配书号 no≥1');
    const no = saved.entry.no;

    const paths = skills.skillsPaths(dir);
    ok(fs.existsSync(path.join(paths.dir, 'notepad-save-as.md')), '正文文件写在角色包 skills/ 下');
    ok(!fs.existsSync(path.join(paths.dir, 'notepad-save-as', 'main.js')), '文本技巧不生成程序层 main.js');
    const indexRaw = fs.readFileSync(paths.index, 'utf8');
    const indexJson = JSON.parse(indexRaw);
    const metaRaw = fs.readFileSync(paths.meta, 'utf8');
    const indexMd = fs.readFileSync(paths.indexMd, 'utf8');
    ok(indexRaw.includes('whenToUse') && indexRaw.includes('记事本另存为文件') && indexJson.entries.length === 1, 'index.json 有该条与 whenToUse');
    ok(indexJson.entries[0].tags.includes('通用软件') && indexJson.entries[0].readers.includes('pet'), 'index.json 带 tags/readers');
    ok(metaRaw.includes('whenToUse') && metaRaw.includes('需要把记事本内容另存为文件时'), 'meta.json 持久化 whenToUse');
    ok(indexMd.includes('记事本另存为文件') && indexMd.includes('通用软件操作：把当前文档另存到指定文件夹'), 'INDEX.md 渲染标题+一句话摘要');
    ok(!indexMd.includes('Ctrl+Shift+S'), 'INDEX.md 不内联整篇步骤正文（按需读取）');
    const mdRaw = fs.readFileSync(path.join(paths.dir, 'notepad-save-as.md'), 'utf8');
    ok(mdRaw.startsWith('# 记事本另存为文件') && mdRaw.includes('按 Ctrl+Shift+S') && mdRaw.includes('验证点：'), '正文 .md 完整写入（标题/步骤/验证点）');

    const idx = skills.readSkillsIndex(dir);
    eq(idx.entries.length, 1, 'readSkillsIndex 1 条');
    eq(idx.entries[0].no, no, '书号稳定');
    const entry = idx.entries[0];
    eq(perms.canReadSkill(entry, 'main'), true, 'main 可读');
    eq(perms.canReadSkill(entry, 'pet'), true, 'pet 可读（readers 含 pet）');
    eq(perms.canReadSkill(entry, 'qq-group'), false, 'qq-group 不可读（读者隔离仍在）');
    eq(perms.canReadSkill(entry, 'bili'), false, 'bili 不可读');

    const listsMain = skills.listSkills(dir, { scope: 'main' });
    const listsPet = skills.listSkills(dir, { scope: 'pet' });
    const listsQq = skills.listSkills(dir, { scope: 'qq-group' });
    eq(listsMain.length, 1, 'listSkills(main) 含 1 条');
    eq(listsPet.length, 1, 'listSkills(pet) 含 1 条');
    eq(listsQq.length, 0, 'listSkills(qq-group) 不泄露不可读条目');
    eq(search.searchSkills(idx.entries, { q: '另存为', channel: 'main' }).length, 1, 'search(main, 另存为) 命中');
    eq(search.searchSkills(idx.entries, { q: '另存为', channel: 'pet' }).length, 1, 'search(pet, 另存为) 命中');
    eq(search.searchSkills(idx.entries, { q: '另存为', channel: 'qq-group' }).length, 0, 'search(qq-group) 不泄露');
    eq(search.searchSkills(idx.entries, { q: '通用软件', channel: 'main' }).length, 1, 'search 按标签/摘要可查');
    eq(search.searchSkills(idx.entries, { tags: ['记事本', '文件整理'], channel: 'main' }).length, 1, 'search 按 tags AND 命中');

    const read = skills.readSkill(dir, 'notepad-save-as');
    ok(read && read.body.includes('步骤：') && read.body.includes('Ctrl+Shift+S') && read.body.includes('验证点：') && read.body.includes('注意事项：'), 'readSkill 读回完整通用步骤/验证点/注意事项');
    eq(read.whenToUse, '需要把记事本内容另存为文件时', 'readSkill 返回 whenToUse');
    eq(read.title, '记事本另存为文件', 'readSkill 返回标题');
    const readByNo = skills.readSkill(dir, `#${String(no).padStart(3, '0')}`, { count: true });
    eq(readByNo.id, 'notepad-save-as', '按书号读回同一条');
    eq(readByNo.useCount, 1, '带 count 读一次 useCount=1');
    const renderedMain = skills.renderSkillsIndex(dir, { scope: 'main' });
    const renderedPet = skills.renderSkillsIndex(dir, { scope: 'pet' });
    const renderedQq = skills.renderSkillsIndex(dir, { scope: 'qq-group' });
    ok(renderedMain.includes('记事本另存为文件') && renderedMain.includes('通用软件操作：把当前文档另存到指定文件夹'), '索引注入含标题+摘要');
    ok(renderedMain.includes('id=notepad-save-as') && !renderedMain.includes('Ctrl+Shift+S'), '索引只给标题+摘要，不带整篇正文');
    ok(renderedPet.includes('记事本另存为文件') && renderedQq === '', '读者：桌宠看得到、QQ 群看不到');

    // 更新同一条技巧：书号不变、不重复建条、正文为新版
    const updated = skills.saveSkill(dir, {
      id: 'notepad-save-as', title: '记事本另存为文件（更新）', summary: '更新后的摘要', whenToUse: '另存为时',
      tags: ['通用软件', '记事本'], readers: ['pet'], kind: 'text', body: `${STEP_BODY}\n补充：保存后核对扩展名。`,
    }, 1_800_000_100_000);
    eq(updated.entry.no, no, '更新同一条技巧书号不变（不复用/不跳号）');
    eq(updated.entry.title, '记事本另存为文件（更新）', '更新后的标题生效');
    const reread = skills.readSkill(dir, 'notepad-save-as');
    ok(reread.body.includes('补充：保存后核对扩展名'), '更新后的正文可读回');
    ok(fs.readFileSync(path.join(paths.dir, 'notepad-save-as.md'), 'utf8').includes('补充：保存后核对扩展名'), '更新后 .md 为新版正文');
    eq(skills.readSkillsIndex(dir).entries.length, 1, '更新后仍只有 1 条（不重复建条）');

    // 默认读者：不传 readers → 只主循环/工作可读
    const privateSkill = skills.saveSkill(dir, { id: 'main-only-tip', title: '只给主循环的小技巧', body: '只记通用步骤，不带隐私。' });
    ok(privateSkill.entry.readers.length === 0, '不传 readers → readers=[]（仅主循环/工作）');
    eq(perms.canReadSkill(privateSkill.entry, 'main'), true, 'readers=[]：main 仍可读');
    eq(perms.canReadSkill(privateSkill.entry, 'pet'), false, 'readers=[]：pet 不可读');
    ok(perms.canReadSkill({ readers: ['pet'] }, 'pet'), '纯函数 double check：readers=[pet] 可被 pet 读');
  }

  console.log('## 3. 保存前拒绝：敏感样串写入标题/摘要/whenToUse/正文/代码/标签等 → SKILL_SENSITIVE 且不落盘、不回显原文');
  {
    const dir = tempDir('genzai-skill-reject-');
    const attempts = [
      ['title', { title: '登录技巧 密码：hunter2', body: '正文正常' }, 'password', 'hunter2'],
      ['summary', { title: '摘要敏感', summary: '摘要里带验证码：654321', body: '正文正常' }, 'verification_code', '654321'],
      ['whenToUse', { title: '何时用敏感', whenToUse: '登录时输入 token=abcd1234', body: '正文正常' }, 'token', 'abcd1234'],
      ['body', { title: '正文敏感', body: '步骤一打开页面\nAuthorization: Bearer abcdefgh12345678\n步骤二点保存' }, 'authorization', 'abcdefgh12345678'],
      ['body', { title: '正文聊天原文', body: '步骤一打开聊天\n聊天原文：小明说今晚八点老地方见\n验证点：发送成功' }, 'chat_transcript', '今晚八点老地方见'],
      ['body', { title: '正文成段转写', body: '案例：\n小明：周末来我家吃饭吧\n小红：好的我带饮料\n之后点保存' }, 'chat_transcript', '周末来我家吃饭吧'],
      ['code', { title: '程序里带密钥', code: "module.exports = () => ({ key: 'api_key=abc123def456' });" }, 'token', 'abc123def456'],
      ['tags', { title: '标签敏感', body: '正文正常', tags: ['正常标签', 'password: hunter2'] }, 'password', 'hunter2'],
      ['inputExample', { title: '输入示例敏感', code: 'module.exports = () => 1', inputExample: '{"登录密码":"hunter2"}' }, 'password', 'hunter2'],
      ['reason', { title: '理由敏感', body: '正文正常', reason: '因为她把 sk-1234567890abcdefghij 写在了这里' }, 'secret', 'sk-1234567890abcdefghij'],
    ];
    for (const [field, payload, kind, raw] of attempts) {
      let caught = null;
      try {
        skills.saveSkill(dir, payload);
      } catch (error) {
        caught = error;
      }
      ok(caught && caught.code === 'SKILL_SENSITIVE', `保存被拒（${field}/${kind}）→ SKILL_SENSITIVE`);
      ok(Boolean(caught) && !String(caught.message).includes(raw), `拒绝文案不回显原文（${field}/${kind}）`);
      ok(Boolean(caught) && !JSON.stringify(caught.problems || []).includes(raw), `problems 不含原文（${field}/${kind}）`);
      ok(Boolean(caught) && Array.isArray(caught.problems) && caught.problems.some((p) => p.field === field), `problems 指向字段 ${field}`);
    }
    const skillsDir = path.join(dir, 'skills');
    ok(!fs.existsSync(skillsDir), '被拒的保存没有在角色目录创建任何技巧文件/索引（不落盘）');
    const leftovers = fs.readdirSync(dir);
    eq(leftovers.length, 0, '角色目录为空（无 tmp/备份残留）');
  }

  console.log('## 4. 读侧脱敏：旧数据里已有的明显敏感串不会被读出/渲染/搜索泄露，索引重写后盘上也干净');
  {
    const dir = tempDir('genzai-skill-legacy-');
    const paths = skills.skillsPaths(dir);
    fs.mkdirSync(paths.dir, { recursive: true });
    fs.writeFileSync(path.join(paths.dir, 'legacy-tip.md'), [
      '# 旧技巧 登录密码：hunter2',
      '> 旧摘要 验证码：123456',
      '',
      '步骤：先打开页面。',
      '输入 Authorization: Bearer abcdefgh12345678 后点登录。',
      '聊天原文：小明说今晚八点老地方见',
      '小明：周末来我家吃饭吧',
      '小红：好的我带饮料',
      '验证点：页面跳转到首页。',
      '',
    ].join('\n'));
    fs.writeFileSync(paths.index, JSON.stringify({
      version: 4,
      updatedAt: new Date(1_800_000_000_000).toISOString(),
      nextNo: 2,
      entries: [{
        no: 1, id: 'legacy-tip', title: '旧技巧 登录密码：hunter2', summary: '旧摘要 验证码：123456', whenToUse: '密码：hunter2 时',
        tags: ['旧标签'], readers: [], kind: 'text', text: true, program: false, runtime: '', path: 'skills/legacy-tip.md',
        enabled: false, permissions: 0, inputExample: '', source: 'owner', createdBy: 'main', approvedBy: '', approvedAt: '',
        createdAt: '', updatedAt: '', useCount: 0, lastUsedAt: '', app: null,
      }],
    }, null, 2));
    const idx = skills.readSkillsIndex(dir);
    eq(idx.entries.length, 1, '旧索引读出 1 条');
    const entry = idx.entries[0];
    ok(!entry.title.includes('hunter2') && entry.title.includes('[已隐去]'), '索引标题脱敏');
    ok(!entry.summary.includes('123456') && entry.summary.includes('[已隐去]'), '索引摘要脱敏');
    ok(!entry.whenToUse.includes('hunter2') && entry.whenToUse.includes('[已隐去]'), '索引 whenToUse 脱敏');
    const lists = skills.listSkills(dir, { scope: 'main' });
    const listJson = JSON.stringify(lists);
    ok(!listJson.includes('hunter2') && !listJson.includes('123456'), 'listSkills 结果不含敏感原文');
    const found = search.searchSkills(idx.entries, { q: '旧技巧', channel: 'main' });
    ok(found.length === 1 && !JSON.stringify(found).includes('hunter2'), 'search 结果不含敏感原文');
    const rendered = skills.renderSkillsIndex(dir, { scope: 'main' });
    ok(rendered.includes('旧技巧') && !rendered.includes('hunter2') && !rendered.includes('123456') && rendered.includes('[已隐去]'), '渲染的索引注入已脱敏');
    const read = skills.readSkill(dir, 'legacy-tip');
    ok(read && read.body.includes('先打开页面') && read.body.includes('页面跳转到首页'), '正文非敏感内容仍可读');
    for (const raw of ['hunter2', 'abcdefgh12345678', 'Authorization', '小明说今晚八点老地方见', '周末来我家吃饭吧', '好的我带饮料', '123456']) {
      ok(read && !read.body.includes(raw), `读回正文已脱敏：不含「${raw.slice(0, 10)}…」`);
    }
    ok(read && read.body.includes('[已隐去]'), '正文脱敏留下 [已隐去] 标记');
    const indexAfter = fs.readFileSync(paths.index, 'utf8');
    ok(!indexAfter.includes('hunter2') && !indexAfter.includes('123456'), 'readSkillsIndex 重写后盘上 index.json 元数据也已脱敏（旧敏感串不残留于索引）');
    // 旧正文文件本身不删（不破坏旧数据），但不会再读出敏感串
    ok(fs.existsSync(path.join(paths.dir, 'legacy-tip.md')), '旧正文 .md 文件保留（不删旧数据）');
    // 修好旧技巧后重新保存可以成功
    const fixed = skills.saveSkill(dir, { id: 'legacy-tip', title: '旧技巧（清理后）', summary: '已清理', body: '步骤：先打开页面。\n验证点：页面跳转到首页。', kind: 'text' });
    eq(fixed.entry.title, '旧技巧（清理后）', '清理后的同 id 技巧可重新保存');
    ok(!skills.readSkill(dir, 'legacy-tip').body.includes('[已隐去]'), '重新保存的干净正文不再被脱敏');
  }

  console.log('## 5. 旧技巧/程序技巧回归 + 请求 payload/接线契约');
  {
    const dir = tempDir('genzai-skill-regress-');
    const text = skills.saveSkill(dir, { id: 'plain-tip', title: '普通文本技巧', summary: '两句', whenToUse: '需要时', body: '正文：先看再点。', readers: ['qq-private'] });
    eq(text.ok, true, '普通文本技巧照常保存');
    const prog = skills.saveSkill(dir, {
      id: 'calc-plus-one', title: '纯计算加一', summary: '程序技巧回归', whenToUse: '需要加一时',
      code: 'module.exports = (input) => ({ n: Number((input && input.n) || 0) + 1 });',
      kind: 'program', permissions: 1, source: 'owner', enabled: true, inputExample: '{"n": 1}', readers: ['work'],
    });
    eq(prog.ok, true, '普通程序技巧照常保存');
    eq(prog.entry.program, true, 'program=true');
    eq(prog.entry.text, false, '纯程序 text=false');
    eq(prog.entry.enabled, true, '主人已启用的纯计算程序技巧 enabled=true');
    eq(prog.entry.permissions, 1, 'permissions=1 不变');
    const readProg = skills.readSkill(dir, 'calc-plus-one');
    ok(readProg && readProg.code.includes('module.exports') && readProg.code.includes('+ 1'), '程序代码读回不被误脱敏');
    eq(readProg.whenToUse, '需要加一时', '程序技巧也能带 whenToUse');
    const idx = skills.readSkillsIndex(dir);
    eq(idx.entries.length, 2, '文本+程序各 1 条');
    ok(idx.entries.every((entry) => entry.no > 0) && new Set(idx.entries.map((e) => e.no)).size === 2, '书号稳定且不重复');
    // 默认种子（主动开口文本 + 程序）不触发敏感校验
    const seeded = skills.saveSkill(dir, { id: skills.DEFAULT_SKILL_IDS.text, title: '主动开口的分寸', body: '只写通用经验：先想想主人方不方便，再决定要不要开口。' });
    eq(seeded.ok, true, '默认真源风格的文本技巧可保存');

    const built = requests.buildSkillRequestPayload({ title: '请求里的技巧', summary: '摘要', whenToUse: '需要另存为时', tags: ['通用软件'], body: '步骤：点文件→另存为。', readers: ['pet'] }, { requester: 'work', requesterKey: 'subsystem:work' });
    eq(built.ok, true, 'buildSkillRequestPayload 正常');
    eq(built.payload.whenToUse, '需要另存为时', '请求 payload 透传 whenToUse');
    ok(built.payload.tags.includes('通用软件'), '请求 payload 带 tags');

    const mcpSrc = fs.readFileSync(path.join(ROOT, 'src', 'mcp-snowluma-safe.js'), 'utf8');
    const skillTool = mcpSrc.slice(mcpSrc.indexOf("server.tool(\n  'home_skill',"), mcpSrc.indexOf("server.tool(\n  'home_skill_admin',"));
    ok(skillTool.includes('whenToUse: z.string()') && skillTool.includes('async ({ key, token, action, id, no, q: query, tags, title, summary, whenToUse, body'), 'home_skill MCP schema 与处理函数都带 whenToUse');
    ok(skillTool.includes('JSON.stringify({ key, action, id, title, summary, whenToUse, body'), 'home_skill write/request 请求体透传 whenToUse + tags');
    ok(skillTool.includes('tags, readers, permissions, reason') || skillTool.includes('tags,'), 'home_skill 请求体仍带 tags/readers');
    ok(skillTool.includes('先查已有') && skillTool.includes('不存密码/验证码/密钥/令牌/聊天原文'), 'home_skill 工具描述含先查再存/不存敏感内容指引');
    ok(skillTool.includes('不替代租约/审批/额度'), 'home_skill 描述写明技巧不替代租约/审批/额度');
    const routeSrc = fs.readFileSync(path.join(ROOT, 'src', 'bridge', 'routes', 'social-v2-home-tools.js'), 'utf8');
    ok(routeSrc.includes("from '../../skill-sanitize.js'") && routeSrc.includes('inspectSkillPayload') && routeSrc.includes('SKILL_SENSITIVE'), 'home_skill 路由 write/approve 接上保存前敏感串校验（400）');
    ok(routeSrc.includes("whenToUse: body.whenToUse !== undefined ? body.whenToUse : request.whenToUse"), 'approve 合并请求时透传 whenToUse');
    const persona = fs.readFileSync(path.join(ROOT, 'dsh', 'agent-presets', 'genzai-main', 'agent.cordis.yml'), 'utf8');
    for (const phrase of ['电脑任务技巧', 'home_skill(action="list"|"search")', 'whenToUse', 'home_skill(action="write")', '不要保存密码/验证码/密钥/令牌/聊天原文', '不替代租约/审批/额度/预算', '不会自动执行代码', '一次性的小操作不必都写']) {
      ok(persona.includes(phrase), `persona 技巧指引含「${phrase}」`);
    }
    const patch = fs.readFileSync(path.join(PLUGIN, 'presets', 'genzai-main.patch.yml'), 'utf8');
    ok(patch.includes('电脑任务技巧') && patch.includes('whenToUse'), '生成 patch 同步技巧指引');
    ok(!patch.includes('先看再点') && !patch.includes('Ctrl+Shift+S') && !persona.includes('Ctrl+Shift+S') && !persona.includes('步骤一打开页面'), '技巧正文没有整篇常驻进 persona/patch（保持按需读取）');
  }
} finally {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

if (failures > 0) {
  console.error(`\n❌ test-pet-skill-sediment：${failures} 条失败`);
  process.exit(1);
}
console.log('\n✅ test-pet-skill-sediment：全部通过');
