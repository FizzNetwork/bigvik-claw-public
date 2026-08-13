@echo off
REM vik-tg-bridge.bat — launch the Telegram bridge daemon
title Vik Telegram Bridge
cd /d "C:\Users\Jacob\Desktop\social-vik\bridge"
echo.
echo =============================================
echo   Vik Telegram Bridge — starting
echo   Ctrl+C to stop
echo =============================================
echo.
node vik-tg-bridge.js
echo.
echo Bridge stopped. Press any key.
pause >nul
