import {
  type ChatBrandParser,
  extractOversizedLineHint,
  MAX_LINE_BYTES,
  MAX_PARTIAL_BYTES,
  type ParsedChatItem,
  safeJsonParse,
} from './chat-parser-utils.ts'

const EMPTY_BUFFER = Buffer.alloc(0)

export const parseChunkLines = (buffer: Buffer, parser: ChatBrandParser): ParsedChatItem[] => {
  const out: ParsedChatItem[] = []
  for (const rawLine of buffer.toString('utf8').split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    try {
      const isOversized = Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES
      out.push(...(isOversized ? extractOversizedLineHint(line) : parser.parseLine(line)))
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
