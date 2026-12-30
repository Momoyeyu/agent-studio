import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { llmRoutes } from '../../src/kernel/llm/llm-routes.ts'
import {
  getLlmProviderConfig,
  updateLlmProviderConfig,
} from '../../src/kernel/llm/provider-store.ts'
import { readRpcErrorFields, StudioRpcError } from '../../src/kernel/rpc-error.ts'
import type { CallerContext, RpcBody, RpcDeps } from '../../src/kernel/rpc-helpers.ts'
import type { StudioService } from '../../src/kernel/service.ts'
import type { LlmProviderConfig, LlmTestResult } from '../../src/shared/llm.ts'

// Paired contract for the cross-path endpoint-binding invariant: a stored API key belongs to one
// normalized endpoint. Both Save (updateLlmProviderConfig) and Test (llm.testConnection RPC) must
// refuse to carry that secret onto a different endpoint unless the caller supplies or clears a key.

const STORED_URL = 'https://api.example-a.test/v1'
const OTHER_URL = 'https://api.example-b.test/v1'
const STORED_KEY = 'sk-test-key-1'
const NEW_KEY = 'sk-test-key-2'
const MASTER: CallerContext = { isMaster: true, node: null }

const createDeps = (db: StudioDb): RpcDeps => ({
  service: { db } as unknown as StudioService,
  broadcast: () => undefined,
})

const stubFetch = () => {
  const fetchMock = vi.fn(
    async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: '' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
  )
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const callRpc = async (name: string, db: StudioDb, body: RpcBody): Promise<unknown> => {
  const handler = llmRoutes[name]
  if (!handler) throw new Error(`Missing route: ${name}`)
  return handler(MASTER, body, createDeps(db))
}

const testConnection = (db: StudioDb, body: RpcBody): Promise<LlmTestResult> =>
  callRpc('llm.testConnection', db, body) as Promise<LlmTestResult>

const seedStored = (
  db: StudioDb,
  overrides: Partial<LlmProviderConfig> = {}
): LlmProviderConfig => {
  const config: LlmProviderConfig = {
    base_url: STORED_URL,
    model: 'test-model',
    api_key: STORED_KEY,
    ...overrides,
  }
  updateLlmProviderConfig(db, config)
  return config
}

const captureError = (run: () => unknown): unknown => {
  try {
    run()
  } catch (error) {
    return error
  }
  return undefined
}

const requestAt = (
  fetchMock: ReturnType<typeof stubFetch>,
  index: number
): { url: string; headers: Record<string, string>; body: Record<string, unknown> } => {
  const [url, init] = fetchMock.mock.calls[index] as unknown as [string, RequestInit]
  return {
    url,
    headers: init.headers as Record<string, string>,
    body: JSON.parse(String(init.body)) as Record<string, unknown>,
  }
}

describe('endpoint-key binding contract (Save + Test)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('rejects a different host without a new key on Save and sends no stored key on Test', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const fetchMock = stubFetch()
    const db = new StudioDb(':memory:')
    try {
      const original = seedStored(db)

      const error = captureError(() => updateLlmProviderConfig(db, { base_url: OTHER_URL }))
      expect(error).toBeInstanceOf(StudioRpcError)
      expect(readRpcErrorFields(error).code).toBe('endpoint_key_required')
      expect(getLlmProviderConfig(db)).toEqual(original)

      const result = await testConnection(db, { base_url: OTHER_URL })
      expect(result).toMatchObject({ ok: false, error_code: 'not_configured' })
      expect(JSON.stringify(result)).not.toContain(STORED_KEY)
      expect(fetchMock).not.toHaveBeenCalled()
    } finally {
      db.close()
    }
  })

  it('never carries a stored loopback key to a different loopback port on either path', async () => {
    const fetchMock = stubFetch()
    const db = new StudioDb(':memory:')
    try {
      const original = seedStored(db, { base_url: 'http://127.0.0.1:11434/v1' })
      const otherPort = 'http://127.0.0.1:9999/v1'

      const error = captureError(() => updateLlmProviderConfig(db, { base_url: otherPort }))
      expect(readRpcErrorFields(error).code).toBe('endpoint_key_required')
      expect(getLlmProviderConfig(db)).toEqual(original)

      // Loopback probes are allowed without a key, so a request goes out — without the secret.
      const result = await testConnection(db, { base_url: otherPort })
      expect(result.ok).toBe(true)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const request = requestAt(fetchMock, 0)
      expect(request.url).toBe('http://127.0.0.1:9999/v1/chat/completions')
      expect(request.headers.authorization).toBeUndefined()
      expect(JSON.stringify(fetchMock.mock.calls)).not.toContain(STORED_KEY)
    } finally {
      db.close()
    }
  })

  it('keeps the stored key on both paths for cosmetic variations of the same endpoint', async () => {
    const fetchMock = stubFetch()
    const db = new StudioDb(':memory:')
    try {
      seedStored(db)
      for (const variant of [
        'https://API.EXAMPLE-A.TEST/v1/',
        'https://api.example-a.test',
        'https://api.example-a.test:443/v1/chat/completions',
      ]) {
        const view = updateLlmProviderConfig(db, { base_url: variant })
        expect(view).toMatchObject({ base_url: variant, has_api_key: true })
        expect(getLlmProviderConfig(db).api_key).toBe(STORED_KEY)

        fetchMock.mockClear()
        const result = await testConnection(db, { base_url: variant })
        expect(result.ok).toBe(true)
        expect(fetchMock).toHaveBeenCalledTimes(1)
        const request = requestAt(fetchMock, 0)
        expect(request.url).toBe('https://api.example-a.test/v1/chat/completions')
        expect(request.headers.authorization).toBe(`Bearer ${STORED_KEY}`)
      }
    } finally {
      db.close()
    }
  })

  it('allows moving to a different host with an explicit new key on both paths', async () => {
    const fetchMock = stubFetch()
    const db = new StudioDb(':memory:')
    try {
      seedStored(db)

      const tested = await testConnection(db, { base_url: OTHER_URL, api_key: NEW_KEY })
      expect(tested.ok).toBe(true)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const request = requestAt(fetchMock, 0)
      expect(request.url).toBe('https://api.example-b.test/v1/chat/completions')
      expect(request.headers.authorization).toBe(`Bearer ${NEW_KEY}`)
      expect(JSON.stringify(fetchMock.mock.calls)).not.toContain(STORED_KEY)

      const view = updateLlmProviderConfig(db, { base_url: OTHER_URL, api_key: NEW_KEY })
      expect(view).toMatchObject({ base_url: OTHER_URL, has_api_key: true, configured: true })
      expect(getLlmProviderConfig(db)).toEqual({
        base_url: OTHER_URL,
        model: 'test-model',
        api_key: NEW_KEY,
      })
      expect(JSON.stringify(view)).not.toContain(STORED_KEY)
    } finally {
      db.close()
    }
  })

  it('allows changing the endpoint when Save explicitly clears the key with api_key: null', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const fetchMock = stubFetch()
    const db = new StudioDb(':memory:')
    try {
      seedStored(db)

      // Test ignores null keys; a changed endpoint still must not fall back to the stored secret.
      const beforeClear = await testConnection(db, { base_url: OTHER_URL, api_key: null })
      expect(beforeClear).toMatchObject({ ok: false, error_code: 'not_configured' })
      expect(fetchMock).not.toHaveBeenCalled()

      const view = updateLlmProviderConfig(db, { base_url: OTHER_URL, api_key: null })
      expect(view).toMatchObject({
        base_url: OTHER_URL,
        has_api_key: false,
        api_key_hint: null,
        configured: false,
      })
      expect(getLlmProviderConfig(db)).toEqual({
        base_url: OTHER_URL,
        model: 'test-model',
        api_key: '',
      })
    } finally {
      db.close()
    }
  })

  it('allows a model-only change while keeping the stored key on both paths', async () => {
    const fetchMock = stubFetch()
    const db = new StudioDb(':memory:')
    try {
      seedStored(db)

      const view = updateLlmProviderConfig(db, { model: 'other-model' })
      expect(view).toMatchObject({
        base_url: STORED_URL,
        model: 'other-model',
        has_api_key: true,
        configured: true,
      })
      expect(getLlmProviderConfig(db)).toEqual({
        base_url: STORED_URL,
        model: 'other-model',
        api_key: STORED_KEY,
      })

      const result = await testConnection(db, { model: 'other-model' })
      expect(result.ok).toBe(true)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const request = requestAt(fetchMock, 0)
      expect(request.url).toBe('https://api.example-a.test/v1/chat/completions')
      expect(request.headers.authorization).toBe(`Bearer ${STORED_KEY}`)
      expect(request.body.model).toBe('other-model')
    } finally {
      db.close()
    }
  })
})
