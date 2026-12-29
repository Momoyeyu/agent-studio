const MAX_PROBE_BYTES = 4096

/**
 * Reads at most 4 KB of an error response body, cancels the stream, and reports whether the text
 * mentions `temperature`. The body is matched in memory only and never returned or logged.
 */
export const errorBodyMentionsTemperature = async (response: Response): Promise<boolean> => {
  const body = response.body
  if (!body) return false
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let bytesRead = 0
  try {
    while (bytesRead < MAX_PROBE_BYTES) {
      const chunk = await reader.read()
      if (chunk.done) break
      const remaining = MAX_PROBE_BYTES - bytesRead
      const piece =
        chunk.value.byteLength > remaining ? chunk.value.subarray(0, remaining) : chunk.value
      bytesRead += piece.byteLength
      text += decoder.decode(piece, { stream: true })
    }
  } catch {
    return false
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  return /temperature/i.test(text)
}
