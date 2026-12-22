import type { ChatSessionSegment } from '../shared/types.ts'
import {
  type ChatBrandParser,
  createChatParser,
  type ParsedChatItem,
  parserForSegment,
} from './chat-parsers.ts'
import type { SafeTranscriptFile } from './chat-source.ts'
import {
  isSqliteChatPath,
  readSqliteChatPage,
  type SqliteChatPage,
  sqliteLiveReader,
} from './chat-sqlite.ts'
import { readJsonlWindowBackwards, resolveDocumentReader } from './chat-tailer.ts'

export interface SegmentCursor {
  segmentId: string
  file: SafeTranscriptFile
  brand: string
  readDoc?: () => ParsedChatItem[]
  beforeOffset: number
  readUpToOffset: number
  reachedStart: boolean
  docItems?: ParsedChatItem[]
  liveParser?: ChatBrandParser
  olderSql?: () => SqliteChatPage
}

export const createSegmentCursor = (
  segment: ChatSessionSegment,
  file: SafeTranscriptFile
): SegmentCursor => {
  const brand = segment.base_preset_id ?? segment.preset_id
  const parser = parserForSegment(segment.preset_id, segment.base_preset_id)
  const readDoc = resolveDocumentReader(file, parser, brand, segment.session_id)
  const cursor: SegmentCursor = {
    segmentId: segment.id,
    file,
    brand,
    ...(readDoc ? { readDoc } : {}),
    beforeOffset: file.stat.size,
    readUpToOffset: readDoc ? 0 : file.stat.size,
    reachedStart: !readDoc && file.stat.size === 0,
  }
  if (readDoc) {
    if (isSqliteChatPath(file.realPath)) {
      const latest = () => readSqliteChatPage(file.realPath, brand, segment.session_id ?? '')
      const sql = latest()
      cursor.docItems = sql.items
      cursor.olderSql = sql.older
      cursor.readDoc = sqliteLiveReader(latest, sql)
    } else {
      cursor.docItems = readDoc()
    }
    cursor.beforeOffset = cursor.docItems.length
    cursor.reachedStart = !cursor.olderSql && cursor.docItems.length === 0
  }
  return cursor
}

export const readSegmentCursorWindow = (
  cursor: SegmentCursor,
  pageSize: number
): ParsedChatItem[] => {
  if (cursor.readDoc) {
    const all = cursor.docItems ?? []
    const end = cursor.beforeOffset
    if (!end && cursor.olderSql) {
      const page = cursor.olderSql()
      cursor.olderSql = page.older
      cursor.reachedStart = !page.older
      return page.items
    }
    const start = Math.max(0, end - pageSize * 2)
    cursor.beforeOffset = start
    cursor.reachedStart = start === 0 && !cursor.olderSql
    return all.slice(start, end)
  }
  const parser = createChatParser(cursor.brand)
  // End markers and mirrored replies can land just after subscription.
  // Keep the parser for the newest bytes, never one used for an older page.
  if (cursor.beforeOffset === cursor.readUpToOffset) cursor.liveParser = parser
  const win = readJsonlWindowBackwards(cursor.file.realPath, cursor.beforeOffset, parser)
  cursor.beforeOffset = win.nextOffset
  cursor.reachedStart = win.reachedStart
  return win.items
}

// Find the exclusive end without allocating a filtered copy of the whole transcript.
export const historyEnd = (items: readonly { seq: number }[], beforeSeq: number): number => {
  let low = 0
  let high = items.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if ((items[mid]?.seq ?? Infinity) < beforeSeq) low = mid + 1
    else high = mid
  }
  return low
}
