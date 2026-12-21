/**
 * @file src/paint-status-view.js
 * @role 把画画全量状态压成模型默认看的摘要（P39-R4）
 * @exports compactPaintStatus
 * @depends (仅标准库)
 * @note 纯函数、无 IO；画画页/排障仍用全量 status（paint-api?view=full）。
 *       摘要只保留“能不能画、能画哪些、队列/今日用量、最近成片/参考图”，
 *       不把网关 health.raw/setup、全部不可用工作流明细和整份 config 带进上下文。
 */

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function text(value, max = 120) {
  return String(value ?? '').slice(0, max);
}

function pick(source, keys) {
  const src = asObject(source);
  const out = {};
  for (const key of keys) {
    const value = src[key];
    if (value === undefined || value === null || value === '') continue;
    out[key] = typeof value === 'string' ? text(value, 200) : value;
  }
  return out;
}

function compactWorkflow(item) {
  const src = asObject(item);
  return {
    id: text(src.id, 80),
    name: text(src.name || src.label || src.id, 80),
    type: text(src.type || src.category, 20),
    variants: asArray(src.variants).slice(0, 8).map((value) => text(value, 40)),
    problems: asArray(src.problems).slice(0, 3).map((value) => text(value, 120)),
  };
}

function compactOutput(item) {
  const src = asObject(item);
  return {
    path: text(src.path, 260),
    at: text(src.at, 40),
    model: text(src.model, 80),
  };
}

function compactReference(item) {
  const src = asObject(item);
  return {
    path: text(src.path, 260),
    source: text(src.source, 40),
    at: text(src.at, 40),
    ...(src.width && src.height ? { width: Number(src.width) || 0, height: Number(src.height) || 0 } : {}),
  };
}

/**
 * @param {object} status paint-service.status() 的返回
 * @param {{maxWorkflows?:number, maxOutputs?:number, maxReferences?:number}} [opts]
 * @returns {object}
 */
export function compactPaintStatus(status = {}, opts = {}) {
  const src = asObject(status);
  const service = asObject(src.service);
  const gateway = asObject(service.gateway);
  const comfy = asObject(service.comfy);
  const workflows = asObject(service.workflows);
  const items = asArray(workflows.items);
  const availableItems = items.filter((item) => asObject(item).available === true);
  const maxWorkflows = Math.max(1, Math.min(20, Number(opts.maxWorkflows) || 10));
  const maxOutputs = Math.max(1, Math.min(10, Number(opts.maxOutputs) || 5));
  const maxReferences = Math.max(1, Math.min(10, Number(opts.maxReferences) || 5));
  return {
    ok: src.ok !== false,
    service: {
      gateway: pick(gateway, ['ok', 'url', 'latencyMs', 'version', 'code', 'error', 'hint']),
      comfy: pick(comfy, ['ok', 'url']),
      workflows: {
        total: Number(workflows.total) || items.length,
        available: Number(workflows.available) || availableItems.length,
        items: availableItems.slice(0, maxWorkflows).map(compactWorkflow),
      },
    },
    queue: asObject(src.queue),
    usage: asObject(src.usage),
    outputs: asArray(src.outputs).slice(0, maxOutputs).map(compactOutput),
    references: asArray(src.references).slice(0, maxReferences).map(compactReference),
    checkedAt: text(src.checkedAt, 40),
  };
}
