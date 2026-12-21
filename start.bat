@echo off
chcp 65001 >nul
cd /d "%~dp0"
rem ---------------------------------------------------------------------------
rem Resolve node.exe BEFORE anything else. On a machine without Node.js on PATH
rem the old script got exit 1 on every attempt and restarted forever
rem ("bridge exited (code 1)" every 5 seconds). scripts\resolve-node.cmd also
rem looks inside the DSH Desktop install tree, so a DSH-only box can still start.
rem ---------------------------------------------------------------------------
call "%~dp0scripts\resolve-node.cmd"
if errorlevel 1 exit /b 1
if not defined NODE_EXE (
    echo [!!] node.exe was not resolved; refusing to loop. Run scripts\resolve-node.cmd for details.
    pause
    exit /b 1
)

rem P62-R2: `--with-dsh-port` runs one extra port-sync step before the ACL
rem hardening. `start-with-dsh-port.bat` is only a one-line wrapper; the restart
rem loop, failure counter and error hints live in THIS file only, so there is
rem exactly one copy of them. The DSH desktop app picks a new free port on every
rem start while the bridge session cookie signs host:port, so a stale port gets
rem 401 until it is synced. Without the flag the behaviour is the old start.bat.
rem (Keep this file pure ASCII + CRLF: cmd.exe decodes batch files with the local
rem ANSI code page. See scripts/test-audit-setup-guards.mjs.)
if /i "%~1"=="--with-dsh-port" (
    "%NODE_EXE%" scripts\sync-dsh-port.mjs
    if errorlevel 1 echo [warn] could not detect the running DSH port; keeping config.json dsh.baseUrl
)

rem Harden state ACLs (data\state; on Windows WRITE_DAC is needed, the directory
rem owner normally has it, so no UAC prompt in the usual case). This NEVER blocks
rem startup: if it cannot get permission it prints a copy-pasteable command and exits 0.
rem See docs/SECURITY.md ("secrets at rest").
"%NODE_EXE%" scripts\harden-state-acl.mjs --quiet

if not exist "src\bridge.js" (
    echo [!!] src\bridge.js is missing: this is not a complete project directory.
    pause
    exit /b 1
)

set "FAILS=0"
:loop
"%NODE_EXE%" src\bridge.js
set "code=%errorlevel%"
if "%code%"=="2" (
    echo [%date% %time%] bridge already running in another window. Exiting.
    pause
    exit /b 2
)
if "%code%"=="0" (
    echo [%date% %time%] bridge exited normally.
    exit /b 0
)
set /a FAILS+=1
if %FAILS% GEQ 5 (
    echo.
    echo [%date% %time%] bridge failed 5 times in a row; stop restarting to avoid a log flood.
    echo   - log: data\state\bridge.log
    echo   - check SnowLuma on ports 3000/3001, then run the two commands by hand:
    echo       scripts\resolve-node.cmd
    echo       node src\bridge.js
    echo   - after fixing it, double-click start.bat again
    pause
    exit /b 1
)
echo [%date% %time%] bridge exited (code %code%), restarting in 5 seconds... attempt %FAILS% of 5
timeout /t 5 /nobreak >nul
goto loop
