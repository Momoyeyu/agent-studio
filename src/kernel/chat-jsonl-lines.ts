import {
  asObject,
  asString,
  type ChatBrandParser,
  capField,
  extractOversizedLineHint,
  hashId,
  MAX_LINE_BYTES,
  MAX_PARTIAL_BYTES,
  type ParsedChatItem,
  parseTimestamp,
  redactImageData,
  safeJsonParse,
} from './chat-parser-utils.ts'

const EMPTY_BUFFER = Buffer.alloc(0)

// Large records often contain a short public answer alongside a large image.
// Only extract message text, never the raw payload or hidden model fields.
const oversizedMessage = (line: string): ParsedChatItem[] => {
  const record = safeJsonParse(line)
  if (!record || record.isApiErrorMessage) return extractOversizedLineHint(line)
  const payload = asObject(record.payload) ?? asObject(record.message) ?? record
  const type = asString(payload.type)
  const assistant =
    record.type === 'assistant' ||
    payload.role === 'assistant' ||
    type === 'agent_message' ||
    type === 'task_complete' ||
    record.type === 'PLANNER_RESPONSE'
  if (!assistant) return extractOversizedLineHint(line)
  const content = payload.last_agent_message ?? payload.content ?? payload.message
  const parts = Array.isArray(content) ? content : [content]
  const raw = parts
    .map((part) => {
      const block = asObject(part)
      if (!block) return asString(part)
      if (block.type !== 'text' && block.type !== 'output_text') return ''
      return asString(block.text)
    })
    .filter(Boolean)
    .join('\n')
    .trim()
  if (!raw) return extractOversizedLineHint(line)
  const text = capField(redactImageData(raw))
  const id = asString(payload.id) || asString(record.uuid) || hashId(line)
  return [
    {
      sourceId: id,
      kind: 'assistant',
      created_at: parseTimestamp(record.timestamp ?? record.created_at),
      text: text.text,
      ...(payload.phase === 'final_answer' ||
      type === 'task_complete' ||
      payload.stop_reason === 'end_turn'
        ? { turnRole: 'final' as const }
        : {}),
      ...(text.truncated ? { truncated: true, original_bytes: text.originalBytes } : {}),
    },
  ]
}

export const parseChunkLines = (buffer: Buffer, parser: ChatBrandParser): ParsedChatItem[] => {
  const out: ParsedChatItem[] = []
  for (const rawLine of buffer.toString('utf8').split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    try {
      const isOversized = Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES
      out.push(...(isOversized ? oversizedMessage(line) : parser.parseLine(line)))
    } catch {
      // Skip a single unparseable line without dropping the rest of the window.
    }
  }
  return out
}

export class JsonlLineBuffer {
  private partial = EMPTY_BUFFER
  private droppingPartial = false

  constructor(private readonly parser: ChatBrandParser) {}

  reset(unaligned = false): void {
    this.partial = EMPTY_BUFFER
    this.droppingPartial = unaligned
  }

  // The history reader already materialized a valid final JSON record, even without a newline.
  // Keep only unfinished bytes so the first append can complete that record without a duplicate.
  seed(buffer: Buffer, reachedStart: boolean): void {
    const lastNewline = buffer.lastIndexOf(10)
    if (lastNewline === -1 && !reachedStart) {
      this.droppingPartial = true
      return
    }
    const rest = buffer.subarray(lastNewline + 1)
    if (rest.length === 0) return
    if (rest.length > MAX_PARTIAL_BYTES || safeJsonParse(rest.toString('utf8'))) {
      this.droppingPartial = true
    } else {
      this.partial = Buffer.from(rest)
    }
  }

  // Some CLIs end a turn with a complete JSON object but no newline. Wait
  // for a quiet poll so an in-flight split write still follows normal framing.
  flushComplete(): ParsedChatItem[] {
    if (!this.partial.length || !safeJsonParse(this.partial.toString('utf8'))) return []
    const complete = this.partial
    this.reset(true)
    return parseChunkLines(complete, this.parser)
  }

  consume(buffer: Buffer): ParsedChatItem[] {
    let data = buffer
    if (this.droppingPartial) {
      const newline = data.indexOf(10)
      if (newline === -1) return []
      data = data.subarray(newline + 1)
      this.droppingPartial = false
    } else if (this.partial.length > 0) {
      data = Buffer.concat([this.partial, data])
      this.partial = EMPTY_BUFFER
    }
    const lastNewline = data.lastIndexOf(10)
    const rest = data.subarray(lastNewline + 1)
    if (rest.length > MAX_PARTIAL_BYTES) this.droppingPartial = true
    else this.partial = Buffer.from(rest)
    return lastNewline === -1 ? [] : parseChunkLines(data.subarray(0, lastNewline), this.parser)
  }
}
