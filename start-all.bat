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
set "MT3_PORT=%MSP_MT3_PORT%"
if not defined MT3_PORT set "MT3_PORT=8792"
set "MT3_STARTED="
set "MT3_BUSY="
set "SKIP_SEP="
set "SKIP_MT3="
set "SHOW_HELP="
set "DRYRUN=%MSP_START_DRYRUN%"
if not "%~1"=="" (
    for %%A in (%*) do (
        if /i "%%~A"=="nosep" set "SKIP_SEP=1"
        if /i "%%~A"=="--no-sep" set "SKIP_SEP=1"
        if /i "%%~A"=="nomt3" set "SKIP_MT3=1"
        if /i "%%~A"=="--no-mt3" set "SKIP_MT3=1"
        if /i "%%~A"=="--help" set "SHOW_HELP=1"
        if /i "%%~A"=="-h" set "SHOW_HELP=1"
    )
)
if defined SHOW_HELP goto usage

REM ---------- 找运行时 ----------
set "SEP_PY=%ROOT%\server\separate\.venv\Scripts\python.exe"
if not exist "%SEP_PY%" set "SEP_PY="
set "MT3_PY=%ROOT%\server\ai\mt3\.venv\Scripts\python.exe"
set "MT3_SRC=%MSP_YOURMT3_SRC%"
if not defined MT3_SRC if exist "%LOCALAPPDATA%\MusicStudioPro\yourmt3_space\model_helper.py" set "MT3_SRC=%LOCALAPPDATA%\MusicStudioPro\yourmt3_space"
if not defined MT3_SRC if exist "%USERPROFILE%\AppData\Local\Temp\msp_phase2\yourmt3_space\model_helper.py" set "MT3_SRC=%USERPROFILE%\AppData\Local\Temp\msp_phase2\yourmt3_space"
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
if defined SKIP_MT3 (
    echo   YourMT3+: 已跳过（nomt3^）
) else (
    echo   YourMT3+: http://127.0.0.1:%MT3_PORT%  ^(本地模型服务；模型延迟加载^)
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

if defined SKIP_MT3 goto :mt3_probe_done
call :port_busy %MT3_PORT%
if not errorlevel 1 (
    set "MT3_BUSY=1"
    echo [跳过] 端口 %MT3_PORT% 已在监听（认为 YourMT3+ 服务已在运行）。
    echo        若不是 YourMT3+ 服务，请设置 MSP_MT3_PORT 或先关闭占用程序。
) else (
    set "MT3_BUSY="
)
:mt3_probe_done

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

REM ---------- 启动 YourMT3+ 本地服务（只启动服务，不自动加载模型） ----------
if defined SKIP_MT3 goto :after_mt3
if defined MT3_BUSY goto :after_mt3
if not exist "%MT3_PY%" (
    echo [警告] 没有找到 %MT3_PY%
    echo        YourMT3+ 服务跳过；网页和分离服务不受影响。
    echo        安装方法见 server\ai\mt3\README.md
    goto :after_mt3
)
if not defined MT3_SRC (
    echo [警告] 未找到 YourMT3+ 上游源码目录。
    echo        YourMT3+ 服务跳过。请设置 MSP_YOURMT3_SRC 指向外部源码目录，
    echo        例如: set MSP_YOURMT3_SRC=%LOCALAPPDATA%\MusicStudioPro\yourmt3_space
    goto :after_mt3
)
if not exist "%MT3_SRC%\model_helper.py" (
    echo [警告] YourMT3+ 源码目录不完整: %MT3_SRC%
    echo        缺少 model_helper.py；服务跳过。
    goto :after_mt3
)
echo [启动] YourMT3+ 本地服务（CPU，模型延迟加载）...
if defined DRYRUN (
    echo        start "音乐工坊 · YourMT3+ %MT3_PORT%" /D "%ROOT%" cmd /k ""%MT3_PY%" server\ai\mt3\service.py --port %MT3_PORT% --source-dir "%MT3_SRC%""
) else (
    set "MSP_YOURMT3_SRC=%MT3_SRC%"
    set "MSP_MT3_PORT=%MT3_PORT%"
    start "音乐工坊 · YourMT3+ %MT3_PORT%" /D "%ROOT%" cmd /k ""%MT3_PY%" server\ai\mt3\service.py --port %MT3_PORT% --source-dir "%MT3_SRC%""
    set "MT3_STARTED=1"
)
:after_mt3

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
if defined MT3_STARTED (
    echo [等待] YourMT3+ 服务启动中（端口 %MT3_PORT%）...
    call :wait_port %MT3_PORT% 160
    if errorlevel 1 (
        echo [警告] YourMT3+ 服务 40 秒内还没起端口；请查看服务窗口日志。
    ) else (
        echo [就绪] YourMT3+ 服务端口 %MT3_PORT% 已监听（模型尚未加载，按需在面板点“加载模型”）。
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
if defined SKIP_MT3 (
    echo   YourMT3+: 已跳过
) else if defined MT3_BUSY (
    echo   YourMT3+: 端口 %MT3_PORT% 已在运行
) else if defined MT3_STARTED (
    echo   YourMT3+: http://127.0.0.1:%MT3_PORT%/health  ^(模型延迟加载^)
) else (
    echo   YourMT3+: 未启动（缺少 venv 或外部源码）
)
echo.
echo   * 每个服务一个窗口；关闭对应窗口即停止该服务。
echo   * 分离服务首次启动会下载模型（约 80MB）并预热，
echo     期间识别面板可能显示"模型加载中"，属正常。
echo   * YourMT3+ 模型不会随服务自动加载；在识别面板点“检测”→“加载模型”，
echo     或调用 POST /v1/models/yourmt3plus/load（8GB 本机请按面板/服务日志提示操作）。
echo   * 只启动网页服务: start-all.bat nosep nomt3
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
echo 用法: start-all.bat [nosep^|--no-sep] [nomt3^|--no-mt3] [--help]
echo.
echo   不带参数   启动网页服务 + 分离服务（已安装时）+ YourMT3+ 本地服务（已安装时）
echo   nosep      跳过 Demucs 分离服务（仍启动网页和 YourMT3+）
echo   nomt3      跳过 YourMT3+ 本地服务（仍启动网页和分离服务）
echo   --help     显示本帮助
echo.
echo 环境变量:
echo   MSP_PORT             网页端口（默认 8080）
echo   MSP_SEP_PORT         分离服务端口（默认 8787）
echo   MSP_MT3_PORT         YourMT3+ 服务端口（默认 8792）
echo   MSP_YOURMT3_SRC      YourMT3+ 外部源码目录（默认查找 %LOCALAPPDATA%\MusicStudioPro\yourmt3_space）
echo   MSP_START_DRYRUN=1   只打印将执行的命令，不启动任何服务
echo   MSP_NO_BROWSER=1     启动后不自动打开浏览器
echo   MSP_NO_PAUSE=1       结束时不等待按键（自动化用）
echo.
echo 说明:
echo   * 分离服务是可选的；未安装 server\separate\.venv 时自动跳过，
echo     网页与「直接识别」完全正常。
echo   * YourMT3+ 服务使用 server\ai\mt3\.venv；未安装 venv 或找不到外部源码时自动跳过。
echo     源码不会复制进仓库；许可证差异尚未解决，使用前请阅读 server\ai\mt3\README.md。
echo   * 网页服务优先用 Python（免安装依赖），没有 Python 时用 npx serve。
echo.
exit /b 0
