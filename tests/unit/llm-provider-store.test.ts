import { describe, expect, it } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { resolveLlmTestConfig } from '../../src/kernel/llm/llm-routes.ts'
import {
  getLlmConfigView,
  getLlmProviderConfig,
  updateLlmProviderConfig,
} from '../../src/kernel/llm/provider-store.ts'
import { getVoiceSettings } from '../../src/kernel/voice-polish/voice-settings-store.ts'
import { DEFAULT_LLM_CONFIG_VIEW, DEFAULT_LLM_PROVIDER_CONFIG } from '../../src/shared/llm.ts'

const SECRET = 'test-secret-key-9f8e7d6c'

describe('llm provider store', () => {
  it('treats serialized null as absent settings for both independent stores', () => {
    const db = new StudioDb(':memory:')
    try {
      const put = db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, 'null', 0)"
      )
      put.run('llm_provider')
      put.run('voice')
      expect(getLlmProviderConfig(db)).toEqual(DEFAULT_LLM_PROVIDER_CONFIG)
      expect(getVoiceSettings(db)).toEqual({ polish_enabled: false })
    } finally {
      db.close()
    }
  })

  it('keeps a key bound to its normalized endpoint across saves and connectivity checks', () => {
    const db = new StudioDb(':memory:')
    try {
      const original = { base_url: 'https://one.example/v1', model: 'test', api_key: SECRET }
      updateLlmProviderConfig(db, original)
      for (const base_url of [
        'https://two.example/v1',
        'https://one.example/other/v1',
        'http://localhost:14500/v1',
        'https://one.example:9900/v1',
      ]) {
        expect(() => updateLlmProviderConfig(db, { base_url, model: 'new' })).toThrow(/密钥/)
        expect(getLlmProviderConfig(db)).toEqual(original)
        expect(resolveLlmTestConfig(getLlmProviderConfig(db), { base_url }).api_key).toBe('')
      }
      updateLlmProviderConfig(db, { base_url: 'https://ONE.example:443/v1/chat/completions/' })
      expect(getLlmProviderConfig(db).api_key).toBe(SECRET)
      const base_url = 'https://two.example/v1'
      updateLlmProviderConfig(db, { base_url, api_key: 'replacement' })
      expect(getLlmProviderConfig(db)).toMatchObject({ base_url, api_key: 'replacement' })
      updateLlmProviderConfig(db, { base_url: 'http://localhost:14500/v1', api_key: null })
      expect(getLlmProviderConfig(db).api_key).toBe('')
    } finally {
      db.close()
    }
  })

  it('returns defaults when unset or corrupted', () => {
    const db = new StudioDb(':memory:')
    try {
      expect(getLlmProviderConfig(db)).toEqual(DEFAULT_LLM_PROVIDER_CONFIG)
      expect(getLlmConfigView(db)).toEqual(DEFAULT_LLM_CONFIG_VIEW)

      db.prepare(
        "INSERT INTO app_settings (key, value, updated_at) VALUES ('llm_provider', '{bad', 0)"
      ).run()
      expect(getLlmProviderConfig(db)).toEqual(DEFAULT_LLM_PROVIDER_CONFIG)

      db.prepare("UPDATE app_settings SET value = ? WHERE key = 'llm_provider'").run(
        JSON.stringify({ base_url: 42, model: null, api_key: false })
      )
      expect(getLlmProviderConfig(db)).toEqual(DEFAULT_LLM_PROVIDER_CONFIG)
    } finally {
      db.close()
    }
  })

  it('persists partial updates and treats api_key as write-only (set / keep / clear)', () => {
    const db = new StudioDb(':memory:')
    try {
      const first = updateLlmProviderConfig(db, {
        base_url: ' https://api.openai.com/v1 ',
        model: ' gpt-4o-mini ',
        api_key: ` ${SECRET} `,
      })
      expect(first).toEqual({
        base_url: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        has_api_key: true,
        api_key_hint: '••••7d6c',
        endpoint_kind: 'cloud',
        configured: true,
      })
      expect(getLlmProviderConfig(db).api_key).toBe(SECRET)

      // Omitted api_key keeps the stored secret; model-only patch leaves base_url untouched.
      const kept = updateLlmProviderConfig(db, { model: 'gpt-4o-mini-2' })
      expect(kept.has_api_key).toBe(true)
      expect(kept.base_url).toBe('https://api.openai.com/v1')
      expect(getLlmProviderConfig(db).api_key).toBe(SECRET)

      const cleared = updateLlmProviderConfig(db, { api_key: null })
      expect(cleared.has_api_key).toBe(false)
      expect(cleared.api_key_hint).toBeNull()
      expect(cleared.configured).toBe(false)
      expect(getLlmProviderConfig(db).api_key).toBe('')

      // Loopback counts as configured without a key; '' clears the endpoint.
      const local = updateLlmProviderConfig(db, { base_url: 'http://127.0.0.1:11434/v1' })
      expect(local).toMatchObject({ endpoint_kind: 'loopback', configured: true })
      const wiped = updateLlmProviderConfig(db, { base_url: '' })
      expect(wiped).toMatchObject({ endpoint_kind: 'unset', configured: false })
    } finally {
      db.close()
    }
  })

  it('never exposes the stored api_key in any returned view', () => {
    const db = new StudioDb(':memory:')
    try {
      const updated = updateLlmProviderConfig(db, {
        base_url: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        api_key: SECRET,
      })
      const fetched = getLlmConfigView(db)
      for (const view of [updated, fetched]) {
        expect('api_key' in view).toBe(false)
        expect(JSON.stringify(view)).not.toContain(SECRET)
      }
    } finally {
      db.close()
    }
  })

  it('rejects invalid non-empty base_url without mutating stored config', () => {
    const db = new StudioDb(':memory:')
    try {
      updateLlmProviderConfig(db, {
        base_url: 'http://127.0.0.1:11434/v1',
        model: 'local-model',
      })
      for (const bad of [
        'http://api.openai.com/v1',
        'https://user:pass@api.openai.com/v1',
        'ftp://api.openai.com/v1',
        'not a url',
      ]) {
        expect(() => updateLlmProviderConfig(db, { base_url: bad, model: 'changed' })).toThrow(
          /服务地址无效/
        )
      }
      expect(getLlmProviderConfig(db)).toMatchObject({
        base_url: 'http://127.0.0.1:11434/v1',
        model: 'local-model',
      })
    } finally {
      db.close()
    }
  })
})

describe('resolveLlmTestConfig draft-key fallback', () => {
  const stored = {
    base_url: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    api_key: SECRET,
  }

  it('reuses the stored key only when the normalized endpoint is unchanged', () => {
    expect(resolveLlmTestConfig(stored, {})).toEqual(stored)
    expect(
      resolveLlmTestConfig(stored, { base_url: 'https://api.openai.com', model: 'other' })
    ).toEqual({ base_url: 'https://api.openai.com', model: 'other', api_key: SECRET })
  })

  it('withholds the stored key when the draft points at a different endpoint', () => {
    const otherHost = resolveLlmTestConfig(stored, { base_url: 'https://other.example.com/v1' })
    expect(otherHost.api_key).toBe('')
    const otherPort = resolveLlmTestConfig(
      { base_url: 'http://127.0.0.1:11434/v1', model: 'm', api_key: SECRET },
      { base_url: 'http://127.0.0.1:9999/v1' }
    )
    expect(otherPort.api_key).toBe('')
  })

  it('uses an explicit draft key verbatim, including empty string', () => {
    expect(resolveLlmTestConfig(stored, { api_key: 'draft-key' }).api_key).toBe('draft-key')
    expect(resolveLlmTestConfig(stored, { api_key: '' }).api_key).toBe('')
  })
})
