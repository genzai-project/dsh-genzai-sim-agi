/**
 * @file src/role-runtime/index.js
 * @role 角色运行层纯注册表统一出口（P74-R2 骨架）
 * @exports * from catalog.js / event-catalog.js / memory-policy.js / tool-catalog.js / prompt-catalog.js / life.js / rhythm.js
 * @depends 仅本目录纯模块 + src/subsystems/catalog.js + src/capabilities/catalog.js + src/tool-scope.js
 * @note 纯数据/纯函数：无 fs、无网络、无定时器、不读配置、不改运行时。S2–S7 逐步接线；
 *       当前执行真源仍是原模块（src/tool-scope.js、src/memory-*.js、src/prompt-*.js、supervisor/*）。
 *       文档见 docs/ROLE-RUNTIME.md；门禁见 scripts/test-role-architecture.mjs。
 */

export * from './catalog.js';
export * from './event-catalog.js';
export * from './memory-policy.js';
export * from './tool-catalog.js';
export * from './prompt-catalog.js';
export * from './life.js';
export * from './rhythm.js';
export * from './chat-policy.js';
