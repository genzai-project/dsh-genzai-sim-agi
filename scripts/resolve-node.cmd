@echo off
rem ---------------------------------------------------------------------------
rem Resolve a real node.exe for the .bat launchers.
rem
rem Why this exists: this repo's start.bat used to call a bare "node", and on a
rem machine where Node.js is not on PATH cmd.exe returns exit 1 every time, so
rem the supervisor restarted the bridge forever ("bridge exited (code 1)" every
rem 5 seconds). DSH Desktop ships node.exe inside its own install tree, so we
rem look there too instead of asking the user to install Node again.
rem
rem Custom install root (2026-12-21 user feedback): DSH may be installed
rem anywhere, e.g. <drive>:\Deepseek, with node at
rem   <root>\resources\runtime\primary-runtime\dependencies\node\bin\node.exe
rem and neither DSH_NODE nor PATH set. So the order is:
rem   1) DSH_NODE (unchanged, highest priority),
rem   2) DSH_DIR, then DSH_INSTALL_DIR / DSH_DESKTOP_DIR / DSH_ROOT / DSH_APP_PATH,
rem   3) every one of those values is walked UP through all ancestors, because it
rem      is often the package dir
rem      (<root>\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh) and not
rem      the install root,
rem   4) the shared PowerShell resolver scripts\lib\dsh-paths.ps1, which also
rem      reads the uninstall registry entry (DisplayName = DeepSeek Harness),
rem   5) the old fallbacks: DSH runtime cache, Program Files, PATH.
rem
rem Contract:
rem   success -> sets NODE_EXE in the CALLER (this file is meant to be `call`ed),
rem              prints one "Using node:" line, exits /b 0
rem   failure -> prints guidance, exits /b 1 (caller must exit, never loop)
rem Keep this file pure ASCII + CRLF: cmd.exe decodes batch files with the local
rem ANSI code page, so non-ASCII bytes turn into mojibake (see test-encoding).
rem ---------------------------------------------------------------------------
setlocal EnableExtensions DisableDelayedExpansion
set "CANDIDATE="

if defined DSH_NODE if exist "%DSH_NODE%" set "CANDIDATE=%DSH_NODE%"

rem Explicit DSH roots (DSH_DIR first: the switch for a green/unpacked install).
if not defined CANDIDATE if defined DSH_DIR call :walk_up "%DSH_DIR%"
if not defined CANDIDATE if defined DSH_INSTALL_DIR call :walk_up "%DSH_INSTALL_DIR%"
if not defined CANDIDATE if defined DSH_DESKTOP_DIR call :walk_up "%DSH_DESKTOP_DIR%"
if not defined CANDIDATE if defined DSH_ROOT call :walk_up "%DSH_ROOT%"
if not defined CANDIDATE if defined DSH_APP_PATH call :walk_up "%DSH_APP_PATH%"

rem env roots + uninstall registry entry + common folders, in one shared place.
if not defined CANDIDATE call :resolve_via_ps

rem DSH runtime cache layout used by scripts/setup-dsh.mjs (src/node-path.js): DSH_HOME
rem first (P50 may move the data root to D:), then the legacy %USERPROFILE%\.dsh (unchanged
rem when DSH_HOME is unset, so behaviour is identical today).
if not defined CANDIDATE if defined DSH_HOME if exist "%DSH_HOME%\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" set "CANDIDATE=%DSH_HOME%\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
if not defined CANDIDATE if exist "%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" set "CANDIDATE=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"

rem DSH Desktop install tree: <install>\resources\runtime\primary-runtime\dependencies\node\bin\node.exe
for %%R in ("%ProgramFiles%\DeepSeek Harness" "%ProgramFiles(x86)%\DeepSeek Harness" "%LOCALAPPDATA%\Programs\DeepSeek Harness") do (
  if not defined CANDIDATE if exist "%%~R\resources\runtime\primary-runtime\dependencies\node\bin\node.exe" set "CANDIDATE=%%~R\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
)

rem A normal Node.js install (the path the old docs told users to prepare).
if not defined CANDIDATE if exist "%ProgramFiles%\nodejs\node.exe" set "CANDIDATE=%ProgramFiles%\nodejs\node.exe"
if not defined CANDIDATE if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "CANDIDATE=%ProgramFiles(x86)%\nodejs\node.exe"
if not defined CANDIDATE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "CANDIDATE=%LOCALAPPDATA%\Programs\nodejs\node.exe"

rem Last resort: whatever "node" resolves to on PATH.
if not defined CANDIDATE for /f "usebackq delims=" %%N in (`where node 2^>nul`) do if not defined CANDIDATE set "CANDIDATE=%%~fN"

if not defined CANDIDATE goto :notfound
if not exist "%CANDIDATE%" goto :notfound
for %%F in ("%CANDIDATE%") do if /i not "%%~nxF"=="node.exe" goto :notfound

echo Using node: %CANDIDATE%
endlocal & set "NODE_EXE=%CANDIDATE%" & exit /b 0

rem ---------------------------------------------------------------------------
rem :walk_up <dir>  -- set CANDIDATE when <dir> (or any ancestor) holds the DSH
rem bundled node.exe. Runs in its own setlocal so a bad value cannot leak; the
rem found path is handed back with `endlocal & set`, like the main body does.
rem ---------------------------------------------------------------------------
:walk_up
if "%~1"=="" goto :eof
setlocal EnableExtensions DisableDelayedExpansion
set "WALK_START=%~f1"
set "WALK=%WALK_START%"
:walk_up_loop
if not defined WALK goto :walk_up_end
if exist "%WALK%\resources\runtime\primary-runtime\dependencies\node\bin\node.exe" (
  endlocal & set "CANDIDATE=%WALK%\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
  goto :eof
)
for %%A in ("%WALK%\..") do set "WALK=%%~fA"
if /i "%WALK%"=="%WALK_START%" goto :walk_up_end
goto :walk_up_loop
:walk_up_end
endlocal
goto :eof

rem ---------------------------------------------------------------------------
rem :resolve_via_ps -- one shared PowerShell pass (env roots, registry, common
rem folders). Skipped silently when powershell.exe or the helper is missing, so
rem a locked-down PATH still works through the cmd-only candidates above.
rem ---------------------------------------------------------------------------
:resolve_via_ps
setlocal EnableExtensions DisableDelayedExpansion
set "PS_EXE="
for %%P in (powershell.exe) do if not defined PS_EXE set "PS_EXE=%%~$PATH:P"
if not defined PS_EXE if exist "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" set "PS_EXE=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if not defined PS_EXE goto :resolve_via_ps_end
if not exist "%~dp0lib\dsh-paths.ps1" goto :resolve_via_ps_end
set "PS_FOUND="
for /f "usebackq delims=" %%N in (`"%PS_EXE%" -NoProfile -ExecutionPolicy Bypass -File "%~dp0lib\dsh-paths.ps1" -Field node 2^>nul`) do if not defined PS_FOUND set "PS_FOUND=%%~N"
endlocal & set "CANDIDATE=%PS_FOUND%" & goto :eof
:resolve_via_ps_end
endlocal
goto :eof

:notfound
echo. 1>&2
echo [!!] Node.js was not found, so the GENZAI bridge cannot start. 1>&2
echo      Nothing was changed and nothing is restarting in the background. 1>&2
echo. 1>&2
echo      Fix it with any ONE of these: 1>&2
echo        1^) install Node.js 22 LTS or newer: https://nodejs.org/ 1>&2
echo        2^) set DSH_NODE to a full path of node.exe, then run start.bat again 1>&2
echo        3^) if DSH Desktop is installed, make sure it ships 1>&2
echo           resources\runtime\primary-runtime\dependencies\node\bin\node.exe 1>&2
echo        4^) if DSH lives in a custom or green folder, point at its ROOT: 1>&2
echo           set DSH_DIR=^<your DSH install root^>   1>&2
echo           or run: install.bat --dsh-dir ^<your DSH install root^> 1>&2
echo. 1>&2
echo      Then double-click start.bat again. 1>&2
endlocal & exit /b 1