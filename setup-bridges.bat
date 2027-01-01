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
  git clone https://github.com/duclm1x1/Muse-Chat-MCP.git vendor\Muse-Chat-MCP
) else (
  echo 已存在 vendor\Muse-Chat-MCP，跳过 clone
)
pushd vendor\Muse-Chat-MCP
call npm install
popd

echo.
echo [2/2] 拉取并编译 Gemini 网页桥接: JefferyWanJian/gemini-web-bridge ...
if not exist vendor\gemini-web-bridge (
  git clone https://github.com/JefferyWanJian/gemini-web-bridge.git vendor\gemini-web-bridge
) else (
  echo 已存在 vendor\gemini-web-bridge，跳过 clone
)
pushd vendor\gemini-web-bridge
call npm install
call npm run build
popd

if not exist config.json (
  copy config.example.json config.json >nul
  echo.
  echo [初始化] 已生成 config.json，可在启动后的网页前端直接填写 QQ 群号和小号。
)

echo.
echo ============================================================
echo 完成！双击 start.vbs 启动，在页面左侧「外部环境配置引导」按提示完成即可：
echo 1. Chrome 加载扩展目录：%~dp0vendor\gemini-web-bridge\dist
echo 2. 在向导里点「弹出 Chrome 登录 Muse」完成一次登录
echo 3. 在网页左下角齿轮里填写 QQ 群号和两个小号！
echo ============================================================
pause
