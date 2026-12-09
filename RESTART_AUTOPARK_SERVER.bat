@echo off
title AutoPark - Restart Server ^& Launch Program
setlocal EnableDelayedExpansion
cd /d "%~dp0"

echo ====================================================================
echo   TECHNO Electrical.Jo - AutoPark Server Restart ^& Launch (v2.4.2)
echo ====================================================================
echo.

:: Guard: Embedded PostgreSQL refuses to run as Administrator on Windows.
net session >nul 2>&1
if %errorlevel%==0 (
  echo [WARN] You opened this file as Administrator!
  echo        Stopping old server processes now...
  taskkill /F /IM AutoPark.exe >nul 2>&1
  taskkill /F /IM node.exe >nul 2>&1
  taskkill /F /IM postgres.exe >nul 2>&1
  echo.
  echo [IMPORTANT] PostgreSQL cannot start in Administrator mode.
  echo             Please close this window and DOUBLE-CLICK
  echo             RESTART_AUTOPARK_SERVER.bat normally ^(without Run as Admin^).
  echo.
  pause
  exit /b 1
)

echo [1/5] Stopping previous AutoPark Desktop, Node Server, and Embedded Postgres...
taskkill /F /IM AutoPark.exe >nul 2>&1
taskkill /F /IM node.exe >nul 2>&1
taskkill /F /IM postgres.exe >nul 2>&1
timeout /t 1 /nobreak >nul

:: If an old node.exe or postgres.exe is still running (e.g. started as Admin),
:: elevate ONLY the kill command via UAC while keeping this launcher non-admin.
set "STILL_RUNNING=0"
tasklist /FI "IMAGENAME eq node.exe" 2>nul | find /I "node.exe" >nul && set "STILL_RUNNING=1"
tasklist /FI "IMAGENAME eq postgres.exe" 2>nul | find /I "postgres.exe" >nul && set "STILL_RUNNING=1"
if "!STILL_RUNNING!"=="1" (
  echo       Old process requires Administrator permission to stop - requesting UAC...
  powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process cmd -ArgumentList '/c taskkill /F /IM node.exe & taskkill /F /IM postgres.exe' -Verb RunAs -Wait"
  timeout /t 2 /nobreak >nul
)

echo [2/5] Cleaning any stale PostgreSQL lock file...
if exist "%TEMP%\autopark-demo-pgdata\postmaster.pid" (
  del /F /Q "%TEMP%\autopark-demo-pgdata\postmaster.pid" >nul 2>&1
)
timeout /t 2 /nobreak >nul

echo [3/5] Starting AutoPark Production Server ^(node dist\standalone.js^)...
if not exist "%~dp0backend\dist\standalone.js" (
  echo [ERROR] Missing "%~dp0backend\dist\standalone.js"!
  pause
  exit /b 1
)
start "AutoPark Production Server (Port 3000)" cmd /k "cd /d "%~dp0backend" && node dist/standalone.js"

echo [4/5] Waiting for Server ^& S7-1200 PLC to become READY...
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ok = $false;" ^
  "for ($i = 1; $i -le 20; $i++) {" ^
  "  Start-Sleep -Seconds 1;" ^
  "  try {" ^
  "    $h = Invoke-RestMethod -Uri 'http://localhost:3000/api/v1/health' -TimeoutSec 2;" ^
  "    if ($h.status -eq 'ok') {" ^
  "      Write-Host ('      [OK] Server READY in ' + $i + 's | Mode=' + $h.mode + ' | Adapter=' + $h.adapter + ' | PLC=' + $h.controllerConnected + ' | Uptime=' + $h.uptimeSeconds + 's') -ForegroundColor Green;" ^
  "      try { Invoke-WebRequest -Uri 'http://localhost:3000/api/v1/auth/session-lock' -TimeoutSec 2 -UseBasicParsing | Out-Null } catch { if ($_.Exception.Response.StatusCode.value__ -eq 401) { Write-Host '      [OK] Session Lock (15-min Single-User Guard) ACTIVE!' -ForegroundColor Cyan } };" ^
  "      $ok = $true; break;" ^
  "    }" ^
  "  } catch {}" ^
  "}" ^
  "if (-not $ok) { Write-Host '      [WARN] Server did not respond within 20s - check the Server CMD window.' -ForegroundColor Yellow }"

echo [5/5] Launching AutoPark Desktop Program ^(AutoPark.exe^)...
if exist "%~dp0AutoPark_new.exe" (
  move /Y "%~dp0AutoPark_new.exe" "%~dp0AutoPark.exe" >nul 2>&1
)
if exist "%~dp0AutoPark.exe" (
  start "" "%~dp0AutoPark.exe"
  echo       [OK] AutoPark.exe launched!
) else (
  echo       [INFO] AutoPark.exe not found in "%~dp0" ^(Server is running^).
)

echo.
echo ====================================================================
echo   Done! Keep the "AutoPark Production Server (Port 3000)" window open.
echo ====================================================================
timeout /t 5
exit /b 0
