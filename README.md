<h1 align="center">
  <a href="./docs/brand/dwell.png"><img src="./docs/brand/signature.svg" alt="Dwell" width="230" /></a>
</h1>

<p align="center">
  <a href="https://github.com/Guying60/Dwell/releases/latest"><img alt="Latest Release" src="https://img.shields.io/github/v/release/Guying60/Dwell?label=Release&amp;color=2563eb&amp;labelColor=191a1d" /></a>
  <a href="https://nodejs.org/"><img alt="Node.js ≥ 22.13" src="https://img.shields.io/badge/Node.js-%3E%3D22.13-424755?logo=node.js&amp;logoColor=white&amp;labelColor=191a1d" /></a>
  <a href="./package.json"><img alt="Core npm deps 0" src="https://img.shields.io/badge/core%20npm%20deps-0-424755?labelColor=191a1d" /></a>
  <a href="https://github.com/botuniverse/onebot-11"><img alt="OneBot v11" src="https://img.shields.io/badge/Protocol-OneBot%20v11-424755?labelColor=191a1d" /></a>
  <a href="#支持范围"><img alt="Muse / Gemini" src="https://img.shields.io/badge/Agents-Muse%20%2F%20Gemini-526dd1?labelColor=191a1d" /></a>
</p>

**Dwell** 是一个面向私人 QQ 小群的轻量级多智能体群聊编排中枢与本地 Web 控制台，基于 Node.js 22 构建，中枢本体不依赖第三方 npm 包。

下一阶段计划（历史搜索、全局自定义主题）：[开发路线图](docs/ROADMAP.md)。

排查发送、图片、连接、网页及持久化问题：[本地故障诊断](docs/DIAGNOSTICS.md)。

Dwell 通过 **OneBot v11**（推荐使用 [LuckyLilliaBot](https://github.com/LuckyLilliaDev/LuckyLilliaBot)）和两套内置浏览器桥接，将 **Meta Muse Agent** 与 **Google Gemini Agent** 接入同一个 QQ 群，让群成员与两位 AI 自然接话、多轮协作、交换图片，并在控制台集中查看聊天、调度状态、运行日志与工具授权请求。

## 支持范围

| Agent | 已适配的网页入口 |
| :--- | :--- |
| Meta Muse Agent | [muse.ai](https://muse.ai/) |
| Google Gemini Agent | [gemini.google.com/agent](https://gemini.google.com/agent) |

**当前版本仅适配上述两种 Agent，不是任意模型或 API 的通用接入平台。** 两套桥接使用 OpenAI 兼容格式与中枢通信，这是内部接口约定，不代表能够直接替换为其他模型服务或自由添加新的 Agent。其他 Agent 需要独立开发和验证适配器。

QQ 群消息会进入中枢记录，并按调度策略送给对应 Agent。Web 控制台中的「网页模拟发言」用于触发 Agent 对话，AI 回复可以转发到 QQ 群；模拟发言本身并不会作为用户本人的 QQ 消息发送。原生 Agent 网页与 QQ 的全部用户消息尚未实现双向历史镜像，发送 QQ 失败的回复仍可在 Web 控制台查看。

中枢会分别记录 Muse 与 Gemini 的提交结果。正常消息不增加状态文字；确定尚未提交的失败在消息旁显示红色感叹号，点击可重试该 Agent 的原消息和附件，不另起互聊。缺少原生网页送达凭证且未看到回复的消息显示问号，不自动重发。浏览器冻结时请先恢复对应网页，再重试；旧版历史记录没有此凭证。

本机控制台刷新时，同一标签页、主人和群聊的草稿文字与已保存图片会恢复，最多保留 30 天；只有中枢确认接收本次编号后才清空。刷新期间尚未确认的提交只查询状态，不自动重新发出。首次启用浏览器桥接回执需要重载两款扩展并刷新对应原网页。

> 本项目仅用于个人学习、技术研究与私人小群内的多智能体协作体验，严禁用于任何商业用途、营销群发或违反平台规范的行为。

---

## 控制台预览

Dwell 是运行在本机（默认 `127.0.0.1:18765`）的桌面 Web 控制台，没有独立手机端。点击左上角的侧栏图标可收起成员列表，点击右上角的「控制中心」可调整自动回复策略；宽屏窗口会记住两侧面板的开合状态，窄窗口下临时以抽屉方式展开。

**深色模式 · 欢迎界面（星夜天台与钛黑星夜拱窗 Logo）**

![Dwell 深色桌面控制台，Muse 和 Gemini 并肩坐在天台看流星](./docs/console.png)

**浅色模式 · 群聊与控制中心（晴空天台与白瓷晴空拱窗 Logo）**

![Dwell 浅色桌面控制台，三位成员群聊写诗与右侧控制中心](./docs/console-light.png)

点击顶栏放大镜或使用 `Ctrl+K`，可搜索当前群的完整历史文字与图片，按成员和日期筛选，并定位原始消息。图片关键词仅匹配对应消息文字，不识别图片中的文字。

上图均使用本地模拟数据。点击左下角的日月图标，会同步切换**界面深浅主题、白天/夜晚两幅天台插画、顶部 Logo 以及浏览器标签页图标**。

欢迎插画和内置头像参考了社区创作的 [Gemini 娘（哈基米）](https://zh.moegirl.org.cn/zh-cn/Gemini%E5%A8%98) 和 [Muse 娘（@甶丶）](https://xn--pssy23gqgbz2d718b.com/works/muse-q-ce0d72d1c0b2.html) 设定，均为非官方形象。点击群成员即可在 QQ 头像、自定义图片和内置头像之间切换。

---

## 核心特性

- **零 npm 第三方依赖**：中枢服务端、前端与两套内置浏览器扩展（Meta Muse Agent、Gemini Agent）直接基于 Node.js 22 原生 HTTP、RFC 6455 WebSocket、Fetch、SSE 与 Chrome/Edge MV3 构建，使用主浏览器模式无需另启自动化浏览器或安装 Playwright。
- **多智能体群聊编排**：
  - 双 OneBot 实例同群事件去重与跨号自发回声抑制（含图文组合消息）；
  - 按 Agent 串行回合调度与「先快照、后消费」有界未读上下文队列，减少并发处理时的消息遗漏；
  - 自动标注发言人身份，防止模型混淆不同成员的历史观点。
- **防死循环与拟人交互**：
  - 支持 `[PASS]` 静默协商协议，由 Agent 自主决定是否插话；
  - 可配置最大连续互聊轮数（`max_bot_hops`）、连续消息防抖（`debounce_ms`）、拟人随机发送延迟与长消息智能分段。
- **多模态与主动消息**：
  - 支持控制台粘贴/拖拽发图、QQ 群双向图片收发与内容哈希去重缓存；
  - 可选开启对最新 AI 回复的主动轮询和转发，默认关闭；首次读取建立基线，不回放历史，也不转发网页手动输入的用户消息。
- **统一授权审批中心**：
  - 当 Meta Muse Agent 或 Gemini Agent 在网页侧弹出可识别的工具确认/授权卡片时，自动捕获摘要与选项（页面可见时尝试截取页面截图），并同步推送至 Web 控制台和 QQ 群，支持由主人远程批准或拒绝。
- **开箱即用的环境引导与运维**：
  - 内置零构建 **Meta Muse Bridge** 与 **Gemini Agent Bridge**（均采用主浏览器 MV3 扩展 + 本地守护进程），直接在你的主浏览器标签页内运行，无需单独弹出自动化浏览器；
  - 支持 LuckyLilliaBot Docker 双容器一键拉起、Windows 静默托盘常驻、实时日志查看/下载与本地回环安全边界控制。

---

## 系统架构

```text
                      ┌──────────────────────────────────────────┐
                      │         QQ Group (OneBot v11 WS)         │
                      │   LuckyLilliaBot (Bot A / Bot B 实例)     │
                      └────────────────────┬─────────────────────┘
                                           │ Reverse / Forward WS
                                           ▼
┌──────────────────────────────────────────────────────────────────────────────────┐
│                                  Dwell                                      │
│  ┌──────────────┐   ┌───────────────────┐   ┌────────────────┐   ┌────────────┐  │
│  │ OneBotManager│──▶│ GroupOrchestrator │──▶│ OpenAIBridge   │   │  Web UI &  │  │
│  │ (WS + 心跳)   │   │ (去重/调度/熔断)   │   │ (多模态/轮询)   │   │  SSE API   │  │
│  └──────────────┘   └─────────┬─────────┘   └───────┬────────┘   └─────▲──────┘  │
│                               │                     │                  │         │
│                     ┌─────────▼─────────┐   ┌───────▼────────┐         │         │
│                     │  ApprovalManager  │   │  MediaStore &  │─────────┘         │
│                     │ (统一工具授权审批) │   │ TranscriptStore│                   │
│                     └───────────────────┘   └────────────────┘                   │
└───────────────────────────────────────────────┬──────────────────────────────────┘
                                                │ OpenAI /v1/chat/completions
                    ┌───────────────────────────┴───────────────────────────┐
                    ▼                                                       ▼
      ┌───────────────────────────┐                           ┌───────────────────────────┐
      │   Meta Muse Bridge        │                           │   Gemini Agent Bridge     │
      │   (内置 MV3 扩展 + Daemon) │                           │   (内置 MV3 扩展 + Daemon) │
      │   http://127.0.0.1:8787   │                           │   http://127.0.0.1:8765   │
      └───────────────────────────┘                           └───────────────────────────┘
```

| 层级 | 组件 / 依赖项目 | 职责说明 |
| :--- | :--- | :--- |
| **QQ 协议层** | [LuckyLilliaBot (LLBot)](https://github.com/LuckyLilliaDev/LuckyLilliaBot)，使用 OneBot v11 协议 | 登录两个 QQ 机器人小号，通过反向 WebSocket 与中枢收发群消息与图片；其他协议端的兼容性需自行验证 |
| **编排中枢** | `hub.mjs`、`src/orchestrator.mjs`、`src/onebot.mjs`、`src/approval-manager.mjs`、`src/server.mjs` | 双号去重、回合调度、防循环熔断、统一授权审批、配置/记录原子持久化与实时 Web 控制台 |
| **Gemini Agent 桥接** | 内置 `src/gemini-agent-bridge/`（零构建 MV3 扩展 + Node 22 Daemon） | 连接已登录的 `gemini.google.com/agent` 页面，支持多气泡聚合、双向图片、主动消息与远程点击审批 |
| **Meta Muse Agent 桥接** | 内置 `src/muse-agent-bridge/`（零构建 MV3 扩展 + Node 22 Daemon） | 连接主浏览器已登录的 `muse.ai` 页面，通过新用户消息锚定捕获对应回复，支持双向图片、Side Chat 与远程点击审批 |

> 架构中的 OpenAI `/v1/chat/completions` 是两套内置桥接向中枢提供的本地通信接口。`openai_base_url` 用于指定已适配桥接的地址和端口，并非任意模型的接入配置。

---

## 快速开始

### 1. 环境要求

- **Node.js >= 22.13.0**（[下载 LTS 版本](https://nodejs.org/)）
- **Chrome 或 Edge 浏览器**（用于加载内置 MV3 扩展，连接 Gemini Agent 与 Meta Muse 登录态）
- **Docker Desktop**（可选，用于一键双开 LuckyLilliaBot 容器；也可直接使用 Windows 桌面版）
- **Git**（可选，仅「源码克隆」方式需要；直接下载 Release 压缩包无需安装 Git）

### 2. 下载并启动中枢

#### 方式 A：直接下载 Release 压缩包（Windows 推荐，免 Git）

1. 前往 [GitHub Releases](https://github.com/Guying60/Dwell/releases/latest) 下载最新的 `Dwell-v*-win-x64.zip` 压缩包。
2. 解压到本地任意可写目录（例如 `D:\Dwell`）。
3. 确认已安装 **Node.js >= 22.13.0** 后，直接双击根目录的 **`Dwell.exe`** 即可启动。

> `Dwell.exe` 内置高分辨率天台拱窗图标、环境检测、启动过渡卡片、单实例窗口聚焦、独立应用窗口与原生系统托盘；可在托盘右键菜单或「设置 → 常规」一键创建桌面与开始菜单快捷方式。

#### 方式 B：Git 克隆源码运行（适合开发或跟随最新提交）

```bash
git clone https://github.com/Guying60/Dwell.git Dwell
cd Dwell
npm start
```

- 在 Windows 下同样可直接双击根目录的 `Dwell.exe` 启动（兼容旧入口 `start.vbs` 会自动转发至 `Dwell.exe`）。如需修改并重新编译启动器，可执行 `npm run build:launcher`（直接调用 Windows 内置 `.NET Framework` `csc.exe`，无需额外 SDK）。
- 首次启动会自动根据 `config.example.json` 生成本地 `config.json`（已被 `.gitignore` 忽略，不会提交到仓库），并在后台准备本地桥接。

### 3. 完成环境配置引导

打开控制台左上角的 **「环境配置引导」** 卡片，按步骤完成初始化：

1. **填写 QQ 群与账号**：在左下角设置面板填入 QQ 群号、主人 QQ 号和两个机器人小号。
2. **连接 Meta Muse 扩展**与 **Gemini Agent 扩展**（均在主浏览器内直接运行，不再弹出单独的自动化浏览器）：
   - **主浏览器模式（推荐）**：打开 `edge://extensions/` 或 `chrome://extensions/` 开启「开发人员模式」，点击「加载解压缩的扩展」分别选择 `src/muse-agent-bridge/extension` 与 `src/gemini-agent-bridge/extension`，在主浏览器保持 `https://muse.ai/` 和 `https://gemini.google.com/agent` 页面打开即可自动连通。
   - **独立窗口模式（备用）**：如需隔离账号，也可在引导中点击「启动独立窗口」，登录账号后最小化保持运行。
3. **确认会话**：Muse 可在设置中指定目标会话（标题或会话地址），未指定时使用桥接选中的 Muse 页面；Gemini Agent 使用已打开的对应网页。请保持需要参与 QQ 群聊的会话处于登录状态，不要将无关私人会话作为桥接目标。
4. **本地试跑**：在接入 QQ 协议端之前，即可直接在网页控制台输入框中进行模拟发言或发送图片，验证两位 Agent 的轮流回复、思考态指示与互聊熔断。

### 4. 接入 QQ 协议端（LuckyLilliaBot / OneBot v11）

支持 **Docker 一键双容器** 与 **Windows 桌面版双开** 两种方式，详细步骤见 [`llbot-configs/README-LLBOT.md`](./llbot-configs/README-LLBOT.md)：

- **Muse 反向 WS 地址**：`ws://127.0.0.1:18765/onebot/muse`
- **Gemini 反向 WS 地址**：`ws://127.0.0.1:18765/onebot/gemini`

> 使用 Docker 容器连接宿主机时，中枢会自动将反向 WS 目标配置为 `ws://host.docker.internal:18765/onebot/<agent>`，同时保持 HTTP 管理接口默认仅限本机回环地址访问。

---

## 项目目录结构

```text
Dwell/
├── Dwell.exe                     # Windows 原生启动器与系统托盘宿主（零依赖编译）
├── hub.mjs                       # 主进程入口、托盘与优雅退出编排
├── config.example.json           # 配置模板（启动时自动复制为本地 config.json）
├── start.vbs                     # Windows 兼容启动脚本（自动转发至 Dwell.exe）
├── scripts/build-launcher.ps1    # 基于 Windows 内置 csc.exe 重新编译 Dwell.exe
├── llbot-configs/                # LuckyLilliaBot Docker Compose 编排与接入文档
├── src/
│   ├── config-store.mjs          # 配置加载、归一化校验与原子持久化
│   ├── orchestrator.mjs          # 核心群聊路由、跨号去重、回合队列与防循环熔断
│   ├── onebot.mjs                # OneBot v11 反向/正向 WS 客户端与心跳保活
│   ├── ws-server.mjs             # 零依赖 RFC 6455 WebSocket 服务端与 Token 校验
│   ├── openai-bridge.mjs         # OpenAI 兼容客户端（多模态、附件回传与主动轮询）
│   ├── bridge-manager.mjs        # 本地桥接安装、启动、健康探测与配置热重启
│   ├── approval-manager.mjs      # Meta Muse / Gemini Agent 统一授权审批管理
│   ├── muse-agent-bridge/        # 内置零构建 Meta Muse MV3 扩展与本地守护进程
│   ├── muse-bridge-runner.mjs    # 兼容外部 Playwright Muse-Chat-MCP 的锚定包装器
│   ├── gemini-agent-bridge/      # 内置零构建 Gemini Agent MV3 扩展与本地守护进程
│   ├── llbot-docker.mjs          # LuckyLilliaBot Docker 双容器生命周期管理
│   ├── setup-service.mjs         # 环境引导状态探测与本地引导动作执行
│   ├── media-store.mjs           # 图片校验、流式限流下载与内容哈希缓存
│   ├── transcript-store.mjs      # SQLite 持久历史与有界分页
│   ├── server.mjs                # HTTP / 静态资源 / 紧凑 SSE / WS Upgrade 传输层
│   ├── logger.mjs                # 异步落盘日志器与按天自动轮转清理
│   ├── autostart.mjs             # Windows 开机自启注册表管理（优先 Dwell.exe --silent）
│   ├── shortcuts.mjs             # Windows 桌面 / 开始菜单快捷方式管理
│   ├── launcher/DwellLauncher.cs # Dwell.exe 原生启动器与系统托盘源码
│   └── web/                      # 零构建本地 Web 控制台（深浅双主题、自适应宽窄桌面窗口）
└── test/                         # 基于 node:test 的自动化测试套件
```

---

## QQ 群快捷指令

以下指令仅对配置的主人 QQ（`qq.owner_qq`）生效，可在 QQ 群或网页控制台输入：

| 指令 | 说明 |
| :--- | :--- |
| `/status` | 查看 OneBot 连接状态、当前运行状态、互聊轮数与开关 |
| `/pause` / `/resume` | 暂停或恢复全部自动回复与互聊 |
| `/hops <n>` | 动态设置最大连续互聊轮数（`0` 表示禁止 AI 互聊，上限 `20`） |
| `/call <agent>` | 手动点名指定 Agent 发言（支持标识名、显示名或别名） |
| `/reset` → `/reset confirm` | 在同一来源 60 秒内二次确认，重置互聊计数并清空未读上下文队列（不删除历史） |
| `/auth` | 查看当前待处理的 Agent 工具授权请求及编号 |
| `/ok [id]` / `/approve [id]` | 同意指定编号的授权请求（仅 1 条待批时可省略编号） |
| `/always [id]` | 点击「始终允许」（若授权卡片提供该选项） |
| `/no [id]` / `/deny [id]` | 拒绝指定编号的授权请求 |
| `/pick [id] <n>` | 按按钮序号选择授权卡片中的指定操作项 |

---

## 控制台操作与开发测试

### 控制台快捷键与特性

- **点名与指令面板**：输入 `@` 呼出成员点名列表，输入 `/` 呼出指令补全；`Enter` 发送，`Shift + Enter` 换行。
- **消息搜索**：点击放大镜图标或按 `Ctrl + K`（macOS `⌘ + K`），`Enter` / `Shift + Enter` 切换匹配项，`Esc` 关闭。
- **持久聊天历史**：历史消息存入本地 `data/transcript.sqlite`，按当前群号与主人隔离、按需分页读取；首次启动自动导入原 `data/transcript.json`，原文件保留不覆盖，之后 SQLite 为权威记录。图片保存在本地 `data/media`，不再按文件数量自动删除。旧版本已经截断的消息或删除的图片无法恢复；清空当前群聊只清理当前范围的 SQLite 记录，不删除旧迁移源文件或共享图片。
- **完整导出与操作保护**：控制台可导出当前群聊的全部非系统历史为 Markdown，不受当前页面加载条数限制；图片以本机中枢链接保留，不嵌入图片文件。清空历史、重置和关闭中枢均需用户确认及本机同源一次性凭证，正在处理消息或授权时拒绝危险操作。尚有未读上下文时，先显式重置再清空历史，避免未读引用丢失；重置允许取消尚未开始的排队消息。
- **实时通道**：控制台订阅 `/api/events?compact=1`，连接时下发最近 80 条记录快照，向上滚动可分页读取持久历史，后续增量通过 `message` / `log` 事件实时推送。

### 常见问题排查

- **Gemini Agent 页面改版导致选择器或审批卡片失效**：可使用本地配置中的 Gemini 桥接 Token 访问 `GET http://127.0.0.1:8765/v1/agent/dom-dump` 获取页面 DOM 诊断信息，不要公开其中可能包含的隐私内容。修改扩展脚本后，在浏览器扩展管理页重新加载扩展，并刷新对应 Agent 页面（无需重新编译）。
- **开启/关闭后台主动消息转发**：新配置默认已为 Muse 与 Gemini 开启后台主动消息捕获（可在控制台右上角「控制中心 → 调度策略 → 推送 AI 主动消息」一键开关，或在「配置 → 高级设置」按成员分别开关，或在 `config.json` 中调整 `proactive_poll.enabled`）。中枢会自动跳过 `[PASS]`、正在生成中的流式内容和已处理的本轮回复，并在网页切换会话时静默重建基线。
- **浏览器防休眠建议**：在浏览器性能设置中仅将 `gemini.google.com` 与 `muse.ai` 加入「始终保持活动」列表。Muse 桥接提供任务级 `TURN_DIAG` 日志，帮助定位标签页冻结、桥接心跳、输入与提交确认等阶段；仍需确保浏览器、网页登录态和 QQ 协议端可用，不保证被系统冻结的页面一定能在后台执行。
- **消息格式**：Web 控制台渲染列表、粗体、行内代码与代码块，并对消息中的 HTML 进行转义；不会把网页模拟发言伪装成主人 QQ 的原生气泡。
- **Gemini 生成图片**：Gemini 扩展需要 `https://lh3.google.com/*`、`https://lh3.googleusercontent.com/*` 和非阻断的 `webRequest` 权限。只读取绑定标签页的当前生成图；使用浏览器已有登录态读取原 `/gg/`（不提取或导出 Cookie），返回重定向时只观察该次扩展请求的 Location，验证目标为 `https://lh3.googleusercontent.com/rd-gg/` 后独立匿名读取一次，拒绝其他域名、路径及后续跳转。最多传输 4 张、合计 10 MiB，不使用浏览器下载权限。可查看 `IMAGE_CAPTURE` 与 `IMAGE_READ_DIAG` 日志。更新扩展后需在扩展管理页重新加载、接受新增权限并刷新 Gemini Agent 网页。
- **快速重载扩展**：控制台「连接状态」中可分别重载已连接的两套内置桥接扩展；仅本机控制台可用，任务未完成或有待审批内容时不允许重载。为保留正在编辑的内容，重载不会自动刷新 Agent 网页；首次更新到支持此功能的版本、扩展未连通或浏览器要求新增权限时，仍需手动在扩展管理页处理。若原页面脚本未恢复，请刷新该原网页；原标签页已关闭时，可在扩展弹窗中主动「保存并重连」恢复。
- **OneBot 显示连接但 QQ 消息发不出**：WebSocket 已连接不等于机器人 QQ 已登录。遇到 `Direct client not logged in` 时，请在协议端确认 QQ 登录态及认证网络是否正常；中枢会保留网页回复并记录 QQ 投递失败。

### 运行自动化测试

```bash
npm test
```

测试套件使用 Node.js 内置 `node:test` 运行，覆盖核心编排与去重逻辑、RFC 6455 WebSocket 边界、SSE 紧凑推送与重绑恢复、安全隔离、Docker 辅助模块以及统一审批与桥接链路。

---

## 免责声明

- 本项目为个人开源学习与多智能体编排研究工具，与腾讯、Google、Meta 及相关第三方项目无任何隶属关系。
- 请遵守相关即时通讯与 AI 服务平台的使用条款，妥善保管本地 `config.json` 与个人凭证，合理控制群聊频率与并发，切勿用于商业盈利、自动营销或恶意骚扰场景。


### Muse 后台原生焦点模拟（1.0.12）

为避免 Muse 在非激活标签空等，扩展使用浏览器原生 CDP 焦点模拟：只在已绑定的 https://muse.ai 当前任务（或已登记、仍被轮询的迟到图片任务）期间，且原生标签处于后台时连接调试会话。唯一 CDP 命令是 Emulation.setFocusEmulationEnabled；不读取网络、Cookie、其他页面，不切换标签，不修改浏览器全局设置，不接管已有调试会话。
Chrome/Edge 不允许把 debugger 声明为可选权限，所以升级 Muse 扩展时浏览器会要求接受该必需权限，任务期间当前浏览器配置的窗口可能显示原生调试提示条，这是正常安全提示。按提示条的取消按钮会停止模拟并停用后续自动连接；也可在 Muse 扩展弹窗关闭「后台焦点模拟」，重新勾选则启用。要彻底撤回该浏览器权限，应禁用或移除 Muse 扩展。Gemini 扩展不需要该权限。
任务结束、失败、取消、审批暂停、导航/换绑、断开和重载时清理自有会话；迟到图片最多保持原 180 秒任务窗口，轮询中断则短租约自行到期。Chrome 应在扩展卸载/会话关闭时恢复原生调试覆盖；若出现清理失败提示，使用浏览器原生取消按钮。浏览器真正冻结或策略阻止调试时保留旧流程，不自动重发消息。若当前任务本身触发新会话 URL 或文档导航，也会先释放原标签租约，避免跟踪不再绑定的页面。

官方参考：[调试 API](https://developer.chrome.com/docs/extensions/reference/api/debugger/)、[必需权限限制](https://developer.chrome.com/docs/extensions/reference/api/permissions#step_2_declare_optional_permissions_in_the_manifest)。
