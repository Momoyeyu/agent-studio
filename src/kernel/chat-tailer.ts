import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  statSync,
} from 'node:fs'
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

const TAIL_ANCHOR_BYTES = 4096
const ALIGN_SCAN_BYTES = 4096
const EMPTY_BUFFER = Buffer.alloc(0)

// Holding a read-only descriptor across polls blocks MoveFileExW atomic compact renames on
// Windows (EPERM), so every read only copies bytes inside the open and decodes/parses after close.
const withReadOnlyFd = <T>(realPath: string, read: (fd: number) => T): T | null => {
  let fd: number | null = null
  try {
    fd = openSync(realPath, constants.O_RDONLY)
    return read(fd)
  } catch {
    return null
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

const readUpTo = (fd: number, position: number, length: number): Buffer => {
  if (length <= 0) return EMPTY_BUFFER
  const buffer = Buffer.allocUnsafe(length)
  let total = 0
  while (total < length) {
    const bytesRead = readSync(fd, buffer, total, length - total, position + total)
    if (bytesRead <= 0) break
    total += bytesRead
  }
  return buffer.subarray(0, total)
}

const statBig = (path: string): BigIntStats | null => {
  try {
    return statSync(path, { bigint: true })
  } catch {
    return null
  }
}

const statStamp = (path: string): string => {
  const st = statBig(path)
  return st ? `${st.mtimeNs}:${st.size}` : ''
}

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
    try {
      const isOversized = Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES
      out.push(...(isOversized ? extractOversizedLineHint(line) : parser.parseLine(line)))
    } catch {
      // Skip a single unparseable line without dropping the rest of the window.
    }
  }
  return out
}

export const readJsonlWindowBackwards = (
  realPath: string,
  endOffset: number,
  parser: ChatBrandParser,
  maxBytes = READ_WINDOW_BYTES
): HistoryWindow => {
  const win = withReadOnlyFd(realPath, (fd) => {
    const end = Math.min(endOffset, fstatSync(fd).size)
    const start = Math.max(0, end - maxBytes)
    return { start, buffer: readUpTo(fd, start, end - start) }
  })
  if (!win) return { items: [], windowStart: endOffset, nextOffset: 0, reachedStart: true }
  const { start, buffer } = win
  if (start === 0) {
    const items = parseChunkLines(buffer.toString('utf8'), parser)
    return { items, windowStart: 0, nextOffset: 0, reachedStart: true }
  }
  const firstNewline = buffer.indexOf(10)
  if (firstNewline === -1) {
    return { items: [], windowStart: start, nextOffset: start, reachedStart: false }
  }
  return {
    items: parseChunkLines(buffer.subarray(firstNewline + 1).toString('utf8'), parser),
    windowStart: start,
    nextOffset: start + firstNewline + 1,
    reachedStart: false,
  }
}

export const readGeminiDocumentWindow = (
  realPath: string,
  parser: ChatBrandParser
): ParsedChatItem[] => {
  if (!parser.parseDocument) return []
  const buffer = withReadOnlyFd(realPath, (fd) => {
    const size = fstatSync(fd).size
    const start = Math.max(0, size - GEMINI_DOC_WINDOW_BYTES)
    return readUpTo(fd, start, size - start)
  })
  if (!buffer) return []
  try {
    return parser.parseDocument(buffer.toString('utf8'))
  } catch {
    return []
  }
}

export interface TailIncrement {
  items: ParsedChatItem[]
  reset?: 'compact' | 'truncated'
}

interface FileIdentity {
  dev: bigint
  ino: bigint
}

interface JsonlChunk {
  buffer: Buffer
  reset?: 'compact' | 'truncated'
}

// ino === 0 (some SMB/FAT drivers) means identity is unknown, never "same file"; callers then
// fall back to size + tail anchor checks. dev === 0 (Windows volumes without a serial) is ignored.
// Because descriptors are not pinned between polls, inode reuse after replace is reported as
// 'truncated' (content rewritten) rather than 'compact'.
const isSameIdentity = (tracked: FileIdentity, st: BigIntStats): boolean => {
  if (tracked.ino === 0n || st.ino === 0n) return true
  if (tracked.ino !== st.ino) return false
  if (tracked.dev === 0n || st.dev === 0n) return true
  return tracked.dev === st.dev
}

const appendAnchor = (prev: Buffer | null, chunk: Buffer): Buffer => {
  if (chunk.length >= TAIL_ANCHOR_BYTES) {
    return Buffer.from(chunk.subarray(chunk.length - TAIL_ANCHOR_BYTES))
  }
  if (!prev || prev.length === 0) return Buffer.from(chunk)
  const keep = Math.min(prev.length, TAIL_ANCHOR_BYTES - chunk.length)
  return Buffer.concat([prev.subarray(prev.length - keep), chunk])
}

export class TranscriptTailer {
  private identity: FileIdentity | null = null
  private readonly initialDev: number
  private readonly initialIno: number
  private lastMtimeNs: bigint | null = null
  private lastCtimeNs: bigint | null = null
  private offset: number
  private anchor: Buffer | null = null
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
    this.initialDev = file.stat.dev
    this.initialIno = file.stat.ino
    this.offset = this.isDoc ? 0 : startOffset
  }

  get currentOffset(): number {
    return this.offset
  }

  // file.stat rounds unsigned 64-bit ids (Windows NTFS ino > 2^53) to float64 while BigIntStats
  // stores them signed; compare the first stat as unsigned float64 so the same inode matches.
  private matchesTrackedIdentity(st: BigIntStats): boolean {
    if (this.identity) return isSameIdentity(this.identity, st)
    if (this.initialIno === 0 || st.ino === 0n) return true
    if (Number(BigInt.asUintN(64, st.ino)) !== this.initialIno) return false
    if (this.initialDev === 0 || st.dev === 0n) return true
    return Number(BigInt.asUintN(64, st.dev)) === this.initialDev
  }

  private adoptStat(st: BigIntStats): void {
    this.identity = { dev: st.dev, ino: st.ino }
    this.lastMtimeNs = st.mtimeNs
    this.lastCtimeNs = st.ctimeNs
  }

  readIncrement(): TailIncrement {
    if (this.isDoc) return this.readDocIncrement()
    const chunk = this.readJsonlChunk()
    if (!chunk) return { items: [] }
    const items = chunk.buffer.length > 0 ? this.consumeLines(chunk.buffer.toString('utf8')) : []
    return chunk.reset ? { items, reset: chunk.reset } : { items }
  }

  // On Windows, name-based statSync (GetFileInformationByName on Win11 24H2+, or the directory
  // query fallback) can report stale NTFS directory-entry size/mtime while a writer keeps its
  // handle open, so always fstat a short-lived descriptor there.
  private readJsonlChunk(): JsonlChunk | null {
    if (process.platform !== 'win32') {
      const preOpenStat = statBig(this.file.realPath)
      if (!preOpenStat) {
        this.lastMtimeNs = null
        this.lastCtimeNs = null
        return null
      }
      if (this.canSkipOpen(preOpenStat)) return null
    }
    return withReadOnlyFd(this.file.realPath, (fd) => this.readJsonlFromFd(fd))
  }

  private canSkipOpen(st: BigIntStats): boolean {
    if (this.lastMtimeNs === null || this.lastCtimeNs === null) return false
    if (!this.identity || this.identity.ino === 0n || st.ino === 0n) return false
    if (this.offset > 0 && this.anchor === null) return false
    if (!this.matchesTrackedIdentity(st)) return false
    if (st.size !== BigInt(this.offset)) return false
    return st.mtimeNs === this.lastMtimeNs && st.ctimeNs === this.lastCtimeNs
  }

  private readJsonlFromFd(fd: number): JsonlChunk | null {
    const st = fstatSync(fd, { bigint: true })
    const size = Number(st.size)
    if (!this.matchesTrackedIdentity(st)) return this.resetFromFd(fd, 'compact')
    if (size < this.offset) return this.resetFromFd(fd, 'truncated')
    if (this.offset > 0 && !this.verifyOrSeedAnchor(fd)) {
      return this.resetFromFd(fd, 'truncated')
    }
    this.adoptStat(st)
    if (size <= this.offset) return null
    const buffer = readUpTo(fd, this.offset, Math.min(size - this.offset, READ_WINDOW_BYTES))
    if (buffer.length === 0) return null
    this.offset += buffer.length
    this.anchor = appendAnchor(this.anchor, buffer)
    return { buffer }
  }

  private verifyOrSeedAnchor(fd: number): boolean {
    const length = this.anchor ? this.anchor.length : Math.min(this.offset, TAIL_ANCHOR_BYTES)
    const current = readUpTo(fd, this.offset - length, length)
    if (current.length < length) return false
    if (this.anchor === null) {
      this.anchor = current
      return true
    }
    return current.equals(this.anchor)
  }

  // Re-reads the tail window from the already-open descriptor and commits state only when the
  // window is complete. When start > 0 the window is >= READ_WINDOW_BYTES - ALIGN_SCAN_BYTES,
  // so the anchor always comes from the buffer itself (start === 0 whenever buffer < 4 KiB).
  private resetFromFd(fd: number, reason: 'compact' | 'truncated'): JsonlChunk | null {
    const st = fstatSync(fd, { bigint: true })
    const size = Number(st.size)
    let start = Math.max(0, size - READ_WINDOW_BYTES)
    let isUnaligned = false
    if (start > 0) {
      const scan = readUpTo(fd, start, Math.min(ALIGN_SCAN_BYTES, size - start))
      const newline = scan.indexOf(10)
      if (newline === -1) isUnaligned = true
      else start += newline + 1
    }
    const buffer = readUpTo(fd, start, size - start)
    if (buffer.length < size - start) return null
    const anchor = appendAnchor(null, buffer)
    this.adoptStat(st)
    this.offset = start + buffer.length
    this.anchor = anchor.length > 0 ? anchor : null
    this.partial = ''
    this.droppingPartial = isUnaligned
    return { buffer, reset: reason }
  }

  private readDocIncrement(): TailIncrement {
    const st = statBig(this.file.realPath)
    if (!st) return { items: [] }
    const stamp = `${st.mtimeNs}:${st.size}:${this.isSqlite ? statStamp(`${this.file.realPath}-wal`) : ''}`
    const isReplaced = !this.matchesTrackedIdentity(st)
    this.adoptStat(st)
    if (isReplaced) {
      this.seenDocItems.clear()
      const items = this.readJsonDoc()
      this.lastDocStamp = items.length > 0 ? stamp : ''
      return { items, reset: 'compact' }
    }
    if (stamp === this.lastDocStamp) return { items: [] }
    this.lastDocStamp = stamp
    return { items: this.readJsonDoc() }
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

  close(): void {
    // Descriptors are opened and closed within each read; state is kept so polling can resume.
  }
}
