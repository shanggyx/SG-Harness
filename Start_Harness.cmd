@echo off
setlocal
cd /d "%~dp0"
if exist "%LocalAppData%\Programs\SG Harness\SG Harness.exe" (
  start "" "%LocalAppData%\Programs\SG Harness\SG Harness.exe"
  exit /b 0
)
if not exist "dist\SG Harness\SG Harness.exe" (
  node build.cjs
  if errorlevel 1 (
    pause
    exit /b 1
  )
)
start "" "%~dp0dist\SG Harness\SG Harness.exe"
