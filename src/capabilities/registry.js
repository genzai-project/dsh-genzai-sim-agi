/**
 * @file src/capabilities/registry.js
 * @role 能力适配器注册表（纯内存）：校验并索引适配器；非法适配器隔离记录，不拖垮内核。
 * @exports createRegistry
 * @note 发现/加载（fs/动态 import）在宿主 `lib/capabilities/loader.js`；这里只接收 `{manifest, hooks}` 数组。
 */
import { validateManifest } from './manifest.js';
import { MODEL_CAPABILITIES, DEFAULT_MODES } from './constants.js';

function normalizeCapability(cap) {
  if (!cap || typeof cap !== 'object') return cap;
  const modes = Array.isArray(cap.modes) && cap.modes.length ? [...cap.modes] : [DEFAULT_MODES[cap.id] ?? 'default'];
  return { ...cap, modes };
}

export function normalizeManifest(manifest) {
  return {
    ...manifest,
    capabilities: (manifest.capabilities || []).map((cap) => {
      const normalized = normalizeCapability(cap);
      if (cap.models === undefined) normalized.models = [];
      return normalized;
    }),
  };
}

/**
 * @param {{adapters?:Array<{manifest:object,hooks?:object,source?:string,adapterId?:string}|object>, rejected?:Array<object>}} [options]
 */
export function createRegistry({ adapters = [], rejected = [] } = {}) {
  const entries = [];
  const invalid = [];
  const byId = new Map();
  for (const raw of Array.isArray(rejected) ? rejected : []) {
    invalid.push({ adapterId: String(raw?.adapterId ?? raw?.id ?? '(unknown)'), errors: Array.isArray(raw?.errors) ? raw.errors : [{ path: '$', message: String(raw?.error ?? '不合法') }], code: 'CAPABILITY_MANIFEST_INVALID' });
  }
  for (const item of Array.isArray(adapters) ? adapters : []) {
    const hasWrapper = item && typeof item === 'object' && item.manifest && typeof item.manifest === 'object';
    const candidate = hasWrapper ? item.manifest : item;
    const adapterId = hasWrapper ? (item.adapterId ?? candidate?.id) : candidate?.id;
    const result = validateManifest(candidate, { adapterId: hasWrapper && item.adapterId !== undefined ? item.adapterId : undefined });
    if (!result.ok) {
      invalid.push({ adapterId: String(adapterId ?? '(unknown)'), errors: result.errors, code: 'CAPABILITY_MANIFEST_INVALID' });
      continue;
    }
    const manifest = normalizeManifest(result.manifest);
    if (byId.has(manifest.id)) {
      invalid.push({ adapterId: manifest.id, errors: [{ path: '$.id', message: '适配器 id 全局唯一：重复注册被拒绝' }], code: 'CAPABILITY_MANIFEST_INVALID' });
      continue;
    }
    const hooks = hasWrapper && item.hooks && typeof item.hooks === 'object' ? item.hooks : {};
    const entry = {
      manifest,
      hooks,
      source: hasWrapper ? String(item.source ?? 'injected') : 'injected',
      health: hasWrapper && item.health && typeof item.health === 'object'
        ? { state: item.health.state || 'unconfigured', reasons: Array.isArray(item.health.reasons) ? item.health.reasons : [] }
        : { state: 'unconfigured', reasons: [] },
    };
    byId.set(manifest.id, entry);
    entries.push(entry);
  }

  function capabilityDef(entryOrId, capabilityId) {
    const entry = typeof entryOrId === 'string' ? byId.get(entryOrId) : entryOrId;
    return (entry?.manifest?.capabilities || []).find((cap) => cap.id === capabilityId) || null;
  }
  function modelsFor(entryOrId, capabilityId) {
    return capabilityDef(entryOrId, capabilityId)?.models ?? [];
  }
  function supportsMode(entryOrId, capabilityId, mode) {
    const cap = capabilityDef(entryOrId, capabilityId);
    if (!cap) return false;
    return (cap.modes || []).includes(mode);
  }
  function candidates({ capability, mode, kind = 'model' } = {}) {
    return entries.filter((entry) => {
      if (kind && entry.manifest.kind !== kind) return false;
      if (!MODEL_CAPABILITIES.includes(capability)) return false;
      const cap = capabilityDef(entry, capability);
      if (!cap) return false;
      if (mode !== undefined && !(cap.modes || []).includes(mode)) return false;
      return true;
    });
  }

  return {
    all() { return [...entries]; },
    invalid() { return [...invalid]; },
    get(id) { return byId.get(String(id ?? '')) ?? null; },
    has(id) { return byId.has(String(id ?? '')); },
    capabilityDef,
    modelsFor,
    supportsMode,
    candidates,
    modelAdapters() { return entries.filter((e) => e.manifest.kind === 'model'); },
    setHealth(id, health) {
      const entry = byId.get(String(id ?? ''));
      if (!entry) return false;
      entry.health = health && typeof health === 'object' ? health : { state: 'unavailable', reasons: [] };
      return true;
    },
    getHealth(id) {
      return byId.get(String(id ?? ''))?.health ?? null;
    },
    summary() {
      return {
        adapters: entries.map((e) => ({
          id: e.manifest.id, displayName: e.manifest.displayName, version: e.manifest.version, kind: e.manifest.kind,
          origin: e.manifest.origin, billable: e.manifest.cost.billable === true,
          capabilities: e.manifest.capabilities.map((c) => ({ id: c.id, modes: c.modes, cancel: c.cancel, async: c.async, models: (c.models || []).map((m) => m.id) })),
          health: e.health,
        })),
        invalid: invalid.map((bad) => ({ adapterId: bad.adapterId, code: bad.code, errors: bad.errors })),
      };
    },
  };
}
