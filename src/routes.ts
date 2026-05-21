import { Hono } from 'hono'
import { stream } from 'hono/streaming'
import {
  enqueueChatInput,
  isChatWorkerRunning,
  normalizeChatRequest,
  startChatWorker,
  stopChatWorker,
} from './chat'
import { buildControlError, buildControlSuccess, handleControlRequest } from './control'
import { listRouteTools } from './custom-tools'
import type { CcrDatabase } from './db'
import { getStringField, isJsonObject } from './json'
import type {
  JsonObject,
  WorkerInternalEvent,
  WorkerVisibleEvent,
} from './types'

/** SSE 空闲心跳间隔，单位毫秒；低于 Claude Code 本地约 12 秒空闲断连阈值。 */
const SSE_HEARTBEAT_INTERVAL_MS = 5_000

/** SSE backlog 轮询间隔，单位毫秒。 */
const SSE_POLL_INTERVAL_MS = 500

/**
 * 从请求 body 读取 JSON 对象。
 * @param request Request 对象
 * @returns JSON 对象；非法 JSON 返回空对象
 */
async function readJsonObject(request: Request): Promise<JsonObject> {
  const parsed = await request.json().catch(() => ({}))
  return isJsonObject(parsed) ? parsed : {}
}

/**
 * 从 body 中读取 worker_epoch。
 * @param body 请求 body
 * @returns epoch；缺失时为 NaN
 */
function readWorkerEpoch(body: JsonObject): number {
  return typeof body.worker_epoch === 'number'
    ? body.worker_epoch
    : Number(body.worker_epoch)
}

/**
 * 格式化 SSE frame。
 * @param sequenceNum SSE id
 * @param eventName SSE event 名
 * @param data data payload
 * @returns SSE 文本帧
 */
function formatSseFrame(
  sequenceNum: number,
  eventName: string,
  data: JsonObject,
): string {
  return `id: ${sequenceNum}\nevent: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`
}

/**
 * 获取 chat 创建 worker 时使用的 CCR base path。
 * @param body chat 请求 body
 * @returns 不带尾部斜杠的 CCR base path
 */
function readCcrBasePath(body: JsonObject): string {
  const raw =
    getStringField(body, 'ccr_base_path') ??
    process.env.CCR_PUBLIC_BASE_PATH ??
    '/v1/code'
  return raw.startsWith('/') ? raw.replace(/\/$/, '') : '/v1/code'
}

/**
 * 将兼容前缀请求转发到内部 /v1/code 路由。
 * @param request 原始请求
 * @returns 重写后的请求
 */
function rewriteCcrAliasRequest(request: Request): Request {
  const url = new URL(request.url)
  url.pathname = url.pathname.replace(/^\/ccr\/v1/, '/v1/code')
  return new Request(url, request)
}

/**
 * 挂载 CCR v2 route。
 * @param app Hono app
 * @param db SQLite 数据仓库
 */
export function mountRoutes(app: Hono, db: CcrDatabase): void {
  app.get('/', c => c.text('Claude CCR v2 SQLite service'))

  app.all('/ccr/v1/*', c => {
    // Claude Code 只要求 sdkUrl 后能派生 /worker/*，前缀可由业务侧自定义。
    return app.fetch(rewriteCcrAliasRequest(c.req.raw))
  })

  app.post('/v1/chat', async c => {
    const body = await readJsonObject(c.req.raw)
    const request = normalizeChatRequest(body)
    const cursor = Number(body.cursor ?? 0)
    const origin = new URL(c.req.url).origin
    const sdkUrl = `${origin}${readCcrBasePath(body)}/sessions/${request.sessionId}`

    if (request.messages.length === 0) {
      return c.json({ error: 'message or messages is required' }, 400)
    }
    if (isChatWorkerRunning(request.sessionId)) {
      return c.json({ error: 'chat worker already running' }, 409)
    }

    enqueueChatInput(db, request)
    startChatWorker(db, request.sessionId, sdkUrl, request.options)

    return stream(c, async output => {
      let closed = false
      let timelineCursor = Number.isNaN(cursor) ? 0 : cursor
      let lastHeartbeatAt = Date.now()
      let sawResult = false

      await output.write(
        `event: session\ndata: ${JSON.stringify({
          session_id: request.sessionId,
          cursor: timelineCursor,
        })}\n\n`,
      )

      const close = () => {
        closed = true
      }
      c.req.raw.signal.addEventListener('abort', close, { once: true })

      try {
        while (!closed) {
          const events = db.listChatTimelineEvents(request.sessionId, timelineCursor)
          for (const event of events) {
            await output.write(
              `id: ${event.id}\nevent: timeline\ndata: ${JSON.stringify({
                session_id: request.sessionId,
                event,
              })}\n\n`,
            )
            timelineCursor = Math.max(timelineCursor, event.id)
            if (event.event_type === 'result') {
              sawResult = true
            }
          }

          if (sawResult) {
            stopChatWorker(request.sessionId, 'result')
            await output.write(
              `event: done\ndata: ${JSON.stringify({
                session_id: request.sessionId,
                cursor: timelineCursor,
                reason: 'result',
              })}\n\n`,
            )
            break
          }

          if (!isChatWorkerRunning(request.sessionId)) {
            await output.write(
              `event: done\ndata: ${JSON.stringify({
                session_id: request.sessionId,
                cursor: timelineCursor,
                reason: 'worker_exit',
              })}\n\n`,
            )
            break
          }

          if (Date.now() - lastHeartbeatAt >= SSE_HEARTBEAT_INTERVAL_MS) {
            await output.write(': heartbeat\n\n')
            lastHeartbeatAt = Date.now()
          }
          await output.sleep(SSE_POLL_INTERVAL_MS)
        }
      } finally {
        c.req.raw.signal.removeEventListener('abort', close)
        if (!sawResult) {
          stopChatWorker(request.sessionId, 'client_closed')
        }
      }
    })
  })

  app.get('/v1/chat/sessions/:sessionId', c => {
    const sessionId = c.req.param('sessionId')
    const cursor = Number(c.req.query('cursor') ?? 0)
    const limit = Number(c.req.query('limit') ?? 200)
    return c.json({
      session: db.getSessionSummary(sessionId),
      running: isChatWorkerRunning(sessionId),
      timeline: db.listChatTimelineEvents(
        sessionId,
        Number.isNaN(cursor) ? 0 : cursor,
        Number.isNaN(limit) ? 200 : limit,
      ),
      internal: db.listInternalEvents(sessionId, {
        subagents: false,
        cursor: 0,
        limit: 500,
      }).data,
      subagent_internal: db.listInternalEvents(sessionId, {
        subagents: true,
        cursor: 0,
        limit: 500,
      }).data,
    })
  })

  app.post('/v1/code/sessions/:sessionId/worker/register', c => {
    const workerEpoch = db.registerWorker(c.req.param('sessionId'))
    return c.json({ worker_epoch: workerEpoch })
  })

  app.get('/v1/code/sessions/:sessionId/worker/events/stream', c => {
    const sessionId = c.req.param('sessionId')
    const querySequence = Number(c.req.query('from_sequence_num') ?? 0)
    const lastEventId = Number(c.req.header('Last-Event-ID') ?? 0)
    let fromSequence = Math.max(querySequence, lastEventId, 0)
    db.ensureSession(sessionId)

    return stream(c, async output => {
      let closed = false
      let lastHeartbeatAt = Date.now()

      // 初始注释帧让 Claude Code 立即确认 SSE 连接有效。
      await output.write(': ccr sqlite stream ready\n\n')

      const close = () => {
        closed = true
      }
      c.req.raw.signal.addEventListener('abort', close, { once: true })

      try {
        while (!closed) {
          const events = db.listClientEvents(sessionId, fromSequence)
          if (events.length === 0) {
            if (Date.now() - lastHeartbeatAt >= SSE_HEARTBEAT_INTERVAL_MS) {
              await output.write(': heartbeat\n\n')
              lastHeartbeatAt = Date.now()
            }
            await output.sleep(SSE_POLL_INTERVAL_MS)
            continue
          }

          for (const event of events) {
            await output.write(
              formatSseFrame(event.sequence_num, 'client_event', event),
            )
            fromSequence = Math.max(fromSequence, event.sequence_num)
          }

          // 小睡避免 backlog 被清空后进入热循环。
          await output.sleep(SSE_POLL_INTERVAL_MS)
        }
      } finally {
        c.req.raw.signal.removeEventListener('abort', close)
      }
    })
  })

  app.post('/v1/code/sessions/:sessionId/worker/events', async c => {
    const sessionId = c.req.param('sessionId')
    const body = await readJsonObject(c.req.raw)
    const workerEpoch = readWorkerEpoch(body)
    if (!db.isCurrentEpoch(sessionId, workerEpoch)) {
      return c.json({ error: 'worker_epoch mismatch' }, 409)
    }

    const events = Array.isArray(body.events)
      ? (body.events.filter(isJsonObject) as WorkerVisibleEvent[])
      : []
    db.insertWorkerEvents(sessionId, workerEpoch, events)

    for (const event of events) {
      const payload = isJsonObject(event.payload) ? event.payload : {}
      if (payload.type === 'control_request') {
        await handleControlRequest(db, sessionId, payload)
      }
    }

    return c.json({ ok: true })
  })

  app.post('/v1/code/sessions/:sessionId/worker/internal-events', async c => {
    const sessionId = c.req.param('sessionId')
    const body = await readJsonObject(c.req.raw)
    const workerEpoch = readWorkerEpoch(body)
    if (!db.isCurrentEpoch(sessionId, workerEpoch)) {
      return c.json({ error: 'worker_epoch mismatch' }, 409)
    }

    const events = Array.isArray(body.events)
      ? (body.events.filter(isJsonObject) as WorkerInternalEvent[])
      : []
    db.insertInternalEvents(sessionId, workerEpoch, events)
    return c.json({ ok: true })
  })

  app.get('/v1/code/sessions/:sessionId/worker/internal-events', c => {
    const sessionId = c.req.param('sessionId')
    const subagents = c.req.query('subagents') === 'true'
    const cursor = Number(c.req.query('cursor') ?? 0)
    return c.json(
      db.listInternalEvents(sessionId, {
        subagents,
        cursor: Number.isNaN(cursor) ? 0 : cursor,
      }),
    )
  })

  app.post('/v1/code/sessions/:sessionId/worker/events/delivery', async c => {
    const sessionId = c.req.param('sessionId')
    const body = await readJsonObject(c.req.raw)
    const workerEpoch = readWorkerEpoch(body)
    if (!db.isCurrentEpoch(sessionId, workerEpoch)) {
      return c.json({ error: 'worker_epoch mismatch' }, 409)
    }

    const updates = Array.isArray(body.updates)
      ? body.updates.filter(isJsonObject).map(update => ({
          event_id: getStringField(update, 'event_id') ?? '',
          status: getStringField(update, 'status') ?? 'unknown',
        }))
      : []
    db.insertDeliveryUpdates(sessionId, workerEpoch, updates)
    return c.json({ ok: true })
  })

  app.put('/v1/code/sessions/:sessionId/worker', async c => {
    const sessionId = c.req.param('sessionId')
    const body = await readJsonObject(c.req.raw)
    const workerEpoch = readWorkerEpoch(body)
    if (!db.isCurrentEpoch(sessionId, workerEpoch)) {
      return c.json({ error: 'worker_epoch mismatch' }, 409)
    }

    db.updateWorker(sessionId, body)
    return c.json({ ok: true })
  })

  app.get('/v1/code/sessions/:sessionId/worker', c => {
    const sessionId = c.req.param('sessionId')
    return c.json({ worker: db.getWorkerSnapshot(sessionId) })
  })

  app.post('/v1/code/sessions/:sessionId/worker/heartbeat', async c => {
    const sessionId = c.req.param('sessionId')
    const body = await readJsonObject(c.req.raw)
    const workerEpoch = readWorkerEpoch(body)
    if (!db.isCurrentEpoch(sessionId, workerEpoch)) {
      return c.json({ error: 'worker_epoch mismatch' }, 409)
    }

    db.recordHeartbeat(sessionId, workerEpoch)
    return c.json({ ok: true })
  })

  app.post('/v1/code/sessions/:sessionId/client-events', async c => {
    const body = await readJsonObject(c.req.raw)
    const payload = isJsonObject(body.payload) ? body.payload : body
    const event = db.enqueueClientEvent(c.req.param('sessionId'), payload, {
      eventType: getStringField(body, 'event_type') ?? getStringField(payload, 'type'),
      source: getStringField(body, 'source') ?? 'admin-api',
    })
    return c.json({ ok: true, event })
  })

  app.post('/v1/code/sessions/:sessionId/control-responses', async c => {
    const sessionId = c.req.param('sessionId')
    const body = await readJsonObject(c.req.raw)
    const requestId = getStringField(body, 'request_id')
    if (!requestId) {
      return c.json({ error: 'request_id is required' }, 400)
    }

    const payload = getStringField(body, 'error')
      ? buildControlError(requestId, getStringField(body, 'error') ?? 'error')
      : buildControlSuccess(
          requestId,
          isJsonObject(body.response) ? body.response : {},
        )
    const event = db.enqueueClientEvent(sessionId, payload, {
      eventType: 'control_response',
      source: 'admin-api',
    })
    return c.json({ ok: true, event })
  })

  app.get('/v1/code/sessions/:sessionId/operations', c => {
    const limit = Number(c.req.query('limit') ?? 200)
    return c.json({
      data: db.listOperations(
        c.req.param('sessionId'),
        Number.isNaN(limit) ? 200 : limit,
      ),
    })
  })

  app.get('/v1/code/sessions/:sessionId/summary', c => {
    return c.json({ session: db.getSessionSummary(c.req.param('sessionId')) })
  })

  app.get('/v1/code/route-tools', c => {
    return c.json({ server_name: 'ccr-route', tools: listRouteTools() })
  })

  app.post('/v1/code/sessions/:sessionId/session-store/write', async c => {
    const body = await readJsonObject(c.req.raw)
    const projectKey = getStringField(body, 'project_key')
    const subpath = getStringField(body, 'subpath')
    if (!projectKey || !subpath || typeof body.content !== 'string') {
      return c.json({ error: 'project_key, subpath and content are required' }, 400)
    }

    db.writeSessionStoreFile(
      c.req.param('sessionId'),
      projectKey,
      subpath,
      body.content,
      isJsonObject(body.metadata) ? body.metadata : undefined,
    )
    return c.json({ ok: true })
  })

  app.post('/v1/code/sessions/:sessionId/session-store/read', async c => {
    const body = await readJsonObject(c.req.raw)
    const projectKey = getStringField(body, 'project_key')
    const subpath = getStringField(body, 'subpath')
    if (!projectKey || !subpath) {
      return c.json({ error: 'project_key and subpath are required' }, 400)
    }

    const file = db.readSessionStoreFile(c.req.param('sessionId'), projectKey, subpath)
    return file ? c.json({ file }) : c.json({ error: 'not found' }, 404)
  })

  app.get('/v1/code/sessions/:sessionId/session-store/list', c => {
    const projectKey = c.req.query('project_key')
    if (!projectKey) {
      return c.json({ error: 'project_key is required' }, 400)
    }

    return c.json({
      files: db.listSessionStoreFiles(
        c.req.param('sessionId'),
        projectKey,
        c.req.query('prefix') ?? '',
      ),
    })
  })

  app.post('/v1/code/sessions/:sessionId/session-store/delete', async c => {
    const body = await readJsonObject(c.req.raw)
    const projectKey = getStringField(body, 'project_key')
    const subpath = getStringField(body, 'subpath')
    if (!projectKey || !subpath) {
      return c.json({ error: 'project_key and subpath are required' }, 400)
    }

    return c.json({
      ok: db.deleteSessionStoreFile(c.req.param('sessionId'), projectKey, subpath),
    })
  })
}
