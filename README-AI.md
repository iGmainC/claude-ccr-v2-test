# README-AI

## Module Responsibility

- This repository implements a Bun/Hono CCR v2 session route backed by SQLite.
- The route owns worker epoch state, SSE client-event replay, worker event persistence, internal transcript persistence, delivery updates, operation logs, and a SQLite-backed sessionStore.
- The business chat API owns creating short-lived remote-mode Claude Code CLI workers and streaming persisted JSONL-style timeline events to frontend clients.
- The route intentionally does not depend on the Claude Code SDK. It speaks only the HTTP/SSE protocol that Claude Code CLI uses after `--sdk-url` is enabled.

## Module Structure

- `src/index.ts`: creates the Hono app, SQLite database instance, and mounts all routes.
- `src/chat.ts`: owns business chat request normalization, Claude Code child process startup, and process lifecycle cleanup.
- `src/routes.ts`: owns the HTTP route surface, request validation, SSE loop, and endpoint wiring.
- `src/db.ts`: owns SQLite schema creation and all persisted session/event/sessionStore access.
- `src/control.ts`: handles worker `control_request` events and emits `control_response` client events.
- `src/custom-tools.ts`: defines route-side MCP tools and executes them in the route process.
- `src/types.ts` and `src/json.ts`: contain shared JSON/protocol helpers.
- `docs/ccr-v2-remote-mode-design.md`: records reverse-engineered CCR v2 behavior and Claude Code version constraints.

## Core Flow

- A worker first calls `POST /v1/code/sessions/:sessionId/worker/register` and receives the next `worker_epoch`.
- Claude Code CLI then connects to `GET /worker/events/stream`; the route replays queued client events from SQLite with SSE sequence numbers.
- Worker writes visible events, internal events, delivery updates, state updates, and heartbeat back to the route. Every worker write is rejected with `409` if its epoch is stale.
- Worker `control_request` payloads are recorded in `operation_log`. Route-side MCP messages, hook callbacks, elicitation, and optional auto-permission responses can be answered by enqueueing `control_response` events.
- sessionStore content is stored in `session_store_files`, keyed by `session_id + project_key + subpath`.
- `POST /v1/chat` writes chat input into `client_events`, starts a real Claude Code CLI with `--sdk-url`, streams new `worker_events` rows as `timeline` SSE events, then terminates the CLI after a `result` event.
- `GET /v1/chat/sessions/:sessionId` is the frontend initialization API; use it to render persisted timeline and internal events before opening a new chat stream.

## Constraints And Pitfalls

- Local CCR tests must use Claude Code `2.1.120`; `2.1.121+` rejects localhost `--sdk-url`.
- Keep SSE heartbeat below the observed Claude Code idle disconnect threshold. The current interval is 5 seconds.
- Do not add Claude Code SDK imports to route code; protocol compatibility should stay at the HTTP/SSE boundary.
- `/ccr/v1/*` is an alias for `/v1/code/*`; use `ccr_base_path` or `CCR_PUBLIC_BASE_PATH` when business routes already own `/v1/code`.
- Keep chat worker lifecycle tied to the SSE request: if the client disconnects before `result`, the route should terminate the child process to avoid orphaned workers.
- New protocol-visible fields should be persisted as JSON payloads unless there is a concrete query path that needs a first-class column.
- Use Bun for dependency operations and local scripts.

## Related Docs

- [docs/ccr-v2-remote-mode-design.md](docs/ccr-v2-remote-mode-design.md)
