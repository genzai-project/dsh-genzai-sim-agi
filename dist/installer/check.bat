@echo off
chcp 65001 >nul
cd /d "%~dp0"
rem P33 (2026-11-27): same cause as install.bat. The old version ran a bare
rem "node doctor.mjs", so on a machine without node on PATH the self-check died
rem and the diagnostic report was never written. Use the shared resolver and
rem handle errorlevel.
call "%~dp0..\..\scripts\resolve-node.cmd"
if errorlevel 1 (
  echo.
  echo [!!] Node.js was not found, including the runtime bundled with DSH.
  echo      Install Node.js 22.13 or newer from https://nodejs.org/ ,
  echo      or set DSH_NODE to a full path of node.exe, then run check.bat again.
  pause
  exit /b 1
)
"%NODE_EXE%" doctor.mjs
set CODE=%errorlevel%
echo.
if not "%CODE%"=="0" echo Self-check did not finish. Send the error above back.
pause
exit /b %CODE%
