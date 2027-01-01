@echo off
chcp 65001 >nul
title 一键拉取现有开源桥接 (Muse-Chat-MCP + gemini-bridge)
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先安装 Node.js 22 LTS: https://nodejs.org/
  pause
  exit /b 1
)

where git >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Git，请先安装 Git for Windows: https://git-scm.com/
  pause
  exit /b 1
)

if not exist vendor mkdir vendor

echo.
echo [1/2] 拉取 Meta Muse 桥接: duclm1x1/Muse-Chat-MCP ...
if not exist vendor\Muse-Chat-MCP (
  git clone --depth 1 https://github.com/duclm1x1/Muse-Chat-MCP.git vendor\Muse-Chat-MCP || goto :fail
) else (
  echo 已存在 vendor\Muse-Chat-MCP，跳过 clone
)
pushd vendor\Muse-Chat-MCP
call npm install --no-audit --no-fund || (popd & goto :fail)
popd

echo.
echo [2/2] Gemini Agent 桥接已内置 (零构建、零第三方依赖): src\gemini-agent-bridge\extension

if not exist config.json (
  copy config.example.json config.json >nul || goto :fail
  echo.
  echo [初始化] 已生成 config.json，可在启动后的网页前端直接填写 QQ 群号和小号。
)

echo.
echo ============================================================
echo 完成！双击 start.vbs 启动，在页面左侧「环境配置引导」按提示完成即可：
echo 1. 浏览器加载内置扩展目录：%~dp0src\gemini-agent-bridge\extension
echo 2. 在向导里点「登录 Muse」完成一次登录
echo 3. 在网页左下角齿轮里填写 QQ 群号和两个小号！
echo ============================================================
pause
exit /b 0

:fail
echo.
echo [错误] 拉取或构建失败，请检查网络连接后重试。
pause
exit /b 1
