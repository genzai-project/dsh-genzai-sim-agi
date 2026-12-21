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
echo. 1>&2
echo      Then double-click start.bat again. 1>&2
endlocal & exit /b 1
