/** JSON 基础值。 */
export type JsonPrimitive = string | number | boolean | null

/** 可持久化到 SQLite 的 JSON 结构。 */
export type JsonValue =
  | JsonPrimitive
  | JsonValue[]
  | { [key: string]: JsonValue }

/** 任意 JSON 对象。 */
export type JsonObject = { [key: string]: JsonValue }

/** CCR worker 状态值。 */
export type WorkerStatus = 'idle' | 'running' | 'requires_action'

/** CCR v2 下发给 Claude Code worker 的事件。 */
export type StreamClientEvent = {
  /** 服务端生成的事件 ID，用于 delivery 回报。 */
  event_id: string
  /** 单 session 内递增序号，用于 SSE resume。 */
  sequence_num: number
  /** 事件类型；通常等于 payload.type。 */
  event_type: string
  /** 事件来源，便于排查是用户、route 工具还是管理 API 注入。 */
  source: string
  /** Claude Code StructuredIO 能识别的原始 payload。 */
  payload: JsonObject
  /** 事件创建时间。 */
  created_at: string
}

/** worker 写入的可见事件。 */
export type WorkerVisibleEvent = {
  /** Claude Code stdout message 原始结构。 */
  payload: JsonObject
  /** 流式临时事件标记。 */
  ephemeral?: boolean
}

/** 前端 chat 时间线事件。 */
export type ChatTimelineEvent = {
  /** 数据库内单调递增 ID，用作 SSE resume cursor。 */
  id: number
  /** 事件唯一 ID。 */
  event_id: string
  /** 事件类型，通常对应 Claude Code JSONL 的 type。 */
  event_type: string
  /** 原始 Claude Code JSONL payload。 */
  payload: JsonObject
  /** 是否为临时流式事件。 */
  ephemeral: boolean
  /** 事件创建时间。 */
  created_at: string
}

/** worker 写入的内部事件。 */
export type WorkerInternalEvent = {
  /** transcript / compaction / resume 等内部 payload。 */
  payload: JsonObject
  /** 是否是 compaction 边界。 */
  is_compaction?: boolean
  /** 子 agent 标识；为空表示 foreground agent。 */
  agent_id?: string
  /** 附加事件元数据。 */
  event_metadata?: JsonObject | null
}

/** GET /worker/internal-events 返回项。 */
export type InternalEventRecord = {
  /** 内部自增 ID 字符串化后的稳定事件 ID。 */
  event_id: string
  /** payload.type。 */
  event_type: string
  /** 原始内部事件 payload。 */
  payload: JsonObject
  /** 可选元数据。 */
  event_metadata: JsonObject | null
  /** 是否是 compaction 边界。 */
  is_compaction: boolean
  /** 写入时间。 */
  created_at: string
  /** 子 agent 标识；foreground 事件不带该字段。 */
  agent_id?: string
}

/** route 侧 control response 结果。 */
export type ControlResponsePayload = {
  /** 固定为 control_response，供 StructuredIO 解析。 */
  type: 'control_response'
  /** Claude Code control response 内层结构。 */
  response:
    | {
        subtype: 'success'
        request_id: string
        response?: JsonObject
      }
    | {
        subtype: 'error'
        request_id: string
        error: string
      }
}
