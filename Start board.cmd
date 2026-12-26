@echo off
rem Builds the tray app the first time, or when its source is newer, and starts it.
rem With --no-pause it does not wait for a key after an error.
cd /d "%~dp0"
powershell -NoProfile -Command "if ((Test-Path agent-comms.exe) -and (Get-Item agent-comms.exe).LastWriteTime -ge (Get-Item tray\tray.cs).LastWriteTime) { exit 0 }; exit 1"
if not errorlevel 1 goto start
"%SystemRoot%\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /optimize /out:agent-comms.exe /r:System.Windows.Forms.dll /r:System.Drawing.dll tray\tray.cs
if errorlevel 1 (
  echo The app could not be built. If it is running, quit it in the system tray and try again.
  if not "%~1"=="--no-pause" pause
  exit /b 1
)
:start
start "" agent-comms.exe
