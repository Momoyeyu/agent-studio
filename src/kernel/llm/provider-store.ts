import {
  DEFAULT_LLM_PROVIDER_CONFIG,
  type LlmConfigPatch,
  type LlmConfigView,
  type LlmProviderConfig,
  resolveLlmEndpoint,
  sameLlmEndpoint,
  toLlmConfigView,
} from '../../shared/llm.ts'
import type { StudioDb } from '../db.ts'
import { StudioRpcError } from '../rpc-error.ts'

const LLM_PROVIDER_KEY = 'llm_provider'

export const INVALID_LLM_ENDPOINT_MESSAGE =
  '服务地址无效：仅支持本机 http(s):// 或远程 https://，且不能包含账号密码'

const readString = (value: unknown, fallback: string): string =>
  typeof value === 'string' ? value : fallback

export const getLlmProviderConfig = (db: StudioDb): LlmProviderConfig => {
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(LLM_PROVIDER_KEY) as
    | { value?: string }
    | undefined
  let parsed: Partial<LlmProviderConfig> = {}
  try {
    parsed = row?.value ? ((JSON.parse(row.value) as Partial<LlmProviderConfig> | null) ?? {}) : {}
  } catch {
    parsed = {}
  }
  return {
    base_url: readString(parsed.base_url, DEFAULT_LLM_PROVIDER_CONFIG.base_url),
    model: readString(parsed.model, DEFAULT_LLM_PROVIDER_CONFIG.model),
    api_key: readString(parsed.api_key, DEFAULT_LLM_PROVIDER_CONFIG.api_key),
  }
}

export const getLlmConfigView = (db: StudioDb): LlmConfigView =>
  toLlmConfigView(getLlmProviderConfig(db))

const resolveBaseUrlPatch = (raw: string): string => {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (resolveLlmEndpoint(trimmed).kind === 'invalid') {
    throw new StudioRpcError(INVALID_LLM_ENDPOINT_MESSAGE, { code: 'invalid_endpoint' })
  }
  return trimmed
}

/** Applies a validated patch to `app_settings['llm_provider']` and returns the secret-free view. */
export const updateLlmProviderConfig = (db: StudioDb, patch: LlmConfigPatch): LlmConfigView => {
  const current = getLlmProviderConfig(db)
  const baseUrl =
    typeof patch.base_url === 'string' ? resolveBaseUrlPatch(patch.base_url) : current.base_url
  // A blur save must not transfer the old secret to a newly entered provider.
  if (
    current.api_key &&
    patch.api_key === undefined &&
    baseUrl !== current.base_url &&
    !sameLlmEndpoint(current.base_url, baseUrl)
  ) {
    throw new StudioRpcError('更换服务地址前，请输入新密钥或清除原密钥。', {
      code: 'endpoint_key_required',
    })
  }
  const next: LlmProviderConfig = {
    base_url: baseUrl,
    model: typeof patch.model === 'string' ? patch.model.trim() : current.model,
    api_key: resolveApiKeyPatch(current.api_key, patch.api_key),
  }
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(LLM_PROVIDER_KEY, JSON.stringify(next), Date.now())
  return toLlmConfigView(next)
}

const resolveApiKeyPatch = (current: string, patch: string | null | undefined): string => {
  if (patch === null) return ''
  if (typeof patch === 'string') return patch.trim()
  return current
}
