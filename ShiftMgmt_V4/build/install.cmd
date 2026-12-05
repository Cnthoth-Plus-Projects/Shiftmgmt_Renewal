@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
set "script=%~dp0scripts\fresh-install.ps1"
if "%script:~0,4%"=="\\?\" goto run
if "%script:~0,2%"=="\\" goto unc
set "script=\\?\%script%"
goto run
:unc
set "script=\\?\UNC\%script:~2%"
:run
rem Double-click starts the app; explicit options follow fresh-install.ps1.
set "launch=-Launch"
if not "%~1"=="" set "launch="
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%script%" %launch% %*
if not errorlevel 1 exit /b 0
pause
exit /b 1
