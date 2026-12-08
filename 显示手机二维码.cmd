@echo off
chcp 65001 >nul
if not exist "%~dp0data\lan-qr.html" (
    echo.
    echo   还没有二维码可显示。
    echo   请先用「启动映库-局域网.cmd」启动一次，它会生成当前地址的二维码。
    echo.
    pause
    exit /b 1
)
start "" "%~dp0data\lan-qr.html"
