import type { CcrDatabase } from './db'
import { isJsonObject } from './json'
import type { JsonObject } from './types'

/** route 侧工具执行上下文。 */
export type RouteToolContext = {
  /** 当前 CCR session ID。 */
  sessionId: string
  /** SQLite 数据仓库。 */
  db: CcrDatabase
}

/** route 侧工具定义。 */
export type RouteToolDefinition = {
  /** 工具名，对外暴露给 MCP tools/list。 */
  name: string
  /** 工具描述。 */
  description: string
  /** MCP inputSchema。 */
  inputSchema: JsonObject
  /** 工具执行函数。 */
  call: (input: JsonObject, context: RouteToolContext) => Promise<string>
}

/** route 侧内置工具列表。 */
const routeTools: RouteToolDefinition[] = [
  {
    name: 'ccr_echo',
    description: 'Echo input text from the CCR route process.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
      },
      required: ['text'],
    },
    async call(input) {
      // 只回显文本，避免 route 侧工具默认具备高风险能力。
      return String(input.text ?? '')
    },
  },
  {
    name: 'ccr_now',
    description: 'Return current server time from the CCR route process.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    async call() {
      return new Date().toISOString()
    },
  },
  {
    name: 'ccr_session_summary',
    description: 'Return the persisted CCR session summary from SQLite.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    async call(_input, context) {
      const summary = context.db.getSessionSummary(context.sessionId)
      return JSON.stringify(summary ?? {}, null, 2)
    },
  },
]

/**
 * 列出 route 侧工具。
 * @returns MCP tool definition 列表
 */
export function listRouteTools(): JsonObject[] {
  return routeTools.map(tool => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  }))
}

/**
 * 执行 route 侧工具。
 * @param name 工具名
 * @param input 工具输入
 * @param context 执行上下文
 * @returns MCP CallToolResult 形状
 */
export async function callRouteTool(
  name: string,
  input: unknown,
  context: RouteToolContext,
): Promise<JsonObject> {
  const tool = routeTools.find(item => item.name === name)
  if (!tool) {
    return {
      content: [{ type: 'text', text: `Unknown route tool: ${name}` }],
      isError: true,
    }
  }

  try {
    const text = await tool.call(isJsonObject(input) ? input : {}, context)
    return { content: [{ type: 'text', text }] }
  } catch (error) {
    return {
      content: [{ type: 'text', text: `Route tool failed: ${String(error)}` }],
      isError: true,
    }
  }
}

