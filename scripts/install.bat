@echo off
REM ===========================================================================
REM  通达信智能体广场每日签到 - 一键安装
REM  双击本文件即可自动完成：装依赖 + 装浏览器内核 + 建目录
REM ===========================================================================

setlocal
cd /d "%~dp0.."

echo ============================================================
echo   通达信每日签到 - 一键安装
echo ============================================================
echo.
echo  本步骤会自动：
echo    1. 安装 Node 依赖 (playwright)
echo    2. 配置浏览器：已安装 Chrome 则直接复用，否则下载 Chromium 约 300MB
echo    3. 创建运行目录
echo.
echo  首次安装需 5-10 分钟，请勿关闭窗口。
echo.
echo ============================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js
  echo.
  echo 请先安装 Node.js 20 或更高版本：
  echo   https://nodejs.org/
  echo.
  pause
  exit /b 1
)

for /f "tokens=*" %%v in ('node -v') do set NODEVER=%%v
echo [1/3] 检测到 Node %NODEVER%
echo.

echo [2/3] 安装依赖与浏览器内核...
echo.
node scripts\signin.js setup
if errorlevel 1 (
  echo.
  echo [错误] 安装失败，请检查上方错误信息
  echo.
  pause
  exit /b 1
)

echo.
echo ============================================================
echo   安装完成
echo ============================================================
echo.
echo  下一步：双击运行 login.bat 完成首次登录
echo  （需要你的手机号 + 短信验证码，只需做一次）
echo.
echo ============================================================
echo.
pause