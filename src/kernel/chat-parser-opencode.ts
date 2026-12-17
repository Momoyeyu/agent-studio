import { summarizeChatError } from './chat-error-summary.ts'
import {
  asObject,
  asString,
  capField,
  cleanUserText,
  createToolCall,
  type JsonObject,
  type ParsedChatItem,
  parseTimestamp,
  redactImageData,
  safeJsonParse,
  tailLines,
  utf8Slice,
} from './chat-parser-utils.ts'

export interface OpenCodeRow {
  id?: string
  session_id?: string
  message_id?: string
  time_created?: number
  time_updated?: number
  data?: string | JsonObject
}

const rowData = (row: OpenCodeRow): JsonObject =>
  (typeof row.data === 'string' ? safeJsonParse(row.data) : asObject(row.data)) ?? {}

const rowTime = (row: OpenCodeRow, data: JsonObject): number | null => {
  const timeObj = asObject(data.time)
  return (
    parseTimestamp(timeObj?.created ?? timeObj?.start) ??
    parseTimestamp(row.time_created) ??
    parseTimestamp(data.time_created)
  )
}

const textItem = (
  sourceId: string,
  kind: ParsedChatItem['kind'],
  createdAt: number | null,
  raw: string,
  extra: Partial<ParsedChatItem> = {}
): ParsedChatItem => {
  const capped = capField(raw)
  return {
    sourceId,
    kind,
    created_at: createdAt,
    text: capped.text,
    ...(capped.truncated ? { truncated: true, original_bytes: capped.originalBytes } : {}),
    ...extra,
  }
}

const toolResultItem = (
  partId: string,
  callId: string,
  state: JsonObject,
  createdAt: number | null
): ParsedChatItem | null => {
  const status = asString(state.status)
  if (status !== 'completed' && status !== 'error') return null
  const raw = status === 'error' ? asString(state.error) || 'Tool failed' : asString(state.output)
  return {
    sourceId: callId || partId,
    kind: 'tool_call',
    created_at: createdAt,
    text: '',
    tool: {
      name: '',
      summary: '',
      status: status === 'error' ? 'error' : 'done',
      output_tail: tailLines(redactImageData(raw)),
    },
    toolUseId: callId || partId,
    isToolResult: true,
    stepGroup: true,
  }
}

const parsePart = (
  row: OpenCodeRow,
  role: string,
  msgId: string,
  index: number
): { items: ParsedChatItem[]; isStepFinish: boolean } => {
  const data = rowData(row)
  const partId = asString(row.id) || asString(data.id) || `${msgId}:p${index}`
  const createdAt = rowTime(row, data)
  switch (asString(data.type)) {
    case 'text': {
      if (data.synthetic === true || data.ignored === true)
        return { items: [], isStepFinish: false }
      const raw = redactImageData(asString(data.text).trim())
      if (!raw) return { items: [], isStepFinish: false }
      if (role === 'user') {
        const cleaned = cleanUserText(raw)
        if (!cleaned) return { items: [], isStepFinish: false }
        return {
          items: [
            textItem(partId, cleaned.kind, createdAt, cleaned.text, {
              ...(cleaned.deliveries ? { deliveries: cleaned.deliveries } : {}),
            }),
          ],
          isStepFinish: false,
        }
      }
      return {
        items: [textItem(partId, 'assistant', createdAt, raw, { turnRole: 'process' })],
        isStepFinish: false,
      }
    }
    case 'reasoning': {
      const raw = asString(data.text).trim()
      return {
        items: raw ? [textItem(partId, 'thinking', createdAt, raw, { stepGroup: true })] : [],
        isStepFinish: false,
      }
    }
    case 'tool': {
      const callId = asString(data.callID) || partId
      const state = asObject(data.state) ?? {}
      const input = asObject(state.input)
      const name = asString(data.tool) || 'Tool'
      const call = createToolCall(callId, name, input, createdAt)
      const title = asString(state.title).trim()
      if (title && call.tool && !input) call.tool.summary = utf8Slice(title, 160)
      const result = toolResultItem(partId, callId, state, createdAt)
      return { items: result ? [call, result] : [call], isStepFinish: false }
    }
    case 'file': {
      const filename = asString(data.filename)
      const mime = asString(data.mime)
      const label = mime.startsWith('image/') ? '[图片]' : '[文件]'
      const text = filename ? `${label} ${filename}` : label
      return {
        items: [textItem(partId, role === 'user' ? 'user' : 'system', createdAt, text)],
        isStepFinish: false,
      }
    }
    case 'compaction':
      return {
        items: [textItem(partId, 'system', createdAt, '', { divider: { kind: 'compact' } })],
        isStepFinish: false,
      }
    case 'subtask':
      return {
        items: [
          createToolCall(
            partId,
            'Task',
            { description: asString(data.description), prompt: asString(data.prompt) },
            createdAt
          ),
        ],
        isStepFinish: false,
      }
    case 'step-finish':
      return { items: [], isStepFinish: true }
    case 'retry': {
      const errData = asObject(data.error)
      const raw = asString(errData?.message) || asString(data.error) || 'Model request retried'
      const error = summarizeChatError(raw, 'api')
      return {
        items: [
          {
            sourceId: `error:${partId}`,
            kind: 'system',
            created_at: createdAt,
            text: error.title,
            error,
          },
        ],
        isStepFinish: false,
      }
    }
    default:
      return { items: [], isStepFinish: false }
  }
}

export const parseOpenCodeMessages = (
  messages: readonly OpenCodeRow[],
  parts: readonly OpenCodeRow[]
): ParsedChatItem[] => {
  const partsByMessage = new Map<string, OpenCodeRow[]>()
  for (const part of parts) {
    const key = asString(part.message_id)
    const list = partsByMessage.get(key)
    if (list) list.push(part)
    else partsByMessage.set(key, [part])
  }
  const out: ParsedChatItem[] = []
  for (const msg of messages) {
    const data = rowData(msg)
    const msgId = asString(rowData(msg).id) || asString(msg.id)
    if (!msgId) continue
    const role = asString(data.role).toLowerCase()
    const msgParts = partsByMessage.get(msgId) ?? []
    const msgItems: ParsedChatItem[] = []
    let finished = parseTimestamp(asObject(data.time)?.completed) !== null
    msgParts.forEach((part, i) => {
      const parsed = parsePart(part, role, msgId, i)
      if (parsed.isStepFinish) finished = true
      msgItems.push(...parsed.items)
    })
    if (finished) {
      const lastAssistant = [...msgItems].reverse().find((item) => item.kind === 'assistant')
      if (lastAssistant) lastAssistant.turnRole = 'final'
    }
    const msgErr = asObject(data.error)
    const errText = asString(msgErr?.message)
    if (errText) {
      const error = summarizeChatError(errText, 'api')
      out.push(...msgItems, {
        sourceId: `error:${msgId}`,
        kind: 'system',
        created_at: rowTime(msg, data),
        text: error.title,
        error,
      })
    } else {
      out.push(...msgItems)
    }
  }
  return out
}
