/**
 * @file src/capabilities/adapters/local.dsh.qwen4/index.js
 * @role Qwen4 文字适配器声明入口。
 * @note 运行时 hooks（health/estimate/execute/settle）需要宿主 DSH ctx 与 127.0.0.1:18200 只读探测，
 *       由插件 lib/index.js 创建后经 createCapabilityService({ adapterHooks }) 注入；本文件不直接访问网络/文件，
 *       未注入时由 manifest 的 dsh-service 健康检查如实报 unavailable，不会伪造 ready。
 */
export const hooks = Object.freeze({});
export default hooks;
