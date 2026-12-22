/**
 * @file src/capabilities/adapters/local.mirli.tts/index.js
 * @role Mirli 发声适配器声明入口。
 * @note 运行时 hooks（health/estimate/execute/poll/cancel/settle）要连本机 Mirli（127.0.0.1:17494）并读写
 *       <DATA_HOME>/characters/<id>/ 与媒体索引，所以由插件侧 `lib/capabilities/mirli-hooks.js` 的
 *       `createMirliHooks()` 创建后经 `createCapabilityService({ adapterHooks })` 注入（见 `_work/P80/s4/WIRING.md`）。
 *       本文件不直接访问网络/文件；未注入时由 manifest 的 http/file 健康检查如实报 unavailable/unconfigured，
 *       不会伪造 ready。
 */
export const hooks = Object.freeze({});
export default hooks;