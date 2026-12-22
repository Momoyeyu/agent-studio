import { readSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import { parseGeminiMessages } from './chat-parser-gemini.ts'
import { GEMINI_DOC_WINDOW_BYTES, safeJsonParse } from './chat-parser-utils.ts'

// A suffix of a JSON document isn't itself JSON. Decode the messages array one
// element at a time so a large attachment cannot hide the rest of the session.
function* messageChunks(fd: number, size: number): Generator<string> {
  const buffer = Buffer.allocUnsafe(128 * 1024)
  const decoder = new StringDecoder('utf8')
  let prefix: string | null = ''
  let offset = 0
  while (offset < size) {
    const read = readSync(fd, buffer, 0, Math.min(size - offset, buffer.length), offset)
    if (!read) return
    offset += read
    let chunk = decoder.write(buffer.subarray(0, read))
    if (prefix !== null) {
      chunk = prefix + chunk
      const match = /"messages"\s*:\s*\[/.exec(chunk)
      if (!match) {
        prefix = chunk.slice(-128)
        continue
      }
      chunk = chunk.slice(match.index + match[0].length)
      prefix = null
    }
    yield chunk
  }
}

function* messageObjects(fd: number, size: number): Generator<unknown> {
  let depth = 0
  let quoted = false
  let escaped = false
  let pending = ''
  let oversized = false
  for (const chunk of messageChunks(fd, size)) {
    let start = 0
    for (let i = 0; i < chunk.length; i += 1) {
      const ch = chunk[i]
      if (quoted) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') quoted = false
        continue
      }
      if (ch === '"') quoted = true
      if (ch === ']' && depth === 0) return
      if (ch === '{') {
        if (depth === 0) start = i
        depth += 1
      }
      if (ch !== '}' || depth === 0) continue
      depth -= 1
      if (depth) continue
      yield oversized ? null : safeJsonParse(pending + chunk.slice(start, i + 1))
      pending = ''
      oversized = false
    }
    if (depth && !oversized) {
      pending += chunk.slice(start)
      if (pending.length > GEMINI_DOC_WINDOW_BYTES) {
        oversized = true
        pending = ''
      }
    }
  }
}

export const readLargeGeminiDocument = (fd: number, size: number) =>
  parseGeminiMessages(messageObjects(fd, size))
