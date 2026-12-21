#!/usr/bin/env node
/**
 * @file scripts/lib/bridge-src.mjs
 * @role 读「桥接源码全文」的单一入口：src/bridge.js + 已从它拆出去的各块，按固定顺序用 \n 拼接。
 * @exports readBridgeSource（别名 readBridgeSources，兼容早期设计文档里的名字）
 * @note 为什么需要：历史测试用 includes() 在 bridge.js 全文里找锚点（路由装配、发送链路、通道健康…）。
 *       拆块后锚点会搬到新文件，若测试继续只读 bridge.js 就会假红；把「取源码」收敛到这一个函数，
 *       搬迁时只需改各测试的取源码那一行，**断言一个字都不用改**，门禁条数也不变。
 * @note 顺序固定（先拼接 bridge.js，再按拆出时间）：新增块请追加到 SPLIT_FILES 末尾并更新本注释，
 *       不要改已有顺序——锚点只依赖「在全文里找得到」，顺序只影响 diff 的可读性。
 * @ai 只允许读源码，不执行、不写文件；不要在测试里直接 readFileSync('src/bridge.js')。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

/**
 * 参与拼接的文件（相对项目根，按固定顺序）：
 *   1. src/bridge.js                  — 桥接主文件（还没拆的部分）
 *   2. src/bridge/console-boot.js     — P60-R5 拆出：控制台 HTTP 装配（startConsoleServer 整段）
 *   3. src/bridge/send-chain.js       — P60-R6 拆出：发送链路（文本/语音/表情/附件 + 审计/outbox）
 *   4. src/bridge/channel-health.js   — P60-R7 拆出：通道健康/重连（DSH 看护 + SnowLuma 健康 + 断/恢复 + token 自愈壳）
 *   5. src/bridge/config-io.js        — P61-R11 拆出：配置读 / 原子写 / 写前备份 + loadConfig
 *   6. src/bridge/roles.js            — P61-R12 拆出：人格提示词 / 预设清单 / 校验
 *   7. src/bridge/send-guards.js      — P61-R12 拆出：鱼群保护 + Token 防爆破/额度（发送前硬闸）
 *   8. src/bridge/sticker-store.js    — P61-R13 拆出：表情包本地知识库
 *   9. src/bridge/main-glue.js        — P61-R13 拆出：唤醒配置 / 会话初始提示词 / 记忆事件
 *  10. src/bridge/chat-support.js     — P61-R13 拆出：群成员/引用解析/群资料 + 反馈与工具日志
 */
const SPLIT_FILES = Object.freeze([
  'src/bridge.js',
  'src/bridge/console-boot.js',
  'src/bridge/send-chain.js',
  'src/bridge/channel-health.js',
  'src/bridge/config-io.js',
  'src/bridge/roles.js',
  'src/bridge/send-guards.js',
  'src/bridge/sticker-store.js',
  'src/bridge/main-glue.js',
  'src/bridge/chat-support.js',
]);

/**
 * 返回「桥接源码全文」：存在的文件按 SPLIT_FILES 顺序拼接，缺失的跳过（后续轮次才创建）。
 * @param {string} [root] 项目根，默认按本文件位置推导（测试可从任意 cwd 运行）
 * @returns {string}
 */
export function readBridgeSource(root = ROOT) {
  const texts = [];
  for (const rel of SPLIT_FILES) {
    const file = path.join(root, rel);
    if (!fs.existsSync(file)) continue;
    texts.push(fs.readFileSync(file, 'utf8'));
  }
  return texts.join('\n');
}

// 兼容 R2 设计文档里的复数名；只多一个别名，不引入第二份实现。
export const readBridgeSources = readBridgeSource;
