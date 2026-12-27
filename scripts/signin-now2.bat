@echo off
REM ===========================================================================
REM  通达信每日签到 - 立即签到（手动执行一次）
REM  定时任务调用的是同一条命令，只是本文件用于人工验证
REM ===========================================================================

setlocal
cd /d "%~dp0.."

echo ============================================================
echo   通达信每日签到 - 立即执行（账户 2）
echo ============================================================
echo.

node scripts\signin.js signin --account 2
set "RC=%ERRORLEVEL%"

echo.
if "%RC%"=="0" (
  echo [成功] 签到流程完成（详见 logs\signin-2.log）
) else (
  echo [失败] 签到未完成，常见原因：
  echo   NOT_LOGGED_IN          - 登录态失效，请运行 login2.bat
  echo   SIGNIN_MODAL_NOT_FOUND - 页面结构改版，需更新选择器
  echo.
  echo 详细信息见 logs\signin-2.log 与 logs\screenshots\
)
echo.
pause