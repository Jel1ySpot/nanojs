@echo off
if exist "%~dp0..\LATEST_VERSION" if exist "%~dp0install.ps1" goto checkout
powershell.exe -NoProfile -Command "$ErrorActionPreference = 'Stop'; Invoke-RestMethod https://raw.githubusercontent.com/Jel1ySpot/nanojs/main/scripts/install.ps1 | Invoke-Expression"
exit /b %errorlevel%

:checkout
powershell.exe -NoProfile -File "%~dp0install.ps1"
exit /b %errorlevel%
