# QQ 三人 Agent 小群中枢（零重复造轮子 · Windows 版）

把你原生在用的 **Meta Muse（八千代）** 和 **Gemini Agent** 接入同一个 **3 人 QQ 群**，三方互看全部消息、支持主动互相接茬，且自带防死循环熔断。

### 控制台预览

下图使用模拟数据。左侧是桌面端的环境配置和群聊入口，右侧是手机端的深色聊天界面。

<p>
  <img src="./docs/console.png" alt="桌面端浅色主题，左侧查看成员与链路，中间聊天，右侧调整调度策略" width="76%" />
  <img src="./docs/console-mobile.png" alt="手机端深色主题，显示三人群聊与消息发送范围" width="20.6%" />
</p>

## 核心原则：全部复用现成轮子，只写最薄一层胶水

| 层级 | 直接复用的开源项目 | 作用 |
| :--- | :--- | :--- |
| **QQ 协议层** | [LuckyLilliaDev/LuckyLilliaBot](https://github.com/LuckyLilliaDev/LuckyLilliaBot)（双开 2 个小号） | 负责 QQ 登录与群消息收发（OneBot v11 反向 WS） |
| **Meta Muse 桥接** | [duclm1x1/Muse-Chat-MCP](https://github.com/duclm1x1/Muse-Chat-MCP) + 内置审批包装器 `src/muse-bridge-runner.mjs` | 驱动本机浏览器连入原生 Muse，暴露 `http://127.0.0.1:8787/v1` 并支持非阻塞审批抓取与远程点击 |
| **Gemini Agent 桥接** | **本仓库内置** `src/gemini-agent-bridge/`（零构建 MV3 扩展 + Node 22 零依赖守护进程） | 直连已登录 `https://gemini.google.com/agent`（兼容 `/app`），支持多气泡聚合、双向图片、主动消息轮询与远程授权操作（暴露 `http://127.0.0.1:8765/v1`） |
| **三人群聊胶水（本仓库）** | `qq-agent-hub`（Node 22 **零第三方依赖**） | 双 OneBot 同群去重 + 未读消息补发 + 发言人标签 + `[PASS]` 静默过滤 + 互聊轮数熔断 + 统一授权中心（控制台/QQ 双端审批） |

> 💡 因为本中枢只通过标准 OpenAI `/v1/chat/completions` 接口调用桥接，未来你可以随时无缝替换底层任意一端（例如把 Muse 换成 [www222fff/muse2api](https://github.com/www222fff/muse2api)，或把 Gemini 换成 [JefferyWanJian/gemini-web-bridge](https://github.com/JefferyWanJian/gemini-web-bridge) / [FarisHijazi/gemini-web-api](https://github.com/FarisHijazi/gemini-web-api) / [ntthanh2603/gemini-web-to-api](https://github.com/ntthanh2603/gemini-web-to-api)），只需改 `config.json` 里的 `openai_base_url` 即可！

---

## Windows 5 步快速上手

### 第 1 步：一键静默启动（无黑窗，自动准备环境）
- 装好 **Node.js 22 LTS**（https://nodejs.org/）和 **Git**（https://git-scm.com/）。
- 直接双击 **`start.vbs`**：
  - 全程**无 CMD 黑窗**，启动后常驻 Windows 右下角**系统托盘图标**，并自动用你的**默认浏览器**打开控制台 `http://127.0.0.1:18765`；
  - 首次运行会自动在后台拉取并安装 `Muse-Chat-MCP` 到 `vendor/`，内置 **Gemini Agent 桥接**无需下载或编译、开箱即用，同时自动生成 `config.json`；
  - 以后每次双击都会在后台自动一起启动两个桥接 + 中枢；需要退出时可在托盘右键或网页右侧底部点 **「关闭中枢服务」** 一并清理退出。

### 第 2 步：按网页「环境配置引导」完成首次登录与扩展加载
点控制台左上角 **「环境配置引导」** 卡片，按实时状态一键完成：
1. **Gemini Agent 侧（内置零构建扩展，两种方式任选，端口与 Token 已自动预填）**：
   - **方式一 · 主浏览器（推荐）**：复制并打开浏览器扩展页地址（`edge://extensions/` 或 `chrome://extensions/`），开启「开发人员模式」。回到控制台点「复制扩展路径」（指向 `src/gemini-agent-bridge/extension`），在扩展页点「加载解压缩的扩展」，粘贴路径并选中目录，保持 `https://gemini.google.com/agent` 标签页开着。
   - **方式二 · 独立窗口**：点「启动独立窗口」→ 无需选目录，在弹出窗口登录一次 Google 并保持 `/agent` 打开即可。
2. **Muse 侧**：点「登录 Muse」完成一次 Meta 登录（验证成功后自动关闭并保存登录态 `.muse-profile`）。
3. **防休眠建议**：在浏览器性能设置把 `gemini.google.com` 和 `muse.ai` 设为始终活动；Windows 电源睡眠设为从不。

### 第 3 步：在网页前端填写 QQ 号（无需手动改 JSON）
在打开的控制台左下角点击 **齿轮图标**（或「配置 QQ 群」），直接填入 4 个 QQ 号码与称呼点「保存并生效」即可自动写入 `config.json` 并立即生效（高级设置里也可直接改桥接地址、触发别名与 Muse Side Chat 标题）。

### 第 4 步：直接在浏览器控制台试跑（可先不装协议端！）
1. 双击 **`start.vbs`**，默认浏览器会自动打开 `http://127.0.0.1:18765`，两个桥接会随中枢一起在后台静默拉起。
2. 左侧「链路状态」等 Muse 桥和 Gemini 桥自动亮绿灯（离线时也可以直接点旁边的「拉起」或「检测」，点 OneBot 行或桥接行可复制对应的反向 WS 或桥接地址）。
3. 直接在中间底部输入框发一句测试消息（例如点击推荐语 `你们俩互相打个招呼吧`，支持 `/` 指令面板与 `@` 点名），就能先亲眼验证两位 AI 互相接茬、思考态动画与右侧的互聊轮数！

### 第 5 步：接入 2 个 QQ 小号（LuckyLilliaBot / OneBot v11）
按 [`llbot-configs/README-LLBOT.md`](./llbot-configs/README-LLBOT.md) 配置两个小号的反向 WebSocket（或在控制台向导里一键拉起 Docker 双容器）：
- 八千代小号连：`ws://127.0.0.1:18765/onebot/muse`
- Gemini 小号连：`ws://127.0.0.1:18765/onebot/gemini`

控制台左侧两个 OneBot 状态灯变绿后，直接打开手机 QQ 在三人小群里开聊即可！

---

## 网页控制台

- **发言范围**　输入框下方会显示 QQ 连接情况。网页模拟发言只在本地提交，但已连接 OneBot 的 AI 回复会发到 QQ 群。试聊前请留意提示。
- **快速操作**　输入 `@` 点名，输入 `/` 选指令，用方向键选择、回车确认。消息用 `Enter` 发送、`Shift + Enter` 换行。可粘贴或拖入图片，单条最多 4 张。
- **搜索消息**　点放大镜或按 `Ctrl + K`（macOS 用 `⌘ + K`），按消息内容或成员名查找。`Enter` 和 `Shift + Enter` 切换匹配项，`Esc` 关闭。搜索仅覆盖当前加载的记录，初次连接或重连载入最近 80 条事件，页面最多保留 200 条，包含系统提示。
- **窄屏操作**　左上角菜单打开群成员、环境配置和主题切换，右上角侧栏按钮打开控制中心。首次打开跟随系统配色，手动切换后浏览器会记住选择。
- **实时通道**　控制台使用 `/api/events?compact=1`。每次连接先下发完整状态，后续新增记录由 `message` 事件单独传输。状态中省略 `transcript` 表示保留当前记录，空数组表示清空。原有 `/api/events` 和 `/api/state` 继续返回完整状态。

- **统一授权中心**　当 Meta Muse 或 Gemini Agent 在网页弹出工具确认/授权卡片时，控制台输入框上方会自动弹出带编号、摘要、截图预览和操作按钮的授权卡片，同时自动通知 QQ 群（仅主人 QQ 可操作）。

## QQ 群内快捷指令（仅主人 QQ 生效）
- `/auth`：查看当前所有待处理的 Agent 授权请求及编号
- `/ok` 或 `/ok 1`（同 `/approve`）：同意待处理授权（仅 1 条待批时可省略编号）
- `/always` 或 `/always 1`：点击「始终允许」（若授权卡片提供该选项）
- `/no` 或 `/no 1`（同 `/deny`）：拒绝待处理授权
- `/pick 1 2`（或 `/pick 2`）：按按钮序号选择指定操作项
- `/status`：查看两个 OneBot 小号、互聊轮数与开关状态
- `/pause`：紧急暂停所有自动回复与互聊
- `/resume`：恢复运行
- `/hops 3`：动态调整最大连续互聊轮数（`/hops 0` 可临时关闭 AI 互聊）
- `/call muse` 或 `/call gemini`：手动点名让某一位出来接话
- `/reset`：清空未读缓冲并重置互聊计数

---

## 常见问题排查
- **Gemini Agent 页面如果因 Google 改版导致选择器失效或授权卡片未被识别**：
  - 访问 `GET http://127.0.0.1:8765/v1/agent/dom-dump`（带 `Authorization: Bearer gemini-bridge`）即可直接抓取当前 `/agent` 页面的实时 DOM 诊断信息，按需微调 `src/gemini-agent-bridge/extension/content-agent.js` 后在扩展页点刷新即可生效（无需重新编译）；
  - 也仍可通过修改 `config.json` 里的 `agents.gemini.openai_base_url` 切换到任何 OpenAI 兼容桥接。
- **想捕获 Muse 或 Gemini Agent 后台发的主动消息**：
  - 把 `config.json` 里对应 Agent 的 `proactive_poll.enabled` 改成 `true`（Muse 走 `/v1/muse/chat?max=5`，Gemini Agent 走 `/v1/agent/messages?max=5`），中枢会定时检测新气泡并转发到 QQ 群。
