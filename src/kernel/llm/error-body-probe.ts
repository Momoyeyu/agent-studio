import { responseTextChunks } from './response-stream.ts'

const MAX_PROBE_BYTES = 4096

export interface ProviderFallbackHints {
  omitTemperature: boolean
  preferCompletionTokens: boolean
}

const NO_FALLBACK: ProviderFallbackHints = { omitTemperature: false, preferCompletionTokens: false }

export const probeProviderFallbacks = async (
  response: Response,
  signal: AbortSignal
): Promise<ProviderFallbackHints> => {
  let text = ''
  try {
    for await (const chunk of responseTextChunks(response, signal, MAX_PROBE_BYTES)) text += chunk
  } catch {
    return NO_FALLBACK
  }
  if (signal.aborted) return NO_FALLBACK
  return {
    omitTemperature: /temperature/i.test(text),
    preferCompletionTokens: /max_completion_tokens/i.test(text),
  }
}
