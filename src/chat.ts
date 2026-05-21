import { existsSync } from 'fs'
import { spawn, type ChildProcess } from 'child_process'
import type { CcrDatabase } from './db'
import { isJsonObject } from './json'
import type { JsonObject, JsonValue } from './types'

/** 已知可用于 localhost --sdk-url 的 Claude Code 2.1.120 二进制路径。 */
const LOCAL_CLAUDE_2120_PATH =
  '/tmp/claude-code-bisect-bun/2.1.120/node_modules/@anthropic-ai/claude-code-darwin-arm64/claude'

/** chat worker 进程注册表，仅用于当前 route 进程内的生命周期管理。 */
const runningWorkers = new Map<string, ChildProcess>()

/** chat 请求中可调整的 Claude Code 启动配置。 */
export type ChatRunOptions = {
  /** Claude Code 模型名。 */
  model?: string
  /** Claude Code permission mode。 */
  permissionMode?: string
  /** Claude Code 执行 cwd。 */
  cwd?: string
  /** Claude Code --tools 参数。 */
  tools?: string
  /** 是否注入 route 侧 SDK MCP 工具。 */
  routeTools?: boolean
  /** 自定义 Claude Code 配置目录。 */
  configDir?: string
}

/** 规范化后的 chat 入参。 */
export type NormalizedChatRequest = {
  /** session ID；缺失时由 route 生成。 */
  sessionId: string
  /** 用户消息列表。 */
  messages: Array<{ role: string; content: JsonValue }>
  /** Claude Code 启动配置。 */
  options: ChatRunOptions
}

/**
 * 解析 Claude Code CLI 路径。
 * @returns 可执行文件路径或命令名
 */
function resolveClaudeCliPath(): string {
  if (process.env.CLAUDE_CLI_PATH) {
    return process.env.CLAUDE_CLI_PATH
  }

  // 本地 POC 优先使用已验证的 2.1.120，避免全局最新版拒绝 localhost --sdk-url。
  return existsSync(LOCAL_CLAUDE_2120_PATH) ? LOCAL_CLAUDE_2120_PATH : 'claude'
}

/**
 * 从 chat 请求 body 中整理消息和配置。
 * @param body 原始 JSON body
 * @returns 规范化后的请求
 */
export function normalizeChatRequest(body: JsonObject): NormalizedChatRequest {
  const sessionId =
    typeof body.session_id === 'string' && body.session_id
      ? body.session_id
      : crypto.randomUUID()
  const messages = normalizeMessages(body)
  const options = normalizeOptions(body)
  return { sessionId, messages, options }
}

/**
 * 向 SQLite 写入本轮 chat 输入。
 * @param db SQLite 数据仓库
 * @param request 规范化请求
 */
export function enqueueChatInput(
  db: CcrDatabase,
  request: NormalizedChatRequest,
): void {
  if (request.options.routeTools !== false) {
    // 先注入 SDK MCP server，让 Claude Code 初始化时能发现 route 侧工具。
    db.enqueueClientEvent(
      request.sessionId,
      {
        type: 'control_request',
        request_id: crypto.randomUUID(),
        request: { subtype: 'initialize', sdkMcpServers: ['ccr-route'] },
      },
      { eventType: 'control_request', source: 'chat-api' },
    )
  }

  for (const message of request.messages) {
    db.enqueueClientEvent(
      request.sessionId,
      {
        type: 'user',
        message,
        session_id: request.sessionId,
        parent_tool_use_id: null,
      },
      { eventType: 'user', source: 'chat-api' },
    )
  }
}

/**
 * 启动远程模式 Claude Code worker。
 * @param db SQLite 数据仓库
 * @param sessionId session ID
 * @param sdkUrl CCR session base URL
 * @param options 启动配置
 */
export function startChatWorker(
  db: CcrDatabase,
  sessionId: string,
  sdkUrl: string,
  options: ChatRunOptions,
): void {
  if (runningWorkers.has(sessionId)) {
    throw new Error(`chat worker already running for session ${sessionId}`)
  }

  const workerEpoch = db.registerWorker(sessionId)
  const args = buildClaudeArgs(sessionId, sdkUrl, options)
  const child = spawn(resolveClaudeCliPath(), args, {
    cwd: options.cwd ?? process.cwd(),
    env: buildClaudeEnv(sessionId, workerEpoch, options),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  runningWorkers.set(sessionId, child)

  db.recordOperation(sessionId, {
    direction: 'route_internal',
    category: 'chat_worker_started',
    payload: { pid: child.pid ?? null, worker_epoch: workerEpoch, args },
  })

  child.stdout.on('data', chunk => {
    // stdout 主要用于调试；正式时间线以 worker_events 表为准，避免重复解析。
    recordProcessOutput(db, sessionId, 'chat_worker_stdout', chunk)
  })
  child.stderr.on('data', chunk => {
    recordProcessOutput(db, sessionId, 'chat_worker_stderr', chunk)
  })
  child.once('error', error => {
    runningWorkers.delete(sessionId)
    db.recordOperation(sessionId, {
      direction: 'route_internal',
      category: 'chat_worker_error',
      payload: { message: error.message },
    })
  })
  child.once('exit', (code, signal) => {
    runningWorkers.delete(sessionId)
    db.recordOperation(sessionId, {
      direction: 'route_internal',
      category: 'chat_worker_exited',
      payload: { code: code ?? null, signal: signal ?? null },
    })
  })
}

/**
 * 结束指定 chat worker。
 * @param sessionId session ID
 * @param reason 结束原因
 */
export function stopChatWorker(sessionId: string, reason: string): void {
  const child = runningWorkers.get(sessionId)
  if (!child) {
    return
  }

  runningWorkers.delete(sessionId)
  // 任务完成或 SSE 断开后主动结束远程模式 CLI，避免 keep_alive 进程残留。
  child.kill('SIGTERM')
  setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
    }
  }, 2_000).unref()
  void reason
}

/**
 * 判断 session 是否还有 route 管理的 worker。
 * @param sessionId session ID
 * @returns 是否仍在运行
 */
export function isChatWorkerRunning(sessionId: string): boolean {
  return runningWorkers.has(sessionId)
}

/**
 * 解析用户消息。
 * @param body 原始请求 body
 * @returns StructuredIO user message 列表
 */
function normalizeMessages(body: JsonObject): Array<{ role: string; content: JsonValue }> {
  if (Array.isArray(body.messages)) {
    return body.messages
      .filter(isJsonObject)
      .map(message => ({
        role: typeof message.role === 'string' ? message.role : 'user',
        content: toJsonValue(message.content),
      }))
  }

  if (!Object.hasOwn(body, 'message') && !Object.hasOwn(body, 'content')) {
    return []
  }
  return [{
    role: 'user',
    content: typeof body.message === 'string' ? body.message : toJsonValue(body.content),
  }]
}

/**
 * 解析 Claude Code 启动配置。
 * @param body 原始请求 body
 * @returns 启动配置
 */
function normalizeOptions(body: JsonObject): ChatRunOptions {
  const options = isJsonObject(body.options) ? body.options : body
  return {
    model: typeof options.model === 'string' ? options.model : 'claude-sonnet-4-6',
    permissionMode:
      typeof options.permission_mode === 'string'
        ? options.permission_mode
        : 'bypassPermissions',
    cwd: typeof options.cwd === 'string' ? options.cwd : process.cwd(),
    tools: normalizeTools(options.tools),
    routeTools: options.route_tools !== false,
    configDir: typeof options.config_dir === 'string' ? options.config_dir : undefined,
  }
}

/**
 * 规范化 --tools 参数。
 * @param tools 请求中的 tools 配置
 * @returns CLI 可接受的 tools 字符串
 */
function normalizeTools(tools: unknown): string | undefined {
  if (typeof tools === 'string') {
    return tools
  }
  return Array.isArray(tools) ? tools.join(',') : undefined
}

/**
 * 将请求中的任意值收敛为可持久化 JSON 值。
 * @param value 原始值
 * @returns JSON 值
 */
function toJsonValue(value: unknown): JsonValue {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value
  }
  if (Array.isArray(value)) {
    return value.map(toJsonValue)
  }
  if (isJsonObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, toJsonValue(item)]),
    )
  }
  return ''
}

/**
 * 构造 Claude Code CLI 参数。
 * @param sessionId session ID
 * @param sdkUrl CCR session base URL
 * @param options 启动配置
 * @returns CLI 参数列表
 */
function buildClaudeArgs(
  sessionId: string,
  sdkUrl: string,
  options: ChatRunOptions,
): string[] {
  const args = [
    '--print',
    '--sdk-url',
    sdkUrl,
    '--session-id',
    sessionId,
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--replay-user-messages',
    '--verbose',
  ]

  if (options.model) {
    args.push('--model', options.model)
  }
  if (options.permissionMode) {
    args.push('--permission-mode', options.permissionMode)
  }
  if (options.tools !== undefined) {
    args.push('--tools', options.tools)
  }
  return args
}

/**
 * 构造 Claude Code 远程模式环境变量。
 * @param sessionId session ID
 * @param workerEpoch worker epoch
 * @param options 启动配置
 * @returns 子进程环境变量
 */
function buildClaudeEnv(
  sessionId: string,
  workerEpoch: number,
  options: ChatRunOptions,
): NodeJS.ProcessEnv {
  const env = { ...process.env }
  env.CLAUDE_CODE_ENVIRONMENT_KIND = 'bridge'
  env.CLAUDE_CODE_USE_CCR_V2 = '1'
  env.CLAUDE_CODE_WORKER_EPOCH = String(workerEpoch)
  env.CLAUDE_CODE_SESSION_ACCESS_TOKEN = env.CLAUDE_CODE_SESSION_ACCESS_TOKEN ?? 'local-chat-token'
  env.CLAUDE_CODE_POST_FOR_SESSION_INGRESS_V2 = '1'
  env.CLAUDE_CONFIG_DIR = options.configDir ?? `/tmp/claude-ccr-chat-${sessionId}`

  // 避免本机代理变量影响 localhost CCR 连接。
  delete env.http_proxy
  delete env.https_proxy
  delete env.all_proxy
  delete env.HTTP_PROXY
  delete env.HTTPS_PROXY
  delete env.ALL_PROXY
  return env
}

/**
 * 记录子进程输出摘要。
 * @param db SQLite 数据仓库
 * @param sessionId session ID
 * @param category 日志类型
 * @param chunk 输出 chunk
 */
function recordProcessOutput(
  db: CcrDatabase,
  sessionId: string,
  category: string,
  chunk: Buffer | string,
): void {
  const text = Buffer.isBuffer(chunk)
    ? chunk.toString('utf8').slice(0, 8_000)
    : chunk.slice(0, 8_000)
  if (!text.trim()) {
    return
  }
  db.recordOperation(sessionId, {
    direction: 'route_internal',
    category,
    payload: { text },
  })
}
