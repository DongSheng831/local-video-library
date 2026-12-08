@echo off
chcp 65001 >nul
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\launch.ps1" -Lan -NoBrowser
echo.
echo   ============================================================
echo    这个窗口会一直留着，方便你用手机扫码、查看上面的访问密码。
echo    关掉窗口后映库仍会在后台继续运行，不影响手机观看。
echo    ------------------------------------------------------------
echo    二维码扫不出来？双击「显示手机二维码.cmd」打开白底高清大图
echo    没看到或忘了密码？双击「重置访问密码.cmd」一键生成新密码
echo   ============================================================
echo.
pause
