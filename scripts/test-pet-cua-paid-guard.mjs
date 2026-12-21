// @domain voice-pet
/**
 * P76-S7（R21/R23）：桌宠通用电脑操作流程 + DSH 付费动作护栏（离线/假 CUA，不操作真实桌面、不启动/重启 DSH）。
 *
 * 覆盖：
 *  - computer-policy：中英文付费按钮词/付费模型名（MiniMax/MuzeAI/H3…）→ ask/paid_action；真付款词仍 deny/payment；
 *    删除/安装/对外发送等其他先问分类不变；普通窗口读写/保存/新建/打字不误伤；非 CUA 工具（home_capability/home_pet）不归这里管；
 *  - computer-gate：付费动作沿用一次性「允许这一步」——未确认 APPROVAL_REQUIRED（actionKind=paid_action，提示导向
 *    home_capability、写明不等于金额封顶）；允许只放行一次；拒绝 APPROVAL_DENIED；60 秒过期；类型不匹配不放行；
 *  - 原门禁顺序不变：非 main/无租约/暂停/步数用完/任务超时/主人在用/硬禁止 均先于付费先问；
 *  - 审计只收 {at,event,actionKind?,result} 白名单 token，不含入参原文/命中的关键词；pending ask 文件也不含原文；
 *  - 真实接线 genzai-tool-restrict 的 guard（假 ctx + 临时数据根）：付费动作被拒并给 code+hint，允许后只放行一次；
 *  - 文案/提示契约：genzai-main persona（源 + 生成 patch）、computer-task 投递块、桌宠页面/菜单/主进程标签与说明
 *    都包含通用流程/付费护栏/技巧沉淀指引与"一次性确认≠金额封顶/不保证所有软件成功"的如实说明。
 *
 * 运行：node scripts/test-pet-cua-paid-guard.mjs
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

const policy = await import('../src/computer-policy.js');
const shared = await import('../src/computer-lease.js');
const gate = await import('../src/computer-gate.js');
const taskLib = await import('../src/computer-task.js');
const { createComputerLeaseService } = await import('../plugins/dsh-genzai-sim-agi/lib/computer-lease.js');
const toolRestrict = await import('../plugins/dsh-genzai-sim-agi/genzai-tool-restrict.mjs');

const DEFAULT_COMPUTER = { leaseMinutes: 15, idleMinutes: 2, taskMinutes: 10, maxSteps: 20, approvalSeconds: 60, pauseWhileUserActive: true };

function makeFakeCtx() {
  const handlers = new Map();
  const agent = {
    id: 's-main',
    ctx: { isMain: true },
    cancelCalls: [],
    cancel(cause, options) { this.cancelCalls.push({ cause, options }); },
  };
  const other = { id: 's-other', ctx: {} };
  const ctx = {
    on(event, listener) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(listener);
      return () => {};
    },
    get(name) {
      if (name === 'agentPresets') return { composedPreset: (agentCtx) => (agentCtx && agentCtx.isMain ? 'genzai-main' : 'standard') };
      if (name === 'cuaPrograms') return { release: () => Promise.resolve() };
      return null;
    },
    agents: { list: () => [agent, other], get: (id) => (id === agent.id ? agent : id === other.id ? other : null) },
  };
  return { ctx, handlers, agent, other };
}

function makeSettings(overrides = {}) {
  return { computer: { ...DEFAULT_COMPUTER, ...overrides } };
}

function makeService(dir, settings, extra = {}) {
  const clock = { now: 1_000_000 };
  const fake = makeFakeCtx();
  const service = createComputerLeaseService({
    stateDir: dir,
    ctx: fake.ctx,
    getSettings: () => settings,
    getCharacterId: () => 'char-a',
    now: () => clock.now,
    ...extra,
  });
  return { service, clock, fake, root: path.join(dir, 'pet') };
}

function auditKeysOnly(audit) {
  const allowed = new Set(['at', 'event', 'actionKind', 'result']);
  return audit.every((x) => Object.keys(x).every((k) => allowed.has(k)));
}

const envBackup = { GENZAI_DATA_HOME: process.env.GENZAI_DATA_HOME };
try {
  console.log('## 1. 付费动作分类（纯函数）：中英文按钮词/付费模型名 → ask / paid_action');
  {
    ok(policy.ASK_FIRST_KINDS.includes('paid_action'), 'ASK_FIRST_KINDS 含 paid_action（不再新增硬禁止种类）');
    ok(policy.HARD_DENY_KINDS.includes('payment') && policy.HARD_DENY_KINDS.includes('credentials') && policy.HARD_DENY_KINDS.includes('system_security'),
      '原硬禁止三类仍在');
    const label = policy.computerActionLabel('paid_action');
    ok(typeof label === 'string' && /付费/.test(label) && /模型|生成|套餐|订阅/.test(label), `paid_action 页面/批准提示标签人能看懂：${label}`);

    const paidCases = [
      ['中文按钮：付费', 'await win.click("付费")'],
      ['中文按钮：收费生成', 'await win.click("收费生成")'],
      ['中文按钮：升级套餐', 'await win.click("升级套餐")'],
      ['中文按钮：开通会员', 'await win.click("开通会员")'],
      ['中文按钮：开通', 'await win.click("开通")'],
      ['中文按钮：套餐', 'await win.click("套餐")'],
      ['中文按钮：订阅', 'await win.click("立即订阅")'],
      ['中文按钮：续费', 'await win.click("续费")'],
      ['中文按钮：专业版', 'await win.click("专业版")'],
      ['中文按钮：余额不足', 'await win.click("余额不足")'],
      ['中文按钮：加量包', 'await win.click("加量包")'],
      ['英文按钮：Upgrade to Pro', 'await win.click("Upgrade to Pro")'],
      ['英文按钮：Subscribe', 'await win.click("Subscribe")'],
      ['英文按钮：Top up', 'await win.click("Top up")'],
      ['英文按钮：Add funds', 'await win.click("Add funds")'],
      ['英文按钮：Buy more credits', 'await win.click("Buy more credits")'],
      ['英文按钮：Go Premium', 'await win.click("Go Premium")'],
      ['模型名：MiniMax', 'await win.click("MiniMax")'],
      ['模型名：MuzeAI', 'await win.click("MuzeAI")'],
      ['模型名：MiniMax H3', 'await win.click("MiniMax H3")'],
      ['模型名：H3-Max', 'await win.click("H3-Max")'],
      ['模型名：选择视频模型 H3', 'await win.click("视频模型 H3")'],
      ['模型名：Hailuo', 'await win.click("Hailuo")'],
      ['模型名：Seedance', 'await win.click("Seedance")'],
      ['模型名：GPT-Image', 'await win.click("GPT-Image")'],
      ['付费模型（英文）', 'await win.click("Switch to the paid model")'],
    ];
    for (const [name, code] of paidCases) {
      const v = policy.classifyCuaCall({ name: 'cua_run_code', args: { code } });
      eq(v.risk, 'ask', `${name} → ask`);
      eq(v.actionKind, 'paid_action', `${name} → paid_action`);
      eq(v.code, 'PET_COMPUTER_APPROVAL_REQUIRED', `${name}：分类结果带统一先问码（由门禁转换为拒绝）`);
    }
    // raw cua 的 { method, params } 也要扫到
    let raw = policy.classifyCuaCall({ name: 'cua', args: { method: 'click', params: { target: '会员' } } });
    eq(raw.risk, 'ask', 'raw cua click params 含会员 → ask');
    eq(raw.actionKind, 'paid_action', 'raw cua → paid_action');
    raw = policy.classifyCuaCall({ name: 'cua', args: { method: 'typeText', params: { text: '开通会员' } } });
    eq(raw.actionKind, 'paid_action', 'raw cua typeText 开通会员 → paid_action');
    raw = policy.classifyCuaCall({ name: 'cua', args: { method: 'click', params: { text: 'MiniMax' } } });
    eq(raw.actionKind, 'paid_action', 'raw cua 点 MiniMax → paid_action');
  }

  console.log('## 2. 旧分类不变 + 普通操作不误伤 + 非 CUA 工具不受影响');
  {
    const hard = [
      ['await win.click("充值")', 'payment'],
      ['await win.click("立即充值")', 'payment'],
      ['await win.click("购买套餐")', 'payment'],
      ['await win.click("支付")', 'payment'],
      ['await win.click("付款")', 'payment'],
      ['await win.click("去结账")', 'payment'],
      ['type the OTP 验证码 into the box', 'credentials'],
      ['await win.typeText("hunter2"); // 密码框', 'credentials'],
      ['open regedit and change UAC', 'system_security'],
    ];
    for (const [code, kind] of hard) {
      const v = policy.classifyCuaCall({ name: 'cua_run_code', args: { code } });
      eq(v.risk, 'deny', `硬禁止仍 deny：${kind}`);
      eq(v.actionKind, kind, `硬禁止分类仍是 ${kind}（不被 paid_action 抢走）`);
    }
    const asks = [
      ['await win.click("删除")', 'delete'],
      ['winget install something', 'install'],
      ['shutdown the computer', 'system_change'],
      ['send an email to someone', 'external_send'],
      ['log in to the account', 'login'],
      ['open chat history', 'privacy'],
      ['await win.click("提交")', 'external_send'],
    ];
    for (const [code, kind] of asks) {
      const v = policy.classifyCuaCall({ name: 'cua_run_code', args: { code } });
      eq(v.risk, 'ask', `旧先问仍 ask：${kind}`);
      eq(v.actionKind, kind, `旧先问分类仍是 ${kind}`);
    }
    const allowCases = [
      'const win = await app.getWindow(); await win.getState(); await win.click(12, 34);',
      'await win.click("保存")',
      'await win.click("新建文档")',
      'await win.click("打开文件夹")',
      'await win.click("检查更新")',
      'await win.setValue("标题", "周报")',
      'await win.typeText("今天天气不错，我们继续整理表格")',
      'await win.pressKey("ctrl+s")',
    ];
    for (const code of allowCases) {
      const v = policy.classifyCuaCall({ name: 'cua_run_code', args: { code } });
      eq(v.risk, 'allow', `普通电脑操作不误伤 → allow：${code.slice(0, 40)}`);
      eq(v.actionKind, 'operate', '普通操作 actionKind=operate');
    }
    // 普通聊天 / 受控通道不是 CUA 工具，不归 classifyCuaCall 管
    eq(policy.classifyCuaCall({ name: 'home_pet', args: { action: 'say', text: '这个付费会员太贵了' } }).risk, 'allow', 'home_pet 普通聊天提到付费 → 不受 CUA 分类影响');
    eq(policy.classifyCuaCall({ name: 'mcp__genzai__home_capability', args: { capability: 'video', adapter: 'dsh.video.minimax', params: { prompt: 'x' } } }).risk, 'allow',
      'home_capability（受控通道）含 MiniMax → 不归 CUA 关键词护栏管，由内核额度闸/路由管');
  }

  console.log('## 3. 门禁：付费动作先问 → 允许只放行一次 / 拒绝 / 过期 / 类型不匹配；文案导向受控通道并如实说明不等于金额封顶');
  {
    const dir = tempDir('genzai-cua-paid-');
    const { service, clock, root } = makeService(dir, makeSettings());
    service.start();
    service.grant({ source: 'menu' });
    const paidArgs = { code: 'await win.click("MiniMax")' };
    let r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: paidArgs, root, now: clock.now });
    eq(r.ok, false, '付费动作未确认 → 不执行');
    eq(r.code, 'PET_COMPUTER_APPROVAL_REQUIRED', '未确认 → PET_COMPUTER_APPROVAL_REQUIRED（沿用一次性允许这一步）');
    eq(r.actionKind, 'paid_action', '门禁回报 actionKind=paid_action');
    eq(r.ask, true, '带 ask 标记（页面/菜单可显示待确认）');
    ok(/home_capability/.test(r.hint || ''), '提示优先导向 home_capability 受控通道');
    ok(/不等于金额封顶/.test(r.hint || ''), '提示写明一次性确认不等于金额封顶');
    ok(/只放行当前这一步/.test(r.hint || ''), '提示写明只放行当前这一步');
    ok(!JSON.stringify(r).includes('MiniMax'), '拒绝/待确认文案不回显命中的入参原文（关键词不泄露）');
    ok(!JSON.stringify(r).includes('win.click'), '文案不回显程序代码');
    const pending = service.pendingAsk();
    ok(pending && pending.actionKind === 'paid_action', 'pendingAsk 登记为 paid_action（页面/菜单显示「付费模型/收费生成/开通套餐或订阅」）');
    eq(service.status().pendingAsk?.actionKind, 'paid_action', 'status 带 pendingAsk=paid_action');
    const askRaw = fs.readFileSync(path.join(root, shared.COMPUTER_PENDING_ASK_FILE), 'utf8');
    ok(!askRaw.includes('MiniMax') && !askRaw.includes('win.click'), 'pending ask 文件只存 leaseId/actionKind/时间/签名，不含原文');

    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: paidArgs, root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_APPROVAL_REQUIRED', '未点允许前重复调用仍拒绝');
    eq(service.decideApproval('allow').ok, true, '主人点「允许这一步」→ 写入一次性 approval');
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: paidArgs, root, now: clock.now });
    eq(r.ok, true, '允许后同一动作放行');
    eq(r.actionKind, 'paid_action', '放行时 actionKind 仍标 paid_action');
    eq(r.approved, true, '放行标记 approved=true');
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: paidArgs, root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_APPROVAL_REQUIRED', '只放行当前这一步：再次调用又要主人确认');
    eq(service.decideApproval('deny').ok, true, '主人点「拒绝这一步」');
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: paidArgs, root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_APPROVAL_DENIED', '拒绝 → PET_COMPUTER_APPROVAL_DENIED');
    eq(r.actionKind, 'paid_action', '拒绝仍报 paid_action');
    ok(/home_capability/.test(r.hint || ''), '拒绝提示也导向受控通道');
    ok(!JSON.stringify(r).includes('MiniMax'), '拒绝文案不回显原文');

    // 类型不匹配：批准了「安装」，不能拿来放行付费动作
    gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'winget install something' }, root, now: clock.now });
    service.decideApproval('allow');
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: paidArgs, root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_APPROVAL_REQUIRED', '允许的是安装 → 付费动作仍需另问（类型不匹配）');
    // 过期
    service.decideApproval('allow');
    clock.now += 61_000;
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: paidArgs, root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_APPROVAL_REQUIRED', '确认 60 秒过期 → 需要重新问');
    // 另一类付费按钮同样归 paid_action：升级套餐
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'await win.click("升级套餐")' }, root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_APPROVAL_REQUIRED', '点「升级套餐」也要一次性确认');
    eq(r.actionKind, 'paid_action', '升级套餐 → paid_action');
    service.decideApproval('allow');
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'await win.click("升级套餐")' }, root, now: clock.now });
    eq(r.ok, true, '主人确认后放行当前这一步');
    // 真付款词在有效租约下仍直接硬禁止，不会降级成先问
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'await win.click("充值")' }, root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_BLOCKED', '充值 → 仍硬禁止 PET_COMPUTER_BLOCKED（先于 paid_action）');
    eq(r.actionKind, 'payment', '充值 actionKind=payment');
    ok(!JSON.stringify(r).includes('充值'), '硬禁止文案不回显原文');
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'await win.click("立即充值")' }, root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_BLOCKED', '立即充值 → 硬禁止');

    // 审计：只白名单键/token，不含原文
    const audit = shared.readComputerAudit({ root, limit: 500 });
    ok(auditKeysOnly(audit), '审计每行只有 {at,event,actionKind?,result}');
    ok(audit.some((x) => x.event === 'ask' && x.actionKind === 'paid_action' && x.result === 'new'), '审计有 ask/paid_action/new');
    ok(audit.some((x) => x.event === 'approval' && x.actionKind === 'paid_action' && x.result === 'allow'), '审计有 approval/paid_action/allow');
    ok(audit.some((x) => x.event === 'approval' && x.actionKind === 'paid_action' && x.result === 'deny'), '审计有 approval/paid_action/deny');
    ok(audit.some((x) => x.event === 'cua_call' && x.actionKind === 'paid_action' && x.result === 'approved'), '审计有 cua_call/paid_action/approved');
    ok(audit.some((x) => x.event === 'cua_deny' && x.actionKind === 'paid_action' && x.result === 'PET_COMPUTER_APPROVAL_DENIED'), '审计有 cua_deny/paid_action/APPROVAL_DENIED');
    ok(audit.some((x) => x.event === 'cua_deny' && x.actionKind === 'payment' && x.result === 'PET_COMPUTER_BLOCKED'), '审计有 cua_deny/payment/BLOCKED');
    const auditText = JSON.stringify(audit);
    for (const marker of ['MiniMax', '升级套餐', '充值', 'win.click', '付费']) {
      ok(!auditText.includes(marker), `审计不含原文/关键词「${marker}」`);
    }
    ok(audit.every((x) => /^[a-z][a-z0-9_]*$/i.test(x.event) && (!x.actionKind || /^[a-z][a-z0-9_]*$/.test(x.actionKind)) && (!x.result || /^[A-Za-z][A-Za-z0-9_.:-]*$/.test(x.result))),
      '审计 event/actionKind/result 都是 token');
    service.stop();
  }

  console.log('## 4. 原门禁顺序不变：非 main/无租约/暂停/步数/超时/主人在用/硬禁止 都先于 paid_action');
  {
    const paid = { code: 'await win.click("MiniMax")' };
    // 非 main
    {
      const dir = tempDir('genzai-cua-paid-order-');
      const { service, clock, root } = makeService(dir, makeSettings());
      service.start();
      service.grant({ source: 'menu' });
      let r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: paid, profile: 'bili', root, now: clock.now });
      eq(r.code, 'PET_COMPUTER_PROFILE_DENIED', '非 main → PROFILE_DENIED（先于付费分类）');
      service.revoke({ reason: 'right_click' });
      r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: paid, root, now: clock.now });
      eq(r.code, 'PET_COMPUTER_NO_LEASE', '无租约（已收回/取消）→ NO_LEASE（先于付费分类）');
      service.stop();
    }
    // 暂停
    {
      const dir = tempDir('genzai-cua-paid-order-');
      const { service, clock, root } = makeService(dir, makeSettings());
      service.start();
      service.grant({ source: 'menu' });
      service.requestTask({ text: '整理桌面文件' });
      service.reportTask({ state: 'running', totalSteps: 3, summary: '开始' });
      service.pauseTask({ source: 'menu' });
      service.noteUserIdle(5000);
      let r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: paid, root, now: clock.now });
      eq(r.code, 'PET_COMPUTER_TASK_PAUSED', '任务暂停 → TASK_PAUSED（先于付费分类；暂停期间不登记 ask）');
      ok(service.pendingAsk() == null, '暂停时不会为付费动作登记待确认');
      service.stop();
    }
    // 步数用完 + 任务超时 + 主人在用
    {
      const dir = tempDir('genzai-cua-paid-order-');
      const { service, clock, root } = makeService(dir, makeSettings({ maxSteps: 1, taskMinutes: 1 }));
      service.start();
      service.grant({ source: 'menu' });
      service.ingestCuaOperation({ sessionId: 's-main', method: 'click' });
      let r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: paid, root, now: clock.now });
      eq(r.code, 'PET_COMPUTER_STEP_LIMIT', '步数用完 → STEP_LIMIT（先于付费分类）');
      ok(service.pendingAsk() == null, '步数用完时不登记付费待确认');
      service.renew({ source: 'menu' });
      service.noteUserIdle(200);
      r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: paid, root, now: clock.now });
      eq(r.code, 'PET_COMPUTER_USER_ACTIVE', '主人在用键鼠 → USER_ACTIVE（先于付费分类）');
      service.noteUserIdle(5000);
      service.ingestCuaOperation({ sessionId: 's-main', method: 'getState' });
      clock.now += 60_000;
      r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: paid, root, now: clock.now });
      eq(r.code, 'PET_COMPUTER_TASK_TIMEOUT', '任务 1 分钟上限 → TASK_TIMEOUT（先于付费分类）');
      service.stop();
    }
    // 租约到期
    {
      const dir = tempDir('genzai-cua-paid-order-');
      const { service, clock, root } = makeService(dir, makeSettings());
      service.start();
      service.grant({ source: 'menu' });
      clock.now += 15 * 60_000;
      const r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: paid, root, now: clock.now });
      eq(r.code, 'PET_COMPUTER_LEASE_EXPIRED', '租约到期 → LEASE_EXPIRED（先于付费分类）');
      service.stop();
    }
  }

  console.log('## 5. 真实接线：genzai-tool-restrict 的 guard（假 ctx + 临时数据根，不启动 DSH/不操作桌面）');
  {
    const dataDir = tempDir('genzai-cua-paid-wire-');
    process.env.GENZAI_DATA_HOME = dataDir;
    const settings = makeSettings();
    const clock = { now: Date.now() };
    const fake = makeFakeCtx();
    const service = createComputerLeaseService({
      stateDir: dataDir, ctx: fake.ctx, getSettings: () => settings, getCharacterId: () => 'char-a', now: () => clock.now,
    });
    service.start();
    const activeLayers = new Map();
    const guards = [];
    let layerSeq = 0;
    const ctx = {
      tools: {
        view: () => ({ restrictableNames: new Set(['mcp__genzai__home_pet', 'todo_write']) }),
        restrict(filter) { const id = layerSeq++; activeLayers.set(id, filter.deny || []); return () => { activeLayers.delete(id); }; },
        guard(fn) { guards.push(fn); },
      },
      on() { return () => {}; },
    };
    toolRestrict.apply(ctx, { profile: 'main' });
    const guard = guards[0];
    const call = (args, name = 'cua_run_code') => guard({ name, arguments: args, agent: { session: { id: 's-1' } } });
    let reason = call({ code: 'await win.getState()' });
    ok(typeof reason === 'string' && reason.includes('PET_COMPUTER_NO_LEASE'), '无租约：普通 CUA 也被拒（NO_LEASE）');
    service.grant({ source: 'menu' });
    reason = call({ code: 'await win.getState()' });
    eq(reason, undefined, '有效租约 + 普通操作 → guard 放行');
    reason = call({ code: 'await win.click("MiniMax")' });
    ok(typeof reason === 'string' && reason.includes('PET_COMPUTER_APPROVAL_REQUIRED') && reason.includes('home_capability') && reason.includes('不等于金额封顶'),
      '有效租约 + 付费模型点击 → guard 返回 APPROVAL_REQUIRED，提示导向受控通道并写明不等于金额封顶');
    ok(typeof reason === 'string' && !reason.includes('MiniMax') && !reason.includes('win.click'), 'guard 拒绝文案不回显原文');
    ok(service.pendingAsk()?.actionKind === 'paid_action', 'guard 拒绝时 pendingAsk 已登记 paid_action');
    eq(service.decideApproval('allow').ok, true, '主人在菜单/页面点允许（假接线）');
    reason = call({ code: 'await win.click("MiniMax")' });
    eq(reason, undefined, '允许后重试同一动作 → guard 放行（一次性）');
    reason = call({ code: 'await win.click("MiniMax")' });
    ok(typeof reason === 'string' && reason.includes('PET_COMPUTER_APPROVAL_REQUIRED'), '再次调用 → 又需要主人确认（只放行一次）');
    reason = call({ method: 'click', params: { text: '开通会员' } }, 'cua');
    ok(typeof reason === 'string' && reason.includes('PET_COMPUTER_APPROVAL_REQUIRED'), 'raw cua 点「开通会员」→ 同样被拦下先问');
    reason = call({ code: 'await win.click("充值")' });
    ok(typeof reason === 'string' && reason.includes('PET_COMPUTER_BLOCKED'), 'raw 充值 → 硬禁止 PET_COMPUTER_BLOCKED');
    reason = call({ code: 'await win.click("MuzeAI")', });
    ok(typeof reason === 'string' && reason.includes('PET_COMPUTER_APPROVAL_REQUIRED'), '点 MuzeAI → 同样要主人一次性确认');
    service.revoke({ reason: 'page' });
    reason = call({ code: 'await win.click("MiniMax")' });
    ok(typeof reason === 'string' && reason.includes('PET_COMPUTER_NO_LEASE'), '收回授权后付费动作也回到 NO_LEASE');
    service.stop();
  }

  console.log('## 6. 文案/提示契约：通用流程、付费护栏、技巧指引一致，并如实写残留风险');
  {
    const persona = fs.readFileSync(path.join(ROOT, 'dsh', 'agent-presets', 'genzai-main', 'agent.cordis.yml'), 'utf8');
    const patchYml = fs.readFileSync(path.join(PLUGIN, 'presets', 'genzai-main.patch.yml'), 'utf8');
    for (const [label, text] of [['persona 源', persona], ['生成 patch', patchYml]]) {
      for (const phrase of ['看当前窗口', '拆成小步骤', '一次只做一步', '验证', '失败', '未适配的软件不能保证都成功', 'home_pet(action="computer"', 'home_capability', 'paid_action', '不等于金额封顶', 'home_skill', 'whenToUse', '不要保存密码/验证码']) {
        ok(text.includes(phrase), `${label} 含「${phrase}」`);
      }
      ok(!text.includes('右键连点两下=立即收回'), `${label} 不再写已过期的「右键连点两下=立即收回」`);
    }
    const block = taskLib.buildComputerTaskBlock({ taskId: 'ct-paid-1', task: '整理一下桌面', source: 'pet_bubble' });
    for (const phrase of ['通用流程', '看当前窗口', '拆成小步骤', '一次只做一步', '验证', '未适配的软件不保证都能成功', 'home_skill', 'home_capability', '不等于金额封顶', 'home_pet(action="computer"']) {
      ok(block.includes(phrase), `电脑任务投递块含「${phrase}」`);
    }
    ok(!block.includes('QQ：') && !block.includes('微信：') && !block.includes('B站：'), '投递块没有针对某个软件写死脚本');

    const pageSrc = fs.readFileSync(path.join(PLUGIN, 'src-ui', '16p-pet.js'), 'utf8');
    const menuSrc = fs.readFileSync(path.join(PLUGIN, 'pet-app', 'src', 'renderer', 'menu.js'), 'utf8');
    const mainSrc = fs.readFileSync(path.join(PLUGIN, 'pet-app', 'src', 'main.js'), 'utf8');
    const clientSrc = fs.readFileSync(path.join(PLUGIN, 'lib', 'client.js'), 'utf8');
    for (const [label, text] of [['页面源码', pageSrc], ['菜单源码', menuSrc], ['桌宠主进程', mainSrc], ['生成 client.js', clientSrc]]) {
      ok(text.includes('paid_action'), `${label} 含 paid_action 标签分支`);
      ok(text.includes('付费模型/收费生成/开通套餐或订阅'), `${label} 含人能看懂的付费动作文案`);
    }
    ok(pageSrc.includes('不等于金额封顶') && pageSrc.includes('home_capability') && pageSrc.includes('未适配的软件不保证都能成功'), '页面说明含不等于金额封顶/受控通道/不保证所有软件成功');
    ok(menuSrc.includes('不等于金额封顶') && menuSrc.includes('home_capability'), '菜单权限页说明含不等于金额封顶/受控通道');
    ok(mainSrc.includes('不等于金额封顶') && mainSrc.includes('home_capability'), '桌宠气泡/托盘提示含不等于金额封顶/受控通道');

    const petDoc = fs.readFileSync(path.join(ROOT, 'docs', 'PET.md'), 'utf8');
    for (const phrase of ['paid_action', 'home_capability', '不等于金额封顶', '通用流程', 'home_skill']) {
      ok(petDoc.includes(phrase), `docs/PET.md 含「${phrase}」`);
    }
    const naming = fs.readFileSync(path.join(ROOT, 'docs', 'TOOL-NAMING.md'), 'utf8');
    ok(naming.includes('whenToUse') || naming.includes('paid_action'), 'docs/TOOL-NAMING.md 记录了本轮工具说明变更（whenToUse / paid_action）');
  }
} finally {
  if (envBackup.GENZAI_DATA_HOME === undefined) delete process.env.GENZAI_DATA_HOME;
  else process.env.GENZAI_DATA_HOME = envBackup.GENZAI_DATA_HOME;
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

if (failures > 0) {
  console.error(`\n❌ test-pet-cua-paid-guard：${failures} 条失败`);
  process.exit(1);
}
console.log('\n✅ test-pet-cua-paid-guard：全部通过');
