import type { ChatDeliveryInfo, ChatItemKind } from '../shared/chat-types.ts'
import {
  asObject,
  asString,
  capField,
  cleanUserText,
  createToolCall,
  hashId,
  type JsonObject,
  MAX_LINE_BYTES,
  type ParsedChatItem,
  parseTimestamp,
  safeJsonParse,
  summarizeTool,
  tailLines,
  utf8Slice,
} from './chat-parser-utils.ts'

interface CodexState {
  messageCounts: Map<string, number>
  seenCalls: Set<string>
  lastAssistant: ParsedChatItem | null
}

const extractContentText = (content: unknown): string => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    const block = asObject(item)
    const text = asString(block?.text).trim()
    if (text) parts.push(text)
  }
  return parts.join('\n')
}

const IMAGE_BLOCK_TYPES = new Set(['input_image', 'output_image', 'image', 'image_url'])

const redactDataImages = (text: string): string =>
  text.includes('data:image/')
    ? text.replace(/data:image\/[\w.+-]+;base64,[A-Za-z0-9+/=]+/g, '[image]')
    : text

const extractToolContent = (content: unknown): string => {
  if (typeof content === 'string') return redactDataImages(content)
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  let hasImage = false
  for (const item of content) {
    const block = asObject(item)
    if (!block) continue
    if (IMAGE_BLOCK_TYPES.has(asString(block.type)) || block.image_url !== undefined) {
      hasImage = true
      continue
    }
    const text = asString(block.text).trim()
    if (text) parts.push(redactDataImages(text))
  }
  return [...parts, hasImage ? '[image]' : ''].filter(Boolean).join('\n')
}

const extractFromOutputObject = (obj: JsonObject): string => {
  const parts = [
    obj.output !== undefined ? extractToolContent(obj.output) : '',
    obj.content !== undefined ? extractToolContent(obj.content) : '',
  ].filter(Boolean)
  return [...new Set(parts)].join('\n')
}

const extractToolOutput = (output: unknown): string => {
  if (typeof output === 'string') {
    const parsed = asObject(safeJsonParse(output))
    if (parsed) {
      const extracted = extractFromOutputObject(parsed)
      if (extracted) return extracted
    }
    return redactDataImages(output)
  }
  if (Array.isArray(output)) return extractToolContent(output)
  const obj = asObject(output)
  return obj ? extractFromOutputObject(obj) : ''
}

const toolResultItem = (callId: string, output: unknown, isError: boolean): ParsedChatItem => ({
  sourceId: callId,
  kind: 'tool_call',
  created_at: null,
  text: '',
  tool: {
    name: '',
    summary: '',
    status: isError ? 'error' : 'done',
    output_tail: tailLines(extractToolOutput(output)),
  },
  toolUseId: callId,
  isToolResult: true,
  stepGroup: true,
})

const dedupeMessage = (state: CodexState, text: string): boolean => {
  const key = hashId(text.replace(/\s+/g, ' ').trim())
  const count = state.messageCounts.get(key) ?? 0
  if (count > 0) {
    if (count === 1) state.messageCounts.delete(key)
    else state.messageCounts.set(key, count - 1)
    return true
  }
  if (state.messageCounts.size > 256) state.messageCounts.clear()
  state.messageCounts.set(key, 1)
  return false
}

const claimCall = (state: CodexState, callId: string): boolean => {
  if (state.seenCalls.has(callId)) return false
  if (state.seenCalls.size > 512) state.seenCalls.clear()
  state.seenCalls.add(callId)
  return true
}

const textItem = (
  sourceId: string,
  kind: ChatItemKind,
  text: string,
  createdAt: number | null,
  stepGroup = false,
  deliveries?: ChatDeliveryInfo[],
  turnRole?: ParsedChatItem['turnRole']
): ParsedChatItem => {
  const capped = capField(text)
  return {
    sourceId,
    kind,
    created_at: createdAt,
    text: capped.text,
    ...(deliveries ? { deliveries } : {}),
    ...(stepGroup ? { stepGroup: true } : {}),
    ...(turnRole ? { turnRole } : {}),
    ...(capped.truncated ? { truncated: true, original_bytes: capped.originalBytes } : {}),
  }
}

const codexPhaseRole = (phase: string): ParsedChatItem['turnRole'] => {
  if (phase === 'final_answer') return 'final'
  return phase === 'commentary' ? 'process' : undefined
}

const parseResponseText = (
  state: CodexState,
  payload: JsonObject,
  sourceId: string,
  createdAt: number | null
): ParsedChatItem[] => {
  if (payload.type === 'message') {
    const role = asString(payload.role)
    if (role !== 'user' && role !== 'assistant') return []
    const raw = extractContentText(payload.content)
    if (role === 'assistant') {
      if (!raw.trim() || dedupeMessage(state, raw)) return []
      const item = textItem(
        sourceId,
        'assistant',
        raw,
        createdAt,
        false,
        undefined,
        codexPhaseRole(asString(payload.phase))
      )
      state.lastAssistant = item
      return [item]
    }
    state.lastAssistant = null
    const cleaned = cleanUserText(raw)
    if (!cleaned || dedupeMessage(state, cleaned.text)) return []
    return [textItem(sourceId, cleaned.kind, cleaned.text, createdAt, false, cleaned.deliveries)]
  }
  const summary = Array.isArray(payload.summary)
    ? payload.summary
        .map((s) => asString(asObject(s)?.text))
        .filter(Boolean)
        .join('\n')
    : ''
  const raw = (summary || extractContentText(payload.content)).trim()
  if (!raw || dedupeMessage(state, raw)) return []
  return [textItem(sourceId, 'thinking', raw, createdAt, true)]
}

const parseResponseTool = (
  state: CodexState,
  payload: JsonObject,
  sourceId: string,
  createdAt: number | null
): ParsedChatItem[] => {
  const type = asString(payload.type)
  const callId = asString(payload.call_id) || sourceId
  if (
    type === 'function_call_output' ||
    type === 'local_shell_call_output' ||
    type === 'custom_tool_call_output'
  ) {
    const id = asString(payload.call_id)
    return id ? [toolResultItem(id, payload.output, false)] : []
  }
  if (!claimCall(state, callId)) return []
  if (type === 'function_call') {
    return [
      createToolCall(
        callId,
        asString(payload.name) || 'tool',
        safeJsonParse(asString(payload.arguments)),
        createdAt
      ),
    ]
  }
  if (type === 'local_shell_call') {
    const action = asObject(payload.action)
    const command = Array.isArray(action?.command) ? action.command.map(String).join(' ') : ''
    const item = createToolCall(callId, 'shell', command ? { command } : null, createdAt)
    if (payload.status === 'completed' && item.tool) item.tool.status = 'done'
    return [item]
  }
  if (type === 'custom_tool_call') {
    const name = asString(payload.name) || 'tool'
    const input = asString(payload.input)
    const item = createToolCall(callId, name, null, createdAt)
    if (input && item.tool) {
      item.tool.summary = summarizeTool(name, { command: input.split('\n')[0] ?? '' })
      item.tool.input_excerpt = utf8Slice(input, 8192)
    }
    return [item]
  }
  return []
}

const parseEventMessage = (
  state: CodexState,
  payload: JsonObject,
  createdAt: number | null,
  lineHash: string
): ParsedChatItem[] => {
  const type = asString(payload.type)
  if (type === 'task_complete') {
    const last = state.lastAssistant
    state.lastAssistant = null
    return last ? [{ ...last, turnRole: 'final' }] : []
  }
  if (type === 'turn_aborted') {
    state.lastAssistant = null
    return []
  }
  if (type === 'user_message') {
    state.lastAssistant = null
    const cleaned = cleanUserText(asString(payload.message))
    if (!cleaned || dedupeMessage(state, cleaned.text)) return []
    return [textItem(lineHash, cleaned.kind, cleaned.text, createdAt, false, cleaned.deliveries)]
  }
  if (type === 'agent_message') {
    const raw = asString(payload.message).trim()
    if (!raw || dedupeMessage(state, raw)) return []
    const item = textItem(lineHash, 'assistant', raw, createdAt)
    state.lastAssistant = item
    return [item]
  }
  if (type === 'agent_reasoning') {
    const raw = asString(payload.text).trim()
    if (!raw || dedupeMessage(state, raw)) return []
    return [textItem(lineHash, 'thinking', raw, createdAt, true)]
  }
  return []
}

export const parseCodexLine = (): ((line: string) => ParsedChatItem[]) => {
  const state: CodexState = { messageCounts: new Map(), seenCalls: new Set(), lastAssistant: null }
  return (line: string): ParsedChatItem[] => {
    const trimmed = line.trim()
    if (!trimmed || trimmed.charCodeAt(0) !== 123) return []
    if (Buffer.byteLength(trimmed, 'utf8') > MAX_LINE_BYTES) return []
    const record = safeJsonParse(trimmed)
    const payload = asObject(record?.payload)
    if (!payload) return []
    const createdAt = parseTimestamp(record?.timestamp)
    const lineHash = hashId(trimmed)
    const sourceId = asString(payload.id) || lineHash
    if (record?.type === 'event_msg') return parseEventMessage(state, payload, createdAt, lineHash)
    if (record?.type !== 'response_item') return []
    const type = asString(payload.type)
    if (type === 'message' || type === 'reasoning') {
      return parseResponseText(state, payload, sourceId, createdAt)
    }
    return parseResponseTool(state, payload, sourceId, createdAt)
  }
}
