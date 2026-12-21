/**
 * @file src/bridge/console-listen.js
 * @role 控制台 HTTP server 的 listen/error 生命周期。
 * @exports listenConsole
 * @note 端口被占用（EADDRINUSE）以 exit 2 退出：守护脚本据此识别“已有实例”，
 *       而不是当成崩溃无限重启。
 */
export function listenConsole({
  http,
  port,
  handleRequest,
  log = () => {},
  errorLog = (...args) => console.error(...args),
  exit = (code) => process.exit(code),
}) {
  if (!http || typeof http.createServer !== 'function') throw new Error('listenConsole: 缺少 http');
  if (typeof handleRequest !== 'function') throw new Error('listenConsole: 缺少 handleRequest');
  const server = http.createServer(handleRequest);
  server.listen(port, '127.0.0.1', () => {
    log(`本地控制台已启动：http://127.0.0.1:${port}`);
  });
  server.on('error', (error) => {
    log(`控制台服务错误: ${error?.message ?? error}`);
    if (error?.code === 'EADDRINUSE') {
      errorLog(`[bridge] 控制台端口 ${port} 已被占用（可能已有实例在运行），退出。`);
      exit(2);
      return;
    }
    exit(1);
  });
  return server;
}
