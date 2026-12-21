/**
 * @file src/prompt-gate.js
 * @role 提示词硬门禁的纯判断：必读模块/必调工具缺了没有
 * @exports promptGateBlock
 * @note 只做判断，不读写文件、不发消息；桥接收尾/发送前调用。
 */
import { MCP_PREFIX } from './tool-scope.js';

function setOf(value) {
  if (value instanceof Set) return value;
  if (Array.isArray(value)) return new Set(value.map((item) => String(item ?? '').trim()).filter(Boolean));
  return new Set();
}

/** 去掉 DSH 的服务前缀（mcp__genzai__ 等），只比 raw 工具名。 */
function bareToolName(name) {
  const text = String(name ?? '').trim();
  return text.startsWith(MCP_PREFIX) ? text.slice(MCP_PREFIX.length) : text;
}

export function promptGateBlock({ gate, reads, tools } = {}) {
  if (gate?.enforceAt === 'off') return null;
  const requiredReads = Array.isArray(gate?.requiredReads) ? gate.requiredReads : [];
  const requiredTools = Array.isArray(gate?.requiredTools) ? gate.requiredTools : [];
  const readSet = setOf(reads);
  const toolSet = new Set([...setOf(tools)].map(bareToolName));
  const missingReads = requiredReads.filter((id) => !readSet.has(id));
  const missingTools = requiredTools
    .map(bareToolName)
    .filter((name) => !toolSet.has(name));
  if (!missingReads.length && !missingTools.length) return null;
  return {
    statusCode: 409,
    code: 'PROMPT_GATE_REQUIRED',
    error: '还有必读/必调项没完成，先补再收尾',
    hint: [
      missingReads.length ? `home_prompt(action="read", id="${missingReads[0]}")` : '',
      missingTools.length ? `调用 ${missingTools[0]}` : '',
    ].filter(Boolean).join('；'),
    missingReads,
    missingTools,
  };
}
