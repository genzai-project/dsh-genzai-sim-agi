/**
 * @file src/capabilities/adapters/local.dsh.ollama/index.js
 * @role 本地 Ollama 文字适配器声明入口。
 * @note 运行时 hooks（health/estimate/execute/settle）由插件 lib/index.js 用 DSH ctx + 只读 Ollama 探测创建后经 adapterHooks 注入；
 *       本文件不直接访问网络/文件；未注入时由 manifest 的 dsh-service 健康检查如实报 unavailable，不会伪造 ready。
 */
export const hooks = Object.freeze({});
export default hooks;
