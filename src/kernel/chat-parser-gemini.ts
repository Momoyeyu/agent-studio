import {
  asObject,
  asString,
  capField,
  cleanUserText,
  createToolCall,
  hashId,
  MAX_LINE_BYTES,
  type ParsedChatItem,
  parseTimestamp,
  safeJsonParse,
  tailLines,
} from './chat-parser-utils.ts'

const parseToolCalls = (toolCalls: unknown, createdAt: number | null): ParsedChatItem[] => {
  if (!Array.isArray(toolCalls)) return []
  const out: ParsedChatItem[] = []
  for (const raw of toolCalls) {
    const call = asObject(raw)
    if (!call) continue
    const id = asString(call.id).trim()
    if (!id) continue
    const item = createToolCall(id, asString(call.name) || 'tool', asObject(call.args), createdAt)
    out.push(item)
    const status = asString(call.status)
    if (status && status !== 'pending' && status !== 'executing' && status !== 'running') {
      const display =
        typeof call.resultDisplay === 'string'
          ? call.resultDisplay
          : asString(asObject(call.resultDisplay)?.text)
      out.push({
        sourceId: id,
        kind: 'tool_call',
        created_at: createdAt,
        text: '',
        tool: {
          name: '',
          summary: '',
          status: status === 'error' || status === 'cancelled' ? 'error' : 'done',
          output_tail: tailLines(display),
        },
        toolUseId: id,
        isToolResult: true,
        stepGroup: true,
      })
    }
  }
  return out
}

const messageText = (entry: Record<string, unknown>): string => {
  const parts = asObject(entry.content)?.parts ?? entry.content
  if (!Array.isArray(parts)) return asString(entry.content) || asString(entry.text)
  return parts
    .map((part) => {
      const block = asObject(part)
      if (block?.thought || block?.type === 'thinking') return ''
      return asString(part) || asString(block?.text)
    })
    .filter(Boolean)
    .join('\n')
}

const parseMessage = (rawEntry: unknown, fallbackId: string): ParsedChatItem[] => {
  const wrapper = asObject(rawEntry)
  if (!wrapper) return []
  const nested = asObject(wrapper.message)
  const entry = nested ?? wrapper
  const type = asString(entry.type) || asString(wrapper.type) || asString(entry.role)
  const id = asString(entry.id) || asString(wrapper.id) || fallbackId
  const createdAt = parseTimestamp(entry.timestamp ?? wrapper.timestamp)
  const out: ParsedChatItem[] = []

  if (type === 'user') {
    const content = messageText(entry)
    const cleaned = cleanUserText(content)
    if (!cleaned) return []
    const capped = capField(cleaned.text)
    return [
      {
        sourceId: id,
        kind: cleaned.kind,
        created_at: createdAt,
        text: capped.text,
        ...(cleaned.deliveries ? { deliveries: cleaned.deliveries } : {}),
        ...(capped.truncated ? { truncated: true, original_bytes: capped.originalBytes } : {}),
      },
    ]
  }

  if (type === 'gemini' || type === 'model' || type === 'assistant') {
    if (Array.isArray(entry.thoughts)) {
      const thoughts = entry.thoughts
        .map((t) => {
          const obj = asObject(t)
          const subject = asString(obj?.subject).trim()
          const desc = asString(obj?.description).trim()
          return [subject, desc].filter(Boolean).join('：')
        })
        .filter(Boolean)
        .join('\n\n')
      if (thoughts) {
        const capped = capField(thoughts)
        out.push({
          sourceId: `${id}:thought`,
          kind: 'thinking',
          created_at: createdAt,
          text: capped.text,
          stepGroup: true,
          ...(capped.truncated ? { truncated: true, original_bytes: capped.originalBytes } : {}),
        })
      }
    }
    const content = messageText(entry).trim()
    if (content) {
      const capped = capField(content)
      out.push({
        sourceId: id,
        kind: 'assistant',
        created_at: createdAt,
        text: capped.text,
        ...(capped.truncated ? { truncated: true, original_bytes: capped.originalBytes } : {}),
      })
    }
    out.push(...parseToolCalls(entry.toolCalls, createdAt))
    return out
  }

  if (type === 'tool_use') {
    const toolId = asString(entry.toolId) || id
    return [
      createToolCall(toolId, asString(entry.toolName) || 'tool', asObject(entry.args), createdAt),
    ]
  }

  if (type === 'error') {
    const content = asString(entry.content).trim()
    return content
      ? [{ sourceId: id, kind: 'system', created_at: createdAt, text: `错误：${content}` }]
      : []
  }

  return out
}

const geminiMessageType = (rawEntry: unknown): string => {
  const wrapper = asObject(rawEntry)
  if (!wrapper) return ''
  const nested = asObject(wrapper.message)
  const entry = nested ?? wrapper
  return asString(entry.type) || asString(wrapper.type) || asString(entry.role)
}

export const parseGeminiMessages = (messages: Iterable<unknown>): ParsedChatItem[] => {
  const out: ParsedChatItem[] = []
  let lastText: ParsedChatItem | undefined
  let index = 0
  for (const raw of messages) {
    const type = geminiMessageType(raw)
    const items = parseMessage(raw, `m${index++}`)
    if (type === 'user') {
      if (lastText) lastText.turnRole = 'final'
      lastText = undefined
    } else if (type === 'gemini' || type === 'model' || type === 'assistant') {
      const wrapper = asObject(raw)
      const entry = asObject(wrapper?.message) ?? wrapper
      const hasTools = Array.isArray(entry?.toolCalls) && entry.toolCalls.length > 0
      const text = items.find((item) => item.kind === 'assistant')
      if (hasTools || text) {
        if (lastText) lastText.turnRole = 'process'
        if (text && hasTools) text.turnRole = 'process'
        lastText = hasTools ? undefined : text
      }
    }
    out.push(...items)
  }
  if (lastText) lastText.turnRole = 'final'
  return out
}

export const parseGeminiDocument = (text: string): ParsedChatItem[] => {
  const doc = safeJsonParse(text)
  return Array.isArray(doc?.messages) ? parseGeminiMessages(doc.messages) : []
}

export const parseGeminiLine = (line: string): ParsedChatItem[] => {
  const trimmed = line.trim()
  if (!trimmed || trimmed.charCodeAt(0) !== 123) return []
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_LINE_BYTES) return []
  const record = safeJsonParse(trimmed)
  if (!record) return []
  if (Array.isArray(record.messages)) return parseGeminiDocument(trimmed)
  return parseMessage(record, hashId(trimmed))
}
