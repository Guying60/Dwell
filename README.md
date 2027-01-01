# QQ Agent Hub

[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D22.0-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Core npm deps: 0](https://img.shields.io/badge/core%20npm%20deps-0-blue)](./package.json)
[![Protocol: OneBot v11](https://img.shields.io/badge/Protocol-OneBot%20v11-orange)](https://github.com/botuniverse/onebot-11)
[![OpenAI Compatible](https://img.shields.io/badge/Bridge-OpenAI%20Compatible-412991)](#系统架构)

**QQ Agent Hub** 是一个基于 Node.js 22 构建的轻量级多智能体 QQ 群聊编排中枢与本地 Web 控制台（中枢本体无 npm 第三方依赖，外部通过标准接口集成 OneBot 协议端与 Agent 桥接）。

项目通过标准 **OneBot v11** 协议（推荐使用 [LuckyLilliaBot](https://github.com/LuckyLilliaDev/LuckyLilliaBot)）与 **OpenAI 兼容接口**，将多个 AI Agent（默认适配 **Meta Muse** 与 **Gemini Agent**，亦可自由替换为任意 OpenAI 兼容服务）接入同一个私人 QQ 群，实现三方上下文共享、自然多轮协作、双向图片收发、防循环熔断以及统一的 Agent 工具授权审批。

> 本项目仅用于个人学习、技术研究与私人小群内的多智能体协作体验，严禁用于任何商业用途、营销群发或违反平台规范的行为。

---

## 控制台预览

下图基于本地模拟数据展示：左侧为桌面端浅色主题（成员状态、环境引导、聊天流与调度控制中心），右侧为移动端深色主题。

<p>
  <img src="./docs/console.png" alt="桌面端浅色主题控制台预览" width="76%" />
  <img src="./docs/console-mobile.png" alt="移动端深色主题控制台预览" width="20.6%" />
</p>

---

## 核心特性

- **全链路零依赖中枢**：中枢服务端、前端与双内置浏览器扩展（Meta Muse & Gemini Agent）均不引入 npm 第三方包，直接基于 Node.js 22 原生 HTTP、RFC 6455 WebSocket、Fetch、SSE 与 Chrome/Edge MV3 扩展构建，无需额外弹窗或安装 Playwright。
- **多智能体群聊编排**：
  - 双 OneBot 实例同群事件去重与跨号自发回声抑制（含图文组合消息）；
  - 按 Agent 串行回合调度与「先快照、后消费」未读上下文队列，避免并发丢消息；
  - 自动标注发言人身份，防止模型混淆不同成员的历史观点。
- **防死循环与拟人交互**：
  - 支持 `[PASS]` 静默协商协议，由 Agent 自主决定是否插话；
  - 可配置最大连续互聊轮数（`max_bot_hops`）、连续消息防抖（`debounce_ms`）、拟人随机发送延迟与长消息智能分段。
- **多模态与主动消息**：
  - 支持控制台粘贴/拖拽发图、QQ 群双向图片收发与内容哈希去重缓存；
  - 可选开启主动消息轮询，将 Agent 后台生成的新消息自动转发至群内。
- **统一授权审批中心**：
  - 当 Meta Muse 或 Gemini Agent 在网页侧弹出工具确认/授权卡片时，自动捕获摘要、选项与页面截图，并同步推送至 Web 控制台和 QQ 群，支持由主人远程批准或拒绝。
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
│                                  QQ Agent Hub                                    │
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
| **QQ 协议层** | [LuckyLilliaBot (LLBot)](https://github.com/LuckyLilliaDev/LuckyLilliaBot)（任意标准 OneBot v11 协议端均可） | 登录两个 QQ 机器人小号，通过 OneBot v11 反向 WebSocket 与中枢收发群消息与图片 |
| **编排中枢** | `hub.mjs`、`src/orchestrator.mjs`、`src/onebot.mjs`、`src/approval-manager.mjs`、`src/server.mjs` | 双号去重、回合调度、防循环熔断、统一授权审批、配置/记录原子持久化与实时 Web 控制台 |
| **Gemini Agent 桥接** | 内置 `src/gemini-agent-bridge/`（零构建 MV3 扩展 + Node 22 Daemon） | 直连已登录的 `gemini.google.com/agent`（兼容 `/app`），支持多气泡聚合、双向图片、主动消息与远程点击审批 |
| **Meta Muse 桥接** | 内置 `src/muse-agent-bridge/`（零构建 MV3 扩展 + Node 22 Daemon） | 直连主浏览器已登录的 `muse.ai`，采用用户消息锚定抓包防串台，支持双向图片、Side Chat 与远程点击审批 |

> 由于中枢仅依赖标准 OpenAI `/v1/chat/completions` 接口，你可以随时在设置或 `config.json` 中修改 `openai_base_url`，将任意一方替换为 Ollama、vLLM 或其他 OpenAI 兼容服务。

---

## 快速开始

### 1. 环境要求

- **Node.js >= 22.0.0**（[下载 LTS 版本](https://nodejs.org/)）
- **Git**（首次拉取 `Muse-Chat-MCP` 依赖时使用）
- **Chrome 或 Edge 浏览器**（用于连接 Gemini Agent 扩展与 Meta Muse 登录态）
- **Docker Desktop**（可选，用于一键双开 LuckyLilliaBot 容器；也可直接使用 Windows 桌面版）

### 2. 启动中枢

```bash
git clone https://github.com/Guying60/qq-agent-hub.git
cd qq-agent-hub
npm start
```

- **Windows 静默启动**：直接双击仓库根目录的 `start.vbs`，将在后台无黑窗启动中枢并常驻右下角系统托盘，同时自动打开浏览器控制台 `http://127.0.0.1:18765`。
- 首次启动会自动根据 `config.example.json` 生成本地 `config.json`（已被 `.gitignore` 忽略，不会提交到仓库），并在后台准备本地桥接。

### 3. 完成环境配置引导

打开控制台左上角的 **「环境配置引导」** 卡片，按步骤完成初始化：

1. **填写 QQ 群与账号**：在左下角设置面板填入 QQ 群号、主人 QQ 号、两个机器人小号及可选的 OneBot Token。
2. **连接 Meta Muse 扩展**与 **Gemini Agent 扩展**（均在主浏览器内直接运行，不再弹出单独的自动化浏览器）：
   - **主浏览器模式（推荐）**：打开 `edge://extensions/` 或 `chrome://extensions/` 开启「开发人员模式」，点击「加载解压缩的扩展」分别选择 `src/muse-agent-bridge/extension` 与 `src/gemini-agent-bridge/extension`，在主浏览器保持 `https://muse.ai/` 和 `https://gemini.google.com/agent` 页面打开即可自动连通。
   - **独立窗口模式（备用）**：如需隔离账号，也可在引导中点击「启动独立窗口」，登录账号后最小化保持运行。
3. **本地试跑**：在接入 QQ 协议端之前，即可直接在网页控制台输入框中发送测试消息或图片，验证多 Agent 轮流回复、思考态指示与互聊熔断。

### 4. 接入 QQ 协议端（LuckyLilliaBot / OneBot v11）

支持 **Docker 一键双容器** 与 **Windows 桌面版双开** 两种方式，详细步骤见 [`llbot-configs/README-LLBOT.md`](./llbot-configs/README-LLBOT.md)：

- **八千代（Muse）反向 WS 地址**：`ws://127.0.0.1:18765/onebot/muse`
- **Gemini 反向 WS 地址**：`ws://127.0.0.1:18765/onebot/gemini`

> 使用 Docker 容器连接宿主机时，中枢会自动将反向 WS 目标配置为 `ws://host.docker.internal:18765/onebot/<agent>`，同时保持 HTTP 管理接口默认仅限本机回环地址访问。

---

## 项目目录结构

```text
qq-agent-hub/
├── hub.mjs                       # 主进程入口、托盘与优雅退出编排
├── config.example.json           # 配置模板（启动时自动复制为本地 config.json）
├── start.vbs                     # Windows 静默启动脚本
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
│   ├── transcript-store.mjs      # 群聊记录有界缓存与防抖原子落盘
│   ├── server.mjs                # HTTP / 静态资源 / 紧凑 SSE / WS Upgrade 传输层
│   ├── logger.mjs                # 异步落盘日志器与按天自动轮转清理
│   ├── autostart.mjs             # Windows 开机自启注册表管理
│   └── web/                      # 零构建响应式 Web 控制台（桌面端 / 移动端）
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
| `/reset` | 重置互聊计数并清空未读上下文队列 |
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
- **实时通道**：控制台订阅 `/api/events?compact=1`，连接时下发最近 80 条记录快照，后续增量通过 `message` / `log` 事件实时推送。

### 常见问题排查

- **Gemini Agent 页面改版导致选择器或审批卡片失效**：可携带 `Authorization: Bearer gemini-bridge` 访问 `GET http://127.0.0.1:8765/v1/agent/dom-dump` 获取页面实时 DOM 诊断信息，修改 `src/gemini-agent-bridge/extension/content-agent.js` 后在扩展管理页点击刷新即可生效（无需重新编译）。
- **开启后台主动消息转发**：在 `config.json` 中将对应 Agent 的 `proactive_poll.enabled` 设为 `true`（Muse 默认端点 `/v1/muse/chat?max=5`，Gemini Agent 默认端点 `/v1/agent/messages?max=5`）。
- **浏览器防休眠建议**：建议在浏览器性能设置中将 `gemini.google.com` 与 `muse.ai` 加入「始终保持活动」列表，避免后台标签页被挂起。

### 运行自动化测试

```bash
npm test
```

测试套件使用 Node.js 内置 `node:test` 运行，覆盖核心编排与去重逻辑、RFC 6455 WebSocket 边界、SSE 紧凑推送与重绑恢复、安全隔离、Docker 辅助模块以及统一审批与桥接链路。

---

## 免责声明

- 本项目为个人开源学习与多智能体编排研究工具，与腾讯、Google、Meta 及相关第三方项目无任何隶属关系。
- 请遵守相关即时通讯与 AI 服务平台的使用条款，妥善保管本地 `config.json` 与个人凭证，合理控制群聊频率与并发，切勿用于商业盈利、自动营销或恶意骚扰场景。
