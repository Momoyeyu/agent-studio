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

const extractBlocksText = (content: unknown): { text: string; hasImage: boolean } => {
  if (typeof content === 'string') return { text: content, hasImage: false }
  if (!Array.isArray(content)) return { text: '', hasImage: false }
  const parts: string[] = []
  let hasImage = false
  for (const entry of content) {
    const block = asObject(entry)
    if (!block) continue
    if (block.type === 'text') {
      const text = asString(block.text).trim()
      if (text) parts.push(text)
    } else if (block.type === 'image') {
      hasImage = true
    }
  }
  return { text: parts.join('\n'), hasImage }
}

const parseToolResult = (
  block: Record<string, unknown>,
  createdAt: number | null
): ParsedChatItem | null => {
  const toolUseId = asString(block.tool_use_id).trim()
  if (!toolUseId) return null
  const { text, hasImage } = extractBlocksText(block.content)
  const output = [text, hasImage ? '[image]' : ''].filter(Boolean).join('\n')
  return {
    sourceId: toolUseId,
    kind: 'tool_call',
    created_at: createdAt,
    text: '',
    tool: {
      name: '',
      summary: '',
      status: block.is_error === true ? 'error' : 'done',
      output_tail: tailLines(output),
    },
    toolUseId,
    isToolResult: true,
    stepGroup: true,
  }
}

const parseUserRecord = (
  record: Record<string, unknown>,
  createdAt: number | null,
  lineHash: string
): ParsedChatItem[] => {
  const content = asObject(record.message)?.content
  if (typeof content === 'string') {
    const cleaned = cleanUserText(content)
    if (!cleaned) return []
    const capped = capField(cleaned.text)
    return [
      {
        sourceId: asString(record.uuid) || lineHash,
        kind: cleaned.kind,
        created_at: createdAt,
        text: capped.text,
        ...(cleaned.deliveries ? { deliveries: cleaned.deliveries } : {}),
        ...(capped.truncated ? { truncated: true, original_bytes: capped.originalBytes } : {}),
      },
    ]
  }
  if (!Array.isArray(content)) return []
  const out: ParsedChatItem[] = []
  const userTexts: string[] = []
  const deliveries: NonNullable<ParsedChatItem['deliveries']> = []
  let hasImage = false
  let cleanedKind: 'user' | 'system' = 'user'
  for (const entry of content) {
    const block = asObject(entry)
    if (!block) continue
    if (block.type === 'tool_result') {
      const parsed = parseToolResult(block, createdAt)
      if (parsed) out.push(parsed)
      continue
    }
    if (block.type === 'image') {
      hasImage = true
      continue
    }
    if (block.type === 'text') {
      const cleaned = cleanUserText(asString(block.text))
      if (cleaned) {
        cleanedKind = cleaned.kind
        userTexts.push(cleaned.text)
        if (cleaned.deliveries) deliveries.push(...cleaned.deliveries)
      }
    }
  }
  const body = [...userTexts, hasImage ? '[image]' : ''].filter(Boolean).join('\n\n')
  if (body.trim()) {
    const capped = capField(body)
    out.unshift({
      sourceId: asString(record.uuid) || lineHash,
      kind: cleanedKind,
      created_at: createdAt,
      text: capped.text,
      ...(deliveries.length > 0 ? { deliveries } : {}),
      ...(capped.truncated ? { truncated: true, original_bytes: capped.originalBytes } : {}),
    })
  }
  return out
}

const claudeTurnRole = (record: Record<string, unknown>): ParsedChatItem['turnRole'] => {
  const stopReason = asString(asObject(record.message)?.stop_reason)
  if (stopReason === 'end_turn' || stopReason === 'stop_sequence' || stopReason === 'max_tokens') {
    return 'final'
  }
  return stopReason === 'tool_use' ? 'process' : undefined
}

const parseAssistantRecord = (
  record: Record<string, unknown>,
  createdAt: number | null,
  lineHash: string
): ParsedChatItem[] => {
  const content = asObject(record.message)?.content
  if (!Array.isArray(content)) return []
  const turnRole = claudeTurnRole(record)
  const out: ParsedChatItem[] = []
  let index = 0
  for (const entry of content) {
    const block = asObject(entry)
    if (!block) continue
    const sourceId = `${asString(record.uuid) || lineHash}:${index++}`
    if (block.type === 'text') {
      const raw = asString(block.text).trim()
      if (!raw) continue
      const capped = capField(raw)
      out.push({
        sourceId,
        kind: 'assistant',
        created_at: createdAt,
        text: capped.text,
        ...(turnRole ? { turnRole } : {}),
        ...(capped.truncated ? { truncated: true, original_bytes: capped.originalBytes } : {}),
      })
    } else if (block.type === 'thinking') {
      const raw = asString(block.thinking).trim()
      if (!raw) continue
      const capped = capField(raw)
      out.push({
        sourceId,
        kind: 'thinking',
        created_at: createdAt,
        text: capped.text,
        stepGroup: true,
        ...(capped.truncated ? { truncated: true, original_bytes: capped.originalBytes } : {}),
      })
    } else if (block.type === 'tool_use') {
      const id = asString(block.id).trim() || sourceId
      out.push(createToolCall(id, asString(block.name) || 'Tool', asObject(block.input), createdAt))
    }
  }
  return out
}

export const parseClaudeLine = (line: string): ParsedChatItem[] => {
  const trimmed = line.trim()
  if (!trimmed || trimmed.charCodeAt(0) !== 123) return []
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_LINE_BYTES) return []
  const record = safeJsonParse(trimmed)
  if (!record || record.isMeta === true || record.isSidechain === true) return []
  const createdAt = parseTimestamp(record.timestamp)
  const lineHash = hashId(trimmed)
  switch (record.type) {
    case 'user':
      return parseUserRecord(record, createdAt, lineHash)
    case 'assistant':
      return parseAssistantRecord(record, createdAt, lineHash)
    case 'summary': {
      const summary = asString(record.summary).trim()
      if (!summary) return []
      return [
        {
          sourceId: asString(record.leafUuid) || lineHash,
          kind: 'system',
          created_at: createdAt,
          text: `会话摘要：${summary}`,
        },
      ]
    }
    case 'system': {
      const subtype = asString(record.subtype)
      if (subtype === 'compact_boundary' || subtype === 'microcompact_boundary') {
        return [
          {
            sourceId: asString(record.uuid) || lineHash,
            kind: 'system',
            created_at: createdAt,
            text: '会话已被压缩（compact）',
          },
        ]
      }
      return []
    }
    default:
      return []
  }
}
