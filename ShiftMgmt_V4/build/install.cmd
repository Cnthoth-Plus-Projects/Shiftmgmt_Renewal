@echo off
chcp 65001 >nul
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\fresh-install.ps1" -Launch
if not errorlevel 1 exit /b 0
pause
exit /b 1
