import { responseTextChunks } from './response-stream.ts'

const MAX_PROBE_BYTES = 4096

export const errorBodyMentionsTemperature = async (
  response: Response,
  signal: AbortSignal
): Promise<boolean> => {
  let text = ''
  try {
    for await (const chunk of responseTextChunks(response, signal, MAX_PROBE_BYTES)) text += chunk
  } catch {
    return false
  }
  return !signal.aborted && /temperature/i.test(text)
}
