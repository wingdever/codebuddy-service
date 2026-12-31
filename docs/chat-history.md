# 直接对话历史

直接对话（人 ↔ CodeBuddy 实例的会话）的历史以事件流保存。实时输出与历史回看使用同一套投影与同一份事件，不各算一套。

## 事件模型

每个 `session/update` 经 `projectUpdate` 投影为事件事实，按 `(session_id, seq)` 追加：

| 事件 | 内容 |
|---|---|
| `user` | 用户输入文本 |
| `text` | assistant 文本片段 |
| `reasoning` | 推理片段 |
| `tool_call` | `toolCallId`、名称、状态（`pending` / `in_progress` / `completed` / `failed`）、输入、结果、载荷引用 |
| `turn_end` | `stopReason`（`completed` / `cancelled` / 失败原因） |

一轮回合从 `user` 开始，到 `turn_end` 结束。取消或断线的回合保留已生成的事件，以 `turn_end(cancelled)` 收尾；阻塞的 assistant 文本不再等到回合结束才写入。

实时发布与落库走同一条投影：SSE 发出的 `chat` / `chat_end` 帧与 `chat_events` 中的事件一一对应。

## 工具调用与载荷

工具调用的输入与结果可能很大，事件行只放元信息与预览，正文另存为载荷文件：

- 事件行：`toolCallId`、名称、状态，`input` 与 `result` 各为 `{ preview, size }` 或 `null`；`preview` 是压缩空白后的前缀（上限 160 字符），`size` 是正文字节数。完整内容以事件 `seq` 为引用，见 payload 端点。
- 载荷正文：写入服务数据目录 `data/chat-payloads/<session_id>/<seq>.json`，内容为 `{ input?, result? }`（已归一化为文本：输入对象按 JSON 缩进，结果取自 `rawOutput` 或 `content` 文本块）；与事件分开读写，事件流不内联正文。
- 载荷随会话删除（`?forget=1`）一并清理，不设全局上限。

## HTTP

| 路由 | 作用 |
|---|---|
| `GET /sessions/:id/events?since=<seq>` | 返回 `seq > since` 的事件流（省略 `since` 返回全部）；每项含 `seq`、`turn`、事件类型与内容 |
| `GET /sessions/:id/events/:seq/payload` | 按需取该事件的工具输入 / 结果正文 |
| `GET /sessions/:id/messages` | 对话文本视图（user / assistant），保留给只读文本展示 |

Web 控制台继续使用 `/messages` 文本视图。手机端的实时输出、历史回看与断线补发都使用事件流：

- 历史回看按事件重建回合：`user` 开一轮，`text` / `reasoning` 按序归并，工具调用按 `toolCallId` 合并状态，`turn_end` 收尾；渲染形状与实时一致。一轮内文本与工具调用保持事件流 `seq` 的先后顺序，工具调用不堆到回答末尾。
- 工具调用行默认显示预览（名称、状态、参数/结果前缀）；用户点开时才调用 `payload` 端点拉正文。
- 实时期间记住最后收到的 `seq`；断线重连后以 `since=seq` 取回缺失事件，再继续接收实时帧。
- 查看历史只需读取事件流，不拉起 ACP 会话；发送输入（`POST /sessions/:id/prompt`）时若内存无活跃句柄，服务按存储的 `acp_session_id` 惰性恢复会话；`POST /sessions/:id/resume` 仍可显式恢复。历史内容不依赖 ACP 的历史能力。
