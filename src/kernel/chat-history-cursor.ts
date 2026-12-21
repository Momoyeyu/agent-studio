import type { ChatSessionSegment } from '../shared/types.ts'
import { createChatParser, type ParsedChatItem, parserForSegment } from './chat-parsers.ts'
import type { SafeTranscriptFile } from './chat-source.ts'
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
    cursor.docItems = readDoc()
    cursor.beforeOffset = cursor.docItems.length
    cursor.reachedStart = cursor.docItems.length === 0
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
    const start = Math.max(0, end - pageSize * 2)
    cursor.beforeOffset = start
    cursor.reachedStart = start === 0
    return all.slice(start, end)
  }
  const win = readJsonlWindowBackwards(
    cursor.file.realPath,
    cursor.beforeOffset,
    createChatParser(cursor.brand)
  )
  cursor.beforeOffset = win.nextOffset
  cursor.reachedStart = win.reachedStart
  return win.items
}
