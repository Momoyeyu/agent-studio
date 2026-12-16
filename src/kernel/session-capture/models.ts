import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { readFirstJsonLine } from './fs.ts'

const MODEL_TAIL_BYTES = 131072
const MODEL_JSON_MAX_BYTES = 2 * 1024 * 1024

export interface TranscriptModelRecord {
  model: string
  byteOffset: number
  timestampMs: number | null
}

const cleanTranscriptModel = (value: unknown): string | null => {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.startsWith('<') || trimmed.length > 200 || /[\r\n]/.test(trimmed)) {
    return null
  }
  return trimmed
}

const asObj = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

const parseRecordTimestamp = (record: Record<string, unknown>): number | null => {
  const raw = record.timestamp ?? record.created_at ?? record.createdAt
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1e12 ? raw : raw * 1000
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

const modelFromRecord = (brand: string, obj: Record<string, unknown>): string | null => {
  if (obj.isSidechain === true) return null
  const type = typeof obj.type === 'string' ? obj.type : ''
  const message = asObj(obj.message)
  const payload = asObj(obj.payload)

  if (brand === 'claude') {
    return type === 'assistant' ? cleanTranscriptModel(message?.model) : null
  }
  if (brand === 'codex') {
    if (type === 'turn_context' || type === 'session_meta') {
      return cleanTranscriptModel(payload?.model)
    }
    return null
  }

  const role =
    (typeof obj.role === 'string' ? obj.role : null) ??
    (typeof message?.role === 'string' ? message.role : null)
  const isAssistantRecord =
    role === 'assistant' ||
    role === 'model' ||
    type === 'assistant' ||
    type === 'gemini' ||
    type === 'model' ||
    type === 'turn_context' ||
    type === 'session_meta'
  if (!isAssistantRecord) return null
  return (
    cleanTranscriptModel(message?.model) ??
    cleanTranscriptModel(payload?.model) ??
    cleanTranscriptModel(obj.model)
  )
}

const modelFromJsonDocument = (
  brand: string,
  fd: number,
  size: number
): TranscriptModelRecord | null => {
  if (size > MODEL_JSON_MAX_BYTES) return null
  const buf = Buffer.alloc(size)
  const bytesRead = readSync(fd, buf, 0, size, 0)
  const doc = asObj(JSON.parse(buf.subarray(0, bytesRead).toString('utf8')))
  if (!doc) return null
  if (Array.isArray(doc.messages)) {
    for (let i = doc.messages.length - 1; i >= 0; i--) {
      const item = asObj(doc.messages[i])
      if (!item) continue
      const model = modelFromRecord(brand, item)
      if (model) {
        return { model, byteOffset: -1, timestampMs: parseRecordTimestamp(item) }
      }
    }
  }
  const model = cleanTranscriptModel(doc.model)
  return model ? { model, byteOffset: -1, timestampMs: parseRecordTimestamp(doc) } : null
}

const modelFromJsonlTail = (
  brand: string,
  fd: number,
  size: number
): TranscriptModelRecord | null => {
  const tailLen = Math.min(size, MODEL_TAIL_BYTES)
  const tailBuf = Buffer.alloc(tailLen)
  const tailRead = readSync(fd, tailBuf, 0, tailLen, size - tailLen)
  let tailText = tailBuf.subarray(0, tailRead).toString('utf8')
  if (size > tailLen) {
    const firstNewline = tailText.indexOf('\n')
    tailText = firstNewline >= 0 ? tailText.slice(firstNewline + 1) : ''
  }
  let end = tailText.length
  let lineEndByte = size
  while (end > 0) {
    const nl = tailText.lastIndexOf('\n', end - 1)
    const line = tailText.slice(nl + 1, end)
    const lineStartByte = lineEndByte - Buffer.byteLength(line, 'utf8')
    end = nl
    lineEndByte = lineStartByte - 1
    const start = line.charCodeAt(0) === 123 ? 0 : line.search(/\S/)
    if (start < 0 || line.charCodeAt(start) !== 123) continue
    try {
      const record = asObj(JSON.parse(line))
      if (!record) continue
      const model = modelFromRecord(brand, record)
      if (model) {
        return { model, byteOffset: lineStartByte, timestampMs: parseRecordTimestamp(record) }
      }
    } catch {
      // Skip partially flushed trailing line.
    }
  }
  return null
}

export const readTranscriptModelRecord = (
  file: string,
  brand: string
): TranscriptModelRecord | null => {
  if (brand === 'agy' || brand === 'opencode') return null
  let fd: number | null = null
  try {
    fd = openSync(file, 'r')
    const size = fstatSync(fd).size
    if (size <= 0) return null

    if (file.endsWith('.json')) {
      return modelFromJsonDocument(brand, fd, size)
    }

    const tailRecord = modelFromJsonlTail(brand, fd, size)
    if (tailRecord) return tailRecord

    if (brand === 'codex') {
      const { value } = readFirstJsonLine(file)
      if (value?.type === 'session_meta') {
        const model = cleanTranscriptModel(asObj(value.payload)?.model)
        if (model) return { model, byteOffset: 0, timestampMs: parseRecordTimestamp(value) }
      }
    }
    return null
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

export const extractTranscriptModel = (file: string, brand: string): string | null =>
  readTranscriptModelRecord(file, brand)?.model ?? null

const LINE_PREFIX = String.raw`(?:^|\r?\n)[\s⏺⎿✓✔•●◆▪│|›»>*-]*`
const EXPLICIT_MODEL_SWITCH_RE = new RegExp(
  `${LINE_PREFIX}(?:` +
    String.raw`(?:set|switched|changed|updated)\s+(?:the\s+)?model\s+to\s+|` +
    String.raw`model\s+(?:set|changed|switched|updated)\s+to\s+|` +
    String.raw`switched\s+to\s+(?:the\s+)?model\s+|` +
    String.raw`(?:now\s+)?using\s+model\s*:?\s+` +
    String.raw`)([^\r\n]+)`,
  'gi'
)
const CODEX_BARE_MODEL_RE = new RegExp(`${LINE_PREFIX}model:\\s*([A-Za-z0-9][^\\r\\n]*)`, 'gi')

const cutBefore = (text: string, re: RegExp): string => {
  const idx = text.search(re)
  return idx >= 0 ? text.slice(0, idx) : text
}

const cleanSwitchedModelCandidate = (raw: string): string | null => {
  let cut = raw
  for (const stop of [
    /\s+and\s+(?:saved\s+as|will|applied|updated)\b/i,
    /\s+for\s+(?:this|new|all|future|the)\s+sessions?\b/i,
    /\s*\([^)]*\)/,
    /[\r\n│╭╮╰╯┄┈─]/,
    /\s+[·•|—–]\s+/,
    /\s{2,}(?=[❯>⏺])/,
  ]) {
    cut = cutBefore(cut, stop)
  }
  const text = cut.replace(/^["'`]+|["'`.,;:!]+$/g, '').trim()
  if (!text || text.length > 120 || text.startsWith('<')) return null
  if (/\b(?:not\s+found|invalid|unknown\s+model|usage:|error)\b/i.test(text)) return null
  return text
}

const lastModelMatch = (text: string, re: RegExp): { model: string; end: number } | null => {
  let latest: { model: string; end: number } | null = null
  for (const match of text.matchAll(re)) {
    const candidate = match[1] ? cleanSwitchedModelCandidate(match[1]) : null
    if (candidate) latest = { model: candidate, end: match.index + match[0].length }
  }
  return latest
}

export interface ModelSwitchOutputMatch {
  model: string
  explicit: boolean
}

export const extractModelSwitchFromOutput = (
  text: string,
  brand: string,
  options?: { hasModelCommandSignal?: boolean }
): ModelSwitchOutputMatch | null => {
  if (!text || brand === 'agy' || brand === 'opencode') return null
  const explicit = lastModelMatch(text, EXPLICIT_MODEL_SWITCH_RE)
  const bare =
    brand === 'codex' && options?.hasModelCommandSignal
      ? lastModelMatch(text, CODEX_BARE_MODEL_RE)
      : null
  if (explicit && (!bare || explicit.end > bare.end)) {
    return { model: explicit.model, explicit: true }
  }
  if (bare) return { model: bare.model, explicit: false }
  return null
}
