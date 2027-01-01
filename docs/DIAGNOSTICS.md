# 本地故障诊断

日志位于项目的 `logs/hub-YYYY-MM-DD.log`，也可从控制台日志面板查看、下载。文件按日期轮换，沿用最近七个日志文件的保留规则。浏览器控制台另有有限的 `qunxi` 草稿及 SSE 恢复状态；扩展重新加载后方可使用新版本的桥接事件。

## 排查顺序

1. **消息是否进入中枢**：`WEB_INGRESS` 的 validated/reserved/accepted/deduplicated，`LEDGER_RESERVE`、`LEDGER_ACCEPT`，以及 QQ 接收/过滤诊断。`accepted` 仅表示持久接收，不代表 AI 网站已经发送。
2. **排队和实际投递**：根据内部 `messageId`、`requestId`、`turnId`、`taskId` 和 `attempt` 查找路由、队列状态、`REPLY_STATE`、桥接 `TURN_DIAG`、投递回执。不同内部编号通过前后事件关联。`unknown` 不是已送达或确认失败，不要盲目重发。
3. **网站与扩展**：`EXTENSION_VERSION`、`BRIDGE_STATE`、`RPC_DIAG`、`TURN_DIAG`，先确认守护进程要求的版本、扩展后台与 Agent 网页脚本版本一致，再关注请求接收、标签页状态、提交、原生发送等待、回复捕获、超时或断线。仅重启中枢不等于更新扩展；旧版提示出现时，重载对应扩展并刷新原网页，然后重新检测。只有确认网站实际接收才算送达；连接成功不等于发送成功。
4. **图片和 QQ**：`IMAGE_CAPTURE`、`TURN_DIAG` 的 `image_fetch`、图片收取/存储/转发诊断，`QQ_NETWORK`、账号健康、`QQ_RECOVERY`、`QQ_QUICK_LOGIN`。有候选图片但 `fetch` 失败时，查 HTTP、权限、作用域、网络或超时错误分类；仅临时 502/503/504 自动重试一次，不重复生成或重发聊天。WebSocket 连通不等于 QQ 账号在线；图片捕获不等于 QQ 已收到。
5. **页面与其他操作**：`SSE_CONNECTION`、`DRAFT_RECONCILE`、`SQLITE_STARTUP`、`SQLITE_MIGRATION`、`SQLITE_QUERY`、`HISTORY_PAGE`、`HISTORY_EXPORT`、`APPROVAL_STATE`、`EXTENSION_RELOAD`、`CONTROL_ACTION`、`HTTP_REQUEST_FAILED`。查失败原因与实际完成阶段，不要以点击按钮或确认挑战代替操作结果。

Gemini 图片下载失败时，可在 Gemini 扩展及网页脚本均为当前版本、群聊空闲且已有生成图的情况下，手动诊断一次当前已绑定网页的最后一张已加载生成图。诊断严格只读取已批准的 `lh3.google.com/gg` 图片源，不跟随重定向、不生成新图、不下载到文件、不发送 QQ、不返回图片数据/签名 URL，也不需要新增权限。`IMAGE_READ_DIAG` 中的 `FETCH_REDIRECT` 表示浏览器阻止了重定向，`anonymousStatus` 和 `credentialedStatus` 分别是匿名请求与必要时使用现有登录态的 HTTP 状态；`FETCH_NETWORK` 表示 Fetch 未提供 HTTP 响应，仍须结合浏览器网络错误判断。可通过本机同源 `POST /api/bridge/diagnose-image`，JSON `{}`、请求头 `X-Qunxi-Action: diagnose-generated-image` 及控制台 `Origin` 发起，不接受任何 URL 或文件参数。

结构化事件只记录必要的内部编号、时间、阶段、计数、耗时与固定错误分类，不记录消息正文、原始网页内容、图片数据、账号号码、密钥、签名 URL 或一次性确认凭证。不会上传诊断数据。旧版本已产生的日志不因本次修改重写；分享日志时仍应避免暴露私人信息。心跳、正常轮询及网页状态未变化时不会逐次输出诊断。
