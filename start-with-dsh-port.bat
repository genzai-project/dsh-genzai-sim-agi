@echo off
chcp 65001 >nul
rem ---------------------------------------------------------------------------
rem P62-R2：本文件只是 `start.bat` 的参数包装，保留双击可用。
rem 启动循环 / 失败计数 / 错误提示只在 `start.bat` 一处；这里多做的事只有一件——
rem 传 `--with-dsh-port`，让 start.bat 先跑 scripts\sync-dsh-port.mjs：
rem DSH 桌面端每次启动会换一个空闲端口，而桥接的会话 Cookie 把 host:port 绑进签名，
rem 端口旧了只会 401，所以要先把探测到的端口写回 config.json，再进正常启动循环。
rem ---------------------------------------------------------------------------
call "%~dp0start.bat" --with-dsh-port
