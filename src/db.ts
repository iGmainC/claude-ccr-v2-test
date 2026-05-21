import { mkdirSync } from 'fs'
import { dirname, join } from 'path'
import { Database } from 'bun:sqlite'
import { isJsonObject, mergeJsonObject, parseJson, stringifyJson } from './json'
import type {
  ChatTimelineEvent,
  InternalEventRecord,
  JsonObject,
  StreamClientEvent,
  WorkerInternalEvent,
  WorkerStatus,
  WorkerVisibleEvent,
} from './types'

/** 默认 SQLite 文件位置。 */
const DEFAULT_DB_PATH = join(process.cwd(), 'data', 'ccr.sqlite')

/** client event 默认分页大小。 */
const DEFAULT_PAGE_SIZE = 100

/** session 恢复时的默认 metadata。 */
const DEFAULT_EXTERNAL_METADATA: JsonObject = {
  permission_mode: 'default',
  model: 'sonnet',
  pending_action: null,
  task_summary: null,
}

/** SQLite 原始行类型。 */
type Row = Record<string, unknown>

/**
 * 获取当前 ISO 时间。
 * @returns ISO 时间字符串
 */
export function nowIso(): string {
  return new Date().toISOString()
}

/**
 * 解析数据库路径。
 * @returns SQLite 文件绝对或相对路径
 */
function resolveDbPath(): string {
  return process.env.CCR_SQLITE_PATH || DEFAULT_DB_PATH
}

/**
 * 生成随机事件 ID。
 * @returns UUID 字符串
 */
function newEventId(): string {
  return crypto.randomUUID()
}

/**
 * 从 payload 中提取幂等 ID。
 * @param payload 事件 payload
 * @returns uuid 或新生成的 UUID
 */
function eventIdFromPayload(payload: JsonObject): string {
  return typeof payload.uuid === 'string' ? payload.uuid : newEventId()
}

/**
 * 将任意输入收敛成 JSON 对象。
 * @param value 输入值
 * @returns JSON 对象；非对象返回空对象
 */
function asJsonObject(value: unknown): JsonObject {
  return isJsonObject(value) ? value : {}
}

/** SQLite backed CCR 数据仓库。 */
export class CcrDatabase {
  private readonly db: Database

  constructor(path = resolveDbPath()) {
    // SQLite 文件所在目录必须先存在。
    mkdirSync(dirname(path), { recursive: true })
    this.db = new Database(path)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA foreign_keys = ON')
    this.migrate()
  }

  /** 初始化表结构和索引。 */
  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        worker_epoch INTEGER NOT NULL DEFAULT 0,
        worker_status TEXT NOT NULL DEFAULT 'idle',
        external_metadata TEXT NOT NULL DEFAULT '{}',
        requires_action_details TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_heartbeat_at TEXT
      );

      CREATE TABLE IF NOT EXISTS client_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        event_id TEXT NOT NULL UNIQUE,
        sequence_num INTEGER NOT NULL,
        event_type TEXT NOT NULL,
        source TEXT NOT NULL,
        payload TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        created_at TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS worker_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        event_id TEXT NOT NULL UNIQUE,
        worker_epoch INTEGER NOT NULL,
        event_type TEXT NOT NULL,
        payload TEXT NOT NULL,
        ephemeral INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS internal_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        event_id TEXT NOT NULL UNIQUE,
        worker_epoch INTEGER NOT NULL,
        event_type TEXT NOT NULL,
        payload TEXT NOT NULL,
        event_metadata TEXT,
        is_compaction INTEGER NOT NULL DEFAULT 0,
        agent_id TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS delivery_updates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        status TEXT NOT NULL,
        worker_epoch INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS operation_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        direction TEXT NOT NULL,
        category TEXT NOT NULL,
        event_id TEXT,
        agent_id TEXT,
        tool_name TEXT,
        tool_use_id TEXT,
        request_id TEXT,
        payload TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS session_store_files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        project_key TEXT NOT NULL,
        subpath TEXT NOT NULL,
        content TEXT NOT NULL,
        metadata TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(session_id, project_key, subpath),
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_client_events_session_sequence
        ON client_events(session_id, sequence_num);
      CREATE INDEX IF NOT EXISTS idx_worker_events_session_id
        ON worker_events(session_id, id);
      CREATE INDEX IF NOT EXISTS idx_internal_events_session_agent_id
        ON internal_events(session_id, agent_id, id);
      CREATE INDEX IF NOT EXISTS idx_operation_log_session_id
        ON operation_log(session_id, id);
    `)
  }

  /**
   * 确保 session 存在。
   * @param sessionId session ID
   */
  ensureSession(sessionId: string): void {
    const timestamp = nowIso()
    this.db
      .prepare(
        `INSERT OR IGNORE INTO sessions (
          id, worker_epoch, worker_status, external_metadata, created_at, updated_at
        ) VALUES (?, 0, 'idle', ?, ?, ?)`,
      )
      .run(
        sessionId,
        stringifyJson(DEFAULT_EXTERNAL_METADATA),
        timestamp,
        timestamp,
      )
  }

  /**
   * 注册 worker 并推进 epoch。
   * @param sessionId session ID
   * @returns 新 worker epoch
   */
  registerWorker(sessionId: string): number {
    this.ensureSession(sessionId)
    const row = this.db
      .prepare('SELECT worker_epoch FROM sessions WHERE id = ?')
      .get(sessionId) as Row
    const nextEpoch = Number(row.worker_epoch ?? 0) + 1
    this.db
      .prepare(
        `UPDATE sessions
         SET worker_epoch = ?, worker_status = 'idle', updated_at = ?
         WHERE id = ?`,
      )
      .run(nextEpoch, nowIso(), sessionId)
    return nextEpoch
  }

  /**
   * 校验 worker epoch。
   * @param sessionId session ID
   * @param epoch 请求携带的 epoch
   * @returns 是否是当前有效 worker
   */
  isCurrentEpoch(sessionId: string, epoch: number): boolean {
    const row = this.db
      .prepare('SELECT worker_epoch FROM sessions WHERE id = ?')
      .get(sessionId) as Row | null
    return Number(row?.worker_epoch ?? -1) === epoch
  }

  /**
   * 读取 worker 恢复状态。
   * @param sessionId session ID
   * @returns worker 响应对象
   */
  getWorkerSnapshot(sessionId: string): { external_metadata: JsonObject } {
    this.ensureSession(sessionId)
    const row = this.db
      .prepare('SELECT external_metadata FROM sessions WHERE id = ?')
      .get(sessionId) as Row
    const stored = parseJson<JsonObject>(
      String(row.external_metadata ?? '{}'),
      {},
    )
    return { external_metadata: { ...DEFAULT_EXTERNAL_METADATA, ...stored } }
  }

  /**
   * 更新 worker 状态和 metadata。
   * @param sessionId session ID
   * @param body PUT /worker body
   */
  updateWorker(sessionId: string, body: JsonObject): void {
    this.ensureSession(sessionId)
    const row = this.db
      .prepare(
        'SELECT external_metadata FROM sessions WHERE id = ?',
      )
      .get(sessionId) as Row
    const previous = parseJson<JsonObject>(
      String(row.external_metadata ?? '{}'),
      {},
    )
    const externalMetadata = asJsonObject(body.external_metadata)
    const mergedMetadata = mergeJsonObject(previous, externalMetadata)
    const status =
      typeof body.worker_status === 'string'
        ? (body.worker_status as WorkerStatus)
        : undefined
    const requiresAction = isJsonObject(body.requires_action_details)
      ? body.requires_action_details
      : null

    this.db
      .prepare(
        `UPDATE sessions
         SET worker_status = COALESCE(?, worker_status),
             external_metadata = ?,
             requires_action_details = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        status ?? null,
        stringifyJson(mergedMetadata),
        requiresAction ? stringifyJson(requiresAction) : null,
        nowIso(),
        sessionId,
      )

    this.recordOperation(sessionId, {
      direction: 'worker_to_route',
      category: status === 'requires_action' ? 'requires_action' : 'worker_state',
      payload: body,
      requestId:
        requiresAction && typeof requiresAction.request_id === 'string'
          ? requiresAction.request_id
          : undefined,
      toolName:
        requiresAction && typeof requiresAction.tool_name === 'string'
          ? requiresAction.tool_name
          : undefined,
      toolUseId:
        requiresAction && typeof requiresAction.tool_use_id === 'string'
          ? requiresAction.tool_use_id
          : undefined,
    })
  }

  /**
   * 记录 heartbeat。
   * @param sessionId session ID
   * @param epoch worker epoch
   */
  recordHeartbeat(sessionId: string, epoch: number): void {
    this.ensureSession(sessionId)
    this.db
      .prepare(
        `UPDATE sessions
         SET last_heartbeat_at = ?, updated_at = ?
         WHERE id = ? AND worker_epoch = ?`,
      )
      .run(nowIso(), nowIso(), sessionId, epoch)
  }

  /**
   * 插入 route 下发给 worker 的事件。
   * @param sessionId session ID
   * @param payload StructuredIO payload
   * @param options 事件选项
   * @returns 完整 stream client event
   */
  enqueueClientEvent(
    sessionId: string,
    payload: JsonObject,
    options: { eventType?: string; source?: string } = {},
  ): StreamClientEvent {
    this.ensureSession(sessionId)
    const sequenceRow = this.db
      .prepare(
        'SELECT COALESCE(MAX(sequence_num), 0) + 1 AS next_sequence FROM client_events WHERE session_id = ?',
      )
      .get(sessionId) as Row
    const sequenceNum = Number(sequenceRow.next_sequence)
    const eventType = options.eventType ?? String(payload.type ?? 'message')
    const eventId = newEventId()
    const createdAt = nowIso()

    this.db
      .prepare(
        `INSERT INTO client_events (
          session_id, event_id, sequence_num, event_type, source, payload, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sessionId,
        eventId,
        sequenceNum,
        eventType,
        options.source ?? 'route',
        stringifyJson(payload),
        createdAt,
      )

    const event = {
      event_id: eventId,
      sequence_num: sequenceNum,
      event_type: eventType,
      source: options.source ?? 'route',
      payload,
      created_at: createdAt,
    }

    this.recordOperation(sessionId, {
      direction: 'route_to_worker',
      category: eventType,
      eventId,
      payload,
    })

    return event
  }

  /**
   * 读取待 SSE 回放的 client events。
   * @param sessionId session ID
   * @param fromSequence 起始序号，不包含该序号
   * @returns 事件列表
   */
  listClientEvents(sessionId: string, fromSequence: number): StreamClientEvent[] {
    this.ensureSession(sessionId)
    const rows = this.db
      .prepare(
        `SELECT event_id, sequence_num, event_type, source, payload, created_at
         FROM client_events
         WHERE session_id = ? AND sequence_num > ?
         ORDER BY sequence_num ASC
         LIMIT ?`,
      )
      .all(sessionId, fromSequence, DEFAULT_PAGE_SIZE) as Row[]
    return rows.map(row => ({
      event_id: String(row.event_id),
      sequence_num: Number(row.sequence_num),
      event_type: String(row.event_type),
      source: String(row.source),
      payload: parseJson<JsonObject>(String(row.payload), {}),
      created_at: String(row.created_at),
    }))
  }

  /**
   * 查询前端 chat 时间线事件。
   * @param sessionId session ID
   * @param cursor worker_events 自增 ID 游标
   * @param limit 数量上限
   * @returns 按写入顺序排列的 Claude Code JSONL 事件
   */
  listChatTimelineEvents(
    sessionId: string,
    cursor = 0,
    limit = DEFAULT_PAGE_SIZE,
  ): ChatTimelineEvent[] {
    this.ensureSession(sessionId)
    const rows = this.db
      .prepare(
        `SELECT id, event_id, event_type, payload, ephemeral, created_at
         FROM worker_events
         WHERE session_id = ? AND id > ?
         ORDER BY id ASC
         LIMIT ?`,
      )
      .all(sessionId, cursor, Math.min(Math.max(limit, 1), 500)) as Row[]
    return rows.map(row => ({
      id: Number(row.id),
      event_id: String(row.event_id),
      event_type: String(row.event_type),
      payload: parseJson<JsonObject>(String(row.payload), {}),
      ephemeral: Number(row.ephemeral) === 1,
      created_at: String(row.created_at),
    }))
  }

  /**
   * 写入 worker 可见事件。
   * @param sessionId session ID
   * @param epoch worker epoch
   * @param events 事件列表
   */
  insertWorkerEvents(
    sessionId: string,
    epoch: number,
    events: WorkerVisibleEvent[],
  ): void {
    this.ensureSession(sessionId)
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO worker_events (
        session_id, event_id, worker_epoch, event_type, payload, ephemeral, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    const tx = this.db.transaction((items: WorkerVisibleEvent[]) => {
      for (const event of items) {
        const eventId = eventIdFromPayload(event.payload)
        const eventType = String(event.payload.type ?? 'unknown')
        insert.run(
          sessionId,
          eventId,
          epoch,
          eventType,
          stringifyJson(event.payload),
          event.ephemeral ? 1 : 0,
          nowIso(),
        )
        this.recordOperation(sessionId, {
          direction: 'worker_to_route',
          category: eventType,
          eventId,
          payload: event.payload,
          agentId:
            typeof event.payload.agent_id === 'string'
              ? event.payload.agent_id
              : undefined,
          toolUseId:
            typeof event.payload.tool_use_id === 'string'
              ? event.payload.tool_use_id
              : undefined,
          requestId:
            typeof event.payload.request_id === 'string'
              ? event.payload.request_id
              : undefined,
        })
      }
    })
    tx(events)
  }

  /**
   * 写入 worker 内部事件。
   * @param sessionId session ID
   * @param epoch worker epoch
   * @param events 内部事件列表
   */
  insertInternalEvents(
    sessionId: string,
    epoch: number,
    events: WorkerInternalEvent[],
  ): void {
    this.ensureSession(sessionId)
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO internal_events (
        session_id, event_id, worker_epoch, event_type, payload,
        event_metadata, is_compaction, agent_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    const tx = this.db.transaction((items: WorkerInternalEvent[]) => {
      for (const event of items) {
        const eventId = eventIdFromPayload(event.payload)
        const eventType = String(event.payload.type ?? 'unknown')
        insert.run(
          sessionId,
          eventId,
          epoch,
          eventType,
          stringifyJson(event.payload),
          event.event_metadata ? stringifyJson(event.event_metadata) : null,
          event.is_compaction ? 1 : 0,
          event.agent_id ?? null,
          nowIso(),
        )
        this.recordOperation(sessionId, {
          direction: 'worker_to_route',
          category: `internal:${eventType}`,
          eventId,
          agentId: event.agent_id,
          payload: event.payload,
        })
      }
    })
    tx(events)
  }

  /**
   * 查询 internal events，按 foreground/subagent 和 compaction 边界恢复。
   * @param sessionId session ID
   * @param options 查询选项
   * @returns 分页结果
   */
  listInternalEvents(
    sessionId: string,
    options: { subagents: boolean; cursor?: number; limit?: number },
  ): { data: InternalEventRecord[]; next_cursor: string | null } {
    this.ensureSession(sessionId)
    const limit = Math.min(Math.max(options.limit ?? DEFAULT_PAGE_SIZE, 1), 500)
    const cursor = options.cursor ?? 0
    const rows = options.subagents
      ? (this.db
          .prepare(
            `SELECT *
             FROM internal_events e
             WHERE e.session_id = ?
               AND e.agent_id IS NOT NULL
               AND e.id > ?
               AND e.id > COALESCE((
                 SELECT MAX(c.id)
                 FROM internal_events c
                 WHERE c.session_id = e.session_id
                   AND c.agent_id = e.agent_id
                   AND c.is_compaction = 1
               ), 0)
             ORDER BY e.id ASC
             LIMIT ?`,
          )
          .all(sessionId, cursor, limit + 1) as Row[])
      : (this.db
          .prepare(
            `SELECT *
             FROM internal_events e
             WHERE e.session_id = ?
               AND e.agent_id IS NULL
               AND e.id > ?
               AND e.id > COALESCE((
                 SELECT MAX(c.id)
                 FROM internal_events c
                 WHERE c.session_id = e.session_id
                   AND c.agent_id IS NULL
                   AND c.is_compaction = 1
               ), 0)
             ORDER BY e.id ASC
             LIMIT ?`,
          )
          .all(sessionId, cursor, limit + 1) as Row[])

    const pageRows = rows.slice(0, limit)
    const nextCursor =
      rows.length > limit ? String(pageRows[pageRows.length - 1]?.id) : null
    return {
      data: pageRows.map(row => this.toInternalEventRecord(row)),
      next_cursor: nextCursor,
    }
  }

  /**
   * 记录 delivery 状态。
   * @param sessionId session ID
   * @param epoch worker epoch
   * @param updates delivery 更新
   */
  insertDeliveryUpdates(
    sessionId: string,
    epoch: number,
    updates: Array<{ event_id: string; status: string }>,
  ): void {
    this.ensureSession(sessionId)
    const timestamp = nowIso()
    const insert = this.db.prepare(
      `INSERT INTO delivery_updates (
        session_id, event_id, status, worker_epoch, created_at
      ) VALUES (?, ?, ?, ?, ?)`,
    )
    const updateEvent = this.db.prepare(
      `UPDATE client_events
       SET status = ?
       WHERE session_id = ? AND event_id = ?`,
    )
    const tx = this.db.transaction(() => {
      for (const update of updates) {
        insert.run(sessionId, update.event_id, update.status, epoch, timestamp)
        updateEvent.run(update.status, sessionId, update.event_id)
        this.recordOperation(sessionId, {
          direction: 'worker_to_route',
          category: `delivery:${update.status}`,
          eventId: update.event_id,
          payload: update as unknown as JsonObject,
        })
      }
    })
    tx()
  }

  /**
   * 写入 sessionStore 文件。
   * @param sessionId session ID
   * @param projectKey 项目键
   * @param subpath 子路径
   * @param content 文件内容
   * @param metadata 元数据
   */
  writeSessionStoreFile(
    sessionId: string,
    projectKey: string,
    subpath: string,
    content: string,
    metadata?: JsonObject,
  ): void {
    this.ensureSession(sessionId)
    const timestamp = nowIso()
    this.db
      .prepare(
        `INSERT INTO session_store_files (
          session_id, project_key, subpath, content, metadata, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id, project_key, subpath)
        DO UPDATE SET content = excluded.content,
                      metadata = excluded.metadata,
                      updated_at = excluded.updated_at`,
      )
      .run(
        sessionId,
        projectKey,
        subpath,
        content,
        metadata ? stringifyJson(metadata) : null,
        timestamp,
        timestamp,
      )
  }

  /**
   * 读取 sessionStore 文件。
   * @param sessionId session ID
   * @param projectKey 项目键
   * @param subpath 子路径
   * @returns 文件记录；不存在返回 null
   */
  readSessionStoreFile(
    sessionId: string,
    projectKey: string,
    subpath: string,
  ): { content: string; metadata: JsonObject | null; updated_at: string } | null {
    this.ensureSession(sessionId)
    const row = this.db
      .prepare(
        `SELECT content, metadata, updated_at
         FROM session_store_files
         WHERE session_id = ? AND project_key = ? AND subpath = ?`,
      )
      .get(sessionId, projectKey, subpath) as Row | null
    if (!row) {
      return null
    }
    return {
      content: String(row.content),
      metadata: row.metadata
        ? parseJson<JsonObject>(String(row.metadata), {})
        : null,
      updated_at: String(row.updated_at),
    }
  }

  /**
   * 列出 sessionStore 文件。
   * @param sessionId session ID
   * @param projectKey 项目键
   * @param prefix 子路径前缀
   * @returns 文件列表
   */
  listSessionStoreFiles(
    sessionId: string,
    projectKey: string,
    prefix = '',
  ): Array<{ subpath: string; updated_at: string }> {
    this.ensureSession(sessionId)
    const rows = this.db
      .prepare(
        `SELECT subpath, updated_at
         FROM session_store_files
         WHERE session_id = ? AND project_key = ? AND subpath LIKE ?
         ORDER BY subpath ASC`,
      )
      .all(sessionId, projectKey, `${prefix}%`) as Row[]
    return rows.map(row => ({
      subpath: String(row.subpath),
      updated_at: String(row.updated_at),
    }))
  }

  /**
   * 删除 sessionStore 文件。
   * @param sessionId session ID
   * @param projectKey 项目键
   * @param subpath 子路径
   * @returns 是否删除了记录
   */
  deleteSessionStoreFile(
    sessionId: string,
    projectKey: string,
    subpath: string,
  ): boolean {
    this.ensureSession(sessionId)
    const result = this.db
      .prepare(
        `DELETE FROM session_store_files
         WHERE session_id = ? AND project_key = ? AND subpath = ?`,
      )
      .run(sessionId, projectKey, subpath)
    return result.changes > 0
  }

  /**
   * 查询 session 操作日志。
   * @param sessionId session ID
   * @param limit 数量上限
   * @returns 日志列表
   */
  listOperations(sessionId: string, limit = 200): Row[] {
    this.ensureSession(sessionId)
    return this.db
      .prepare(
        `SELECT *
         FROM operation_log
         WHERE session_id = ?
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(sessionId, limit) as Row[]
  }

  /**
   * 查询 session 摘要。
   * @param sessionId session ID
   * @returns session 当前状态
   */
  getSessionSummary(sessionId: string): Row | null {
    this.ensureSession(sessionId)
    return this.db
      .prepare('SELECT * FROM sessions WHERE id = ?')
      .get(sessionId) as Row | null
  }

  /**
   * 记录统一操作日志。
   * @param sessionId session ID
   * @param entry 日志内容
   */
  recordOperation(
    sessionId: string,
    entry: {
      direction: string
      category: string
      payload: JsonObject
      eventId?: string
      agentId?: string
      toolName?: string
      toolUseId?: string
      requestId?: string
    },
  ): void {
    this.db
      .prepare(
        `INSERT INTO operation_log (
          session_id, direction, category, event_id, agent_id,
          tool_name, tool_use_id, request_id, payload, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sessionId,
        entry.direction,
        entry.category,
        entry.eventId ?? null,
        entry.agentId ?? null,
        entry.toolName ?? null,
        entry.toolUseId ?? null,
        entry.requestId ?? null,
        stringifyJson(entry.payload),
        nowIso(),
      )
  }

  /**
   * 转换 internal_events 数据库行。
   * @param row SQLite 行
   * @returns CCR 响应项
   */
  private toInternalEventRecord(row: Row): InternalEventRecord {
    const agentId = row.agent_id ? String(row.agent_id) : undefined
    return {
      event_id: String(row.event_id),
      event_type: String(row.event_type),
      payload: parseJson<JsonObject>(String(row.payload), {}),
      event_metadata: row.event_metadata
        ? parseJson<JsonObject>(String(row.event_metadata), {})
        : null,
      is_compaction: Number(row.is_compaction) === 1,
      created_at: String(row.created_at),
      ...(agentId ? { agent_id: agentId } : {}),
    }
  }
}
