import {
  type LlmConfigPatch,
  type LlmProviderConfig,
  type LlmTestInput,
  resolveLlmEndpoint,
} from '../../shared/llm.ts'
import { master, type RpcBody, type RpcHandler } from '../rpc-helpers.ts'
import { testLlmConnection } from './chat-client.ts'
import {
  getLlmConfigView,
  getLlmProviderConfig,
  updateLlmProviderConfig,
} from './provider-store.ts'

export const pickLlmConfigPatch = (body: RpcBody): LlmConfigPatch => ({
  ...(typeof body.base_url === 'string' ? { base_url: body.base_url } : {}),
  ...(typeof body.model === 'string' ? { model: body.model } : {}),
  ...(body.api_key === null || typeof body.api_key === 'string' ? { api_key: body.api_key } : {}),
})

export const pickLlmTestInput = (body: RpcBody): LlmTestInput => ({
  ...(typeof body.base_url === 'string' ? { base_url: body.base_url } : {}),
  ...(typeof body.model === 'string' ? { model: body.model } : {}),
  ...(typeof body.api_key === 'string' ? { api_key: body.api_key } : {}),
})

const endpointUrlOf = (raw: string): string | null => {
  const resolved = resolveLlmEndpoint(raw)
  return resolved.kind === 'loopback' || resolved.kind === 'cloud' ? resolved.url : null
}

/**
 * Merges an optional unsaved draft over stored config. When the draft omits `api_key`, the stored
 * key is reused ONLY if the normalized endpoint is unchanged — a newly typed host never receives
 * the saved secret.
 */
export const resolveLlmTestConfig = (
  stored: LlmProviderConfig,
  input: LlmTestInput
): LlmProviderConfig => {
  const baseUrl = input.base_url ?? stored.base_url
  const model = input.model ?? stored.model
  if (input.api_key !== undefined) {
    return { base_url: baseUrl, model, api_key: input.api_key }
  }
  const draftUrl = endpointUrlOf(baseUrl)
  const storedUrl = endpointUrlOf(stored.base_url)
  const sameEndpoint = draftUrl !== null && draftUrl === storedUrl
  return { base_url: baseUrl, model, api_key: sameEndpoint ? stored.api_key : '' }
}

export const llmRoutes: Record<string, RpcHandler> = {
  'llm.getConfig': master((_body, { service }) => getLlmConfigView(service.db)),
  'llm.updateConfig': master((body, { service }) =>
    updateLlmProviderConfig(service.db, pickLlmConfigPatch(body))
  ),
  'llm.testConnection': master((body, { service }) => {
    const stored = getLlmProviderConfig(service.db)
    return testLlmConnection(resolveLlmTestConfig(stored, pickLlmTestInput(body)))
  }),
}
