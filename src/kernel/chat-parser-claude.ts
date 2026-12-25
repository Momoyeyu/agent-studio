import type { ChatErrorInfo } from '../shared/chat-types.ts'
import { summarizeChatError } from './chat-error-summary.ts'
import {
  type ClaudeQueueState,
  createClaudeQueueState,
  noteFormalUserRecord,
  parseClaudeAttachment,
  parseClaudeQueueOperation,
} from './chat-parser-claude-queue.ts'
import {
  asObject,
  asString,
  capField,
  cleanCompactSummary,
  cleanUserText,
  createToolCall,
  hashId,
  isCompactContinuationText,
  MAX_LINE_BYTES,
  type ParsedChatItem,
  parseTimestamp,
  redactImageData,
  safeJsonParse,
  tailLines,
} from './chat-parser-utils.ts'

interface ClaudeParseState {
  pendingCompactId: string | null
  queue: ClaudeQueueState
}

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

const extractRawUserText = (content: unknown): string => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((entry) => {
      const block = asObject(entry)
      return block?.type === 'text' ? asString(block.text) : ''
    })
    .filter(Boolean)
    .join('\n')
}

const isCompactSummaryRecord = (record: Record<string, unknown>, rawText: string): boolean =>
  record.isCompactSummary === true ||
  record.compact === true ||
  asObject(record.message)?.isCompactSummary === true ||
  isCompactContinuationText(rawText)

const compactDividerItem = (
  sourceId: string,
  createdAt: number | null,
  text: string
): ParsedChatItem => ({
  sourceId,
  kind: 'system',
  created_at: createdAt,
  text,
  divider: { kind: 'compact' },
})

const errorItem = (
  sourceId: string,
  createdAt: number | null,
  error: ChatErrorInfo
): ParsedChatItem => ({
  sourceId: `error:${sourceId}`,
  kind: 'system',
  created_at: createdAt,
  text: error.title,
  error,
})

const isSyntheticAssistant = (record: Record<string, unknown>): boolean =>
  asString(asObject(record.message)?.model) === '<synthetic>'

const isApiErrorRecord = (record: Record<string, unknown>): boolean =>
  record.isApiErrorMessage === true ||
  (isSyntheticAssistant(record) &&
    extractBlocksText(asObject(record.message)?.content).text.trimStart().startsWith('API Error:'))

const systemErrorText = (record: Record<string, unknown>): string => {
  const content = record.content
  if (typeof content === 'string') return content.trim()
  const message = record.message ?? record.error ?? asObject(content)?.text
  if (typeof message === 'string') return message.trim()
  const obj = asObject(message) ?? asObject(record.error)
  return (asString(obj?.message) || extractBlocksText(content).text).trim()
}

const parseUserRecord = (
  record: Record<string, unknown>,
  createdAt: number | null,
  lineHash: string,
  state: ClaudeParseState
): ParsedChatItem[] => {
  const content = asObject(record.message)?.content
  if (isCompactSummaryRecord(record, extractRawUserText(content))) {
    const compactId = state.pendingCompactId || asString(record.uuid) || lineHash
    state.pendingCompactId = null
    state.queue.lastRecordHadImageRef = false
    state.queue.pendingImageAttachment = false
    return [
      compactDividerItem(
        `compact:${compactId}`,
        createdAt,
        cleanCompactSummary(extractRawUserText(content))
      ),
    ]
  }
  state.pendingCompactId = null
  if (typeof content === 'string') {
    const hadPendingImage = state.queue.pendingImageAttachment
    state.queue.pendingImageAttachment = false
    const redacted = hadPendingImage
      ? content.replace(/\[Image #\d+\]/g, '')
      : redactImageData(content)
    const cleaned = cleanUserText(redacted)
    if (!cleaned) return []
    if (noteFormalUserRecord(state.queue, content, cleaned.text, false)) return []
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
  const hadPendingImage = state.queue.pendingImageAttachment
  state.queue.pendingImageAttachment = false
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
      const raw = asString(block.text)
      const redacted = hadPendingImage ? raw.replace(/\[Image #\d+\]/g, '') : redactImageData(raw)
      const cleaned = cleanUserText(redacted)
      if (cleaned) {
        cleanedKind = cleaned.kind
        userTexts.push(cleaned.text)
        if (cleaned.deliveries) deliveries.push(...cleaned.deliveries)
      }
    }
  }
  const body = [...userTexts, hasImage && !hadPendingImage ? '[image]' : '']
    .filter(Boolean)
    .join('\n\n')
  if (noteFormalUserRecord(state.queue, extractRawUserText(content), body, hasImage)) return out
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

const NO_RESPONSE_REQUESTED_RE = /^No response requested\.?$/i

const parseAssistantRecord = (
  record: Record<string, unknown>,
  createdAt: number | null,
  lineHash: string
): ParsedChatItem[] => {
  const content = asObject(record.message)?.content
  const recordId = asString(record.uuid) || lineHash
  if (isApiErrorRecord(record)) {
    const raw = extractBlocksText(content).text.trim() || 'API request failed'
    return [errorItem(recordId, createdAt, summarizeChatError(raw, 'api'))]
  }
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content
  if (!Array.isArray(blocks)) return []
  const turnRole = claudeTurnRole(record)
  const out: ParsedChatItem[] = []
  let index = 0
  for (const entry of blocks) {
    const block = asObject(entry)
    if (!block) continue
    const sourceId = `${recordId}:${index++}`
    if (block.type === 'text') {
      const raw = asString(block.text).trim()
      if (!raw) continue
      if (isSyntheticAssistant(record) && NO_RESPONSE_REQUESTED_RE.test(raw)) continue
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

const parseClaudeRecord = (line: string, state: ClaudeParseState): ParsedChatItem[] => {
  const trimmed = line.trim()
  if (!trimmed || trimmed.charCodeAt(0) !== 123) return []
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_LINE_BYTES) return []
  const record = safeJsonParse(trimmed)
  if (!record || record.isMeta === true || record.isSidechain === true) return []
  const createdAt = parseTimestamp(record.timestamp)
  const lineHash = hashId(trimmed)
  switch (record.type) {
    case 'user':
      if (record.promptSource === 'system') return []
      return parseUserRecord(record, createdAt, lineHash, state)
    case 'attachment':
      return parseClaudeAttachment(record, createdAt, lineHash, state.queue)
    case 'queue-operation':
      return parseClaudeQueueOperation(record, createdAt, lineHash, state.queue)
    case 'assistant':
      state.pendingCompactId = null
      state.queue.lastRecordHadImageRef = false
      state.queue.pendingImageAttachment = false
      return parseAssistantRecord(record, createdAt, lineHash)
    case 'summary': {
      const summary = cleanCompactSummary(asString(record.summary))
      if (!summary) return []
      const leafUuid = asString(record.leafUuid) || 'leaf'
      return [
        {
          sourceId: `summary:${leafUuid}:${lineHash.slice(0, 8)}`,
          kind: 'system',
          created_at: createdAt,
          text: summary,
          divider: { kind: 'summary' },
        },
      ]
    }
    case 'system': {
      const subtype = asString(record.subtype)
      if (subtype === 'compact_boundary' || subtype === 'microcompact_boundary') {
        const boundaryId = asString(record.uuid) || lineHash
        state.pendingCompactId = boundaryId
        return [compactDividerItem(`compact:${boundaryId}`, createdAt, '')]
      }
      if (record.level === 'error' || /error/i.test(subtype)) {
        const raw = systemErrorText(record)
        if (!raw) return []
        return [
          errorItem(
            asString(record.uuid) || lineHash,
            createdAt,
            summarizeChatError(raw, 'system')
          ),
        ]
      }
      return []
    }
    default:
      state.queue.lastRecordHadImageRef = false
      state.queue.pendingImageAttachment = false
      return []
  }
}

export const createClaudeLineParser = (): ((line: string) => ParsedChatItem[]) => {
  const state: ClaudeParseState = { pendingCompactId: null, queue: createClaudeQueueState() }
  return (line: string) => parseClaudeRecord(line, state)
}

export const parseClaudeLine = (line: string): ParsedChatItem[] =>
  parseClaudeRecord(line, { pendingCompactId: null, queue: createClaudeQueueState() })
