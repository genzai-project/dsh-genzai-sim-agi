/**
 * @file lib/doctor.js
 * @role 基础环境体检（安装/注册/配置/安全）：把「缺什么、怎么修」算成结构化检查项
 * @exports buildInstallChecks, installOk, planDoctorFix
 * @depends (仅 node:* + dsh-compat / dsh-port / qq-key)
 * @note 只读；修复动作由调用方执行（planDoctorFix 返回步骤）。
 *       P77-S7：QQ / SnowLuma / 白名单 / 唤醒额度等子系统与外部依赖项已迁到 lib/diag-subsystems.js
 *       （按开关与运行态判定：没开 QQ 时它们只是「未配置（可选）」，绝不把单用户默认配置判红）。
 * @ai 改这个文件前：① 先看上面的 @role 判断该不该改在这里；② 改完跑 `npm test`（插件目录）；
 *     ③ 行为变化要同步 docs/ 与对应 test-*.mjs；④ 不许把密钥写进日志/错误信息；
 *     ⑤ 只有 level=fail 才是真失败；warn 只提示；ok = level !== 'fail' && level !== 'warn'（optional 也算 ok 这一档）。
 */
import { assessDshVersion } from './dsh-compat.js';
import { assessDshEndpoint } from '../../../src/dsh-port.js';

/** @typedef {'ok'|'optional'|'warn'|'fail'} CheckLevel */

function nodeEnough(version) {
  const [maj, min] = String(version).replace(/^v/, '').split('.').map((n) => Number(n));
  return maj > 22 || (maj === 22 && min >= 13);
}

/**
 * @param {object} ctx
 * @param {string} ctx.nodeVersion      process.versions.node
 * @param {string} [ctx.dshVersion]     检测到的 DSH 版本
 * @param {string} [ctx.dshBaseUrl]     DSH 地址（远程鉴权判断）
 * @param {boolean} [ctx.allowRemote]   是否显式允许远程 DSH
 * @param {boolean} ctx.secretsHardened  state/ 与 config.json 的 ACL 是否已收紧
 * @param {string[]} [ctx.plaintextSecrets]  仍为明文的秘密字段（如 snowluma.accessToken）
 * @param {boolean} ctx.hasUnified      统一配置是否已存在
 * @param {string} ctx.unifiedMasked    统一配置路径（已脱敏）
 * @param {boolean} ctx.bridgeSrc       src/bridge.js 是否存在
 * @param {string} ctx.bridgeMasked     桥接源码路径（已脱敏）
 * @param {string} ctx.profile          注册了 GENZAI 的 DSH profile（空 = 没注册）
 * @param {string} ctx.token            控制台令牌（空 = 没生成）
 * @returns {Array<{name:string,group:string,level:CheckLevel,ok:boolean,tone:string,detail:string,fix:string}>}
 */
export function buildInstallChecks(ctx = {}) {
  const checks = [];
  // 基础环境 / 安全与可选两类；六子系统与外部依赖（SnowLuma/白名单/唤醒额度）由 buildSubsystemChecks 负责。
  const add = (name, level, detail, fix = '', group = '基础环境') => checks.push({
    name, group, level, ok: level === 'ok' || level === 'optional',
    tone: level === 'ok' ? 'good' : level === 'warn' ? 'warn' : level === 'fail' ? 'bad' : '',
    detail, fix,
  });

  add('Node 版本', nodeEnough(ctx.nodeVersion) ? 'ok' : 'fail',
    `v${ctx.nodeVersion}（需要 ≥ 22.13）`,
    nodeEnough(ctx.nodeVersion) ? '' : 'https://nodejs.org/ 装 LTS 后重开终端；或使用 DSH 自带运行时');

  const dsh = assessDshVersion(ctx.dshVersion);
  add('DSH 版本', dsh.level, dsh.detail, dsh.fix);

  const endpoint = assessDshEndpoint({ baseUrl: ctx.dshBaseUrl, allowRemote: ctx.allowRemote === true });
  add('DSH 远程鉴权', endpoint.level, endpoint.detail, endpoint.fix);

  add('凭据 ACL', ctx.secretsHardened === true ? 'ok' : 'warn',
    ctx.secretsHardened === true ? 'state/ 与 config.json 已收紧' : 'state/ 或 config.json 未收紧：本机其他登录用户可能读到 token/聊天记录',
    ctx.secretsHardened === true ? '' : '在项目根目录运行：node scripts/harden-state-acl.mjs（失败不阻断桥接）',
    '安全与可选');

  // “明文 Token”只针对 config.json 的三个秘密字段：DPAPI 迁移没做成、或用户手工把
  // `dpapi:v1:` 改回明文时，这里会亮。备份文件（state/secret-migrations）本来就是明文，
  // 但它们靠 ACL 保护，不在这个检查项里重复报。
  const plaintextSecrets = Array.isArray(ctx.plaintextSecrets) ? ctx.plaintextSecrets : [];
  add('明文 Token', plaintextSecrets.length ? 'warn' : 'ok',
    plaintextSecrets.length
      ? `config.json 还有 ${plaintextSecrets.length} 个明文字段：${plaintextSecrets.join('、')}`
      : 'config.json 的秘密字段已加密或为空',
    plaintextSecrets.length
      ? '在项目根目录运行：node scripts/migrate-config-secrets-dpapi.mjs --yes（会先备份）'
      : '',
    '安全与可选');

  add('统一配置', 'ok',
    ctx.hasUnified ? ctx.unifiedMasked : '还没生成，用的默认值（可点「只补基础项」生成；不会覆盖已有内容）');

  add('QQ 桥接源码', ctx.bridgeSrc ? 'ok' : 'fail',
    ctx.bridgeSrc ? ctx.bridgeMasked : '没找到 src/bridge.js：安装目录不完整或选错了位置',
    ctx.bridgeSrc ? '' : '用发布包 dist/installer/install.bat 修复/重装程序本体（本页的「新手安装（基础环境）」只在插件已运行时补本机依赖/配置/注册）');

  add('装进 DSH', ctx.profile ? 'ok' : 'fail',
    ctx.profile ? `profile：${ctx.profile}` : 'DSH profile 里还没注册 GENZAI（预设/MCP/插件还没装好）',
    ctx.profile ? '' : '在仓库目录跑：node scripts/setup-dsh.mjs，然后完整重启 DSH；首次从零安装请用发布包 dist/installer/install.bat');

  add('控制台令牌', ctx.token ? 'ok' : 'warn',
    ctx.token ? '已生成（不回显）' : '还没生成，控制台打不开',
    ctx.token ? '' : '点「只补基础项」自动生成（只补缺失项，不覆盖已有配置）');

  return checks;
}

/** 体检结论：有 fail 就算没通过（warn / optional 不影响）。 */
export function installOk(checks) {
  return (Array.isArray(checks) ? checks : []).every((c) => c.level !== 'fail');
}

/**
 * 一键配置要补哪些项（只算"缺什么"，不执行写操作）。
 * @returns {string[]} 人类可读的动作名
 */
export function planDoctorFix({ hasUnified, hasToken, ownerQQ, currentOwnerQQ }) {
  const actions = [];
  if (!hasUnified) actions.push('生成统一配置 config.json');
  if (!hasToken) actions.push('生成控制台令牌');
  if (/^\d{5,15}$/.test(String(ownerQQ ?? '')) && String(ownerQQ) !== String(currentOwnerQQ ?? '')) {
    actions.push('写入管理员 QQ');
  }
  return actions;
}
