@echo off
setlocal EnableExtensions
cd /d "%~dp0"

set "PS_EXE=powershell"
where pwsh >nul 2>nul
if not errorlevel 1 set "PS_EXE=pwsh"

if "%~1"=="" (
    "%PS_EXE%" -NoProfile -ExecutionPolicy Bypass -File "%~dp0keeper.ps1" menu
) else (
    "%PS_EXE%" -NoProfile -ExecutionPolicy Bypass -File "%~dp0keeper.ps1" %*
)
exit /b %ERRORLEVEL%
