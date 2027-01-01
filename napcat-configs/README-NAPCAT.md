# Windows 双开 NapCatQQ 接入指南

给两个 QQ 备用小号分别挂上 NapCatQQ，有**原生版（推荐，无需 Docker）**和 **Docker Desktop 版**两种方式，任选其一即可。

---

## 方式一：Windows 原生双开（最轻最稳，推荐）

1. 前往 [NapNeko/NapCatQQ Releases](https://github.com/NapNeko/NapCatQQ/releases) 下载 `NapCat.Shell.Windows.OneKey.zip`（无头命令行版，最省内存、不易卡死）。
2. 把压缩包分别解压到**两个独立文件夹**（例如 `D:\NapCat-Muse\` 和 `D:\NapCat-Gemini\`），或者使用官方桌面管理器 [NapCatQQ-Desktop](https://github.com/NapNeko/NapCatQQ-Desktop/releases) 新建两个实例。
3. 分别启动两个 NapCat，用手机 QQ 给**两个备用小号**扫码登录，并把这两个小号和你自己的大号拉进同一个 **3 人私密 QQ 群**。
4. 在两个 NapCat 各自的 WebUI（登录时控制台会打印 WebUI 地址与 Token）里，分别新建一个 **WebSocket 客户端（反向 WS）**：
   - **八千代（Muse）小号的 NapCat**：
     - URL：`ws://127.0.0.1:18765/onebot/muse`
     - Token：留空（如果 `config.json` 填了 `onebot_access_token` 就填一样的）
     - 消息格式：`array`（默认即可，本中枢同时兼容 `array` 和 `string`）
     - 上报自身消息：关闭（默认即可）
   - **Gemini 小号的 NapCat**：
     - URL：`ws://127.0.0.1:18765/onebot/gemini`
     - Token：同上
5. 保存并启用后，打开中枢控制台 `http://127.0.0.1:18765`，左侧两个 NapCat 状态灯变绿即连通！

---

## 方式二：Docker Desktop 双开（如果你本机装了 Docker）

1. 修改 `config.json`：
   - 把 `server.host` 改为 `"0.0.0.0"`（让 Docker 容器能访问宿主机）；
   - 给 `qq.onebot_access_token` 填一个随机密码（例如 `"my-local-secret-123"`）。
2. 在 `napcat-configs` 目录运行：
   ```powershell
   docker compose -f docker-compose.napcat.yml up -d
   ```
3. 查看两个容器日志扫码登录：
   - `docker logs -f napcat-muse`（WebUI 端口 `6099`）
   - `docker logs -f napcat-gemini`（WebUI 端口 `6100`）
4. 在容器的 NapCat WebUI 里配置 **WebSocket 客户端（反向 WS）**：
   - `napcat-muse` 填：`ws://host.docker.internal:18765/onebot/muse`
   - `napcat-gemini` 填：`ws://host.docker.internal:18765/onebot/gemini`
   - Token 填你在 `config.json` 里设置的 `onebot_access_token`。

> ⚠️ **防风控提醒**：
> - 两个备用小号建议先正常登录养几天，不要用刚注册 1 小时的纯白号。
> - 只在你们 3 人私密小群里用，保持中枢默认的 `send_delay_min_ms: 1500` ~ `3500` 和 `max_bot_hops: 3`，不要高频刷屏。
