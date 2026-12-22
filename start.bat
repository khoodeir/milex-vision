@echo off
cd /d "%~dp0"
set ARGS=%*
if exist .venv\ready goto run
echo Preparing MilEx Vision for the first time. This takes a few minutes...
where py >nul 2>nul && (py -3.12 -m venv .venv 2>nul || py -3.11 -m venv .venv 2>nul || py -3.13 -m venv .venv)
if not exist .venv\Scripts\python.exe python -m venv .venv
if not exist .venv\Scripts\python.exe (
  echo Python 3.11 or newer is required: https://www.python.org/downloads/
  pause & exit /b 1
)
.venv\Scripts\python -m pip install --disable-pip-version-check -q -r requirements.txt
if errorlevel 1 (
  echo Install failed. Check the internet connection. If the folder path is long, move the project to C:\milex
  pause & exit /b 1
)
echo ok> .venv\ready
:run
.venv\Scripts\python -m milex %ARGS%
if errorlevel 1 pause
