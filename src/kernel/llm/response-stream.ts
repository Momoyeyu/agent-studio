/**
 * Release pending reads on abort even for providers that keep the HTTP connection open.
 * A remote cancellation handshake must never hold up the caller's deadline.
 */
export async function* responseTextChunks(
  response: Response,
  signal: AbortSignal,
  limit = Number.POSITIVE_INFINITY
): AsyncGenerator<string> {
  if (!response.body || signal.aborted) return
  const reader = response.body.getReader()
  const cancel = () => {
    void reader.cancel().catch(() => undefined)
  }
  signal.addEventListener('abort', cancel, { once: true })
  const decoder = new TextDecoder()
  let remaining = limit
  try {
    while (remaining > 0 && !signal.aborted) {
      const { value, done } = await reader.read()
      if (done || signal.aborted) break
      const bytes = value.byteLength <= remaining ? value : value.subarray(0, remaining)
      remaining -= bytes.byteLength
      yield decoder.decode(bytes, { stream: true })
    }
    const rest = decoder.decode()
    if (rest && !signal.aborted) yield rest
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
    reader.releaseLock()
  }
}
