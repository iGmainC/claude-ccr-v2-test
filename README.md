# Claude CCR v2 SQLite Route

这个项目是一个基于 Hono + Bun SQLite 的 Claude Code CCR v2 route POC。route 侧只依赖 HTTP/SSE、SQLite 和 StructuredIO 事件，不依赖 Claude Code SDK。

## 安装与启动

```sh
bun install
CCR_SQLITE_PATH=/tmp/claude-ccr.sqlite PORT=3021 bun run dev
```

默认 SQLite 文件路径是 `data/ccr.sqlite`，可通过 `CCR_SQLITE_PATH` 覆盖。

## 已实现能力

- `POST /v1/chat`：业务 chat SSE 入口；写入用户消息、启动远程模式 Claude Code，并持续输出 JSONL 风格 timeline。
- `GET /v1/chat/sessions/:sessionId`：页面初始化入口；返回 session 摘要、timeline、foreground internal events 和 subagent internal events。
- `POST /v1/code/sessions/:sessionId/worker/register`：注册 worker 并推进 `worker_epoch`。
- `GET /v1/code/sessions/:sessionId/worker/events/stream`：通过 SSE 向 Claude Code worker 回放 route 事件。
- `POST /v1/code/sessions/:sessionId/worker/events`：接收并持久化 worker 可见事件。
- `POST /v1/code/sessions/:sessionId/worker/internal-events`：接收并持久化 transcript、subagent、compaction 等内部事件。
- `GET /v1/code/sessions/:sessionId/worker/internal-events`：按 foreground/subagent 和 compaction 边界恢复内部事件。
- `POST /v1/code/sessions/:sessionId/worker/events/delivery`：记录 delivery 状态。
- `PUT /v1/code/sessions/:sessionId/worker`、`GET /worker`、`POST /heartbeat`：维护 worker 状态、metadata 和心跳。
- `POST /v1/code/sessions/:sessionId/client-events`：测试或管理侧向 worker 注入 StructuredIO 事件。
- `POST /v1/code/sessions/:sessionId/control-responses`：手动响应等待中的 control request。
- `GET /v1/code/sessions/:sessionId/operations`、`GET /summary`：查看 SQLite 中记录的 session 操作和摘要。
- `POST/GET /v1/code/sessions/:sessionId/session-store/*`：将 sessionStore 文件内容闭环写入 SQLite。
- `GET /v1/code/route-tools`：查看 route 侧声明的自定义 MCP 工具。

## route 侧自定义工具

route 实现了一个最小 MCP JSON-RPC 处理器，用于响应 Claude Code 发出的 `control_request.subtype = "mcp_message"`。当前内置工具：

- `ccr_echo`：回显输入文本。
- `ccr_now`：返回 route 进程当前时间。
- `ccr_session_summary`：从 SQLite 读取当前 session 摘要。

当收到 `initialize`、`tools/list`、`tools/call` 时，route 会在本进程执行工具并通过 `control_response` 回传结果。

## Claude Code 版本

本地 `--sdk-url http://localhost:3021/...` 测试必须使用 `@anthropic-ai/claude-code@2.1.120` 的隔离安装版本。已验证 `2.1.121+` 会拒绝 localhost `--sdk-url`：

```text
--sdk-url rejected: host "localhost" is not an approved Anthropic endpoint
```

版本二分过程和结论记录在 [docs/ccr-v2-remote-mode-design.md](docs/ccr-v2-remote-mode-design.md)。

## 检查

```sh
bun run typecheck
```

真实 Claude CLI 测试需要先启动本服务，注册 `worker_epoch`，再用 `2.1.120` 的 `claude` 二进制带 `CLAUDE_CODE_USE_CCR_V2=1`、`CLAUDE_CODE_WORKER_EPOCH` 和 `--sdk-url` 启动。

已验证链路包括基础消息、route 侧 MCP 工具调用、AskUserQuestion 权限控制流、Task/subagent internal events 和 SQLite sessionStore。

## Chat API

最小请求：

```sh
curl -N -X POST http://localhost:3021/v1/chat \
  -H 'content-type: application/json' \
  -d '{"message":"只回复 OK"}'
```

请求体支持：

- `session_id`：可选；缺失时自动生成。
- `ccr_base_path`：可选；默认 `/v1/code`，当业务已占用该路径时可传 `/ccr/v1`。
- `message`：单条用户消息。
- `messages`：多条消息，形如 `[{ "role": "user", "content": "..." }]`。
- `options.model`：默认 `claude-sonnet-4-6`。
- `options.permission_mode`：默认 `bypassPermissions`。
- `options.cwd`：Claude Code 执行目录，默认当前项目目录。
- `options.tools`：传给 Claude Code `--tools`。
- `options.route_tools`：是否注入 route 侧 MCP 工具，默认 `true`。

SSE 事件：

- `session`：返回 `session_id` 和初始 cursor。
- `timeline`：持续输出 Claude Code JSONL 风格事件，包含 `system/user/assistant/result/control_request/control_response` 等。
- `done`：收到 `result` 后输出，并由 route 主动结束 Claude Code 子进程。

页面初始化可调用：

```text
GET /v1/chat/sessions/:sessionId
```
