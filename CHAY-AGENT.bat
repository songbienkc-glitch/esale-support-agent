@echo off
chcp 65001 >nul
title Esale Q&A Support Agent — GreenNode MaaS
cd /d "%~dp0"
echo ============================================================
echo   Esale Q&A Support Agent
echo   Provider: GreenNode MaaS (VNG Cloud)
echo ============================================================
echo.
node esale-agent.js
pause
