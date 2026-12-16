import type { ChatErrorInfo } from '../shared/chat-types.ts'

const asObject = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

const asString = (value: unknown): string => (typeof value === 'string' ? value : '')

const compactInline = (value: string, max = 96): string =>
  Array.from(value.replace(/\s+/g, ' ').trim()).slice(0, max).join('')

const capDetail = (raw: string): string => {
  if (Buffer.byteLength(raw, 'utf8') <= 8192) return raw
  let bytes = 0
  const kept: string[] = []
  for (const ch of raw) {
    const len = Buffer.byteLength(ch, 'utf8')
    if (bytes + len > 8192) break
    kept.push(ch)
    bytes += len
  }
  return kept.join('')
}

const parseJsonObject = (raw: string): Record<string, unknown> | null => {
  try {
    return asObject(JSON.parse(raw))
  } catch {
    return null
  }
}

const classifyImageError = (text: string): string => {
  if (
    /exceed|too large|max(?:imum)? allowed|dimension|5\s*mb|size limit|像素|尺寸|过大/.test(text)
  ) {
    return '图片尺寸或体积超出模型限制'
  }
  if (/not support|unsupported|cannot process|mime|不支持.*图/.test(text)) {
    return '当前模型或代理不支持图片输入'
  }
  if (
    /invalid|corrupt|decode|could not (?:read|process)|failed to (?:read|process)|无法读取/.test(
      text
    )
  ) {
    return '图片读取失败或格式无效'
  }
  return '图片输入处理失败'
}

const classifyErrorReason = (status: string, message: string): string => {
  const text = message.toLowerCase()
  if (/image|图片|multimodal|vision/.test(text)) return classifyImageError(text)
  if (
    /prompt is too long|context length|maximum context|context window|too many tokens/.test(text)
  ) {
    return '上下文长度超出模型限制'
  }
  if (status === '429' || /rate.?limit|quota|too many requests/.test(text)) {
    return '请求过于频繁，已被限流'
  }
  if (status === '529' || /overloaded/.test(text)) return '模型服务过载，请稍后重试'
  if (
    status === '401' ||
    status === '403' ||
    /unauthorized|forbidden|authentication|invalid.*api.?key|permission/.test(text)
  ) {
    return 'API 认证或权限失败'
  }
  if (/aborted|cancelled|canceled/.test(text)) return '请求已中止'
  if (/connection|network|timed? out|econnreset|socket|fetch failed/.test(text)) {
    return '网络连接中断或超时'
  }
  return compactInline(message, 96) || '请求失败'
}

const extractErrorPayloadMessage = (raw: string): string => {
  const jsonStart = raw.indexOf('{')
  if (jsonStart === -1) return ''
  const parsed = parseJsonObject(raw.slice(jsonStart))
  if (!parsed) return ''
  return asString(asObject(parsed.error)?.message) || asString(parsed.message)
}

export const summarizeChatError = (raw: string, source: 'api' | 'system'): ChatErrorInfo => {
  const detail = capDetail(raw.trim())
  const stripped = raw.replace(/^\s*API Error[:\s]*/i, '').trim()
  const status = source === 'api' ? (/\b([45]\d{2})\b/.exec(stripped.slice(0, 24))?.[1] ?? '') : ''
  const message = (extractErrorPayloadMessage(stripped) || stripped).trim()
  const reason = classifyErrorReason(status, message)
  let prefix = '错误'
  if (source === 'api') prefix = status ? `API 错误 ${status}` : 'API 错误'
  return { title: `${prefix} · ${reason}`, detail }
}
