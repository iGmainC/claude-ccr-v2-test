import { callRouteTool, listRouteTools } from './custom-tools'
import type { CcrDatabase } from './db'
import { getStringField, isJsonObject } from './json'
import type { ControlResponsePayload, JsonObject } from './types'

/** route 侧 MCP server 名。 */
const ROUTE_MCP_SERVER_NAME = 'ccr-route'

/**
 * 构造成功 control_response。
 * @param requestId control request ID
 * @param response 响应体
 * @returns StructuredIO control_response payload
 */
export function buildControlSuccess(
  requestId: string,
  response?: JsonObject,
): ControlResponsePayload {
  return {
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: requestId,
      response,
    },
  }
}

/**
 * 构造失败 control_response。
 * @param requestId control request ID
 * @param error 错误信息
 * @returns StructuredIO control_response payload
 */
export function buildControlError(
  requestId: string,
  error: string,
): ControlResponsePayload {
  return {
    type: 'control_response',
    response: {
      subtype: 'error',
      request_id: requestId,
      error,
    },
  }
}

/**
 * 处理 worker 写出的 control_request。
 * @param db SQLite 数据仓库
 * @param sessionId session ID
 * @param payload control_request payload
 * @returns 是否已经自动响应
 */
export async function handleControlRequest(
  db: CcrDatabase,
  sessionId: string,
  payload: JsonObject,
): Promise<boolean> {
  const requestId = getStringField(payload, 'request_id')
  const request = isJsonObject(payload.request) ? payload.request : undefined
  const subtype = request ? getStringField(request, 'subtype') : undefined
  if (!requestId || !request || !subtype) {
    return false
  }

  db.recordOperation(sessionId, {
    direction: 'worker_to_route',
    category: `control_request:${subtype}`,
    requestId,
    toolName: getStringField(request, 'tool_name'),
    toolUseId: getStringField(request, 'tool_use_id'),
    agentId: getStringField(request, 'agent_id'),
    payload,
  })

  if (subtype === 'mcp_message') {
    const response = await handleMcpMessage(db, sessionId, request)
    db.enqueueClientEvent(sessionId, buildControlSuccess(requestId, response), {
      eventType: 'control_response',
      source: 'route-control',
    })
    return true
  }

  if (subtype === 'hook_callback') {
    // hook callback 没有 route 侧实现时返回空对象，避免 Claude Code 永久等待。
    db.enqueueClientEvent(sessionId, buildControlSuccess(requestId, {}), {
      eventType: 'control_response',
      source: 'route-control',
    })
    return true
  }

  if (subtype === 'elicitation') {
    // route 能感知用户询问交互；默认取消，外部可用 control-response API 覆盖。
    db.enqueueClientEvent(
      sessionId,
      buildControlSuccess(requestId, { action: 'cancel' }),
      { eventType: 'control_response', source: 'route-control' },
    )
    return true
  }

  if (subtype === 'can_use_tool' && process.env.CCR_AUTO_ALLOW_PERMISSIONS === '1') {
    const toolInput = isJsonObject(request.input) ? request.input : {}
    db.enqueueClientEvent(
      sessionId,
      buildControlSuccess(requestId, {
        behavior: 'allow',
        // Claude Code 2.1.120 的权限 schema 要求 allow 响应必须带 updatedInput。
        updatedInput: toolInput,
        message: 'Allowed by CCR route auto permission mode.',
        toolUseID: getStringField(request, 'tool_use_id') ?? '',
      }),
      { eventType: 'control_response', source: 'route-control' },
    )
    return true
  }

  // 其他 control_request 先只记录，等待外部显式响应。
  return false
}

/**
 * 处理 MCP JSON-RPC 消息。
 * @param db SQLite 数据仓库
 * @param sessionId session ID
 * @param request control request inner
 * @returns control_response.response 所需对象
 */
async function handleMcpMessage(
  db: CcrDatabase,
  sessionId: string,
  request: JsonObject,
): Promise<JsonObject> {
  const message = isJsonObject(request.message) ? request.message : {}
  const method = getStringField(message, 'method')
  const id = message.id ?? null

  // 只处理 route 自己声明的 MCP server；其他 server 留给外部 host。
  const serverName = getStringField(request, 'server_name')
  if (serverName && serverName !== ROUTE_MCP_SERVER_NAME) {
    return {
      mcp_response: {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Unhandled MCP server: ${serverName}` },
      },
    }
  }

  if (method === 'initialize') {
    return {
      mcp_response: {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: ROUTE_MCP_SERVER_NAME, version: '0.1.0' },
        },
      },
    }
  }

  if (method === 'tools/list') {
    return {
      mcp_response: {
        jsonrpc: '2.0',
        id,
        result: { tools: listRouteTools() },
      },
    }
  }

  if (method === 'notifications/initialized') {
    // MCP initialized 是 notification，route 返回空结果以满足 CCR control_response 结构。
    return {
      mcp_response: {
        jsonrpc: '2.0',
        id,
        result: {},
      },
    }
  }

  if (method === 'tools/call') {
    const params = isJsonObject(message.params) ? message.params : {}
    const name = getStringField(params, 'name') ?? ''
    const args = isJsonObject(params.arguments) ? params.arguments : {}
    const result = await callRouteTool(name, args, { sessionId, db })
    return {
      mcp_response: {
        jsonrpc: '2.0',
        id,
        result,
      },
    }
  }

  return {
    mcp_response: {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Unknown route MCP method: ${method}` },
    },
  }
}
