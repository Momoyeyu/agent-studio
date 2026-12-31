import type { LlmConfigPatch, LlmConfigView, LlmTestInput } from '../../../../shared/llm.ts'

export const LLM_BASE_URL_PLACEHOLDER = 'https://api.openai.com/v1'
export const LLM_MODEL_PLACEHOLDER = 'gpt-4o-mini'
export const LLM_ENDPOINT_INVALID_MESSAGE =
  '地址无效：非本机地址需使用 https://，且 URL 中不能包含账号密码'
export const LLM_REASONING_MODEL_HINT =
  '推理模型会先用较多输出预算进行思考，在数秒超时限制的请求中更易被截断或超时，建议优先选用响应快的模型。'

export interface LlmDraftFields {
  baseUrl: string
  model: string
  apiKey: string
}

export const resolveApiKeyPlaceholder = (config: LlmConfigView): string => {
  if (config.has_api_key && config.api_key_hint) return config.api_key_hint
  return config.has_api_key ? '••••' : '输入 API 密钥'
}

export const buildLlmSavePatch = (draft: LlmDraftFields): LlmConfigPatch => ({
  base_url: draft.baseUrl.trim(),
  model: draft.model.trim(),
  ...(draft.apiKey.trim() ? { api_key: draft.apiKey.trim() } : {}),
})

export const buildLlmTestInput = (draft: LlmDraftFields): LlmTestInput => ({
  base_url: draft.baseUrl.trim(),
  model: draft.model.trim(),
  ...(draft.apiKey.trim() ? { api_key: draft.apiKey.trim() } : {}),
})
