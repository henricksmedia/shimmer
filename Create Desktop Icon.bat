@echo off
setlocal
title Create Shimmer Desktop Icon

set "APP_DIR=%~dp0"
if "%APP_DIR:~-1%"=="\" set "APP_DIR=%APP_DIR:~0,-1%"
set "START_BAT=%APP_DIR%\start.bat"
set "ICON_FILE=%APP_DIR%\static\shimmer.ico"

if not exist "%START_BAT%" (
    echo Could not find start.bat in "%APP_DIR%".
    pause
    exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$desk = [Environment]::GetFolderPath('Desktop');" ^
  "$lnkPath = Join-Path $desk 'Shimmer.lnk';" ^
  "$ws = New-Object -ComObject WScript.Shell;" ^
  "$lnk = $ws.CreateShortcut($lnkPath);" ^
  "$lnk.TargetPath = $env:ComSpec;" ^
  "$lnk.Arguments = '/c \"\"' + $env:START_BAT + '\"\"';" ^
  "$lnk.WorkingDirectory = $env:APP_DIR;" ^
  "if (Test-Path $env:ICON_FILE) { $lnk.IconLocation = $env:ICON_FILE + ',0' };" ^
  "$lnk.Description = 'Shimmer by The Treq — clean and master audio';" ^
  "$lnk.Save();" ^
  "Write-Host ('Created Desktop icon: ' + $lnkPath)"

if errorlevel 1 (
    echo.
    echo Could not create the Desktop shortcut.
    pause
    exit /b 1
)

echo.
echo Done! You can now open Shimmer from your Desktop (or pin it to your Taskbar).
timeout /t 4 >nul
