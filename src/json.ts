import type { JsonObject, JsonValue } from './types'

/**
 * 安全解析 JSON 字符串。
 * @param raw JSON 字符串
 * @param fallback 解析失败时返回的默认值
 * @returns 解析后的值
 */
export function parseJson<T extends JsonValue>(raw: string | null, fallback: T): T {
  if (!raw) {
    return fallback
  }

  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

/**
 * 序列化 JSON 值。
 * @param value 可持久化 JSON 值
 * @returns JSON 字符串
 */
export function stringifyJson(value: JsonValue): string {
  return JSON.stringify(value)
}

/**
 * 判断输入是否是普通 JSON 对象。
 * @param value 待判断值
 * @returns 是否为非数组对象
 */
export function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 从对象里安全读取字符串字段。
 * @param value JSON 对象
 * @param key 字段名
 * @returns 字符串值；不存在时返回 undefined
 */
export function getStringField(
  value: Record<string, unknown>,
  key: string,
): string | undefined {
  const field = value[key]
  return typeof field === 'string' ? field : undefined
}

/**
 * 单层 merge patch，用于 CCR external_metadata。
 * @param base 已持久化对象
 * @param patch 新 patch
 * @returns 合并后的对象
 */
export function mergeJsonObject(
  base: JsonObject,
  patch: JsonObject | undefined,
): JsonObject {
  if (!patch) {
    return base
  }

  // 保留 null，表达“清空该字段”；这比删除字段更贴近 CCR 恢复语义。
  return { ...base, ...patch }
}

