@echo off
chcp 65001 >nul
cd /d "%~dp0"
rem P33 (2026-11-27): stop relying on "node" being on PATH. On machines that only
rem installed DSH, node.exe ships inside DSH and is not on PATH; the old
rem "where node" check aborted the main install path. scripts\resolve-node.cmd
rem resolves a real node.exe (DSH_NODE, DSH runtime cache, DSH Desktop tree,
rem system Node, PATH) and hands it back in NODE_EXE.
call "%~dp0..\..\scripts\resolve-node.cmd"
if errorlevel 1 (
  echo.
  echo [!!] Node.js was not found, including the runtime bundled with DSH.
  echo      Install Node.js 22.13 or newer from https://nodejs.org/ ,
  echo      or set DSH_NODE to a full path of node.exe, then run install.bat again.
  pause
  exit /b 1
)
"%NODE_EXE%" install.mjs %*
set CODE=%errorlevel%
echo.
if not "%CODE%"=="0" echo Install did not finish. Send the error above back.
pause
exit /b %CODE%
