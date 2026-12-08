@echo off
chcp 65001 >nul
echo.
echo   正在生成新的访问密码...
echo.
node "%~dp0src\main.mjs" --reset-password
if errorlevel 1 (
  echo.
  echo   重置未能完成，请查看上面的提示。
  echo.
  pause
  exit /b 1
)
echo   （这个窗口可以关掉了。重新用「启动映库-局域网.cmd」启动即可。）
echo.
pause
