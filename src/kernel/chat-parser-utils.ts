import { createHash } from 'node:crypto'
import type {
  ChatDeliveryInfo,
  ChatDividerInfo,
  ChatErrorInfo,
  ChatItemKind,
  ChatToolCallInfo,
} from '../shared/chat-types.ts'
import { summarizeChatError } from './chat-error-summary.ts'

export const MAX_LINE_BYTES = 512 * 1024
export const MAX_PARTIAL_BYTES = 256 * 1024
export const MAX_FIELD_BYTES = 32 * 1024
export const MAX_OUTPUT_LINES = 200
export const READ_WINDOW_BYTES = 2 * 1024 * 1024
export const GEMINI_DOC_WINDOW_BYTES = 8 * 1024 * 1024

export interface OutgoingStudioHint {
  kind: 'send' | 'report'
  target: string | null
}

export interface ParsedChatInvalidation {
  reason: 'undo' | 'switch'
  turnIds?: string[]
  count?: number
}

export interface ParsedChatItem {
  sourceId: string
  kind: ChatItemKind
  created_at: number | null
  text: string
  tool?: ChatToolCallInfo
  deliveries?: ChatDeliveryInfo[]
  divider?: ChatDividerInfo
  error?: ChatErrorInfo
  outgoingHint?: OutgoingStudioHint
  toolUseId?: string
  isToolResult?: boolean
  stepGroup?: boolean
  turnRole?: 'final' | 'process'
  truncated?: boolean
  original_bytes?: number
  turnId?: string
  invalidate?: ParsedChatInvalidation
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

const STUDIO_ENVELOPE_GLOBAL_RE = /<studio-message\b([^>]*)>([\s\S]*?)<\/studio-message>/gi
const CLI_NOISE_RE =
  /<(?:command-message|command-name|command-args|local-command-stdout|local-command-caveat)\b[^>]*>[\s\S]*?<\/(?:command-message|command-name|command-args|local-command-stdout|local-command-caveat)>/gi

export const MAX_DELIVERY_BODY_BYTES = 16 * 1024

const DATA_MEDIA_RE = /data:(?:image|audio|video)\/[\w.+-]+;base64,[A-Za-z0-9+/=_\s-]+/gi
const IMAGE_NUMBER_REF_RE = /\[Image #\d+\]/g

export const redactImageData = (raw: string): string =>
  raw.replace(DATA_MEDIA_RE, '[图片]').replace(IMAGE_NUMBER_REF_RE, '[图片]')

const parseDeliveryKind = (value: string): ChatDeliveryInfo['kind'] => {
  if (value === 'report' || value === 'user' || value === 'system') return value
  return 'send'
}

export const parseStudioDeliveries = (raw: string): ChatDeliveryInfo[] => {
  const out: ChatDeliveryInfo[] = []
  for (const match of raw.matchAll(STUDIO_ENVELOPE_GLOBAL_RE)) {
    const attrs = match[1] ?? ''
    const from = /\bfrom="([^"]*)"/i.exec(attrs)?.[1]?.trim() || 'Agent'
    const fromId = /\bfrom_id="([^"]*)"/i.exec(attrs)?.[1]?.trim() || null
    const kind = parseDeliveryKind(/\bkind="([^"]*)"/i.exec(attrs)?.[1]?.trim().toLowerCase() ?? '')
    const body = utf8Slice((match[2] ?? '').trim(), MAX_DELIVERY_BODY_BYTES)
    out.push({ from, from_id: fromId, kind, body })
  }
  return out
}

const PASTED_CONTENT_RE =
  /<pasted_content\b[^>]*>(?:\r?\n)?([\s\S]*?)(?:\r?\n)?<\/pasted_content\b[^>]*>/gi

const unwrapPastedContent = (raw: string): string =>
  raw.replace(PASTED_CONTENT_RE, (_match, body: string) => body.replace(/\r\n?/g, '\n'))

export const cleanUserText = (
  raw: string
): { kind: 'user' | 'system'; text: string; deliveries?: ChatDeliveryInfo[] } | null => {
  const deliveries = parseStudioDeliveries(raw)
  if (deliveries.length > 0) {
    const summary = deliveries
      .map((d) => `消息投递（${d.from}）：${utf8Slice(d.body.replace(/\s+/g, ' ').trim(), 600)}`)
      .join('\n')
    return { kind: 'system', text: summary, deliveries }
  }
  const cleaned = unwrapPastedContent(raw)
    .replace(/<environment_context\b[^>]*>[\s\S]*?<\/environment_context>/gi, '')
    .replace(/<user_instructions\b[^>]*>[\s\S]*?<\/user_instructions>/gi, '')
    .replace(CLI_NOISE_RE, '')
    .trim()
  if (!cleaned) return null
  if (/^<(?:local-command|command-)/.test(cleaned)) return null
  return { kind: 'user', text: cleaned }
}

const COMPACT_CONTINUATION_PREFIX = 'This session is being continued from a previous conversation'

export const isCompactContinuationText = (raw: string): boolean =>
  raw.trimStart().startsWith(COMPACT_CONTINUATION_PREFIX)

export const cleanCompactSummary = (raw: string): string => {
  let text = raw
    .replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/&lt;system-reminder\b[^&]*&gt;[\s\S]*?&lt;\/system-reminder&gt;/gi, '')
    .replace(/<tools-used-before-summary\b[^>]*>[\s\S]*?<\/tools-used-before-summary>/gi, '')
    .replace(
      /&lt;tools-used-before-summary\b[^&]*&gt;[\s\S]*?&lt;\/tools-used-before-summary&gt;/gi,
      ''
    )
    .trim()
  if (isCompactContinuationText(text)) {
    const newline = text.indexOf('\n')
    text = (newline === -1 ? '' : text.slice(newline + 1)).trim()
  }
  text = text
    .replace(/^Summary:\s*\n+/i, '')
    .replace(/\n*The messages after this summary are the most recent messages[\s\S]*$/i, '')
    .replace(/\n*Continue the conversation from where it left off[\s\S]*$/i, '')
    .replace(/\n*If you need specific details from before compaction[^\n]*$/i, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return capField(text).text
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

const STUDIO_OUTGOING_CMD_RE =
  /(?:^|[\n;|]|&&|\|\|)\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:\S+\/)?studio\s+(send|report)(?=\s|$)([^\n;&|]*)/

export const parseOutgoingStudioCommand = (command: string): OutgoingStudioHint | null => {
  const match = STUDIO_OUTGOING_CMD_RE.exec(command)
  const sub = match?.[1]
  if (sub !== 'send' && sub !== 'report') return null
  const rest = match?.[2] ?? ''
  if (/(?:^|\s)--user(?=[\s=]|$)/.test(rest)) return null
  const tokens = rest.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []
  let target: string | null = null
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] ?? ''
    if (token === '--') {
      target = tokens[i + 1] ?? null
      break
    }
    if (token.startsWith('-')) {
      if (/^(?:-m|--message|--title|--kind|--note)$/.test(token)) i += 1
      continue
    }
    target = token
    break
  }
  const cleaned = target?.replace(/^['"]|['"]$/g, '').trim() ?? ''
  return { kind: sub, target: cleaned || null }
}

const commandText = (input: JsonObject | null): string => {
  const cmd = input?.command
  if (typeof cmd === 'string') return cmd
  if (!Array.isArray(cmd)) return ''
  const parts = cmd.map(String)
  if (
    parts.length >= 3 &&
    /(?:^|\/)(?:bash|zsh|sh)$/.test(parts[0] ?? '') &&
    /^-[a-z]*c[a-z]*$/i.test(parts[1] ?? '')
  ) {
    return parts.slice(2).join(' ')
  }
  return parts.join(' ')
}

export const createToolCall = (
  id: string,
  name: string,
  input: JsonObject | null,
  createdAt: number | null
): ParsedChatItem => {
  const excerpt = toolInputExcerpt(input)
  const outgoingHint = parseOutgoingStudioCommand(commandText(input))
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
    ...(outgoingHint ? { outgoingHint } : {}),
    toolUseId: id,
    stepGroup: true,
  }
}

export const extractOversizedLineHint = (line: string): ParsedChatItem[] => {
  if (/"isApiErrorMessage"\s*:\s*true/.test(line) && /"type"\s*:\s*"assistant"/.test(line)) {
    const uuid = /"uuid"\s*:\s*"([^"\\]{1,128})"/.exec(line)?.[1]
    const rawText = /"text"\s*:\s*"((?:[^"\\]|\\.){1,4000})/.exec(line)?.[1] ?? ''
    let text = 'API 请求失败（错误记录过大，已省略部分内容）'
    if (rawText) {
      try {
        text = JSON.parse(`"${rawText}"`) as string
      } catch {
        text = rawText
      }
    }
    const error = summarizeChatError(text, 'api')
    return [
      {
        sourceId: `error:${uuid || hashId(line.slice(0, 4096))}`,
        kind: 'system',
        created_at: null,
        text: error.title,
        error,
      },
    ]
  }
  const toolUseId =
    /"tool_use_id"\s*:\s*"([^"\\]{1,128})"/.exec(line)?.[1] ??
    /"call_id"\s*:\s*"([^"\\]{1,128})"/.exec(line)?.[1]
  if (!toolUseId) {
    if (!/"type"\s*:\s*"user"/.test(line)) return []
    const bytes = Buffer.byteLength(line, 'utf8')
    const uuid = /"uuid"\s*:\s*"([^"\\]{1,128})"/.exec(line)?.[1]
    const hasImage =
      /"type"\s*:\s*"image"/.test(line) || /data:image\//i.test(line) || /\[Image #\d+\]/.test(line)
    const texts: string[] = []
    for (const match of line.matchAll(/"text"\s*:\s*"((?:[^"\\]|\\.){1,4000})"/g)) {
      const raw = match[1] ?? ''
      try {
        texts.push(redactImageData(JSON.parse(`"${raw}"`) as string))
      } catch {
        texts.push(redactImageData(raw))
      }
    }
    const body = [...texts, hasImage ? '[图片]' : ''].filter(Boolean).join('\n\n')
    const note = `[单行记录过大（${Math.round(bytes / 1024)} KB），已省略部分内容]`
    return [
      {
        sourceId: uuid || `oversized:${hashId(line.slice(0, 4096))}`,
        kind: 'user',
        created_at: null,
        text: capField([body, note].filter(Boolean).join('\n')).text,
        truncated: true,
        original_bytes: bytes,
      },
    ]
  }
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
