@echo off
rem Account Pool server — one-command start (Windows).
rem Checks Node >= 20, installs dev dependencies + builds on first run,
rem then starts the server. Configuration via env: PORT, HOST,
rem ACCOUNT_POOL_DATA_DIR, ACCOUNT_POOL_KEY (see README.md).
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo error: Node.js ^>= 20 is required. Install it from https://nodejs.org
  exit /b 1
)
for /f "delims=" %%v in ('node -p "process.versions.node.split('.')[0]"') do set NODE_MAJOR=%%v
if %NODE_MAJOR% LSS 20 (
  echo error: Node.js ^>= 20 required.
  node -v
  exit /b 1
)

if not exist node_modules (
  echo First run: installing dev dependencies (typescript + node types only)...
  call npm install --include=dev --no-audit --no-fund
  if errorlevel 1 exit /b 1
)

echo Building...
call npm run build
if errorlevel 1 exit /b 1

node dist\index.js
endlocal
