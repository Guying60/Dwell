@echo off
chcp 65001 >nul
title 初始化 Dwell 本地配置与内置扩展检查
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先安装 Node.js 22 LTS: https://nodejs.org/
  pause
  exit /b 1
)

echo.
echo [1/2] Meta Muse 桥接已内置 (零构建、零第三方依赖): src\muse-agent-bridge\extension
echo [2/2] Gemini Agent 桥接已内置 (零构建、零第三方依赖): src\gemini-agent-bridge\extension

if not exist config.json (
  copy config.example.json config.json >nul || goto :fail
  echo.
  echo [初始化] 已生成 config.json，可在启动后的网页前端直接填写 QQ 群号和小号。
)

echo.
echo ============================================================
echo 完成！双击 Dwell.exe（或 start.vbs）启动，在页面左侧「环境配置引导」按提示完成即可：
echo 1. 主浏览器加载 Meta Muse 扩展：%~dp0src\muse-agent-bridge\extension
echo 2. 主浏览器加载 Gemini Agent 扩展：%~dp0src\gemini-agent-bridge\extension
echo 3. 保持 https://muse.ai/ 与 https://gemini.google.com/agent 标签页打开
echo 4. 在网页左下角齿轮里填写 QQ 群号和两个小号！
echo ============================================================
pause
exit /b 0

:fail
echo.
echo [错误] 初始化失败，请检查目录权限后重试。
pause
exit /b 1
