// @domain ui
// P75-S7（R17）：可见文案回归门禁 + S6 遗留小项（能力状态色 / 语音自检诊断）回归。
// 目的：防止已经清理过的内部代号 / 配置键 / 工具名 / 源码路径 / 真实实例域名回流到常显文案。
// 原则：
//   1) 只拦「已经修过的高风险词」；不是满屏正则，不扫普通中文说明。
//   2) 注释里的迭代代号/实现说明不算可见文案（先剥离注释再扫）。
//   3) ?（HelpTip/HoverHint/title/help/hint）、默认折叠、诊断折叠里的合法排障信息，
//      用「精确片段白名单」逐条豁免（allow[].text 必须是源码里真实存在的一段），
//      白名单过期（片段不存在）同样报红；不允许按整文件/整行通配放行。
import fs from 'node:fs';

const root = new URL('../', import.meta.url);
const read = (rel) => fs.readFileSync(new URL(rel, root), 'utf8');
const UI = 'plugins/dsh-genzai-sim-agi/src-ui/';
const uiNames = fs.readdirSync(new URL(UI, root)).filter((f) => (f.endsWith('.js') && f !== '05b-capabilities.js') || f.endsWith('.css')).sort();
const raw = new Map();
for (const name of uiNames) raw.set(name, read(UI + name));
raw.set('src/capabilities/catalog.js', read('src/capabilities/catalog.js'));

let passed = 0;
const failures = [];
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { failures.push(label); console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
}
const includes = (text, needle, label) => ok(String(text).includes(needle), label, `缺少：${needle}`);
const notIncludes = (text, needle, label) => ok(!String(text).includes(needle), label, `仍含：${needle}`);

// ── 注释剥离（保留换行与长度；字符串/模板字面量/正则字面量里的 //、/* 不算注释）────────
// 正则字面量里可以出现引号（例如 `/[^\s"'，；、）)]+/`），词法器必须认识 `/regex/`，
// 否则会把正则里的 `"` 当成字符串开头、一路吃到文件末尾，后面的注释就被当成文案（误报）。
const REGEX_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'do', 'else',
  'case', 'yield', 'await', 'throw',
]);
function stripComments(src) {
  const out = src.split('');
  let i = 0;
  let state = 'code';
  let regexAllowed = true;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (state === 'line') {
      if (ch === '\n') state = 'code';
      else out[i] = ' ';
      i += 1;
      continue;
    }
    if (state === 'block') {
      if (ch === '*' && next === '/') { out[i] = ' '; out[i + 1] = ' '; i += 2; state = 'code'; continue; }
      if (ch !== '\n') out[i] = ' ';
      i += 1;
      continue;
    }
    if (state === 'dq' || state === 'sq' || state === 'tpl') {
      // 字符串 / 模板字面量：跳过转义，找同种引号收尾（内容原样保留，位置不变）。
      if (ch === '\\') { i += 2; continue; }
      const quote = state === 'dq' ? '"' : state === 'sq' ? "'" : '`';
      if (ch === quote) { state = 'code'; regexAllowed = false; }
      i += 1;
      continue;
    }
    // ── code ──
    if (ch === '/' && next === '/') { out[i] = ' '; out[i + 1] = ' '; i += 2; state = 'line'; continue; }
    if (ch === '/' && next === '*') { out[i] = ' '; out[i + 1] = ' '; i += 2; state = 'block'; continue; }
    if (ch === '/' && regexAllowed) {
      // 正则字面量：整段原样跳过（引号/斜杠都不当分隔符）。
      i += 1;
      let inClass = false;
      while (i < src.length) {
        const c = src[i];
        if (c === '\\') { i += 2; continue; }
        if (c === '\n') break;
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) { i += 1; break; }
        i += 1;
      }
      while (i < src.length && /[a-z]/.test(src[i])) i += 1;
      regexAllowed = false;
      continue;
    }
    if (ch === '"') { state = 'dq'; regexAllowed = false; i += 1; continue; }
    if (ch === "'") { state = 'sq'; regexAllowed = false; i += 1; continue; }
    if (ch === '`') { state = 'tpl'; regexAllowed = true; i += 1; continue; }
    if (/[A-Za-z_$]/.test(ch)) {
      const from = i;
      while (i < src.length && /[A-Za-z0-9_$]/.test(src[i])) i += 1;
      regexAllowed = REGEX_KEYWORDS.has(src.slice(from, i));
      continue;
    }
    if (/[0-9]/.test(ch)) {
      while (i < src.length && /[0-9A-Za-z_.]/.test(src[i])) i += 1;
      regexAllowed = false;
      continue;
    }
    if (ch === ')' || ch === ']') { regexAllowed = false; i += 1; continue; }
    if (ch === '\n' || ch === ' ' || ch === '\t' || ch === '\r') { i += 1; continue; }
    regexAllowed = true;
    i += 1;
  }
  return out.join('');
}
const code = new Map([...raw].map(([name, src]) => [name, stripComments(src)]));

// ── 规则表：file='*' 扫全部 UI 源（含 console.css、catalog.js）；否则只扫该文件。
//    allow[].in 默认=规则 file；allow[].text 必须是源码里真实存在的精确片段。 ──────────
const p08c = raw.get('08c-prompt-inject.js');
const p08i = raw.get('08-inner.js');
const p09 = raw.get('09-qq.js');
const p09b = raw.get('09b-wechat.js');
const p16p = raw.get('16p-pet.js');
const p16l = raw.get('16l-mobile.js');
const p16h = raw.get('16h-tools.js');
const p16c = raw.get('16c-about.js');
const p16z = raw.get('16z-capabilities.js');
const p05 = raw.get('05-schema.js');
const p11p = raw.get('11-persona-memory.js');
const p16v = raw.get('16z-capability-video.js');
const catalog = raw.get('src/capabilities/catalog.js');
const cap05b = read(UI + '05b-capabilities.js');
const client = read('plugins/dsh-genzai-sim-agi/lib/client.js');

const RULES = [
  {
    id: '真实实例域名',
    re: /tail9a0450/gi,
    why: '真实 Tailscale 实例域名不得出现在任何 UI 源（占位示例用 example-tailnet.ts.net）',
  },
  {
    id: '旧版五板块口径',
    re: /五板块/g,
  why: '提示词/场景分组统一为七板块（主循环/QQ/微信/B站/工作/画画/游戏）',
  },
  {
    id: '内心活动悬空双色图例',
    re: /双色标记|这些会进提示词|这些只给你看|qbw-inner-scope/g,
    why: '规则已并入标题问号，不再有悬空图例/胶囊',
  },
  {
    id: '迭代代号',
    re: /\bP\d{1,3}(?:-R\d+)?\s*起|\bP7[345]\b|\bR30\b|\bP\d{2,3}\b|\bR\d{1,2}\s*起/g,
    why: '用户可见文案不出现 P/R 迭代代号（注释已剥离）',
  },
  {
    id: 'reserved2',
    re: /reserved2/g,
    why: 'P79-S3：运行模式常显与问号都改人话（预留位），可见文案里不再出现旧值',
    allow: [],
  },
  {
    id: 'home_* 工具名',
    re: /home_pet|home_eye|home_qq_note|home_prompt|home_inner_state/g,
    why: '工具名不进主区；仅允许留在 ? / 字段类型提示（title 悬停）里',
    allow: [
      { in: '09-qq.js', text: '或让 ta 用 home_qq_note(append) 一条一条记', where: '问号（技巧备注说明 HoverHint）' },
      { in: '08c-prompt-inject.js', text: '需要时用 home_prompt 读。', where: 'PROMPT_TYPE_HINTS[1] 只用于 chip title 与问号' },
      { in: '08c-prompt-inject.js', text: '指引 + home_prompt 地址', where: '问号（指针/内联说明 HoverHint）' },
    ],
  },
  {
    id: 'mcp__ 工具全名',
    re: /mcp__genzai__|mcp__paint__/g,
    why: 'P77-S6：工具页每行展示短名 + 完整名，完整名来自 /api/tools 动态数据（fullName 插值，不在 UI 源码写死 mcp__ 前缀）；UI 源码里不应再出现前缀字面量',
    uiOnly: true,
  },
  {
    id: 'pet-chat 模型提及',
    re: /pet-chat(?!-test)/g,
    why: '桌宠页不再提 pet-chat 模型；qbw-pet-chat-test 是内部 CSS 类名，不匹配',
  },
  {
    id: 'fish-guard.json 文件名',
    re: /fish-guard\.json/g,
    why: '原始文件名只在问号/排障里',
    allow: [{ in: '10-bili.js', text: '运行记录保存在本机数据目录的 fish-guard.json', where: '问号（同类账号保护说明 HoverHint）' }],
  },
  {
    id: 'package.json 来源',
    re: /package\.json/g,
    why: '版本卡不展示 package.json；只允许默认折叠的「项目信息与随包文档」详情里的来源字段（P77-S11）',
    allow: [
      { in: '16c-about.js', text: 'h("dt", null, "版本来源"), h("dd", null, data?.versionSource || "package.json")', where: '默认关闭的 `<details data-about-meta>` 项目信息里的版本来源字段' },
    ],
  },
  {
    id: 'CHANGELOG.md 文件名',
    re: /CHANGELOG\.md/g,
    why: 'P77-S11：更新记录来自 /about 返回的历史与日志文本，界面不再直接展示 CHANGELOG.md 文件名（无白名单命中，空 allow）',
    allow: [],
  },
  {
    id: '微信原始错误码',
    re: /FEATURE_DISABLED|WECHAT_VERSION_UNSUPPORTED/g,
    why: '主区错误条翻中文动作；原始枚举只在映射键/内部比较/问号/折叠诊断',
    allow: [
      { in: '09b-wechat.js', text: 'c === "FEATURE_DISABLED"', where: 'wechatErrText 映射键（不直接显示）' },
      { in: '09b-wechat.js', text: 'c === "WECHAT_VERSION_UNSUPPORTED"', where: 'wechatErrText 映射键（不直接显示）' },
      { in: '09b-wechat.js', text: 'lastErrorCode === "WECHAT_VERSION_UNSUPPORTED"', where: '内部比较（决定版本提示）' },
      { in: '09b-wechat.js', text: '（WECHAT_VERSION_UNSUPPORTED），不会偷偷兼容未知版本', where: '折叠诊断（小助手与诊断 AdvancedFold）' },
    ],
  },
  {
    id: 'wechat.allow.* 配置键',
    re: /wechat\.allow\./g,
    why: '微信页主标签不挂配置键；schema 里只允许作为 F() 第一参内部路径',
    allow: [
      { in: '05-schema.js', text: 'F("wechat.allow.private", "私聊白名单"', where: '内部配置路径（F 第一参，不显示）' },
      { in: '05-schema.js', text: 'F("wechat.allow.groups", "群白名单"', where: '内部配置路径（F 第一参，不显示）' },
    ],
  },
  {
    id: '九节脊梁（仅参数中心产品名）',
    re: /九节脊梁/g,
    why: '微信页不再用内部叫法；只有参数中心把「九节脊梁」当功能名（标签/组说明）',
    allow: [
      { in: '05-schema.js', text: '默认只开主循环常驻 + 九节脊梁', where: '参数中心组说明（产品功能名）' },
      { in: '05-schema.js', text: '"九节脊梁提示词"', where: '参数中心字段标签（产品功能名）' },
    ],
  },
  {
    id: '能力目录源码路径',
    re: /catalog\.js/g,
    why: '兜底错误页不再提示源码路径',
  },
];

let ruleChecks = 0;
let allowEntries = 0;
for (const rule of RULES) {
  const targets = rule.file && rule.file !== '*' ? [rule.file] : (rule.uiOnly ? uiNames : [...code.keys()]);
  const allowByFile = new Map();
  for (const a of rule.allow || []) {
    const file = a.in || rule.file;
    if (!allowByFile.has(file)) allowByFile.set(file, []);
    allowByFile.get(file).push(a);
  }
  for (const [file, list] of allowByFile) {
    for (const a of list) {
      ok(code.has(file) && code.get(file).includes(a.text), `白名单有效：${rule.id} · ${file} · ${a.where}`, `片段不存在：${a.text}`);
      allowEntries += 1;
    }
  }
  let hits = 0;
  const uncovered = [];
  for (const file of targets) {
    const text = code.get(file);
    if (text == null) continue;
    const allows = (rule.allow || []).filter((a) => (a.in || rule.file) === file);
    // 预先算出每个白名单片段在剥离注释后的源码里覆盖的区间。
    const spans = [];
    for (const a of allows) {
      let from = 0;
      for (;;) {
        const at = text.indexOf(a.text, from);
        if (at < 0) break;
        spans.push([at, at + a.text.length]);
        from = at + 1;
      }
    }
    rule.re.lastIndex = 0;
    let m;
    while ((m = rule.re.exec(text))) {
      hits += 1;
      const s = m.index;
      const e = s + m[0].length;
      const covered = spans.some(([a, b]) => s >= a && e <= b);
      if (!covered) {
        // 定位到原始行号，方便修。
        const line = text.slice(0, s).split('\n').length;
        uncovered.push(`${file}:${line} 「${m[0]}」${allows.length ? '（不在白名单片段内）' : ''}`);
      }
      if (m[0].length === 0) rule.re.lastIndex += 1;
    }
  }
  ruleChecks += 1;
  ok(uncovered.length === 0, `可见文案门禁 · ${rule.id}：0 处白名单外命中（允许 ${(rule.allow || []).length} 条）`, uncovered.length ? `\n   - ${uncovered.join('\n   - ')}` : '');
}
// 硬禁词在生成物里也必须为 0（生成物由 build-client 从源生成，这里兜底防止手改/漏构建）。
const clientCode = stripComments(client);
for (const token of ['tail9a0450', '五板块']) {
  ok(!clientCode.includes(token), `生成物 lib/client.js 非注释代码不含硬禁词「${token}」`, `仍含：${token}`);
}
ok(!client.includes('语音自检诊断信息') && !client.includes('LegacyVoicePanel') && client.includes('function VoiceVolcConfigForm('), 'P76-FIX S3：旧语音自检 UI 随旧兼容面板退役，生成物 lib/client.js 已重建（新架构火山备选配置组件在产物中）');

// ── 定向回归：09b 主区错误条调用中文映射（不是只删了字）────────────────────────────
includes(p09b, 'function wechatErrText(code, fallback)', '09b：错误码→中文映射函数存在');
includes(p09b, 'ovErr.code ? wechatErrText(ovErr.code', '09b：概览错误条走中文映射');
includes(p09b, 'lc.ok === false ? `失败：${wechatErrText(lc.code, "发送没成功")}`', '09b：最近发送失败走中文映射');
includes(p09b, '${helperMsg.code ? wechatErrText(helperMsg.code, "操作没成功，请稍后重试；仍然失败可以重启小助手")', '09b：小助手操作错误走中文映射');

// ── 定向回归：16l 未知 warning 只显示服务端人话/通用中文兜底，不拼原始 code；真实域名已换占位 ──
includes(p16l, 'warnings.map((item) => String(item?.message || "").trim() || "有一项设置需要注意，请检查后再保存。")', '16l：设置 warnings 只取人话 message，空则中文通用提示');
notIncludes(p16l, 'item.code', '16l：warnings 不拼 item.code');
notIncludes(p16l, 'item?.code', '16l：warnings 不拼 item?.code');
includes(p16l, 'https://example-tailnet.ts.net/m/', '16l：占位示例仍是 example-tailnet.ts.net');
notIncludes(p16l, 'tail9a0450', '16l：真实实例域名已移除');

// ── 定向回归：16p 主区/toast/chips 不再出现 home_*/pet-chat；home_inner_state 仅问号 ─────
const p16pCode = code.get('16p-pet.js');
ok(!/home_pet|home_eye/.test(p16pCode), '16p：非注释代码不含 home_pet/home_eye');
ok(!/pet-chat(?!-test)/.test(p16pCode), '16p：非注释代码不含 pet-chat 模型提及');
ok(!/home_inner_state/.test(p16pCode), '16p：非注释代码不再出现 home_inner_state（P79-S3 已改人话）');
includes(p16p, '数值只由 ta 自己更新（让 ta 自己更新心情）', '16p：问号里改说「让 ta 自己更新心情」');
includes(p16p, '}, h("b", null, label), h("span", null, action)))', '16p：部位反应 chips 只渲染中文标签+动作（不再拼英文反应键）');
const petChipsAt = p16p.indexOf('[["head", "头", "摸头", "pat"]');
const petChipsBlock = p16p.slice(petChipsAt, petChipsAt + 900);
ok(petChipsAt > 0 && petChipsBlock.includes('h("b", null, label), h("span", null, action)') && !/reactionKey\}/.test(petChipsBlock) && !/mcp__|home_|pet-chat/.test(petChipsBlock), '16p：部位反应 chips 区块不插值英文 reactionKey/home_*/mcp__/pet-chat');

// ── 定向回归：08c 五/七板块与主区外露（升级命令/落盘路径只在折叠或问号）──────────────────
  ok(code.get('08c-prompt-inject.js').includes('"全局（七板块共享）"'), '08c：全局作用域选项写七板块');
ok(!/五板块/.test(code.get('08c-prompt-inject.js')), '08c：非注释代码不再出现五板块');
const upgAt08c = p08c.indexOf('data?.upgradeRequired');
const upgBlock08c = p08c.slice(upgAt08c, upgAt08c + 900);
const detailsAt08c = upgBlock08c.indexOf('h("details"');
ok(upgAt08c > 0 && detailsAt08c > 0 && upgBlock08c.indexOf('upgrade-prompt-modules.mjs') > detailsAt08c, '08c：升级命令只在「升级/排障」折叠内');

// ── 定向回归：08-inner 双色图例已删，规则只在标题问号 ───────────────────────────────
ok(!/双色标记|qbw-inner-scope/.test(code.get('08-inner.js')), '08-inner：非注释代码不含双色图例标记/样式类');
ok(!/这些会进提示词|这些只给你看/.test(code.get('08-inner.js')), '08-inner：非注释代码不含旧图例两颗胶囊文案');

// ── 定向回归：09-qq reserved2 只在问号、P74 不再出现 ──────────────────────────────────
ok(!/reserved2/.test(code.get('09-qq.js')), '09-qq：reserved2 已从可见文案清零');
includes(p09, '预留位（当前版本不用，先别填）', '09-qq：运行模式问号改说「预留位（当前版本不用，先别填）」');
ok(!/\bP74\b|P74 起/.test(code.get('09-qq.js')), '09-qq：非注释代码不含 P74');

// ── 定向回归：11-persona-memory 旧语音自检 UI 退场（P76-FIX S3）→ 改为新架构火山备选配置表单 ──
includes(p11p, 'data-voice-volc-save', '11-persona：新架构火山备选「保存配置」可定位（旧语音自检 UI 退场）');
includes(p11p, 'data-voice-volc-check', '11-persona：纯本地「检查填写（不发送请求）」按钮在（没有旧语音自检/试音）');
includes(p11p, 'function VoiceVolcConfigForm(', '11-persona：新架构火山备选配置组件在（只调新主人接口，不调旧 /voice/cloud/*）');
const volcBlock = p11p.slice(p11p.indexOf('function VoiceVolcConfigForm('), p11p.indexOf('function VoiceVolcConfigForm(') + 9000);
ok(volcBlock.includes('type: "password"') && volcBlock.includes('已保存（留空则不修改）') && volcBlock.includes('if (form.accessKey) body.accessKey = form.accessKey;'), '11-persona：AccessKey 密码框留空=不改（不发送 accessKey 字段）、已保存不回显（位于新表单组件内）');
ok(!p11p.includes('语音自检诊断信息') && !p11p.includes('ttsCheck') && !p11p.includes('/voice/tts-check'), '11-persona：旧语音自检（含裸 route/error 常显行与诊断帮助）随旧兼容面板一并删除');
notIncludes(p11p, '`route=${ttsCheck.route || "?"} · ${ttsCheck.error || ""}`', '11-persona：旧的裸 route/error 常显行已删');

// ── 定向回归：能力页状态色（S6 交接留给 S7 的未配置/空库/未安装小项）────────────────────
// 同一口径：未配置 / 空库 / 未安装 / 未运行 = 中性灰 ""；已安装待处理 = warn；真失败 = bad；正常 = ok。
includes(catalog, `tone: '$num($library.songs) > 0 ? "ok" : ""'`, '能力/音乐：曲库 0 首＝空库中性（不再 warn）');
includes(catalog, `tone: '($identify.configured || $config.keys.acoustid.configured) ? ($identify.fpcalc.ready ? "ok" : "warn") : ""'`, '能力/音乐：识曲未配置中性；已配置但缺 fpcalc＝待处理 warn');
includes(catalog, `tone: '$tags.librosa && $tags.clap.ready ? "ok" : ""'`, '能力/音乐：标签缺 librosa / CLAP 未下载（可选组件未装）中性；都就绪才 ok');
includes(catalog, `tone: '$deepListen.status === "running" || $deepListen.status === "ready" ? "ok" : ($deepListen.status === "cooling" ? "bad" : "")'`, '能力/音乐：深度听懂运行/就绪 ok、退回 CLAP（OOM）bad、未装/未运行中性');
includes(catalog, `tone: '$catalog.ok ? "ok" : "warn"'`, '能力/文字（S3）：DSH 目录可用性中性 tone');
includes(catalog, `sub: '$catalog.qwen4 ? $catalog.qwen4.hint : "DSH 当前目录没有 Qwen4"'`, '能力/文字（S3）：Qwen4 状态说明来自 DSH 真源');
includes(cap05b, String.raw`"tone": "$num($library.songs) > 0 ? \"ok\" : \"\""`, '能力/生成物 05b：已按新源头重生成（曲库 0 首中性）');
includes(cap05b, String.raw`"tone": "$deepListen.status === \"running\" || $deepListen.status === \"ready\" ? \"ok\" : ($deepListen.status === \"cooling\" ? \"bad\" : \"\")"`, '能力/生成物 05b：已按新源头重生成（深度听懂未装中性、退回 CLAP red）');
includes(p16v, 'tone: ffmpegOk && modelsReady ? "ok" : ""', '能力/视频：缺 ffmpeg/模型（未安装）中性');
includes(p16v, 'tone: Number(qaSummary.n) > 0 ? "ok" : ""', '能力/视频：问答空库中性');
includes(p16v, 'tone: (Number(librarySummary.total) || 0) > 0 ? "ok" : ""', '能力/视频：片库空库中性');
includes(p16v, 'tone: Number(clipsSummary.n) > 0 ? "ok" : ""', '能力/视频：高光空库中性');
includes(p16v, 'badges: [{ text: ready ? "就绪" : "未装", tone: ready ? "ok" : "", title: true }]', '能力/视频：模型行「未装」中性');
includes(p16v, 'tone: last.ok === false ? "bad" : "ok"', '能力/视频：模型自测失败＝red（真失败）、成功 ok');
includes(p16v, '{ text: sidecar.running ? (sidecar.ready ? "已就绪" : "运行中") : "没在跑", tone: sidecar.running ? "ok" : "", title: true }', '能力/视频：本地转写服务没在跑＝关闭中性、运行中 ok');
includes(p16v, 'tone: installOk === null ? "" : (installOk ? "ok" : ""),', '能力/视频：环境体检缺项（未安装）、体检中均中性');
includes(p16v, 'tone: migration.present ? "ok" : "", title: true', '能力/视频：未迁移＝中性（不是故障）');
includes(p16v, 'badges: [{ text: envCheck.ok ? "就绪" : "缺项", tone: envCheck.ok ? "ok" : "" }]', '能力/视频：环境体检结果徽标缺项中性');
notIncludes(p16v, 'sidecar.running ? "ok" : "warn"', '能力/视频：边车关闭不再 warn');
notIncludes(p16v, 'installOk === null ? "" : (installOk ? "ok" : "warn")', '能力/视频：体检缺项不再 warn');
notIncludes(p16v, 'tone: migration.present ? "ok" : "warn"', '能力/视频：未迁移不再 warn');

// ── 定向回归：05-schema 可见组标题/组说明不再挂旧配置键/工具名（跨页同口径）────────────────
notIncludes(p05, '旧配置名 reserved2', '05-schema：参数中心组标题不再挂「旧配置名 reserved2」');
notIncludes(p05, 'qq_set_wake_config', '05-schema：可见组说明不再挂工具名 qq_set_wake_config');
includes(p05, '{ group: "消息仿真", note: "工具化收发 + 自主潜水"', '05-schema：组标题保留人话「消息仿真」');
ok((p05.match(/"消息仿真"/g) || []).length === 2, '05-schema：组标题与分类成员表同步改为人话');

// ── 16z 生成页兜底不再提示源码路径 ────────────────────────────────────────────────
includes(p16z, '刷新重试；仍然失败就重启 DSH。', '16z：能力缺失兜底改人话');
notIncludes(p16z, '检查 src/capabilities/catalog.js', '16z：兜底不再提示源码路径');

if (failures.length) {
  console.error(`\n❌ test-p75-s7-visible-copy：${passed} 项通过，${failures.length} 项失败（${ruleChecks} 条可见文案规则 / ${allowEntries} 条精确白名单）\n - ${failures.join('\n - ')}`);
  process.exit(1);
}
console.log(`\n✅ test-p75-s7-visible-copy：${passed} 项通过（${ruleChecks} 条可见文案规则 / ${allowEntries} 条精确白名单）`);
