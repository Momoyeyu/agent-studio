import { closeSync, constants, fstatSync, openSync, readSync, statSync } from 'node:fs'
import {
  type ChatBrandParser,
  extractOversizedLineHint,
  GEMINI_DOC_WINDOW_BYTES,
  MAX_LINE_BYTES,
  MAX_PARTIAL_BYTES,
  type ParsedChatItem,
  READ_WINDOW_BYTES,
} from './chat-parsers.ts'
import type { SafeTranscriptFile } from './chat-source.ts'
import { isSqliteChatPath, readSqliteChatDocument } from './chat-sqlite.ts'

export const resolveDocumentReader = (
  file: SafeTranscriptFile,
  parser: ChatBrandParser,
  brand: string,
  sessionId: string | null
): (() => ParsedChatItem[]) | undefined => {
  if (isSqliteChatPath(file.realPath)) {
    return () => readSqliteChatDocument(file.realPath, brand, sessionId ?? '')
  }
  if (file.path.toLowerCase().endsWith('.json') && parser.parseDocument) {
    return () => readGeminiDocumentWindow(file.realPath, parser)
  }
  return undefined
}

export interface HistoryWindow {
  items: ParsedChatItem[]
  windowStart: number
  nextOffset: number
  reachedStart: boolean
}

const parseChunkLines = (chunk: string, parser: ChatBrandParser): ParsedChatItem[] => {
  const out: ParsedChatItem[] = []
  for (const rawLine of chunk.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
      out.push(...extractOversizedLineHint(line))
      continue
    }
    out.push(...parser.parseLine(line))
  }
  return out
}

export const readJsonlWindowBackwards = (
  realPath: string,
  endOffset: number,
  parser: ChatBrandParser,
  maxBytes = READ_WINDOW_BYTES
): HistoryWindow => {
  let fd: number | null = null
  try {
    fd = openSync(realPath, constants.O_RDONLY)
    const size = fstatSync(fd).size
    const end = Math.min(endOffset, size)
    if (end <= 0) return { items: [], windowStart: 0, nextOffset: 0, reachedStart: true }
    const start = Math.max(0, end - maxBytes)
    const buffer = Buffer.allocUnsafe(end - start)
    const bytesRead = readSync(fd, buffer, 0, buffer.length, start)
    const text = buffer.subarray(0, bytesRead).toString('utf8')
    if (start === 0) {
      return {
        items: parseChunkLines(text, parser),
        windowStart: 0,
        nextOffset: 0,
        reachedStart: true,
      }
    }
    const firstNewline = text.indexOf('\n')
    if (firstNewline === -1) {
      return { items: [], windowStart: start, nextOffset: start, reachedStart: false }
    }
    const completeOffset = start + Buffer.byteLength(text.slice(0, firstNewline + 1), 'utf8')
    return {
      items: parseChunkLines(text.slice(firstNewline + 1), parser),
      windowStart: start,
      nextOffset: completeOffset,
      reachedStart: false,
    }
  } catch {
    return { items: [], windowStart: endOffset, nextOffset: 0, reachedStart: true }
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close errors on read-only descriptors.
      }
    }
  }
}

export const readGeminiDocumentWindow = (
  realPath: string,
  parser: ChatBrandParser
): ParsedChatItem[] => {
  if (!parser.parseDocument) return []
  let fd: number | null = null
  try {
    fd = openSync(realPath, constants.O_RDONLY)
    const size = fstatSync(fd).size
    const start = Math.max(0, size - GEMINI_DOC_WINDOW_BYTES)
    const buffer = Buffer.allocUnsafe(size - start)
    const bytesRead = readSync(fd, buffer, 0, buffer.length, start)
    return parser.parseDocument(buffer.subarray(0, bytesRead).toString('utf8'))
  } catch {
    return []
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close errors.
      }
    }
  }
}

export interface TailIncrement {
  items: ParsedChatItem[]
  reset?: 'compact' | 'truncated'
}

const statStamp = (path: string): string => {
  try {
    const st = statSync(path)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return ''
  }
}

export class TranscriptTailer {
  private fd: number | null = null
  private dev = 0
  private ino = 0
  private offset: number
  private partial = ''
  private droppingPartial = false
  private readonly isDoc: boolean
  private readonly isSqlite: boolean
  private readonly seenDocItems = new Map<string, string>()
  private lastDocStamp = ''

  constructor(
    private readonly file: SafeTranscriptFile,
    private readonly parser: ChatBrandParser,
    startOffset: number,
    private readonly readDoc?: () => ParsedChatItem[]
  ) {
    this.isDoc = Boolean(readDoc) || file.path.toLowerCase().endsWith('.json')
    this.isSqlite = isSqliteChatPath(file.realPath)
    this.dev = file.stat.dev
    this.ino = file.stat.ino
    this.offset = this.isDoc ? 0 : startOffset
  }

  get currentOffset(): number {
    return this.offset
  }

  private ensureOpen(): boolean {
    if (this.readDoc) return true
    if (this.fd !== null) return true
    try {
      this.fd = openSync(this.file.realPath, constants.O_RDONLY)
      const st = fstatSync(this.fd)
      this.dev = st.dev
      this.ino = st.ino
      return true
    } catch {
      this.fd = null
      return false
    }
  }

  private reopen(): void {
    this.close()
    this.partial = ''
    this.droppingPartial = false
    this.seenDocItems.clear()
    this.lastDocStamp = ''
    if (this.readDoc) return
    if (!this.ensureOpen() || this.fd === null) return
    const size = fstatSync(this.fd).size
    this.offset = this.isDoc ? 0 : Math.max(0, size - READ_WINDOW_BYTES)
    if (this.offset > 0) {
      const buf = Buffer.allocUnsafe(Math.min(4096, size - this.offset))
      const n = readSync(this.fd, buf, 0, buf.length, this.offset)
      const nl = buf.subarray(0, n).indexOf(10)
      if (nl !== -1) this.offset += nl + 1
    }
  }

  private readJsonDoc(): ParsedChatItem[] {
    const parsed = this.readDoc
      ? this.readDoc()
      : readGeminiDocumentWindow(this.file.realPath, this.parser)
    const fresh: ParsedChatItem[] = []
    for (const item of parsed) {
      const key = item.toolUseId && item.isToolResult ? `${item.toolUseId}:result` : item.sourceId
      const tool = item.tool
      const sig = [
        item.turnRole ?? '',
        item.text,
        tool?.name ?? '',
        tool?.status ?? '',
        tool?.summary ?? '',
        tool?.output_tail ?? '',
      ].join('\u0000')
      if (this.seenDocItems.get(key) === sig) continue
      this.seenDocItems.set(key, sig)
      fresh.push(item)
    }
    if (this.seenDocItems.size > 4096) this.seenDocItems.clear()
    return fresh
  }

  private consumeLines(text: string): ParsedChatItem[] {
    let data = text
    if (this.droppingPartial) {
      const nl = data.indexOf('\n')
      if (nl === -1) return []
      data = data.slice(nl + 1)
      this.droppingPartial = false
    } else if (this.partial) {
      data = this.partial + data
      this.partial = ''
    }
    const lastNewline = data.lastIndexOf('\n')
    if (lastNewline === -1) {
      if (Buffer.byteLength(data, 'utf8') > MAX_PARTIAL_BYTES) this.droppingPartial = true
      else this.partial = data
      return []
    }
    const complete = data.slice(0, lastNewline)
    const rest = data.slice(lastNewline + 1)
    if (Buffer.byteLength(rest, 'utf8') > MAX_PARTIAL_BYTES) this.droppingPartial = true
    else this.partial = rest
    return parseChunkLines(complete, this.parser)
  }

  readIncrement(): TailIncrement {
    let st: ReturnType<typeof statSync>
    try {
      st = statSync(this.file.path)
    } catch {
      return { items: [] }
    }
    if (st.dev !== this.dev || st.ino !== this.ino) {
      this.reopen()
      if (this.fd === null && !this.readDoc) return { items: [], reset: 'compact' }
      return { items: this.isDoc ? this.readJsonDoc() : this.readAvailable(), reset: 'compact' }
    }
    if (this.isDoc) {
      const stamp = `${st.mtimeMs}:${st.size}:${this.isSqlite ? statStamp(`${this.file.realPath}-wal`) : ''}`
      if (stamp === this.lastDocStamp) return { items: [] }
      this.lastDocStamp = stamp
    }
    if (!this.isDoc && st.size < this.offset) {
      this.reopen()
      if (this.fd === null) return { items: [], reset: 'truncated' }
      return { items: this.readAvailable(), reset: 'truncated' }
    }
    if (!this.ensureOpen()) return { items: [] }
    return { items: this.isDoc ? this.readJsonDoc() : this.readAvailable() }
  }

  private readAvailable(): ParsedChatItem[] {
    if (this.fd === null) return []
    try {
      const size = fstatSync(this.fd).size
      if (size <= this.offset) return []
      const length = Math.min(size - this.offset, READ_WINDOW_BYTES)
      const buffer = Buffer.allocUnsafe(length)
      const bytesRead = readSync(this.fd, buffer, 0, length, this.offset)
      if (bytesRead <= 0) return []
      this.offset += bytesRead
      return this.consumeLines(buffer.subarray(0, bytesRead).toString('utf8'))
    } catch {
      return []
    }
  }

  close(): void {
    if (this.fd !== null) {
      try {
        closeSync(this.fd)
      } catch {
        // Ignore close errors.
      }
      this.fd = null
    }
  }
}
