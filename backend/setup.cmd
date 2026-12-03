@echo off
cd /d "%~dp0"
node -e "const fs=require('node:fs');const c=require('node:crypto');if(!fs.existsSync('.env'))fs.writeFileSync('.env','DEVICE_API_KEY='+c.randomBytes(24).toString('hex')+'\nPORT=3000\nHOST=0.0.0.0\n');console.log('Configuration ready: backend/.env');"
if errorlevel 1 exit /b 1
node -e "require('node:sqlite');console.log('SQLite available')"
