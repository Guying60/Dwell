# Windows 双开 LuckyLilliaBot (LLBot) 接入指南

给两个 QQ 备用小号分别挂上 **[LuckyLilliaBot (LLBot)](https://github.com/LuckyLilliaDev/LuckyLilliaBot)**，支持 **Docker Desktop 一键双开（推荐）** 和 **Windows 桌面版双开** 两种方式，任选其一即可。

> 💡 **前置准备**：LuckyLilliaBot 登录 QQ 需要一个免费的 Auth Token，请先打开 [auth.luckylillia.com](https://auth.luckylillia.com) 领取，并填到本中枢控制台「设置 → LuckyLillia Auth Token」（或在 LLBot WebUI 中填写）。

---

## 方式一：Docker Desktop 一键双开（免手动配网络）

1. 打开并登录 Docker Desktop。
2. 在中枢控制台左下角 **设置** 里填好 QQ 群号、你的 QQ 号、两个小号 QQ 号以及 **LuckyLillia Auth Token**。
3. 在「环境配置引导 → QQ 协议端接入（LuckyLilliaBot）」点击 **「一键启动双容器」**：
   - 自动写入两个实例的 `webui_token.txt`（WebUI 密码）与 `auth_token.txt`；
   - 自动通过环境变量预配好 **OneBot 11 反向 WebSocket** 地址（指向 `ws://host.docker.internal:18765/onebot/muse` 与 `/onebot/gemini`）；
   - 拉起官方镜像 `linyuchen/llbot:latest` 的双容器（`llbot-muse` → `http://127.0.0.1:3081`，`llbot-gemini` → `http://127.0.0.1:3082`）。
4. 点「复制 WebUI 密码」，再分别点两个小号的「扫码登录」进入 WebUI，粘贴密码登录后用手机 QQ 扫码即可自动连通！

启用群栖「设置 → 断网恢复后自动快速登录（Docker）」后，曾在线的小号在检测到网络中断并恢复稳定时，会先等待 LLBot 自己重连；仍离线且保存的快速登录账号与配置一致时，才尝试一次 LLBot 原生快速登录。不需要额外保存 QQ 密码，必须有效的现有 WebUI 密码及快速登录缓存；如登录态失效或需要验证，请按界面提示手动登录。中枢重启期间未观测到的断网不触发自动登录。

---

## 方式二：Windows 桌面版双开（无需 Docker）

1. 前往 [LuckyLilliaBot Releases](https://github.com/LuckyLilliaDev/LuckyLilliaBot/releases) 下载 `LuckyLillia-Desktop-win-x64.zip`。
2. 在桌面端中为两个小号分别创建/登录实例，并在插件市场启用 **OneBot 11** 插件（`@luckylillia-dev/plugin-onebot11`）。
3. 在两个小号各自的 **OneBot 11 → WebSocket 客户端（反向 WS）** 中，分别填入：
   - **八千代（Muse）小号**：`ws://127.0.0.1:18765/onebot/muse`
   - **Gemini 小号**：`ws://127.0.0.1:18765/onebot/gemini`
   - Token 留空（若你在中枢设置了 `onebot_access_token` 则填一致的 Token）。
4. 保存并启用后，控制台左侧两个小号状态灯变绿即连通！

> ⚠️ **防风控提醒**：
> - 两个备用小号建议先正常登录养几天，不要用刚注册的新白号。
> - 只在 3 人私密小群里使用，保持中枢默认的 `send_delay_min_ms: 1500` ~ `3500` 和 `max_bot_hops: 3`。
