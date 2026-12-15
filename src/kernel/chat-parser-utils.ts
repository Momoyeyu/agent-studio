import { createHash } from 'node:crypto'
import type { ChatItemKind, ChatToolCallInfo } from '../shared/chat-types.ts'

export const MAX_LINE_BYTES = 512 * 1024
export const MAX_PARTIAL_BYTES = 256 * 1024
export const MAX_FIELD_BYTES = 32 * 1024
export const MAX_OUTPUT_LINES = 200
export const READ_WINDOW_BYTES = 2 * 1024 * 1024
export const GEMINI_DOC_WINDOW_BYTES = 8 * 1024 * 1024

export interface ParsedChatItem {
  sourceId: string
  kind: ChatItemKind
  created_at: number | null
  text: string
  tool?: ChatToolCallInfo
  toolUseId?: string
  isToolResult?: boolean
  stepGroup?: boolean
  truncated?: boolean
  original_bytes?: number
}

export interface ChatBrandParser {
  parseLine: (line: string) => ParsedChatItem[]
  parseDocument?: (text: string) => ParsedChatItem[]
}

export type JsonObject = Record<string, unknown>

export const asObject = (value: unknown): JsonObject | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonObject)
    : null

export const asString = (value: unknown): string => (typeof value === 'string' ? value : '')

export const parseTimestamp = (value: unknown): number | null => {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e11 ? Math.round(value * 1000) : Math.round(value)
  }
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? ms : null
  }
  return null
}

export const hashId = (value: string): string =>
  createHash('sha1').update(value).digest('hex').slice(0, 16)

export const safeJsonParse = (line: string): JsonObject | null => {
  try {
    return asObject(JSON.parse(line))
  } catch {
    return null
  }
}

export const utf8Slice = (text: string, maxBytes: number, fromEnd = false): string => {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let bytes = 0
  const chars = fromEnd ? Array.from(text).reverse() : Array.from(text)
  const kept: string[] = []
  for (const ch of chars) {
    const len = Buffer.byteLength(ch, 'utf8')
    if (bytes + len > maxBytes) break
    kept.push(ch)
    bytes += len
  }
  return fromEnd ? kept.reverse().join('') : kept.join('')
}

export const capField = (
  raw: string,
  maxBytes = MAX_FIELD_BYTES
): { text: string; truncated: boolean; originalBytes: number } => {
  const originalBytes = Buffer.byteLength(raw, 'utf8')
  if (originalBytes <= maxBytes) return { text: raw, truncated: false, originalBytes }
  return {
    text: `${utf8Slice(raw, maxBytes)}\n…[内容过长已截断]`,
    truncated: true,
    originalBytes,
  }
}

export const tailLines = (raw: string, maxLines = MAX_OUTPUT_LINES): string => {
  const capped = utf8Slice(raw.replace(/\r\n?/g, '\n'), MAX_FIELD_BYTES, true)
  const lines = capped.split('\n')
  return lines.length > maxLines ? lines.slice(-maxLines).join('\n') : capped
}

const STUDIO_ENVELOPE_RE = /<studio-message\b([^>]*)>([\s\S]*?)<\/studio-message>/i
const CLI_NOISE_RE =
  /<(?:command-message|command-name|command-args|local-command-stdout|local-command-caveat)\b[^>]*>[\s\S]*?<\/(?:command-message|command-name|command-args|local-command-stdout|local-command-caveat)>/gi

export const cleanUserText = (raw: string): { kind: 'user' | 'system'; text: string } | null => {
  const studio = STUDIO_ENVELOPE_RE.exec(raw)
  if (studio) {
    const attrs = studio[1] ?? ''
    const from = /\bfrom="([^"]*)"/i.exec(attrs)?.[1] || 'Agent'
    const body = (studio[2] ?? '').replace(/\s+/g, ' ').trim()
    return { kind: 'system', text: `消息投递（${from}）：${utf8Slice(body, 600)}` }
  }
  const cleaned = raw
    .replace(/<environment_context\b[^>]*>[\s\S]*?<\/environment_context>/gi, '')
    .replace(/<user_instructions\b[^>]*>[\s\S]*?<\/user_instructions>/gi, '')
    .replace(CLI_NOISE_RE, '')
    .trim()
  if (!cleaned) return null
  if (/^<(?:local-command|command-)/.test(cleaned)) return null
  return { kind: 'user', text: cleaned }
}

const compactInline = (value: string, max = 180): string =>
  utf8Slice(value.replace(/\s+/g, ' ').trim(), max)

export const summarizeTool = (name: string, input: JsonObject | null): string => {
  const file = asString(input?.file_path) || asString(input?.path) || asString(input?.notebook_path)
  const cmd = asString(input?.command)
  const desc = asString(input?.description)
  const pattern = asString(input?.pattern) || asString(input?.query) || asString(input?.url)
  const target = file || (cmd ? compactInline(cmd, 120) : '') || pattern || desc
  return target ? `${name} ${compactInline(target, 160)}` : name
}

const diffExcerpt = (oldText: string, newText: string): string => {
  const minus = oldText
    .split('\n')
    .slice(0, 60)
    .map((l) => `- ${l}`)
    .join('\n')
  const plus = newText
    .split('\n')
    .slice(0, 60)
    .map((l) => `+ ${l}`)
    .join('\n')
  return [minus, plus].filter(Boolean).join('\n')
}

export const toolInputExcerpt = (input: JsonObject | null): string | undefined => {
  if (!input) return undefined
  const oldText = asString(input.old_string)
  const newText = asString(input.new_string)
  if (oldText || newText) return utf8Slice(diffExcerpt(oldText, newText), 8192)
  const content = asString(input.content)
  if (content) return utf8Slice(content, 8192)
  if (Array.isArray(input.edits)) {
    const parts = input.edits.map((e) => {
      const obj = asObject(e)
      return obj ? diffExcerpt(asString(obj.old_string), asString(obj.new_string)) : ''
    })
    return utf8Slice(parts.filter(Boolean).join('\n\n'), 8192)
  }
  try {
    const serialized = JSON.stringify(input)
    return serialized && serialized !== '{}' ? utf8Slice(serialized, 4096) : undefined
  } catch {
    return undefined
  }
}

export const createToolCall = (
  id: string,
  name: string,
  input: JsonObject | null,
  createdAt: number | null
): ParsedChatItem => {
  const excerpt = toolInputExcerpt(input)
  return {
    sourceId: id,
    kind: 'tool_call',
    created_at: createdAt,
    text: '',
    tool: {
      name,
      summary: summarizeTool(name, input),
      status: 'running',
      ...(excerpt ? { input_excerpt: excerpt } : {}),
    },
    toolUseId: id,
    stepGroup: true,
  }
}

export const extractOversizedLineHint = (line: string): ParsedChatItem[] => {
  const toolUseId =
    /"tool_use_id"\s*:\s*"([^"\\]{1,128})"/.exec(line)?.[1] ??
    /"call_id"\s*:\s*"([^"\\]{1,128})"/.exec(line)?.[1]
  if (!toolUseId) return []
  const bytes = Buffer.byteLength(line, 'utf8')
  return [
    {
      sourceId: toolUseId,
      kind: 'tool_call',
      created_at: null,
      text: '',
      tool: {
        name: '',
        summary: '',
        status: /"is_error"\s*:\s*true/.test(line) ? 'error' : 'done',
        output_tail: `[单行记录过大（${Math.round(bytes / 1024)} KB），已省略原文]`,
      },
      toolUseId,
      isToolResult: true,
      truncated: true,
      original_bytes: bytes,
    },
  ]
}
