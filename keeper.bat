@echo off
setlocal EnableExtensions
title QQ Farm Keeper
cd /d "%~dp0"

where powershell >nul 2>nul
if errorlevel 1 (
    echo [ERROR] PowerShell not found. Please install Windows PowerShell 5.1+.
    pause
    exit /b 1
)

if "%~1"=="" (
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0keeper.ps1" menu
) else (
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0keeper.ps1" %*
)

if errorlevel 1 pause
exit /b %errorlevel%
