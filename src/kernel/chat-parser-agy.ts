import {
  asObject,
  asString,
  capField,
  createToolCall,
  hashId,
  type JsonObject,
  type ParsedChatItem,
  parseTimestamp,
  redactImageData,
  safeJsonParse,
  tailLines,
  utf8Slice,
} from './chat-parser-utils.ts'

type ProtoValue = number | Uint8Array
type ProtoFields = Map<number, ProtoValue[]>

const readVarint = (buf: Uint8Array, start: number): { value: bigint; next: number } | null => {
  let value = 0n
  let shift = 0n
  let pos = start
  while (pos < buf.length && shift <= 63n) {
    const byte = buf[pos] ?? 0
    value |= BigInt(byte & 0x7f) << shift
    pos += 1
    if ((byte & 0x80) === 0) return { value, next: pos }
    shift += 7n
  }
  return null
}

export const decodeProtoFields = (buf: Uint8Array): ProtoFields => {
  const fields: ProtoFields = new Map()
  const push = (field: number, value: ProtoValue) => {
    const list = fields.get(field)
    if (list) list.push(value)
    else fields.set(field, [value])
  }
  let pos = 0
  while (pos < buf.length) {
    const tag = readVarint(buf, pos)
    if (!tag) break
    pos = tag.next
    const field = Number(tag.value >> 3n)
    const wire = Number(tag.value & 7n)
    if (field <= 0) break
    if (wire === 0) {
      const v = readVarint(buf, pos)
      if (!v) break
      pos = v.next
      push(field, Number(v.value))
    } else if (wire === 1) {
      pos += 8
    } else if (wire === 2) {
      const len = readVarint(buf, pos)
      if (!len) break
      pos = len.next
      const end = pos + Number(len.value)
      if (end > buf.length) break
      push(field, buf.subarray(pos, end))
      pos = end
    } else if (wire === 5) {
      pos += 4
    } else {
      break
    }
  }
  return fields
}

const protoBytes = (fields: ProtoFields, n: number): Uint8Array | undefined =>
  fields.get(n)?.find((v): v is Uint8Array => v instanceof Uint8Array)

const protoText = (fields: ProtoFields, n: number): string => {
  const bytes = protoBytes(fields, n)
  return bytes ? Buffer.from(bytes).toString('utf8').trim() : ''
}

const protoInt = (fields: ProtoFields, n: number): number | undefined =>
  fields.get(n)?.find((v): v is number => typeof v === 'number')

const protoNested = (fields: ProtoFields, n: number): ProtoFields | null => {
  const bytes = protoBytes(fields, n)
  return bytes ? decodeProtoFields(bytes) : null
}

const protoTimestamp = (raw: unknown): number | null => {
  if (!(raw instanceof Uint8Array)) return null
  const meta = decodeProtoFields(raw)
  for (const field of [1, 2, 5]) {
    const direct = protoInt(meta, field)
    if (direct && direct > 1_000_000_000) return parseTimestamp(direct)
    const nested = protoNested(meta, field)
    const sec = nested ? (protoInt(nested, 1) ?? protoInt(nested, 2)) : undefined
    if (sec && sec > 1_000_000_000) return parseTimestamp(sec)
  }
  return null
}

export const cleanAgyUserText = (raw: string): string => {
  const withoutSettings = raw.replace(
    /<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi,
    ''
  )
  const unwrapped = withoutSettings
    .replace(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/gi, '$1')
    .replace(/<git-context>[\s\S]*?<\/git-context>/gi, '')
    .trim()
  return redactImageData(unwrapped)
}

const parseArgsObject = (raw: unknown): JsonObject | null => {
  if (typeof raw === 'string')
    return safeJsonParse(raw) ?? (raw ? { input: utf8Slice(raw, 2048) } : null)
  return asObject(raw)
}

const cappedTextItem = (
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

export interface AgyStepRow {
  idx?: number
  step_type?: number
  status?: number
  metadata?: Uint8Array | null
  step_payload?: Uint8Array | string | null
  [key: string]: unknown
}

const parseAgyUserProto = (
  root: ProtoFields,
  sourceId: string,
  createdAt: number | null
): ParsedChatItem[] => {
  const user = protoNested(root, 19)
  if (!user) return []
  const text = cleanAgyUserText(protoText(user, 2) || protoText(user, 1))
  if (!text) return []
  return [cappedTextItem(sourceId, 'user', createdAt, text)]
}

const parseAgyPlannerProto = (
  root: ProtoFields,
  sourceId: string,
  createdAt: number | null,
  status: number
): ParsedChatItem[] => {
  const planner = protoNested(root, 20)
  if (!planner) return []
  const msgId = protoText(planner, 6) || sourceId
  const thinking = protoText(planner, 3)
  const text = protoText(planner, 1)
  const callBlobs = (planner.get(7) ?? []).filter((v): v is Uint8Array => v instanceof Uint8Array)
  const out: ParsedChatItem[] = []
  if (thinking) {
    out.push(cappedTextItem(`${msgId}:think`, 'thinking', createdAt, thinking, { stepGroup: true }))
  }
  if (text) {
    out.push(
      cappedTextItem(`${msgId}:text`, 'assistant', createdAt, redactImageData(text), {
        turnRole: status === 3 && callBlobs.length === 0 ? 'final' : 'process',
      })
    )
  }
  callBlobs.forEach((blob, i) => {
    const call = decodeProtoFields(blob)
    const id = protoText(call, 1) || `${sourceId}:call:${i}`
    const name = protoText(call, 2) || 'Tool'
    const input = parseArgsObject(protoText(call, 3))
    out.push(createToolCall(id, name, input, createdAt))
  })
  return out
}

const parseAgyToolProto = (
  root: ProtoFields,
  sourceId: string,
  createdAt: number | null,
  status: number
): ParsedChatItem[] => {
  const tool = protoNested(root, 140)
  if (!tool) return []
  const attrs = new Map<string, string>()
  for (const entry of tool.get(1) ?? []) {
    if (!(entry instanceof Uint8Array)) continue
    const kv = decodeProtoFields(entry)
    const key = protoText(kv, 1)
    const value = protoText(kv, 2)
    if (key && value) attrs.set(key, value)
  }
  const callId =
    attrs.get('toolCallId') ?? attrs.get('tool_call_id') ?? attrs.get('callId') ?? attrs.get('id')
  const resultMsg = protoNested(tool, 2)
  const rawOutput = (resultMsg ? protoText(resultMsg, 1) : '') || protoText(tool, 3)
  const output = redactImageData(rawOutput)
  if (!callId && !output) return []
  const toolUseId = callId || `${sourceId}:tool`
  return [
    {
      sourceId: toolUseId,
      kind: 'tool_call',
      created_at: createdAt,
      text: '',
      tool: {
        name: attrs.get('name') ?? '',
        summary: '',
        status: status === 7 ? 'error' : 'done',
        output_tail: tailLines(output || `[工具步骤 ${status === 7 ? '执行失败' : '已完成'}]`),
      },
      toolUseId,
      isToolResult: true,
      stepGroup: true,
    },
  ]
}

export const parseAgyStepRow = (row: AgyStepRow): ParsedChatItem[] => {
  const idx = typeof row.idx === 'number' ? row.idx : 0
  const sourceId = `step:${idx}`
  const createdAt = protoTimestamp(row.metadata) ?? parseTimestamp(row.created_at ?? row.timestamp)
  const payload = row.step_payload
  if (typeof payload === 'string') {
    return parseAgyJsonRecord(safeJsonParse(payload), sourceId, createdAt)
  }
  if (!(payload instanceof Uint8Array)) {
    return parseAgyJsonRecord(row as JsonObject, sourceId, createdAt)
  }
  if (payload[0] === 123) {
    return parseAgyJsonRecord(
      safeJsonParse(Buffer.from(payload).toString('utf8')),
      sourceId,
      createdAt
    )
  }
  const root = decodeProtoFields(payload)
  const stepType = protoInt(root, 1) ?? row.step_type ?? 0
  const status = protoInt(root, 4) ?? row.status ?? 0
  if (stepType === 14 || root.has(19)) return parseAgyUserProto(root, sourceId, createdAt)
  if (stepType === 15 || root.has(20))
    return parseAgyPlannerProto(root, sourceId, createdAt, status)
  if (stepType === 132 || root.has(140)) return parseAgyToolProto(root, sourceId, createdAt, status)
  return []
}

const parseAgyJsonRecord = (
  rec: JsonObject | null,
  fallbackId: string,
  fallbackTime: number | null
): ParsedChatItem[] => {
  if (!rec) return []
  const createdAt =
    parseTimestamp(rec.created_at ?? rec.timestamp ?? rec.time ?? rec.createdAt) ?? fallbackTime
  const sourceId = `agy:${asString(rec.id) || String(rec.step_index ?? rec.idx ?? fallbackId)}`
  const type = asString(rec.type).toUpperCase()
  const source = asString(rec.source).toUpperCase()
  const status = asString(rec.status).toUpperCase()
  const role = asString(rec.role).toLowerCase()
  if (type === 'USER_INPUT' || role === 'user') {
    if (source && source !== 'USER_EXPLICIT' && !role) return []
    const userInput = asObject(rec.userInput)
    const items = Array.isArray(userInput?.items) ? userInput.items : []
    const raw =
      (typeof rec.content === 'string' ? rec.content : '') ||
      asString(userInput?.userResponse) ||
      items
        .map((i) => asString(asObject(i)?.text))
        .filter(Boolean)
        .join('\n') ||
      asString(rec.text)
    const text = cleanAgyUserText(raw)
    return text ? [cappedTextItem(sourceId, 'user', createdAt, text)] : []
  }
  const out: ParsedChatItem[] = []
  const thinking = asString(rec.thinking).trim()
  if (thinking) {
    out.push(
      cappedTextItem(`${sourceId}:think`, 'thinking', createdAt, thinking, { stepGroup: true })
    )
  }
  const calls = Array.isArray(rec.tool_calls) ? rec.tool_calls : []
  const content = asString(rec.content).trim()
  if (type === 'PLANNER_RESPONSE' || role === 'assistant' || thinking || calls.length > 0) {
    if (content) {
      out.push(
        cappedTextItem(`${sourceId}:text`, 'assistant', createdAt, redactImageData(content), {
          turnRole: calls.length > 0 ? 'process' : 'final',
        })
      )
    }
    calls.forEach((entry, i) => {
      const call = asObject(entry)
      if (!call) return
      const id = asString(call.id) || `${sourceId}:call:${i}`
      out.push(
        createToolCall(id, asString(call.name) || 'Tool', parseArgsObject(call.args), createdAt)
      )
    })
    return out
  }
  if (!content || type === 'CONVERSATION_HISTORY' || source === 'SYSTEM') return []
  const toolUseId = asString(rec.tool_call_id) || `${sourceId}:action`
  return [
    {
      sourceId: toolUseId,
      kind: 'tool_call',
      created_at: createdAt,
      text: '',
      tool: {
        name: type ? type.toLowerCase() : 'tool',
        summary: utf8Slice(content.replace(/\s+/g, ' '), 120),
        status: status === 'ERROR' || status === 'FAILED' ? 'error' : 'done',
        output_tail: tailLines(redactImageData(content)),
      },
      toolUseId,
      isToolResult: Boolean(rec.tool_call_id),
      stepGroup: true,
    },
  ]
}

export const parseAgyLine = (line: string): ParsedChatItem[] =>
  parseAgyJsonRecord(safeJsonParse(line), hashId(line).slice(0, 10), null)
