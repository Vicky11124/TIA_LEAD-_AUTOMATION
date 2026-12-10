@echo off
REM Business Lead Scraper - Quick Start Script for Windows

echo.
echo ================================================
echo   Business Lead Scraper - Installation Start
echo ================================================
echo.

REM Check if Node.js is installed
node --version >nul 2>&1
if %errorlevel% neq 0 (
    echo ERROR: Node.js is not installed or not in PATH
    echo Please install Node.js from https://nodejs.org/
    pause
    exit /b 1
)

echo [OK] Node.js found
echo.

REM Install dependencies
echo Installing dependencies...
call npm install
if %errorlevel% neq 0 (
    echo ERROR: Failed to install dependencies
    pause
    exit /b 1
)

echo [OK] Dependencies installed
echo.

REM Install Playwright browsers
echo Installing Playwright browsers (this may take a few minutes)...
call npm run install-browsers
if %errorlevel% neq 0 (
    echo ERROR: Failed to install browsers
    pause
    exit /b 1
)

echo [OK] Browsers installed
echo.

REM Start the application
echo ================================================
echo   Starting Business Lead Scraper...
echo ================================================
echo.
echo Backend will start on: http://localhost:3001
echo Frontend will start on: http://localhost:3000
echo.
echo Opening browser in 5 seconds...
echo.

timeout /t 5 /nobreak

REM Try to open the browser
start http://localhost:3000

echo.
echo Starting application...
call npm run dev

pause
