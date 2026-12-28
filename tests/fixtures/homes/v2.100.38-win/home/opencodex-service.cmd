@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "ERRORLEVEL="
chcp 65001 >nul
set "OCX_SERVICE=1"
set "OCX_WINDOWS_WRAPPER_PROTOCOL=1"
set "OCX_BUN_RUNTIME_SOURCE=process"
set "OCX_BUN_RUNTIME_PATH=%APPDATA%\npm\node_modules\@bitkyc08\opencodex\node_modules\@oven\bun-windows-x64\bin\bun.exe"
set "PATH=C:\WINDOWS\System32;C:\WINDOWS;C:\WINDOWS\System32\WindowsPowerShell\v1.0;C:\Program Files\nodejs;%APPDATA%\npm"
set "CODEX_HOME=C:\Users\example\.codex"
set "OPENCODEX_HOME=C:\Users\example\.opencodex"
set "HTTP_PROXY=http://127.0.0.1:9"
set "HTTPS_PROXY=http://127.0.0.1:9"
set "NO_PROXY=127.0.0.1,localhost"
set "OCX_API_TOKEN_FILE=C:\Users\example\.opencodex\service-api-token"
set "OCX_SERVICE_LOG=C:\Users\example\.opencodex\service.log"
set "OCX_BUN=%APPDATA%\npm\node_modules\@bitkyc08\opencodex\node_modules\@oven\bun-windows-x64\bin\bun.exe"
set "OCX_CLI=%APPDATA%\npm\node_modules\@bitkyc08\opencodex\src\cli\index.ts"
for %%I in ("%OCX_CLI%\..\..\..") do set "OCX_PKG_DIR=%%~fI"
if exist "%OCX_API_TOKEN_FILE%" (
  set /p OPENCODEX_API_AUTH_TOKEN=<"%OCX_API_TOKEN_FILE%"
)
:loop
>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] opencodex service wrapper start
>>"%OCX_SERVICE_LOG%" echo bun="%OCX_BUN%"
>>"%OCX_SERVICE_LOG%" echo bun_source="process"
>>"%OCX_SERVICE_LOG%" echo cli="%OCX_CLI%"
>>"%OCX_SERVICE_LOG%" echo opencodex_home="%OPENCODEX_HOME%"
>>"%OCX_SERVICE_LOG%" echo codex_home="%CODEX_HOME%"
>>"%OCX_SERVICE_LOG%" echo token_file="%OCX_API_TOKEN_FILE%"
if not exist "%OCX_BUN%" (
  call :restore_backup
)
if not exist "%OCX_BUN%" goto bun_missing
set "OCX_BUN_BYTES="
for %%F in ("%OCX_BUN%") do set "OCX_BUN_BYTES=%%~zF"
if not defined OCX_BUN_BYTES goto bun_not_ready
if %OCX_BUN_BYTES% LSS 1000000 goto bun_not_ready
if not exist "%OCX_CLI%" (
  call :restore_backup
)
if not exist "%OCX_CLI%" goto cli_missing
"%OCX_BUN%" "%OCX_CLI%" start --port 11948 >>"%OCX_SERVICE_LOG%" 2>&1
if "%ERRORLEVEL%"=="42" goto stopped
>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] child exited with code %ERRORLEVEL%; restarting in 5s
ping -n 6 127.0.0.1 >nul
goto loop
:stopped
endlocal
exit /b 0
:bun_not_ready
>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] bundled Bun is not ready (%OCX_BUN_BYTES% bytes, npm placeholder or mid-install); waiting for its postinstall, retrying in 5s - if this persists, reinstall opencodex with bun scripts allowed
ping -n 6 127.0.0.1 >nul
goto loop
:bun_missing
>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] installation is incomplete: bundled Bun is missing; reinstall opencodex, then run ocx service repair
exit /b 3
:cli_missing
>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] installation is incomplete: CLI entry is missing; reinstall opencodex, then run ocx service repair
exit /b 3
:restore_backup
>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] install incomplete - looking for a transactional-update backup to restore
for /f "delims=" %%B in ('dir /b /ad /o-n "%OCX_PKG_DIR%\..\.ocx-backup-*" 2^>nul') do (
  if exist "%OCX_PKG_DIR%\..\%%B\opencodex\package.json" (
    if exist "%OCX_PKG_DIR%" rmdir /s /q "%OCX_PKG_DIR%" 2>nul
    move "%OCX_PKG_DIR%\..\%%B\opencodex" "%OCX_PKG_DIR%" >nul 2>&1
    if exist "%OCX_PKG_DIR%\package.json" (
      goto backup_restored
    )
  )
)
>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] no restorable backup found
goto :eof
:backup_restored
>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] restored previous install from transactional-update backup
goto :eof
