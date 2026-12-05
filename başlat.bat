@echo off
chcp 65001 >nul
cd /d "%~dp0"
rem Eski kopya 4174 portunu tutuyorsa kapat
powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort 4174 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }"
node server.js
pause
