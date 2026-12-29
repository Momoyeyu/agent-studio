export interface CompletionBody {
  text: string
  finish_reason?: string
}

interface JsonDelta {
  content: string
  finishReason?: string
  error: boolean
}

/** Reads content and finish_reason from an OpenAI-shaped chunk; reasoning fields are never returned. */
const extractJsonDelta = (value: unknown): JsonDelta => {
  if (!value || typeof value !== 'object') return { content: '', error: true }
  const record = value as Record<string, unknown>
  if (record.error) return { content: '', error: true }
  const choice = Array.isArray(record.choices)
    ? (record.choices[0] as Record<string, unknown> | undefined)
    : undefined
  if (!choice) return { content: '', error: false }
  const finishReason = typeof choice.finish_reason === 'string' ? choice.finish_reason : undefined
  const delta = choice.delta as Record<string, unknown> | undefined
  if (typeof delta?.content === 'string')
    return { content: delta.content, finishReason, error: false }
  const message = choice.message as Record<string, unknown> | undefined
  if (typeof message?.content === 'string')
    return { content: message.content, finishReason, error: false }
  if (typeof choice.text === 'string') return { content: choice.text, finishReason, error: false }
  return { content: '', finishReason, error: false }
}

const tryParseJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

const toBody = (text: string, finishReason?: string): CompletionBody =>
  finishReason ? { text, finish_reason: finishReason } : { text }

interface SseState {
  content: string
  finishReason?: string
  sawDataLine: boolean
  streamError: boolean
  done: boolean
}

const consumeSseLine = (line: string, state: SseState, onActivity: () => void): void => {
  const trimmed = line.trim()
  if (!trimmed || trimmed.startsWith(':') || !trimmed.startsWith('data:')) return
  const payload = trimmed.slice(5).trim()
  if (!payload) return
  state.sawDataLine = true
  onActivity()
  if (payload === '[DONE]') {
    state.done = true
    return
  }
  const parsed = tryParseJson(payload)
  if (parsed === undefined) {
    state.content += payload
    return
  }
  const delta = extractJsonDelta(parsed)
  if (delta.error) {
    state.streamError = true
    state.done = true
    return
  }
  if (delta.finishReason) state.finishReason = delta.finishReason
  state.content += delta.content
}

export const readCompletionBody = async (
  response: Response,
  signal: AbortSignal,
  onActivity: () => void
): Promise<{ ok: true; body: CompletionBody } | { ok: false }> => {
  const contentType = response.headers.get('content-type') ?? ''
  if (contentType.includes('application/json')) {
    const parsed = tryParseJson(await response.text())
    const delta = extractJsonDelta(parsed)
    return delta.error
      ? { ok: false }
      : { ok: true, body: toBody(delta.content, delta.finishReason) }
  }
  const raw = await readTextStream(response, signal, onActivity)
  if (!raw.ok) return { ok: false }
  return interpretEventStream(raw.text, raw.state)
}

const readTextStream = async (
  response: Response,
  signal: AbortSignal,
  onActivity: () => void
): Promise<{ ok: true; text: string; state: SseState } | { ok: false }> => {
  const state: SseState = { content: '', sawDataLine: false, streamError: false, done: false }
  if (!response.body) {
    const text = await response.text()
    for (const line of text.split(/\r?\n/)) consumeSseLine(line, state, onActivity)
    return { ok: true, text, state }
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let pending = ''
  let full = ''
  try {
    while (!state.done && !signal.aborted) {
      const chunk = await reader.read()
      if (chunk.done) break
      const decoded = decoder.decode(chunk.value, { stream: true })
      full += decoded
      pending += decoded
      const lines = pending.split(/\r?\n/)
      pending = lines.pop() ?? ''
      for (const line of lines) consumeSseLine(line, state, onActivity)
    }
    if (!state.done && pending) consumeSseLine(pending, state, onActivity)
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  return { ok: true, text: full, state }
}

const interpretEventStream = (
  full: string,
  state: SseState
): { ok: true; body: CompletionBody } | { ok: false } => {
  if (state.streamError) return { ok: false }
  if (state.sawDataLine) return { ok: true, body: toBody(state.content, state.finishReason) }
  const trimmed = full.trim()
  if (!trimmed) return { ok: false }
  const parsed = tryParseJson(trimmed)
  if (parsed === undefined) return { ok: false }
  const delta = extractJsonDelta(parsed)
  return delta.error
    ? { ok: false }
    : { ok: true, body: toBody(delta.content, delta.finishReason ?? state.finishReason) }
}
