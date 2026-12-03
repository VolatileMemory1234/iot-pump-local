@echo off
cd /d "%~dp0"
if not exist .env call setup.cmd
if errorlevel 1 exit /b 1
node --env-file=.env server.js
