import { describe, expect, it } from 'vitest'
import {
  classifyLlmEndpoint,
  DEFAULT_LLM_PROVIDER_CONFIG,
  isLlmConfigured,
  maskApiKey,
  redactSecret,
  resolveLlmEndpoint,
  toLlmConfigView,
} from '../../src/shared/llm.ts'
import {
  DEFAULT_VOICE_SETTINGS,
  toVoiceSettingsView,
  VOICE_POLISH_LIMITS,
  voicePolishMaxTokens,
} from '../../src/shared/voice-polish.ts'

describe('resolveLlmEndpoint', () => {
  it('treats blank input as unset', () => {
    expect(resolveLlmEndpoint('')).toEqual({ kind: 'unset' })
    expect(resolveLlmEndpoint('   ')).toEqual({ kind: 'unset' })
  })

  it('normalizes loopback endpoints over http and https', () => {
    expect(resolveLlmEndpoint('http://127.0.0.1:11434/v1')).toEqual({
      kind: 'loopback',
      url: 'http://127.0.0.1:11434/v1/chat/completions',
    })
    expect(resolveLlmEndpoint('http://localhost:1234')).toEqual({
      kind: 'loopback',
      url: 'http://localhost:1234/v1/chat/completions',
    })
    expect(resolveLlmEndpoint('http://[::1]:8080/v1/')).toEqual({
      kind: 'loopback',
      url: 'http://[::1]:8080/v1/chat/completions',
    })
    expect(resolveLlmEndpoint('https://LOCALHOST/v1/chat/completions')).toEqual({
      kind: 'loopback',
      url: 'https://localhost/v1/chat/completions',
    })
  })

  it('accepts remote https endpoints and strips query and hash', () => {
    expect(resolveLlmEndpoint('  https://api.openai.com/v1  ')).toEqual({
      kind: 'cloud',
      url: 'https://api.openai.com/v1/chat/completions',
    })
    expect(resolveLlmEndpoint('https://api.example.com/v1/chat/completions?a=1#frag')).toEqual({
      kind: 'cloud',
      url: 'https://api.example.com/v1/chat/completions',
    })
    expect(resolveLlmEndpoint('https://api.example.com/prefix/v1')).toEqual({
      kind: 'cloud',
      url: 'https://api.example.com/prefix/v1/chat/completions',
    })
  })

  it('rejects remote http, embedded credentials, and non-http protocols', () => {
    expect(resolveLlmEndpoint('http://api.openai.com/v1')).toEqual({ kind: 'invalid' })
    expect(resolveLlmEndpoint('https://user:pass@api.openai.com/v1')).toEqual({ kind: 'invalid' })
    expect(resolveLlmEndpoint('https://key@127.0.0.1:11434/v1')).toEqual({ kind: 'invalid' })
    expect(resolveLlmEndpoint('file:///tmp/v1')).toEqual({ kind: 'invalid' })
    expect(resolveLlmEndpoint('not a url')).toEqual({ kind: 'invalid' })
    expect(resolveLlmEndpoint('http://127.999.0.1/v1')).toEqual({ kind: 'invalid' })
  })

  it('classifies endpoints via classifyLlmEndpoint', () => {
    expect(classifyLlmEndpoint('')).toBe('unset')
    expect(classifyLlmEndpoint('http://localhost:11434/v1')).toBe('loopback')
    expect(classifyLlmEndpoint('https://api.openai.com/v1')).toBe('cloud')
    expect(classifyLlmEndpoint('http://api.openai.com/v1')).toBe('invalid')
  })
})

describe('isLlmConfigured', () => {
  it('requires a valid endpoint and a model', () => {
    expect(isLlmConfigured(DEFAULT_LLM_PROVIDER_CONFIG)).toBe(false)
    expect(
      isLlmConfigured({ base_url: 'https://api.openai.com/v1', model: '  ', api_key: 'sk-test' })
    ).toBe(false)
    expect(
      isLlmConfigured({ base_url: 'http://api.openai.com/v1', model: 'gpt-4o-mini', api_key: 'k' })
    ).toBe(false)
  })

  it('allows loopback without a key and requires a key for cloud', () => {
    expect(
      isLlmConfigured({ base_url: 'http://127.0.0.1:11434/v1', model: 'local', api_key: '' })
    ).toBe(true)
    expect(
      isLlmConfigured({ base_url: 'https://api.openai.com/v1', model: 'gpt-4o-mini', api_key: '' })
    ).toBe(false)
    expect(
      isLlmConfigured({
        base_url: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        api_key: 'sk-12345678',
      })
    ).toBe(true)
  })
})

describe('secret masking and redaction', () => {
  it('masks keys without leaking short secrets', () => {
    expect(maskApiKey('')).toBeNull()
    expect(maskApiKey('   ')).toBeNull()
    expect(maskApiKey('short')).toBe('••••')
    expect(maskApiKey('1234567')).toBe('••••')
    expect(maskApiKey('12345678')).toBe('••••5678')
    expect(maskApiKey('sk-abcdefgh1234')).toBe('••••1234')
  })

  it('redacts every occurrence of a non-empty secret', () => {
    expect(redactSecret('failed for sk-secret-1234 (sk-secret-1234)', 'sk-secret-1234')).toBe(
      'failed for [redacted] ([redacted])'
    )
    expect(redactSecret('no secret here', '')).toBe('no secret here')
    expect(redactSecret('no secret here', '   ')).toBe('no secret here')
  })

  it('projects a renderer-safe view without an api_key field', () => {
    const view = toLlmConfigView({
      base_url: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      api_key: 'sk-abcdefgh9999',
    })
    expect(view).toEqual({
      base_url: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      has_api_key: true,
      api_key_hint: '••••9999',
      endpoint_kind: 'cloud',
      configured: true,
    })
    expect(Object.keys(view)).not.toContain('api_key')
    expect(JSON.stringify(view)).not.toContain('sk-abcdefgh9999')
  })
})

describe('voice polish settings contract', () => {
  it('derives polish_active from stored intent and llm configuration', () => {
    expect(DEFAULT_VOICE_SETTINGS).toEqual({ polish_enabled: false })
    expect(toVoiceSettingsView({ polish_enabled: true }, false)).toEqual({
      polish_enabled: true,
      polish_active: false,
      llm_configured: false,
    })
    expect(toVoiceSettingsView({ polish_enabled: true }, true)).toEqual({
      polish_enabled: true,
      polish_active: true,
      llm_configured: true,
    })
    expect(toVoiceSettingsView({ polish_enabled: false }, true)).toEqual({
      polish_enabled: false,
      polish_active: false,
      llm_configured: true,
    })
  })

  it('budgets max_tokens with reasoning headroom and clamps to the frozen bounds', () => {
    expect(voicePolishMaxTokens(0)).toBe(VOICE_POLISH_LIMITS.MIN_MAX_TOKENS)
    expect(voicePolishMaxTokens(-10)).toBe(VOICE_POLISH_LIMITS.MIN_MAX_TOKENS)
    expect(voicePolishMaxTokens(Number.NaN)).toBe(VOICE_POLISH_LIMITS.MIN_MAX_TOKENS)
    expect(voicePolishMaxTokens(100)).toBe(662)
    expect(voicePolishMaxTokens(2000)).toBe(3512)
    expect(voicePolishMaxTokens(VOICE_POLISH_LIMITS.MAX_INPUT_CHARS)).toBe(6512)
    expect(voicePolishMaxTokens(10_000)).toBe(VOICE_POLISH_LIMITS.MAX_MAX_TOKENS)

    let previous = 0
    for (const chars of [0, 1, 7, 30, 100, 500, 1500, 2500, 4000, 10_000]) {
      const budget = voicePolishMaxTokens(chars)
      expect(budget).toBeGreaterThanOrEqual(previous)
      expect(budget).toBeGreaterThanOrEqual(VOICE_POLISH_LIMITS.MIN_MAX_TOKENS)
      expect(budget).toBeLessThanOrEqual(VOICE_POLISH_LIMITS.MAX_MAX_TOKENS)
      previous = budget
    }
  })

  it('never clamps below the scaled budget across the whole allowed input range', () => {
    const scaled = (chars: number) =>
      Math.ceil((chars * 3) / 2) + VOICE_POLISH_LIMITS.MIN_MAX_TOKENS
    for (let chars = 0; chars <= VOICE_POLISH_LIMITS.MAX_INPUT_CHARS; chars += 100) {
      expect(voicePolishMaxTokens(chars)).toBe(scaled(chars))
    }
    expect(voicePolishMaxTokens(VOICE_POLISH_LIMITS.MAX_INPUT_CHARS)).toBe(
      scaled(VOICE_POLISH_LIMITS.MAX_INPUT_CHARS)
    )
  })
})
