import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { readFirstJsonLine } from './fs.ts'

const MODEL_TAIL_BYTES = 131072
const MODEL_JSON_MAX_BYTES = 2 * 1024 * 1024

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

const modelFromJsonDocument = (brand: string, fd: number, size: number): string | null => {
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
      if (model) return model
    }
  }
  return cleanTranscriptModel(doc.model)
}

const modelFromJsonlTail = (brand: string, fd: number, size: number): string | null => {
  const tailLen = Math.min(size, MODEL_TAIL_BYTES)
  const tailBuf = Buffer.alloc(tailLen)
  const tailRead = readSync(fd, tailBuf, 0, tailLen, size - tailLen)
  let tailText = tailBuf.subarray(0, tailRead).toString('utf8')
  if (size > tailLen) {
    const firstNewline = tailText.indexOf('\n')
    tailText = firstNewline >= 0 ? tailText.slice(firstNewline + 1) : ''
  }
  let end = tailText.length
  while (end > 0) {
    const nl = tailText.lastIndexOf('\n', end - 1)
    const line = tailText.slice(nl + 1, end)
    end = nl
    const start = line.charCodeAt(0) === 123 ? 0 : line.search(/\S/)
    if (start < 0 || line.charCodeAt(start) !== 123) continue
    try {
      const record = asObj(JSON.parse(line))
      if (!record) continue
      const model = modelFromRecord(brand, record)
      if (model) return model
    } catch {
      // Skip partially flushed trailing line.
    }
  }
  return null
}

export const extractTranscriptModel = (file: string, brand: string): string | null => {
  if (brand === 'agy' || brand === 'opencode') return null
  let fd: number | null = null
  try {
    fd = openSync(file, 'r')
    const size = fstatSync(fd).size
    if (size <= 0) return null

    if (file.endsWith('.json')) {
      return modelFromJsonDocument(brand, fd, size)
    }

    const tailModel = modelFromJsonlTail(brand, fd, size)
    if (tailModel) return tailModel

    if (brand === 'codex') {
      const { value } = readFirstJsonLine(file)
      if (value?.type === 'session_meta') {
        return cleanTranscriptModel(asObj(value.payload)?.model)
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
