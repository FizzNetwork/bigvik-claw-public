@echo off
cd /d "C:\Users\Jacob\Desktop\1UP Wonderland\vikCLAWPROJECT\bigvikclaw\v3-ipc"
echo Starting Windows build...
call node_modules\.bin\electron-builder.cmd --win --x64 > build_log.txt 2>&1
echo Build exit code: %ERRORLEVEL% >> build_log.txt
echo Done.
