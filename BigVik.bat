@echo off
title BigVik AI v3 (IPC)
cd /d "%~dp0"

:: Check for local node_modules
if not exist "node_modules\electron\dist\electron.exe" (
    echo [BigVik] Installing Electron locally...
    call npm install
    echo.
)

:: Launch electron and immediately close this window
start "" ".\node_modules\electron\dist\electron.exe" .
exit
