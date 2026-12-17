import { basename } from 'node:path'
import {
  asObject,
  asString,
  capField,
  cleanUserText,
  hashId,
  type JsonObject,
  type ParsedChatItem,
  redactImageData,
  utf8Slice,
} from './chat-parser-utils.ts'

export interface ClaudeQueueState {
  queuedSourceByText: Map<string, string>
  recentUserTexts: Set<string>
  lastRecordHadImageRef: boolean
  pendingImageAttachment: boolean
}

export const createClaudeQueueState = (): ClaudeQueueState => ({
  queuedSourceByText: new Map(),
  recentUserTexts: new Set(),
  lastRecordHadImageRef: false,
  pendingImageAttachment: false,
})

export const normalizeQueueKey = (text: string): string =>
  text.replace(/\s+/g, ' ').trim().slice(0, 2000)

const rememberUserText = (state: ClaudeQueueState, text: string): void => {
  const key = normalizeQueueKey(text)
  if (!key) return
  state.recentUserTexts.add(key)
  if (state.recentUserTexts.size > 64) {
    const oldest = state.recentUserTexts.values().next().value
    if (oldest !== undefined) state.recentUserTexts.delete(oldest)
  }
}

export const noteFormalUserRecord = (
  state: ClaudeQueueState,
  rawText: string,
  visibleText: string,
  hasImageBlock: boolean
): boolean => {
  const hadImageRef = /\[Image #\d+\]/.test(rawText) || hasImageBlock
  state.lastRecordHadImageRef = hadImageRef
  const key = normalizeQueueKey(visibleText)
  if (!key) return false
  const wasQueued = state.queuedSourceByText.delete(key)
  rememberUserText(state, visibleText)
  return wasQueued
}

const isImageAttachment = (record: JsonObject, att: JsonObject): boolean => {
  const type = asString(att.type)
  if (/^(?:image|photo|screenshot)/i.test(type)) return true
  const mime = asString(att.media_type) || asString(att.mimeType) || asString(att.mime_type)
  return mime.startsWith('image/') || record.imageIndex !== undefined
}

export const parseClaudeAttachment = (
  record: JsonObject,
  createdAt: number | null,
  lineHash: string,
  state: ClaudeQueueState
): ParsedChatItem[] => {
  const precededByImageRef = state.lastRecordHadImageRef
  state.lastRecordHadImageRef = false
  const att = asObject(record.attachment)
  if (!att) return []
  const recordId = asString(record.uuid) || lineHash
  if (att.type === 'queued_command') {
    const raw = redactImageData(
      asString(att.command) || asString(att.text) || asString(att.content) || asString(att.prompt)
    )
    const cleaned = cleanUserText(raw)
    if (!cleaned) return []
    const key = normalizeQueueKey(cleaned.text)
    if (state.recentUserTexts.has(key)) return []
    state.queuedSourceByText.set(key, `queue:${recordId}`)
    return [
      {
        sourceId: `queue:${recordId}`,
        kind: cleaned.kind,
        created_at: createdAt,
        text: capField(cleaned.text).text,
      },
    ]
  }
  if (!isImageAttachment(record, att)) return []
  const filePath = asString(att.filePath) || asString(att.file_path) || asString(att.path)
  const label = filePath ? `[图片] ${basename(filePath)}` : '[图片]'
  if (!filePath && precededByImageRef) return []
  state.pendingImageAttachment = true
  return [
    {
      sourceId: `att:${recordId}`,
      kind: 'user',
      created_at: createdAt,
      text: label,
    },
  ]
}

const queueRawText = (record: JsonObject): string => {
  const nested = asObject(record.queueOperation)
  const raw =
    record.content ??
    asObject(record.message)?.content ??
    record.prompt ??
    nested?.content ??
    nested?.prompt
  if (typeof raw === 'string') return redactImageData(raw)
  if (!Array.isArray(raw)) return ''
  return redactImageData(
    raw
      .map((entry) => {
        const block = asObject(entry)
        if (!block) return ''
        if (block.type === 'text') return asString(block.text)
        return block.type === 'image' ? '[图片]' : ''
      })
      .filter(Boolean)
      .join('\n')
  )
}

export const parseClaudeQueueOperation = (
  record: JsonObject,
  createdAt: number | null,
  lineHash: string,
  state: ClaudeQueueState
): ParsedChatItem[] => {
  state.lastRecordHadImageRef = false
  const nested = asObject(record.queueOperation)
  const operation = asString(record.operation) || asString(nested?.operation)
  const rawText = queueRawText(record)
  const key = normalizeQueueKey(rawText)
  const opId =
    asString(record.id ?? record.messageId ?? record.queueId ?? record.uuid) ||
    (key ? hashId(key) : lineHash)
  if (operation === 'remove' || operation === 'dequeue' || operation === 'cancel') {
    state.queuedSourceByText.delete(key)
    const excerpt = key ? `：${utf8Slice(key, 120)}` : ''
    return [
      {
        sourceId: `queue-op:${opId}`,
        kind: 'system',
        created_at: createdAt,
        text: `已取消排队消息${excerpt}`,
      },
    ]
  }
  const cleaned = cleanUserText(rawText)
  if (!cleaned) return []
  const cleanKey = normalizeQueueKey(cleaned.text)
  if (state.recentUserTexts.has(cleanKey)) {
    state.queuedSourceByText.delete(cleanKey)
    return []
  }
  const sourceId = state.queuedSourceByText.get(cleanKey) ?? `queue:${opId}`
  state.queuedSourceByText.set(cleanKey, sourceId)
  if (state.queuedSourceByText.size > 64) {
    const oldest = state.queuedSourceByText.keys().next().value
    if (oldest !== undefined) state.queuedSourceByText.delete(oldest)
  }
  if (operation === 'absorbed_mid_turn') rememberUserText(state, cleaned.text)
  const capped = capField(cleaned.text)
  return [
    {
      sourceId,
      kind: cleaned.kind,
      created_at: createdAt,
      text: capped.text,
      ...(cleaned.deliveries ? { deliveries: cleaned.deliveries } : {}),
      ...(capped.truncated ? { truncated: true, original_bytes: capped.originalBytes } : {}),
    },
  ]
}
