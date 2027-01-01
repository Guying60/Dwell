# Windows 双开 LuckyLilliaBot (LLBot) 接入指南

给两个 QQ 备用小号分别挂上 **[LuckyLilliaBot (LLBot)](https://github.com/LuckyLilliaDev/LuckyLilliaBot)**，支持 **Docker Desktop 一键双开（推荐）** 和 **Windows 桌面版双开** 两种方式，任选其一即可。

> 如 LuckyLilliaBot 后续提示需要签名服务 Auth Token，请按 LLBot WebUI 的登录提示配置，无需在Dwell控制台重复输入。已有凭证保持不变。

---

## 方式一：Docker Desktop 一键双开（免手动配网络）

1. 打开并登录 Docker Desktop。
2. 在中枢控制台左下角 **设置** 里填好 QQ 群号、你的 QQ 号、两个小号 QQ 号。
3. 在「环境配置引导 → QQ 协议端接入（LuckyLilliaBot）」点击 **「一键启动双容器」**：
   - 自动准备两个实例的 `webui_token.txt`（WebUI 密码），保留已有的 `auth_token.txt`；
   - 自动通过环境变量预配好 **OneBot 11 反向 WebSocket** 地址（指向 `ws://host.docker.internal:18765/onebot/muse` 与 `/onebot/gemini`）；
   - 拉起官方镜像 `linyuchen/llbot:latest` 的双容器（`llbot-muse` → `http://127.0.0.1:3081`，`llbot-gemini` → `http://127.0.0.1:3082`）。
4. 点「复制 WebUI 密码」，再分别点两个小号的「扫码登录」进入 WebUI，粘贴密码登录后用手机 QQ 扫码即可自动连通！

启用Dwell「设置 → 断网恢复后自动快速登录（Docker）」后，曾在线的小号在检测到网络中断并恢复稳定时，会先等待 LLBot 自己重连；仍离线且保存的快速登录账号与配置一致时，才尝试一次 LLBot 原生快速登录。不需要额外保存 QQ 密码，必须有效的现有 WebUI 密码及快速登录缓存；如登录态失效或需要验证，请按界面提示手动登录。中枢重启期间未观测到的断网不触发自动登录。

---

## 方式二：Windows 桌面版双开（无需 Docker）

1. 前往 [LuckyLilliaBot Releases](https://github.com/LuckyLilliaDev/LuckyLilliaBot/releases) 下载 `LuckyLillia-Desktop-win-x64.zip`。
2. 在桌面端中为两个小号分别创建/登录实例，并在插件市场启用 **OneBot 11** 插件（`@luckylillia-dev/plugin-onebot11`）。
3. 在两个小号各自的 **OneBot 11 → WebSocket 客户端（反向 WS）** 中，分别填入：
   - **八千代（Muse）小号**：`ws://127.0.0.1:18765/onebot/muse`
   - **Gemini 小号**：`ws://127.0.0.1:18765/onebot/gemini`
   - Token 默认可留空；若在本地 `config.json` 中配置了 `qq.onebot_access_token` 则须与协议端保持一致。Docker 或局域网接入时建议配置共同的随机鉴权值，并限制网络访问范围。
4. 保存并启用后，控制台左侧两个小号状态灯变绿即连通！

> ⚠️ **防风控提醒**：
> - 两个备用小号建议先正常登录养几天，不要用刚注册的新白号。
> - 只在 3 人私密小群里使用，保持中枢默认的 `send_delay_min_ms: 1500` ~ `3500` 和 `max_bot_hops: 3`。
