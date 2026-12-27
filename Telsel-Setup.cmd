@echo off
setlocal
cd /d "%~dp0"
where node.exe >nul 2>nul || (echo Install Node.js 24 or 26 first. & pause & exit /b 1)
echo.
echo   Telsel - Cloudflare Workers
node ops/setup.mjs
pause
