@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "ERRORLEVEL="
chcp 65001 >nul
set "OCX_SERVICE=1"
set "OCX_WINDOWS_WRAPPER_PROTOCOL=1"
set "OCX_BUN_RUNTIME_SOURCE=standalone"
set "OCX_BUN_RUNTIME_PATH=C:\OpenCodex\ocx.exe"
set "PATH=C:\Windows\System32;C:\Windows"
set "CODEX_HOME=C:\Users\ws\.codex"
set "OPENCODEX_HOME=C:\Users\ws\.opencodex"
set "OCX_API_TOKEN_FILE=C:\Users\ws\.opencodex\service-api-token"
set "OCX_SERVICE_LOG=C:\Users\ws\.opencodex\service.log"
set "OCX_BUN=C:\OpenCodex\ocx.exe"
set "OCX_FALLBACK_BUN=C:\Users\ws\AppData\Roaming\npm\node_modules\@bitkyc08\opencodex\node_modules\bun\bin\bun.exe"
set "OCX_FALLBACK_CLI=C:\Users\ws\AppData\Roaming\npm\node_modules\@bitkyc08\opencodex\src\cli\index.ts"
if exist "%OCX_API_TOKEN_FILE%" (
  set /p OPENCODEX_API_AUTH_TOKEN=<"%OCX_API_TOKEN_FILE%"
)
:loop
>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] opencodex service wrapper start
>>"%OCX_SERVICE_LOG%" echo bun="%OCX_BUN%"
>>"%OCX_SERVICE_LOG%" echo bun_source="standalone"
>>"%OCX_SERVICE_LOG%" echo cli="%OCX_CLI%"
>>"%OCX_SERVICE_LOG%" echo opencodex_home="%OPENCODEX_HOME%"
>>"%OCX_SERVICE_LOG%" echo codex_home="%CODEX_HOME%"
>>"%OCX_SERVICE_LOG%" echo token_file="%OCX_API_TOKEN_FILE%"
if not exist "%OCX_BUN%" goto desktop_missing
set "OCX_BUN_BYTES="
for %%F in ("%OCX_BUN%") do set "OCX_BUN_BYTES=%%~zF"
if not defined OCX_BUN_BYTES goto desktop_missing
if %OCX_BUN_BYTES% LSS 1000000 goto desktop_missing
set "OCX_DESKTOP_WAITS=0"
set "OCX_FALLBACK_ACTIVE="
set "OCX_LAUNCH_MINUTE=%TIME:~0,5%"
"%OCX_BUN%" start --port 10100 >>"%OCX_SERVICE_LOG%" 2>&1
if "%ERRORLEVEL%"=="42" goto stopped
>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] child exited with code %ERRORLEVEL%; restarting in 5s
if not defined OCX_DESKTOP_EXITS set "OCX_DESKTOP_EXITS=0"
if not "%OCX_LAUNCH_MINUTE%"=="%TIME:~0,5%" set "OCX_DESKTOP_EXITS=0"
if "%OCX_LAUNCH_MINUTE%"=="%TIME:~0,5%" set /a OCX_DESKTOP_EXITS+=1
if %OCX_DESKTOP_EXITS% GEQ 5 goto desktop_failing
ping -n 6 127.0.0.1 >nul
goto loop
:stopped
endlocal
exit /b 0
:bun_not_ready
>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] bundled Bun is not ready (%OCX_BUN_BYTES% bytes, npm placeholder or mid-install); waiting for its postinstall, retrying in 5s - if this persists, reinstall opencodex with bun scripts allowed
ping -n 6 127.0.0.1 >nul
goto loop
:desktop_missing
if defined OCX_FALLBACK_ACTIVE goto fallback_run
set /a OCX_DESKTOP_WAITS+=1
if %OCX_DESKTOP_WAITS% GTR 24 goto fallback_run
>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] the OpenCodex Desktop runtime is missing (for example during a Desktop update); retrying in 5s
ping -n 6 127.0.0.1 >nul
goto loop
:desktop_failing
>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] the OpenCodex Desktop runtime keeps exiting right after it starts
:fallback_run
set "OCX_DESKTOP_WAITS=0"
set "OCX_DESKTOP_EXITS=0"
set "OCX_FALLBACK_ACTIVE=1"
>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] starting the opencodex package runtime instead of the OpenCodex Desktop runtime
if not exist "%OCX_FALLBACK_BUN%" goto bun_missing
if not exist "%OCX_FALLBACK_CLI%" goto bun_missing
set "OCX_BUN_BYTES="
for %%F in ("%OCX_FALLBACK_BUN%") do set "OCX_BUN_BYTES=%%~zF"
if not defined OCX_BUN_BYTES goto bun_not_ready
if %OCX_BUN_BYTES% LSS 1000000 goto bun_not_ready
call :fallback_start
if "%ERRORLEVEL%"=="42" goto stopped
>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] child exited with code %ERRORLEVEL%; restarting in 5s
ping -n 6 127.0.0.1 >nul
goto loop
:fallback_start
setlocal
set "OCX_BUN_RUNTIME_SOURCE=bundled"
set "OCX_BUN_RUNTIME_PATH=%OCX_FALLBACK_BUN%"
"%OCX_FALLBACK_BUN%" "%OCX_FALLBACK_CLI%" start --port 10100 >>"%OCX_SERVICE_LOG%" 2>&1
endlocal & exit /b %ERRORLEVEL%
:bun_missing
>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] installation is incomplete: bundled Bun is missing; reinstall opencodex, then run ocx service repair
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
