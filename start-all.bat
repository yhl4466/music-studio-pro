@echo off
setlocal EnableExtensions EnableDelayedExpansion
chcp 65001 >nul
title 智能音乐工坊 PRO - 一键启动全部服务
cd /d "%~dp0"

set "ROOT=%cd%"
set "WEB_PORT=%MSP_PORT%"
if not defined WEB_PORT set "WEB_PORT=8080"
set "SEP_PORT=%MSP_SEP_PORT%"
if not defined SEP_PORT set "SEP_PORT=8787"
set "SKIP_SEP="
set "DRYRUN=%MSP_START_DRYRUN%"
if /i "%~1"=="nosep" set "SKIP_SEP=1"
if /i "%~1"=="--no-sep" set "SKIP_SEP=1"
if /i "%~1"=="--help" goto usage
if /i "%~1"=="-h" goto usage

REM ---------- 找运行时 ----------
set "SEP_PY=%ROOT%\server\separate\.venv\Scripts\python.exe"
if not exist "%SEP_PY%" set "SEP_PY="
set "PY="
if defined SEP_PY set "PY=%SEP_PY%"
if not defined PY (
    where python >nul 2>nul
    if not errorlevel 1 set "PY=python"
)
set "HAS_NPX="
where npx >nul 2>nul
if not errorlevel 1 set "HAS_NPX=1"

echo.
echo ================================================
echo   智能音乐工坊 PRO - 一键启动
echo ================================================
echo   项目目录: %ROOT%
echo   网页服务: http://localhost:%WEB_PORT%
if defined SKIP_SEP (
    echo   分离服务: 已跳过（nosep^）
) else (
    echo   分离服务: http://127.0.0.1:%SEP_PORT%  ^(可选^)
)
echo ================================================
echo.

REM ---------- 端口占用检查 ----------
call :port_busy %WEB_PORT%
if not errorlevel 1 (
    set "WEB_BUSY=1"
    echo [跳过] 端口 %WEB_PORT% 已在监听（认为网页服务已在运行）。
    echo        若浏览器打开的不是本应用，请换端口重试: set MSP_PORT=8081 ^&^& start-all.bat
) else (
    set "WEB_BUSY="
)

if defined SKIP_SEP goto :sep_probe_done
call :port_busy %SEP_PORT%
if not errorlevel 1 (
    set "SEP_BUSY=1"
    echo [跳过] 端口 %SEP_PORT% 已在监听（认为分离服务已在运行）。
    echo        若不是本分离服务，请在识别面板改服务地址，或 set MSP_SEP_PORT=8788 后重试。
) else (
    set "SEP_BUSY="
)
:sep_probe_done

REM ---------- 先启动分离服务（模型要预热） ----------
if defined SKIP_SEP goto :after_sep
if defined SEP_BUSY goto :after_sep
if not defined SEP_PY (
    echo [警告] 没有找到 server\separate\.venv\Scripts\python.exe
    echo        分离服务跳过；直接识别不受影响。
    echo        安装方法见 server\separate\README.md
    goto :after_sep
)
echo [启动] 分离服务（Demucs）...
if defined DRYRUN (
    echo        start "音乐工坊 · 分离服务 %SEP_PORT%" /D "%ROOT%\server\separate" cmd /k ""%SEP_PY%" app.py"
) else (
    set "MSP_SEP_PORT=%SEP_PORT%"
    start "音乐工坊 · 分离服务 %SEP_PORT%" /D "%ROOT%\server\separate" cmd /k ""%SEP_PY%" app.py"
)
:after_sep

REM ---------- 启动网页服务 ----------
if defined WEB_BUSY goto :after_web
if defined PY (
    echo [启动] 网页服务（python server\static.py · 禁用缓存）...
    if defined DRYRUN (
        echo        start "音乐工坊 · 网页 %WEB_PORT%" /D "%ROOT%" cmd /k ""%PY%" server\static.py %WEB_PORT%"
    ) else (
        start "音乐工坊 · 网页 %WEB_PORT%" /D "%ROOT%" cmd /k ""%PY%" server\static.py %WEB_PORT%"
    )
) else if defined HAS_NPX (
    echo [启动] 网页服务（npx serve）...
    if defined DRYRUN (
        echo        start "音乐工坊 · 网页 %WEB_PORT%" /D "%ROOT%" cmd /k "npx serve -p %WEB_PORT%"
    ) else (
        start "音乐工坊 · 网页 %WEB_PORT%" /D "%ROOT%" cmd /k "npx serve -p %WEB_PORT%"
    )
) else (
    echo [错误] 找不到 python 或 npx，无法启动网页服务。
    echo        请安装 Python ^(https://www.python.org/^) 或 Node.js ^(https://nodejs.org/^)。
    if not defined MSP_NO_PAUSE pause
    exit /b 1
)
:after_web

if defined DRYRUN (
    echo.
    echo [dry-run] 以上命令未执行（MSP_START_DRYRUN=1）。
    exit /b 0
)

REM ---------- 等端口就绪 ----------
if not defined WEB_BUSY (
    echo [等待] 网页服务启动中...
    call :wait_port %WEB_PORT% 160
    if errorlevel 1 echo [警告] 等了 40 秒端口还没起来，稍后手动打开 http://localhost:%WEB_PORT%
)
if not defined SKIP_SEP if defined SEP_PY if not defined SEP_BUSY (
    echo [等待] 分离服务启动中...
    call :wait_port %SEP_PORT% 160
    if errorlevel 1 (
        echo [提示] 分离服务还在加载模型，首次可能需要 30-60 秒；面板里会显示进度。
    ) else (
        echo [就绪] 分离服务端口 %SEP_PORT% 已监听（模型可能仍在预热）
    )
)

if not defined MSP_NO_BROWSER start "" "http://localhost:%WEB_PORT%"

echo.
echo ================================================
echo   已全部拉起
echo ================================================
echo   网页:     http://localhost:%WEB_PORT%
if defined SKIP_SEP (
    echo   分离服务: 已跳过
) else (
    echo   分离服务: http://127.0.0.1:%SEP_PORT%/health
)
echo.
echo   * 每个服务一个窗口；关闭对应窗口即停止该服务。
echo   * 分离服务首次启动会下载模型（约 80MB）并预热，
echo     期间识别面板可能显示"模型加载中"，属正常。
echo   * 只启动网页服务: start-all.bat nosep
echo   * 端口被占用时会自动跳过对应服务，不会重复启动。
echo ================================================
echo.
if not defined MSP_NO_PAUSE pause
exit /b 0

REM ============================================================
REM 子过程
REM ============================================================
:port_busy
powershell -NoProfile -ExecutionPolicy Bypass -Command "if (Get-NetTCPConnection -LocalPort %~1 -State Listen -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }" >nul 2>nul
exit /b %errorlevel%

:wait_port
powershell -NoProfile -ExecutionPolicy Bypass -Command "$p=%~1; for($i=0;$i -lt %~2;$i++){ if(Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue){ exit 0 }; Start-Sleep -Milliseconds 250 }; exit 1" >nul 2>nul
exit /b %errorlevel%

:usage
echo.
echo 用法: start-all.bat [nosep^|--no-sep] [--help]
echo.
echo   不带参数   启动网页服务 + 分离服务（分离服务已安装时）
echo   nosep      只启动网页服务（不想跑 Demucs / 没装 Python 依赖时用）
echo   --help     显示本帮助
echo.
echo 环境变量:
echo   MSP_PORT             网页端口（默认 8080）
echo   MSP_SEP_PORT         分离服务端口（默认 8787）
echo   MSP_START_DRYRUN=1   只打印将执行的命令，不启动任何服务
echo   MSP_NO_BROWSER=1     启动后不自动打开浏览器
echo   MSP_NO_PAUSE=1       结束时不等待按键（自动化用）
echo.
echo 说明:
echo   * 分离服务是可选的；未安装 server\separate\.venv 时自动跳过，
echo     网页与「直接识别」完全正常。
echo   * 网页服务优先用 Python（免安装依赖），没有 Python 时用 npx serve。
echo.
exit /b 0
