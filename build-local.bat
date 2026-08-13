@echo off
cd /d "%~dp0"
echo [BUILD] Running electron-builder local (no publish)...
npx electron-builder --win --x64
echo [BUILD] Done. Exit code: %ERRORLEVEL%
