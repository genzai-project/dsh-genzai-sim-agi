// @domain voice-pet
// @fast
/**
 * P71-S8：电脑权限（DSH 自带自动电脑操作 / CUA）——租约、门禁、硬禁止/先问、审计、撤销/到期/步数/时长、宿主接线（R31–R34）。
 *
 * 覆盖（全假 ctx/临时目录，不启动 CUA、不碰真实 data、不点真实窗口）：
 *  - pet-config 新 computer 段默认值/夹紧/落盘（与 src/computer-lease.js COMPUTER_DEFAULTS 同值）；
 *  - 租约文件契约：HMAC 签名防伪造、hostPid/bootId（重启作废）、总时长到期、2 分钟空闲（活动心跳续）、
 *    改角色收回、原子清理、启动清理、缺 key 无效；
 *  - 工具门禁：无租约/过期/空闲/无效/非主循环 profile 拒绝；错误码 + hint；不泄露入参原文；
 *  - 硬禁止（付款/密码/系统安全）永不自动；先问（删除/安装/系统设置/对外发送/登录/隐私）一次性确认：
 *    未确认→APPROVAL_REQUIRED，允许→只放行一次，拒绝→APPROVAL_DENIED；
 *  - 单任务 20 步/10 分钟与续期重置；主人在用键鼠先等（只拦新调用）；
 *  - 撤销/到期时 agent.cancel + cuaPrograms.release（假的 agent/ctx）；审计只记 {at,event,actionKind,result}；
 *  - genzai-tool-restrict 真实接线：无租约 schema 隐藏（restrict deny 含 cua_run_code）→ 授权后可见 → 收回后再隐藏；
 *    guard 执行期拒绝/放行；其他 profile（bili/QQ 等）永远隐藏 + 拒绝；
 *  - pet-api 新端点：/computer 系列要回环 + x-pet-token + 同源 JSON；状态里含 computer 快照；
 *  - pet-app/菜单/页面源码接线：第 9 个入口启用、菜单权限图标再点=收回、授权期间右键不再自动收回（照常菜单/反应）、锁屏/休眠/托盘/页面/退出收回、
 *    倒计时与「允许这一步」。
 *
 * 运行：node scripts/test-pet-computer.mjs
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
const { createComputerLeaseService } = await import('../plugins/dsh-genzai-sim-agi/lib/computer-lease.js');
const { DEFAULT_PET_SETTINGS, normalizePetSettings, writePetSettings } = await import('../plugins/dsh-genzai-sim-agi/lib/pet-config.js');
const { createPetApiService } = await import('../plugins/dsh-genzai-sim-agi/lib/pet-api.js');
const toolScope = await import('../src/tool-scope.js');
const toolRestrict = await import('../plugins/dsh-genzai-sim-agi/genzai-tool-restrict.mjs');
const qqRestrict = await import('../plugins/dsh-genzai-sim-agi/qq-tool-restrict.mjs');

const DEFAULT_COMPUTER = { leaseMinutes: 15, idleMinutes: 2, taskMinutes: 10, maxSteps: 20, approvalSeconds: 60, pauseWhileUserActive: true };

// ── 假设备：main agent + 事件/取消/release 记录 ──────────────────────────────
function makeFakeCtx({ cancelled = [], released = [] } = {}) {
  const handlers = new Map();
  const agent = {
    id: 's-main',
    ctx: { isMain: true },
    cancelCalls: cancelled,
    cancel(cause, options) { cancelled.push({ cause, options }); },
  };
  const other = { id: 's-other', ctx: {} };
  const ctx = {
    on(event, listener) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(listener);
      return () => {};
    },
    get(name) {
      if (name === 'agentPresets') {
        return { composedPreset: (agentCtx) => (agentCtx && agentCtx.isMain ? 'genzai-main' : 'standard') };
      }
      if (name === 'cuaPrograms') return { release: (a) => { released.push(a); return Promise.resolve(); } };
      return null;
    },
    agents: { list: () => [agent, other], get: (id) => (id === agent.id ? agent : id === other.id ? other : null) },
  };
  return { ctx, handlers, agent, other, released };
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

const envBackup = { GENZAI_DATA_HOME: process.env.GENZAI_DATA_HOME };
try {
  console.log('## 1. 新设置键：computer 段默认值/夹紧/落盘 + 与共享租约默认值同源');
  {
    for (const [key, value] of Object.entries(DEFAULT_COMPUTER)) {
      eq(DEFAULT_PET_SETTINGS.computer[key], value, `DEFAULT_PET_SETTINGS.computer.${key} = ${JSON.stringify(value)}`);
      eq(shared.COMPUTER_DEFAULTS[key], value, `COMPUTER_DEFAULTS.${key} 同值`);
    }
    const dir = tempDir('genzai-computer-');
    const normalized = normalizePetSettings({
      computer: { leaseMinutes: 999, idleMinutes: 0, taskMinutes: 1, maxSteps: 999, approvalSeconds: 5, pauseWhileUserActive: 'yes' },
    });
    eq(normalized.computer.leaseMinutes, 60, 'leaseMinutes 夹到 60');
    eq(normalized.computer.idleMinutes, 1, 'idleMinutes 夹到 1');
    eq(normalized.computer.taskMinutes, 1, 'taskMinutes 夹到 1');
    eq(normalized.computer.maxSteps, 40, 'maxSteps 夹到 40');
    eq(normalized.computer.approvalSeconds, 10, 'approvalSeconds 夹到 10');
    eq(normalized.computer.pauseWhileUserActive, true, '非布尔 pauseWhileUserActive 回默认 true');
    const written = writePetSettings(dir, { computer: { leaseMinutes: 20 } });
    eq(written.computer.leaseMinutes, 20, '写设置：leaseMinutes=20 生效');
    eq(written.computer.maxSteps, 20, '写设置：其余 computer 键保留默认');
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'pet', 'settings.json'), 'utf8'));
    eq(raw.computer.leaseMinutes, 20, 'settings.json 实际含 computer 段');
  }

  console.log('## 2. 租约文件：签名、hostPid/bootId、到期、空闲、活动心跳、启动清理、防伪造');
  {
    const dir = tempDir('genzai-computer-');
    const { service, clock, root } = makeService(dir, makeSettings());
    service.start();
    eq(service.status().active, false, '启动后没有有效租约');
    eq(service.grant({ source: 'menu' }).active, true, 'grant → 有效');
    const leaseFile = path.join(root, shared.COMPUTER_LEASE_FILE);
    ok(fs.existsSync(leaseFile), '租约文件已落盘 data/pet/computer-lease.json');
    eq(fs.statSync(path.join(root, shared.COMPUTER_LEASE_KEY_FILE)).isFile(), true, 'key 文件存在');
    const grantAudit = shared.readComputerAudit({ root, limit: 100 }).some((r) => r.event === 'lease_grant');
    ok(grantAudit, '审计有 lease_grant（只事件/结果）');

    // 改 expiresAt → 签名无效（防伪造）
    const raw = JSON.parse(fs.readFileSync(leaseFile, 'utf8'));
    const forged = { ...raw, expiresAt: raw.expiresAt + 3_600_000 };
    fs.writeFileSync(leaseFile, JSON.stringify(forged));
    eq(gate.computerLeaseAllowsMain({ root, now: clock.now }).allowed, false, '篡改 expiresAt → 租约无效');
    eq(shared.readComputerLeaseState({ root, now: clock.now }).reason, 'bad-signature', '篡改原因 = bad-signature');
    // 恢复真租约后继续
    fs.writeFileSync(leaseFile, JSON.stringify(raw));
    eq(gate.computerLeaseAllowsMain({ root, now: clock.now }).allowed, true, '恢复签名租约 → 有效');

    // 别的进程 pid 校验（DSH 重启/另一个进程）
    eq(shared.readComputerLeaseState({ root, now: clock.now, pid: process.pid + 1 }).reason, 'stale-host', 'pid 不符 → stale-host');

    // 总时长到期：15 分钟（先在 14 分钟处写活动心跳，避免 2 分钟空闲先到期）
    shared.touchComputerActivity({ root, leaseId: raw.leaseId, now: clock.now + 14 * 60_000 });
    eq(shared.readComputerLeaseState({ root, now: clock.now + 15 * 60_000 - 1 }).valid, true, '到期前 1ms 仍有效（活动心跳保持）');
    const expired = shared.readComputerLeaseState({ root, now: clock.now + 15 * 60_000 });
    eq(expired.valid, false, '到 15 分钟 → 无效');
    eq(expired.code, 'PET_COMPUTER_LEASE_EXPIRED', '错误码 = PET_COMPUTER_LEASE_EXPIRED');
    service.grant({ source: 'menu' });
    // 过期前写活动心跳（守卫放行时）→ 空闲计时延长；宿主 tick 吸收
    clock.now += 110_000;
    ok(shared.touchComputerActivity({ root, leaseId: raw.leaseId, now: clock.now }), '守卫活动心跳写入成功');
    eq(shared.readComputerLeaseState({ root, now: clock.now + 60_000 }).valid, true, '活动心跳后 60s 仍有效（空闲未到）');
    service.tick();
    eq(shared.readComputerLeaseRaw(root).lastActivityAt, clock.now, '宿主 tick 吸收活动心跳为 lastActivityAt');
    eq(shared.readComputerLeaseState({ root, now: clock.now + 119_000 }).valid, true, '吸收后 119s 仍有效');
    const idleState = shared.readComputerLeaseState({ root, now: clock.now + 120_000 });
    eq(idleState.code, 'PET_COMPUTER_LEASE_IDLE', '连续 2 分钟无动作 → PET_COMPUTER_LEASE_IDLE');
    // 宿主 tick：自动收回 + 审计 + 删文件
    clock.now += 120_000;
    service.tick();
    eq(service.status().active, false, '空闲后 tick → 自动收回');
    eq(fs.existsSync(leaseFile), false, '自动收回后租约文件已清');
    ok(shared.readComputerAudit({ root, limit: 200 }).some((r) => r.event === 'idle_expire'), '审计有 idle_expire');

    // 启动清理：旧租约残留 → 新服务 start 清掉（重启=旧授权作废）
    service.grant({ source: 'page' });
    eq(service.status().active, true, '重新授权生效');
    const second = makeService(dir, makeSettings());
    second.service.start();
    eq(second.service.status().active, false, '新宿主实例启动 → 旧租约作废');
    eq(fs.existsSync(leaseFile), false, '启动清理后租约文件不存在');
    second.service.stop();
    service.stop();

    // 缺 key → 无效（另一份临时目录：手写租约但无 key）
    const dir2 = tempDir('genzai-computer-');
    const root2 = path.join(dir2, 'pet');
    fs.mkdirSync(root2, { recursive: true });
    fs.writeFileSync(path.join(root2, shared.COMPUTER_LEASE_FILE), JSON.stringify({ version: 1, leaseId: 'x', expiresAt: Date.now() + 1e9, sig: 'a'.repeat(64) }));
    eq(shared.readComputerLeaseState({ root: root2, now: Date.now() }).code, 'PET_COMPUTER_LEASE_INVALID', '手写无 key 租约 → 无效');
  }

  console.log('## 3. 分类：硬禁止 / 先问 / 普通操作（纯函数）');
  {
    const cases = [
      ['payment', 'deny', { code: 'await app.open("https://bank.example/pay"); await win.click("支付")' }],
      ['payment', 'deny', { code: 'openPayPalCheckout()' }],
      ['credentials', 'deny', { code: 'await win.typeText("hunter2"); // 密码框' }],
      ['credentials', 'deny', { code: 'type the OTP 验证码 into the box' }],
      ['system_security', 'deny', { code: 'open regedit and change UAC' }],
      ['system_security', 'deny', { code: '修改注册表' }],
      ['delete', 'ask', { code: 'await win.click("删除"); // rm -rf' }],
      ['delete', 'ask', { code: 'open recycle bin and empty it' }],
      ['install', 'ask', { code: 'winget install something' }],
      ['install', 'ask', { code: '卸载这个软件' }],
      ['system_change', 'ask', { code: 'shutdown the computer' }],
      ['system_change', 'ask', { code: '关机重启' }],
      ['external_send', 'ask', { code: 'send an email to someone' }],
      ['external_send', 'ask', { code: '发消息给群' }],
      ['login', 'ask', { code: 'log in to the account' }],
      ['login', 'ask', { code: '登录账号' }],
      ['privacy', 'ask', { code: 'open chat history' }],
      ['privacy', 'ask', { code: '查看聊天记录' }],
    ];
    for (const [kind, risk, args] of cases) {
      const verdict = policy.classifyCuaCall({ name: 'cua_run_code', args });
      eq(verdict.risk, risk, `${kind} → ${risk}`);
      eq(verdict.actionKind, kind, `${kind} 分类命中`);
    }
    const plain = policy.classifyCuaCall({ name: 'cua_run_code', args: { code: 'const win = await app.getWindow(); await win.getState(); await win.click(12, 34);' } });
    eq(plain.risk, 'allow', '普通读写窗口消息 → allow');
    eq(policy.classifyCuaCall({ name: 'not_cua', args: { code: 'delete everything' } }).risk, 'allow', '非 CUA 工具不归这里管');
    eq(policy.isCuaToolName('cua'), true, 'raw cua 也是 CUA 工具');
    eq(policy.isCuaToolName('mcp__genzai__home_pet'), false, 'home_pet 不是 CUA 工具');

    const clean = policy.sanitizeComputerAuditRecord({
      at: 123, event: 'cua_call', actionKind: 'operate', result: 'ok',
      text: 'hunter2', title: 'Secret Bank', password: 'p', path: 'C:\\Users\\x', screenshot: 'base64', url: 'https://x',
    });
    eq(JSON.stringify(clean), JSON.stringify({ at: 123, event: 'cua_call', actionKind: 'operate', result: 'ok' }), '审计脱敏只留 4 个白名单字段');
    eq(policy.sanitizeComputerAuditRecord({ event: 'not a token!' }), null, '非法 event 直接丢弃');
    eq(policy.sanitizeComputerAuditRecord({ event: 'x', result: '含中文 文字' }).result, undefined, '非 token result 被丢弃');
  }

  console.log('## 4. 工具门禁：无租约/过期/撤销/非主循环 → 拒绝 + code/hint；硬禁止不泄露原文');
  {
    const dir = tempDir('genzai-computer-');
    const { service, clock, root } = makeService(dir, makeSettings());
    service.start();
    let r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'click' }, root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_NO_LEASE', '无租约 → PET_COMPUTER_NO_LEASE');
    ok(/桌宠菜单/.test(r.hint || '') && /电脑权限/.test(r.hint || ''), '无租约 hint 指明点桌宠菜单电脑权限');
    ok(!r.error.includes('click'), '错误文案不回显入参原文');
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'typeText("hunter2")' }, root, now: clock.now });
    ok(!JSON.stringify(r).includes('hunter2'), '拒绝文案不泄露密码原文');
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: {}, profile: 'bili', root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_PROFILE_DENIED', 'bili profile → PET_COMPUTER_PROFILE_DENIED');

    service.grant({ source: 'menu' });
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'await win.getState()' }, root, now: clock.now });
    eq(r.ok, true, '有效租约 + 普通操作 → 放行');
    r = gate.evaluateCuaToolCall({ toolName: 'cua', args: { method: 'typeText', params: { text: 'my 密码' } }, root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_BLOCKED', 'raw cua 硬禁止 → PET_COMPUTER_BLOCKED');
    const audit = shared.readComputerAudit({ root, limit: 200 });
    ok(audit.some((x) => x.event === 'cua_call' && x.actionKind === 'operate' && x.result === 'ok'), '放行审计 cua_call/operate/ok');
    ok(audit.some((x) => x.event === 'cua_deny' && x.result === 'PET_COMPUTER_BLOCKED'), '硬禁止审计 cua_deny/PET_COMPUTER_BLOCKED');
    ok(audit.every((x) => Object.keys(x).every((k) => ['at', 'event', 'actionKind', 'result'].includes(k))), '审计每行只有白名单键');
    ok(!JSON.stringify(audit).includes('hunter2') && !JSON.stringify(audit).includes('密码'), '审计没有任何入参/原文');

    clock.now += 15 * 60_000;
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'click' }, root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_LEASE_EXPIRED', '过期 → PET_COMPUTER_LEASE_EXPIRED');
    clock.now -= 15 * 60_000;
    service.revoke({ reason: 'right_click' });
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'click' }, root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_NO_LEASE', '撤销后立刻拒绝 → PET_COMPUTER_NO_LEASE');
    service.stop();
  }

  console.log('## 5. 先问（一次性确认）：未确认 → APPROVAL_REQUIRED；允许只放行一次；拒绝 → APPROVAL_DENIED');
  {
    const dir = tempDir('genzai-computer-');
    const { service, clock, root } = makeService(dir, makeSettings());
    service.start();
    service.grant({ source: 'menu' });
    const args = { code: 'await win.click("删除文件")' };
    let r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args, root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_APPROVAL_REQUIRED', '删除 → 先问（未确认）');
    eq(r.actionKind, 'delete', '先问 actionKind=delete');
    const pending = service.pendingAsk();
    ok(pending && pending.actionKind === 'delete', 'pending ask 已登记（页面/菜单可看到）');
    ok(service.status().pendingAsk?.actionKind === 'delete', 'status 带 pendingAsk');
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args, root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_APPROVAL_REQUIRED', '未点允许前重复调用仍拒绝（不重复登记）');
    let decided = service.decideApproval('allow');
    eq(decided.ok, true, '主人点允许 → 成功');
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args, root, now: clock.now });
    eq(r.ok, true, '允许后同一动作放行');
    eq(r.approved, true, '放行标记 approved');
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args, root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_APPROVAL_REQUIRED', '只放行当前一步 → 再调又要问');
    service.decideApproval('deny');
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args, root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_APPROVAL_DENIED', '主人拒绝 → PET_COMPUTER_APPROVAL_DENIED');
    // 不匹配的确认不能用于别的动作
    service.grant({ source: 'menu' });
    gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'install something' }, root, now: clock.now });
    service.decideApproval('allow');
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args, root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_APPROVAL_REQUIRED', '允许的是“安装”，删除仍需另问（类型不匹配）');
    // 确认过期
    service.decideApproval('allow');
    clock.now += 61_000;
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args, root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_APPROVAL_REQUIRED', '确认 60 秒过期 → 需要重新问');
    const audit = shared.readComputerAudit({ root, limit: 300 });
    ok(audit.some((x) => x.event === 'ask' && x.actionKind === 'delete'), '审计有 ask/delete');
    ok(audit.some((x) => x.event === 'approval' && x.actionKind === 'delete' && x.result === 'allow'), '审计有 approval/delete/allow');
    service.stop();
  }

  console.log('## 6. 单任务上限：20 步 / 10 分钟；续期重置；主人在用键鼠先等');
  {
    const dir = tempDir('genzai-computer-');
    const settings = makeSettings({ maxSteps: 2, taskMinutes: 1 });
    const { service, clock, fake, root } = makeService(dir, settings);
    service.start();
    service.grant({ source: 'menu' });
    service.ingestCuaOperation({ sessionId: 's-main', method: 'click' });
    service.ingestCuaOperation({ sessionId: 's-main', method: 'typeText' });
    eq(fake.agent.cancelCalls.length, 0, '2 步内未中止');
    service.ingestCuaOperation({ sessionId: 's-main', method: 'click' });
    ok(fake.agent.cancelCalls.length >= 1, '超过 maxSteps → agent.cancel 中止');
    eq(fake.agent.cancelCalls[0]?.cause?.kind, 'hook', '取消原因 kind=hook');
    eq(fake.agent.cancelCalls[0]?.options?.keepInbox, true, 'keepInbox=true（不丢主人排队消息）');
    ok(fake.released.length >= 1, 'cuaPrograms.release 被调用（释放 CUA 程序环境）');
    let r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'click' }, root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_STEP_LIMIT', '步数用完 → PET_COMPUTER_STEP_LIMIT');
    let audit = shared.readComputerAudit({ root, limit: 300 });
    ok(audit.some((x) => x.event === 'cua_deny' && x.result === 'step_limit'), '审计有 step_limit');
    ok(audit.some((x) => x.event === 'cua_operation' && x.actionKind === 'click' && x.result === 'submitted'), '操作审计只记方法名 token');
    // 续期重置本任务步数/时间
    service.renew({ source: 'menu' });
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'click' }, root, now: clock.now });
    eq(r.ok, true, '续期后步数重置 → 放行');
    // 任务时长 1 分钟
    service.ingestCuaOperation({ sessionId: 's-main', method: 'getState' });
    clock.now += 60_000;
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'click' }, root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_TASK_TIMEOUT', '任务 1 分钟上限 → PET_COMPUTER_TASK_TIMEOUT');
    service.tick();
    audit = shared.readComputerAudit({ root, limit: 400 });
    ok(audit.some((x) => x.event === 'cua_deny' && x.result === 'task_timeout'), '审计有 task_timeout');
    // 其他 DSH 会话的操作不续我们的租约/不计步
    service.renew({ source: 'menu' });
    service.ingestCuaOperation({ sessionId: 's-other', method: 'click' });
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'click' }, root, now: clock.now });
    eq(r.ok, true, '非主循环会话的 CUA 操作不污染租约');
    // 主人在用键鼠 → 新调用先等
    service.noteUserIdle(200);
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'click' }, root, now: clock.now });
    eq(r.code, 'PET_COMPUTER_USER_ACTIVE', '主人在用键鼠 → PET_COMPUTER_USER_ACTIVE');
    service.noteUserIdle(5000);
    r = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'click' }, root, now: clock.now });
    eq(r.ok, true, '主人空闲后恢复放行');
    service.stop();
  }

  console.log('## 7. 撤销/到期：中止 + 审计 + 清理；换角色自动收回');
  {
    const dir = tempDir('genzai-computer-');
    const settings = makeSettings();
    let character = 'char-a';
    const clock = { now: 2_000_000 };
    const fake = makeFakeCtx();
    const service = createComputerLeaseService({
      stateDir: dir, ctx: fake.ctx, getSettings: () => settings, getCharacterId: () => character, now: () => clock.now,
    });
    const root = path.join(dir, 'pet');
    service.start();
    service.grant({ source: 'menu' });
    // 模拟正在进行的 CUA 工具调用：触发 tools/pre-execute 追踪
    const pre = fake.handlers.get('tools/pre-execute')?.[0];
    ok(typeof pre === 'function', '已订阅 tools/pre-execute（追踪正在进行的 CUA）');
    if (pre) {
      await pre({ name: 'cua_run_code', agent: fake.agent, arguments: {} }, async () => ({ kind: 'allow' }));
    }
    const revoked = service.revoke({ reason: 'right_click' });
    eq(revoked.active, false, '撤销后 inactive');
    eq(revoked.revoked, true, 'revoked=true');
    ok(fake.agent.cancelCalls.length >= 1, '撤销 → 正在进行的 CUA 回合被 cancel');
    ok(fake.released.length >= 1, '撤销 → cuaPrograms.release');
    ok(shared.readComputerAudit({ root, limit: 100 }).some((x) => x.event === 'lease_revoke' && x.result === 'right_click'), '审计 lease_revoke/right_click');
    // 换角色自动收回
    service.grant({ source: 'menu' });
    character = 'char-b';
    service.tick();
    eq(service.status().active, false, '切换角色 → tick 自动收回');
    ok(shared.readComputerAudit({ root, limit: 200 }).some((x) => x.event === 'lease_revoke' && x.result === 'character_switch'), '审计 lease_revoke/character_switch');
    // stop（DSH 退出）= 收回
    service.grant({ source: 'menu' });
    service.stop();
    ok(shared.readComputerAudit({ root, limit: 300 }).some((x) => x.event === 'lease_revoke' && x.result === 'shutdown'), '插件卸载/DSH 退出 → lease_revoke/shutdown');
  }

  console.log('## 8. 工具面：CUA 只给主循环；QQ/B站/工作/画画/开发永远隐藏；代际 +1');
  {
eq(toolScope.TOOL_GENERATION, 17, 'TOOL_GENERATION = 17（P80-S6 第七子系统「游戏」新增 home_game + 独立 mcp__game__*）');
    ok(toolScope.CUA_TOOL_NAMES.includes('cua_run_code') && toolScope.CUA_TOOL_NAMES.includes('cua'), 'CUA_TOOL_NAMES 含 cua_run_code/cua');
    eq(toolScope.allowedToolFor('main', 'cua_run_code'), false, 'allowedToolFor 静态判断不直接放行 CUA（租约在 guard 里判）');
    for (const profile of ['bili', 'paint', 'work', 'work-safe', 'work-danger', 'dev']) {
      const hidden = toolScope.hiddenToolsFor(profile);
      ok(hidden.includes('cua_run_code') && hidden.includes('cua'), `${profile} 隐藏名单含 CUA`);
    }
    ok(toolScope.hiddenToolsFor('main').includes('cua_run_code'), 'main 默认隐藏 CUA（租约有效时才拿掉）');
    ok(toolScope.QQ_EXTRA_HIDDEN.includes('cua_run_code'), 'QQ 额外隐藏含 CUA');
    eq(toolScope.qqAllowedToolFor('cua_run_code'), false, 'QQ 白名单拒绝 cua_run_code');
    eq(qqRestrict.allowedToolFor('cua_run_code'), false, 'QQ guard 拒绝 cua_run_code');
  }

  console.log('## 9. 真实接线：genzai-tool-restrict 的 schema 隐藏 + 执行期 guard（临时数据根）');
  {
    const dataDir = tempDir('genzai-computer-data-');
    process.env.GENZAI_DATA_HOME = dataDir;
    const settings = makeSettings();
    const clock = { now: Date.now() };
    const fake = makeFakeCtx();
    const service = createComputerLeaseService({
      stateDir: dataDir, ctx: fake.ctx, getSettings: () => settings, getCharacterId: () => 'char-a', now: () => clock.now,
    });
    service.start();
    const restrictCalls = [];
    const guards = [];
    const activeLayers = new Map();
    let layerSeq = 0;
    const ctx = {
      tools: {
        view: () => ({ restrictableNames: new Set(['mcp__genzai__home_pet', 'todo_write', 'ask_user_question']) }),
        restrict(filter) {
          restrictCalls.push(filter);
          const id = layerSeq++;
          activeLayers.set(id, filter.deny || []);
          return () => { activeLayers.delete(id); };
        },
        guard(fn) { guards.push(fn); },
      },
      on() { return () => {}; },
    };
    toolRestrict.apply(ctx, { profile: 'main' });
    const effectiveDeny = () => [...new Set([...activeLayers.values()].flat())];
    const lastDeny = effectiveDeny;
    ok(lastDeny().includes('cua_run_code') && lastDeny().includes('cua'), '无租约：restrict 下发 deny 含 cua_run_code/cua（即使不在 restrictableNames 里）');
    const guard = guards[0];
    ok(typeof guard === 'function', 'guard 已注册');
    let reason = guard({ name: 'cua_run_code', arguments: { code: 'click' }, agent: { session: { id: 's-1' } } });
    ok(typeof reason === 'string' && reason.includes('PET_COMPUTER_NO_LEASE'), '执行期：无租约 cua_run_code 被拒（PET_COMPUTER_NO_LEASE）');
    // 授权 → 动态隐藏层重装 → schema 可见；guard 放行
    service.grant({ source: 'menu' });
    await new Promise((resolve) => setTimeout(resolve, 1300));
    ok(!lastDeny().includes('cua_run_code') && !lastDeny().includes('cua'), '授权后：restrict deny 不再含 CUA（schema 可见）');
    reason = guard({ name: 'cua_run_code', arguments: { code: 'await win.click(1)' }, agent: { session: { id: 's-1' } } });
    eq(reason, undefined, '执行期：有效租约普通操作放行');
    reason = guard({ name: 'cua_run_code', arguments: { code: 'await win.click("删除")' }, agent: { session: { id: 's-1' } } });
    ok(typeof reason === 'string' && reason.includes('PET_COMPUTER_APPROVAL_REQUIRED'), '执行期：先问动作 → PET_COMPUTER_APPROVAL_REQUIRED');
    service.revoke({ reason: 'right_click' });
    await new Promise((resolve) => setTimeout(resolve, 1300));
    ok(lastDeny().includes('cua_run_code'), '撤销后：restrict deny 重新含 CUA（schema 隐藏）');
    reason = guard({ name: 'cua_run_code', arguments: { code: 'click' }, agent: { session: { id: 's-1' } } });
    ok(typeof reason === 'string' && reason.includes('PET_COMPUTER_NO_LEASE'), '执行期：撤销后立刻拒绝');
    service.stop();

    // 其它 profile：永远隐藏，执行期拒绝
    const restrict2 = [];
    const guards2 = [];
    const ctx2 = {
      tools: { view: () => ({ restrictableNames: new Set() }), restrict(filter) { restrict2.push(filter); return () => {}; }, guard(fn) { guards2.push(fn); } },
      on() { return () => {}; },
    };
    toolRestrict.apply(ctx2, { profile: 'bili' });
    ok((restrict2[0]?.deny || []).includes('cua_run_code'), 'bili：无租约也永远隐藏 CUA');
    const reason2 = guards2[0]({ name: 'cua_run_code', arguments: { code: 'click' }, agent: { session: { id: 's-2' } } });
    ok(typeof reason2 === 'string' && reason2.includes('PET_COMPUTER_PROFILE_DENIED'), 'bili：执行期拒绝 CUA（PET_COMPUTER_PROFILE_DENIED）');
  }

  console.log('## 10. pet-api 新端点：回环 + 令牌 + 同源 JSON；状态快照');
  {
    const dataDir = tempDir('genzai-computer-api-');
    process.env.GENZAI_DATA_HOME = dataDir;
    const TOKEN = 'c'.repeat(48);
    const BASE = 'http://127.0.0.1:57981';
    const PREFIX = '/dsh-genzai-sim-agi/pet-api';
    const settings = makeSettings();
    const service = createComputerLeaseService({ stateDir: dataDir, getSettings: () => settings, getCharacterId: () => 'char-a' });
    service.start();
    const chat = {
      token: () => TOKEN,
      status: () => ({ chat: { enabled: true }, role: { id: 'char-a', name: '小鲸鱼' }, proactive: {}, presence: {}, voice: {}, llm: {}, focus: { enabled: false }, events: {}, lastError: '' }),
      publicConfig: () => ({ ok: true }),
    };
    const petRuntime = { status: () => ({ running: true, installed: true, appDir: '', model: null, position: null }), settings: () => ({}), configure: () => ({}) };
    const api = createPetApiService({
      chat, petRuntime, stateDir: dataDir, currentDshUrl: () => BASE, pluginLog: () => {}, version: 'test', computer: service,
    });
    function makeReq({ method = 'GET', headers = {}, body = null } = {}) {
      const handlers = {};
      const req = {
        method, headers,
        on(evt, fn) { handlers[evt] = fn; return req; },
        destroy() {},
        flush() { if (body !== null) handlers.data?.(Buffer.from(body)); handlers.end?.(); },
      };
      return req;
    }
    function makeRes() {
      return {
        statusCode: 0, headers: {}, body: '',
        writeHead(code, headers) { this.statusCode = code; this.headers = headers || {}; },
        end(chunk) { this.body = chunk === undefined || chunk === null ? '' : String(chunk); },
      };
    }
    async function call({ method = 'GET', pathname = '/computer', headers = {}, body = null } = {}) {
      const req = makeReq({ method, headers, body });
      const res = makeRes();
      const pending = api.handle(req, res, new URL(`${BASE}${PREFIX}${pathname}`));
      req.flush();
      await pending;
      let data = null;
      try { data = JSON.parse(res.body); } catch {}
      return { res, data };
    }
    const loopback = { host: '127.0.0.1:57981', 'x-pet-token': TOKEN };
    const jsonPost = { ...loopback, 'content-type': 'application/json' };
    let r = await call({ headers: { host: '127.0.0.1:57981' } });
    eq(r.res.statusCode, 401, '/computer 不带令牌 → 401');
    r = await call({ method: 'POST', headers: { host: '127.0.0.1:57981', 'x-pet-token': TOKEN, 'content-type': 'application/json', origin: 'https://evil.example' }, body: JSON.stringify({ action: 'grant' }) });
    eq(r.res.statusCode, 403, '/computer/lease 跨站 Origin → 403');
    r = await call({ method: 'POST', pathname: '/computer/lease', headers: { ...loopback, 'content-type': 'text/plain' }, body: JSON.stringify({ action: 'grant' }) });
    eq(r.res.statusCode, 415, '/computer/lease 非 JSON → 415');
    r = await call({ headers: loopback });
    eq(r.res.statusCode, 200, '/computer 带令牌 → 200');
    eq(r.data?.active, false, '初始快照 active=false');
    r = await call({ method: 'POST', pathname: '/computer/lease', headers: jsonPost, body: JSON.stringify({ action: 'grant', source: 'menu' }) });
    eq(r.res.statusCode, 200, 'POST /computer/lease grant → 200');
    eq(r.data?.active, true, 'grant 后 active=true');
    eq(typeof r.data?.remainingMs, 'number', '快照含 remainingMs');
    r = await call({ headers: loopback, pathname: '/status' });
    eq(r.data?.computer?.active, true, '/status 带 computer 快照（桌宠轮询用）');
    r = await call({ method: 'POST', pathname: '/computer/revoke', headers: jsonPost, body: JSON.stringify({ reason: 'menu' }) });
    eq(r.data?.active, false, 'POST /computer/revoke → active=false');
    r = await call({ method: 'POST', pathname: '/computer/approval', headers: jsonPost, body: JSON.stringify({ decision: 'allow' }) });
    eq(r.res.statusCode, 409, '没有待确认步骤时 approval → 409');
    // 页面路由文件契约：/pet/computer 读写 + 状态带 computer
    const petRoutes = fs.readFileSync(path.join(PLUGIN, 'lib', 'routes', 'pet.js'), 'utf8');
    ok(petRoutes.includes("suffix === '/computer'") && petRoutes.includes("computer: petApi?.computer?.status"), '页面路由 /pet/computer 读写已接线');
    service.stop();
  }

  console.log('## 11. 桌宠/菜单/页面接线（源码契约，不启动 Electron）');
  {
    const mainSrc = fs.readFileSync(path.join(PLUGIN, 'pet-app', 'src', 'main.js'), 'utf8');
    const menuCoreSrc = fs.readFileSync(path.join(PLUGIN, 'pet-app', 'src', 'renderer', 'menu-core.js'), 'utf8');
    const menuSrc = fs.readFileSync(path.join(PLUGIN, 'pet-app', 'src', 'renderer', 'menu.js'), 'utf8');
    const gestureSrc = fs.readFileSync(path.join(PLUGIN, 'pet-app', 'src', 'renderer', 'gesture.js'), 'utf8');
    const pageSrc = fs.readFileSync(path.join(PLUGIN, 'src-ui', '16p-pet.js'), 'utf8');
    const core = await import('../plugins/dsh-genzai-sim-agi/pet-app/src/renderer/menu-core.js');
    const menuCore = core.default || core;
    eq(menuCore.MOUSE_PERMISSION.enabled, true, 'MOUSE_PERMISSION.enabled=true（第 9 个入口启用）');
    eq(menuCore.MOUSE_PERMISSION.action, 'permission', 'action=permission');
    const gate = menuCore.createActivationGate({ activation: 'right-double' });
    gate.click({ at: 1000, movePx: 0, button: 2 });
    const leasedDouble = gate.click({ at: 1100, movePx: 0, button: 2, leaseActive: true });
    eq(leasedDouble.action, 'menu', '授权期间右键双击 → 仍开/关菜单（不再 revoke）');
    const gate2 = menuCore.createActivationGate({ activation: 'right-double' });
    gate2.click({ at: 2000, movePx: 0, button: 2 });
    const menu = gate2.click({ at: 2100, movePx: 0, button: 2, leaseActive: false });
    eq(menu.action, 'menu', '未授权时右键双击仍是开/关菜单');
    const gate3 = menuCore.createActivationGate({ activation: 'right-double' });
    gate3.click({ at: 3000, movePx: 0, button: 2 });
    const tickRight = gate3.tick({ at: 3450, leaseActive: true });
    eq(tickRight.action, 'right-reaction', '授权期间右键单击（400ms 无第二下）→ 普通右键反应，不自动收回');
    const ctrl = menuCore.createActivationGate({ activation: 'right-double' }).click({ at: 1, movePx: 0, button: 0, ctrl: true });
    eq(ctrl.action, 'menu', 'Ctrl+单击始终可开菜单（授权期间兜底入口）');
    ok(!gestureSrc.includes('leaseActive') && !gestureSrc.includes("result.action === 'revoke'") && !gestureSrc.includes("action: 'revoke'"), 'gesture 不再向 gate 传 leaseActive、不再处理/产生 revoke（右键照常菜单/反应）');
    ok(menuSrc.includes('function renderPermission') && menuSrc.includes('已授权 · 剩余'), '菜单权限页/倒计时文案');
    ok(mainSrc.includes("computerRevokeLease('lock'") && mainSrc.includes("powerMonitor.on('suspend'"), '锁屏/休眠自动收回');
    ok(mainSrc.includes("reason: 'tray'") && mainSrc.includes('打开功能菜单'), '托盘：开菜单 + 收回/授权');
    const actionHook = mainSrc.slice(mainSrc.indexOf("ipcMain.on('pet:action'"), mainSrc.indexOf("ipcMain.on('pet:action'") + 5000);
    ok(!actionHook.includes("action === 'revoke' && computerStatus.active") && !actionHook.includes("computerRevokeLease('right_click'") && !mainSrc.includes("computerRevokeLease('right_click'"), '右键不再自动收回电脑权限（pet:action 无 revoke 急停分支、main 不再调 computerRevokeLease(right_click)）');
    ok(mainSrc.includes("reason: 'pet_quit'") && mainSrc.includes("computerRevokeLease('menu', 'menu')") && mainSrc.includes("computerRevokeLease('tray', 'tray')"), '桌宠退出/菜单图标再点/托盘收回入口保留');
    ok(mainSrc.includes("case 'permission'") && mainSrc.includes("computerGrantOrRenew('grant', 'menu')"), '菜单第 9 键走授权流程');
    ok(mainSrc.includes('已授权 · 剩余'), '授权成功后气泡提示含剩余时间');
    ok(pageSrc.includes('允许这一步') && pageSrc.includes('电脑权限') && pageSrc.includes('computerAction("grant"'), '页面：电脑权限卡（授权/续期/收回/允许这一步/预算）');
    ok(pageSrc.includes('computerAction') && pageSrc.includes('saveComputer'), '页面经 /pet/computer 与 /pet/settings 操作（不直接读写租约文件）');
  }
} finally {
  if (envBackup.GENZAI_DATA_HOME === undefined) delete process.env.GENZAI_DATA_HOME;
  else process.env.GENZAI_DATA_HOME = envBackup.GENZAI_DATA_HOME;
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

if (failures > 0) {
  console.error(`\n❌ test-pet-computer：${failures} 条失败`);
  process.exit(1);
}
console.log('\n✅ test-pet-computer：全部通过');
