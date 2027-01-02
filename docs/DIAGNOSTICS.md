# 本地故障诊断

日志位于项目的 `logs/hub-YYYY-MM-DD.log`，也可从控制台日志面板查看、下载。文件按日期轮换，沿用最近七个日志文件的保留规则。Dwell 浏览器控制台另有有限的草稿及 SSE 恢复状态；扩展重新加载后方可使用新版本的桥接事件。

## 排查顺序

1. **消息是否进入中枢**：`WEB_INGRESS` 的 validated/reserved/accepted/deduplicated，`LEDGER_RESERVE`、`LEDGER_ACCEPT`，以及 QQ 接收/过滤诊断。`accepted` 仅表示持久接收，不代表 AI 网站已经发送。
2. **排队和实际投递**：根据内部 `messageId`、`requestId`、`turnId`、`taskId` 和 `attempt` 查找路由、队列状态、`REPLY_STATE`、桥接 `TURN_DIAG`、投递回执。不同内部编号通过前后事件关联。`unknown` 不是已送达或确认失败，不要盲目重发。
3. **网站与扩展**：`EXTENSION_VERSION`、`BRIDGE_STATE`、`RPC_DIAG`、`TURN_DIAG`，先确认守护进程要求的版本、扩展后台与 Agent 网页脚本版本一致，再关注请求接收、标签页状态、提交、原生发送等待、回复捕获、超时或断线。出现旧版提示时，在控制台重载对应扩展。只有确认网站实际接收才算送达。
4. **图片和 QQ**：`IMAGE_CAPTURE`、`TURN_DIAG` 的 `image_fetch`、图片收取/存储/转发诊断，`QQ_NETWORK`、账号健康、`QQ_RECOVERY`、`QQ_QUICK_LOGIN`。有候选图片但 `fetch` 失败时，查 HTTP、权限、作用域、网络或超时错误分类；仅临时 502/503/504 自动重试一次，不重复生成或重发聊天。WebSocket 连通不等于 QQ 账号在线；图片捕获不等于 QQ 已收到。
5. **页面与其他操作**：`SSE_CONNECTION`、`DRAFT_RECONCILE`、`SQLITE_STARTUP`、`SQLITE_MIGRATION`、`SQLITE_QUERY`、`HISTORY_PAGE`、`HISTORY_EXPORT`、`APPROVAL_STATE`、`EXTENSION_RELOAD`、`CONTROL_ACTION`、`HTTP_REQUEST_FAILED`。查失败原因与实际完成阶段，不要以点击按钮或确认挑战代替操作结果。

Gemini 图片下载失败时，可在 Gemini 扩展及网页脚本均为当前版本、群聊空闲且已有生成图的情况下，手动诊断一次当前已绑定网页的最后一张已加载生成图。1.0.3 起须接受 `lh3.googleusercontent.com` 主机与非阻断 `webRequest` 权限：原 `lh3.google.com/gg/` 的单次 302 等重定向仅在当前扩展自身发起的精确生成图请求中观察 Location；严格验证目标为 `https://lh3.googleusercontent.com/rd-gg/` 后独立匿名读取一次，不跟随下一跳。无其他主机、浏览器下载或网络拦截权限。诊断不生成新图、不下载到文件、不发送 QQ、不返回图片数据/签名 URL。`IMAGE_READ_DIAG` 的 `FETCH_REDIRECT_OK` 和 `redirectStatus`、`targetStatus` 表明获准的一跳是否成功；无法观察或目标不合规、重复跳转、权限不足分别有固定失败分类。1.0.4 真实图片诊断发现：匿名原 `/gg/` 的 302 目标返回 403，而浏览器已有登录态读取原 `/gg/` 的 302 目标匿名读取成功（200，实际验证 WebP 字节）。1.0.5 起正常传图使用已验证策略：原 `/gg/` 使用已有登录态，不读取或导出 Cookie；目标 `/rd-gg/` 只匿名读取一次，403 直接按实际错误报告，不尝试目标登录态。`credentialedStatus` 是原图登录态 HTTP 状态（手动重定向响应可见为 0），`targetAnonymousStatus`、`targetStatus` 是目标匿名状态；不再尝试目标登录态。只有验证过图片类型和字节数才返回 `mimeType`、`bytes`；`FETCH_NETWORK` 表示没有可见 HTTP 响应。可通过本机同源 `POST /api/bridge/diagnose-image`，JSON `{}`、请求头 `X-Dwell-Action: diagnose-generated-image` 及控制台 `Origin` 发起，不接受任何 URL 或文件参数。

## 主动消息漏收

在当日中枢日志中按 Agent 和时间查看以下事件。诊断只记录数量和状态，不写正文、网页地址或原生消息 ID。

1. `PROACTIVE_READ` 记录桥接读取。成功时，`rows` 是网页报告的消息总数（若提供），`count` 是返回并解析的非空消息数。`generating=true` 时等待下次读取。若出现 `NO_TAB`、`TAB_FROZEN`、`EXTENSION_DISCONNECTED`、`HISTORY_NOT_READY` 或 `TIMEOUT`，先检查对应标签页和桥接连接。
2. `PROACTIVE_POLL` 的 `skipped` 会注明暂停、忙碌或等待审批等原因。首次读取、切换会话、两次记录完全没有重叠时分别记作 `baseline`、`rebaseline_url`、`rebaseline_disjoint`，不会回放历史。
3. `after_turn` 是普通回合结束时的检查。`poll` 是定时轮询，`settle` 确认文字稳定。`count` 是新增记录数（含用户输入），`insertedCount` 是通过原生 ID 识别的中间补入条数，`passCount` 和 `echoCount` 是静默与已处理回复数。`pendingCount` 是仍待推送的条数。看到 `captured` 后，继续查 `MESSAGE_STORED` 和 `QQ_FORWARD`。

Muse 只能识别返回范围内、与上次记录有重叠的新增消息。若网页恢复时提醒后面已有多轮聊天，可检查 `config.json` 的 `agents.muse.proactive_poll.endpoint` 中的 `max`（项目默认 15）。扩大范围不能补发已建立基线的历史消息。

## Muse 一键重载

更新代码并重启中枢后，保持原 Muse 会话打开。确认没有未发送的草稿、附件、进行中的任务或待审批操作，再点一次「重载」。从 1.0.1 或 1.0.2 升到 1.0.3 时，扩展会在原标签页接管网页脚本，无需切换或刷新页面。

1.0.8 起，重载的草稿判断仅依据原绑定页面中唯一且已就绪的编辑区及真正的文字/附件，不将通用操作按钮当作草稿。仍必须确认无正在执行的任务、生成、审批，标签页未冻结或丢弃。`RPC_DIAG` 拒绝事件会说明真正的分类（例如 `RELOAD_DRAFT`、`RELOAD_GENERATING`、`RELOAD_TAB_FROZEN`、`RELOAD_CONTENT_NOT_READY`）；旧扩展未提供分类时只记 `RELOAD_RPC_REFUSED`，不推测具体原因。

`RPC_DIAG` 中的 `accepted=true` 仅表示请求已接收。等到原网页就绪，确认 `extensionVersion`、`contentVersion` 与 `expectedExtensionVersion` 一致。若扩展已更新但网页脚本仍未就绪，请保存草稿、确认任务已结束后刷新原标签页，再点健康检查。若扩展未连接，请在浏览器扩展管理页检查是否已启用。

## Muse 后台显示“仍在发送中”

Muse 桥接 1.0.2 起可在原窗口的后台标签页尝试恢复发送，无需另开窗口。

按同一 `taskId` 查看 `TURN_DIAG`。如果本轮消息在后台持续显示发送中（`nativePending=true`）至少 1.5 秒，扩展会向 Muse 网页发送可见性和焦点事件，日志记为 `pending_wake`。每轮最多两次，间隔至少 10 秒。扩展不会切换标签页或再次点击发送。

若后续出现 `delivery_confirmed`，说明观察到了送达凭证。若仍在等待，先手动切回原页面核实，避免重复发送。浏览器已冻结标签页时，页面脚本无法执行唤醒。

## Muse 生成图片

已在原生 Muse 会话中确认生成图可出现在文字回复之后的独立助手消息行，与文字回复属于同一助手回合；图片卡为 `hatch-chat-attachment-presentation-image`，实际图片为本页同源 `blob:`。1.0.4 起在当前已锚定的助手回复范围内观察媒体候选和加载状态：明确图片请求／已出现未加载卡片时有上限地等待晚出的图片，普通文字和 PASS 不额外等待。只读取本轮已加载的图片，不追踪上一轮或下一位用户的图片、外部域名和重定向。1.0.5 起，已锚定的原生生成图片卡若已提供合法本页同源 `blob:` 或光栅 `data:` 图片源，可以直接读取实际字节并验证格式及大小，无需等待浏览器绘制或解码完成；若还没有图片源，则仍在原有有限等待内观察。不新增主机、下载或网络拦截权限。

`TURN_DIAG` 的 `media_captured` 记录 `candidates`、`pendingImages`、`captured`、`fetch`、`limit`、`sourceFailures` 与 `lateMediaWait`；`image_settle_wait` 表示正在进行有限媒体等待。`captured=0` 时先区分没有候选、仍未创建图片源（`missingSource`）、源已存在但未解码（`decodePending`）、有效本地生成图源已就绪（`localSourceReady`）、超限或读取失败。之后核对 `BRIDGE_REQUEST` 的 `imageCount`、`MEDIA_STORE`、`QQ_FORWARD` (`qq_sent`) 与 `MESSAGE_STORED`，避免把纯文字发送成功误认为图片也成功。只有实际新图片完成上述阶段，才能确认实机传图链路正常。

1.0.6 会区分“已有生成图卡但没有图片源”与“尚无卡片”。`image_source_state` 仅在状态变化时记录当前助手回合的 `generatedCards`、`cardPlaceholders`、`cardImageNodes`、`cardMissingSource`、`cardInViewport`、`cardZeroLayout` 等计数以及页面可见性；不记录图片 URL 或网页内容。若当前已确认送达的回合在后台、非生成/审批状态中，图片卡持续缺源，扩展可复用现有页面保活通知（`image_source_wake`），整轮包括文字发送唤醒在内最多两次、间隔至少 10 秒，不切换标签页、不滚动或再次点击发送，不延长原有媒体等待上限。通知后观察 `image_source_state` 是否变为已有本地源，再检查 `image_fetch`、`media_captured` 及下游存储和 QQ 日志。若仍 `missingSource>0`，表示 Muse 页面没有提供可读图片源；不可将通知本身当作修复成功，也不应猜测私有接口或扩大浏览器权限。用户可在一轮有界等待内自行切回原标签页做对照，检查是否随后出现图片源。

1.0.7 将媒体唤醒与严格文字投递凭证分开：已锚定的当前新用户消息 ID 唯一且不是 pending、当前助手同回合中确有新生成图卡时，可以在文字送达状态未知的情况下使用已有的有界通知；仍禁止跨下一用户消息、历史卡、无真实消息 ID、PASS、审批或生成中的非安全场景。不会因此更新文字投递凭证或重发消息。

- `image_source_wake_blocked` 按固定原因记录每项约束状态（新用户 ID/唯一性/复用、助手组及新卡、原生 pending、当前任务、下一用户、审批、生成、可见性、等待窗口、冷却/预算）。仅状态变化且限量写日志；不输出原始 ID 或消息文字。
- `keepalive_ready.wakeAckSupported` 为新 MAIN 页面脚本的回执支持。`image_source_wake_result` 的 `wakeDispatched`、`wakeAck`、`wakeHandled`、`wakeApplied` 与 `mainHidden`、`mainTurnActive`、`mainVisible`、`mainFocused` 区分通知发出、页面脚本收到、执行生命周期通知以及当时的页面状态。该回执仅是本地页面脚本诊断，不能证明网站收到真实图片、图片生成完成或文字已送达。1.0.8 可原地升级已注入的兼容旧 MAIN 页面脚本而不替换原动画队列或重复执行通知。`wakeAckMode=native` 表示原生处理器直接回执；`observed` 表示仅以同次事件中观察到的可见性/焦点通知记录旧处理器效果（`wakeObservedLegacy`、`wakeObservedVisibility`、`wakeObservedFocus`）；只有两种通知实际出现才标记 `wakeApplied=true`。若页面无法安全升级，请保存草稿并刷新原 Muse 网页。无论哪种模式均不是实际站点图源的回执。
- 1.0.10 将图片和文字的唤醒统一为上一版成功恢复“仍在发送中”所用的普通 `Event`，不再用带回执数据的 `CustomEvent` 代替实际唤醒。诊断关联通过唤醒前后两个独立探针完成，直接观察其间可见性、焦点信号，不依赖旧处理器监听器注册顺序；`pending_wake_result` 和 `image_source_wake_result` 可在同一轮中直接对照。两种唤醒仍共享原来的限次/间隔，原活动标签与页面焦点不变，不重新提交消息；若信号确实到达而缺源仍持续，说明仅通过现有保活通知无法证实图片源已就绪。
- `image_source_state`、`image_source_wait_finished` 和 `media_captured` 分别标识源状态变化、最终停止等待原因和实际捕获结果；新增同页 Blob/Data/HTTPS 或其他来源类别计数、待解码与可尝试读取的候选数量，不输出任何图片网址。对照 `hidden/pageVisible/focused` 和唤醒结果可区分用户手动切回页面与程序发出的通知。实际传图仍需 `image_fetch` 成功及后续存储、QQ 发送等证据。

### 1.0.11：原回复的迟到图片

如果原生 Muse 的新助手回复已有明确归属的生成图卡，但图片源仍未出现，文字完成后立即按正常流程发送、落库；不再让同一条文字为未知图源等待 35 秒。仅保存这个已识别卡片及原用户、助手回合与桥接任务的临时关联，在原标签页与原连接中最多等待 180 秒、最多并行 6 个迟图任务。每约 2 秒只读查询绑定卡片是否已产生合法图源，复用原有同源读取和实际图片校验（整条回复最多 4 张、10 MiB）；不再唤醒页面、不重发或生成消息、不尝试下载或私有接口。下一轮用户消息存在时，仍只允许原用户之后、原助手回合、下一用户之前的确切原卡片。

`late_media_registration`/`content_done.lateMediaPending` 记录从页面到桥接的临时登记结果。`LATE_MEDIA` 的 `registered`、`web_published`、`terminal` 表示中枢关联、原历史记录更新和实际 QQ 补发结果；超时、断线、卡片/范围失效和未确认 QQ 唯一发送均有终止分类。迟图读成并存储后，通过 `message_media` 更新原网页气泡和 SQLite 历史行，不产生第二条文字回复；QQ 在线且原文字成功发送时仅补一条图片消息（纯图片回复仅在图就绪时发送）。其它 AI 尚未消费该原回复的未读记录可以补图；已消费不回放，不自动新增 AI 回合。

已存储的迟图刷新网页后仍存在。原生页面刷新、切换到其它会话、扩展/中枢重启、重置、清空、暂停或切换群/账号会取消尚未完成的迟图关联，不重新扫描历史图片或重复补发。QQ 不在线、发送响应超时或可能已发送时不自动重试；保留网页图片并记录结果。仍需原生 Muse 网站实际生成可读图片源，这个方案不能替代网站生成或提供源。

## 日志隐私

结构化事件只记录必要的内部编号、时间、阶段、计数、耗时与固定错误分类，不记录消息正文、原始网页内容、图片数据、账号号码、密钥、签名 URL 或一次性确认凭证。不会上传诊断数据。旧版本已产生的日志不因本次修改重写；分享日志时仍应避免暴露私人信息。心跳、正常轮询及网页状态未变化时不会逐次输出诊断。


### 1.0.12：Muse 原生焦点模拟
- native_focus_attached：已绑定后台 Muse 标签的自有 CDP 会话成功启用焦点模拟，不代表消息已送达。
- native_focus_released / native_focus_detached：任务/迟图结束、取消、导航、断开、超时或用户停止；无权限/目标已被调试时 native_focus_skipped，不接管用户会话。
- native_focus_error：附加、启用、释放或设置超时失败；若 FOCUS_DETACH_FAILED，使用浏览器原生取消提示条，扩展不会继续新调试连接。
- 迟图取消使用本地已认证的精确任务 ID，轮询中断时短租约自动结束；不再次发送提示词或图片。

### 页面冻结与安全重载

Gemini 的 WebSocket 在线不等于绑定网页可执行。浏览器的 `tabFrozen` / `tabDiscarded` 状态独立显示；`TAB_FROZEN` 表示任务在提交前被拒绝，不自动激活网页、重发消息或强制重载。

Muse / Gemini 的重载请求均保留有限的 `RELOAD_*` 原因码及 `checkStage`、可见编辑器数、待发文字布尔值、实际待发文件/预览计数。普通发送按钮、装饰图片不代表草稿；真实草稿、页面未就绪、正在生成或待授权时仍拒绝重载。对于不确定的回执，保留重载锁并等待检查结果，不连续重试。

`native_focus_*` 记录 Muse 原生焦点任务的附加、跳过、释放及清理结果。仅针对当前已绑定任务或同一连接内近期完成任务的终止回执；不记录原始页面地址、DOM 内容、提示词、图片或凭据。正常阶段与已确认的空闲重载关闭为 INFO/DEBUG，真正失败/不确定状态保留 WARN。

Gemini `reload_recovery` 区分新 worker 已连接但原网页接收器缺失、一次性恢复注入、原页面新实例就绪，以及冻结、导航、过期、真实草稿或未知失败等原因。恢复只使用用户刚刚授权重载留下的精确原标签页凭证；只有浏览器明确报告接收器不存在时，才消费一次持久化恢复额度，将原有扩展脚本注入已验证的同一顶层文档（Chrome scripting documentId）。普通健康检查依然不注入、不唤醒、不刷新页面；确认新实例之前不接受其他任务。
