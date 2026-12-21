@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ==========================================
echo   停止 GENZAI 全部子系统（QQ 客户端本身不受影响）
echo   桥接 + SnowLuma 一起关（QQ 保持运行）
echo ==========================================
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\stop-qq-bot.ps1" -All
echo.
pause
