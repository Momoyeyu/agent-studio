import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { discoverPresetModels } from '../../src/kernel/model-discovery.ts'
import type { CommandPreset } from '../../src/shared/types.ts'

const ENV_KEYS = ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'KIMI_CODE_HOME', 'CODEX_HOME'] as const

let tempHome = ''
let savedEnv: Record<string, string | undefined> = {}

const writeConfig = (relativePath: string, content: string) => {
  const fullPath = join(tempHome, relativePath)
  mkdirSync(dirname(fullPath), { recursive: true })
  writeFileSync(fullPath, content, 'utf8')
}

const makePreset = (
  id: string,
  options: { base_preset_id?: string | null; env?: Record<string, string> } = {}
): CommandPreset => ({
  id,
  base_preset_id: options.base_preset_id ?? null,
  display_name: id,
  command: id,
  args: [],
  env: options.env ?? {},
  is_builtin: !options.base_preset_id && !options.env,
  created_at: 0,
  updated_at: 0,
})

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), 'studio-models-'))
  savedEnv = {}
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
  process.env.HOME = tempHome
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  rmSync(tempHome, { recursive: true, force: true })
})

describe('discoverPresetModels', () => {
  it('parses kimi TOML default_model and quoted/bare [models.*] sections with comments', () => {
    writeConfig(
      '.kimi-code/config.toml',
      [
        '# user config',
        'default_model = "kimi-custom-default" # inline comment',
        '',
        '[models."byok/proxy-model"]',
        'base_url = "https://example.invalid/v1"',
        'api_key = "not-a-model"',
        '',
        "[models.'kimi-k2']",
        'provider = "local"',
        '',
        '[models]',
        '"table-entry" = { provider = "local" }',
      ].join('\n')
    )

    const result = discoverPresetModels(makePreset('kimi'))
    expect(result.default_model).toBe('kimi-custom-default')
    expect(result.models).toEqual([
      { id: 'kimi-custom-default', source: 'config' },
      { id: 'byok/proxy-model', source: 'config' },
      { id: 'kimi-k2', source: 'config' },
      { id: 'table-entry', source: 'config' },
    ])
  })

  it('honors KIMI_CODE_HOME override', () => {
    writeConfig('custom-kimi/config.toml', 'default_model = "override-model"\n')
    process.env.KIMI_CODE_HOME = join(tempHome, 'custom-kimi')
    const result = discoverPresetModels(makePreset('kimi'))
    expect(result.default_model).toBe('override-model')
    expect(result.models).toEqual([{ id: 'override-model', source: 'config' }])
  })

  it('parses codex TOML model, profile models, BYOK model_providers and deduplicates builtins', () => {
    writeConfig(
      '.codex/config.toml',
      [
        'model = "gpt-5.2-codex"',
        'model_provider = "openrouter"',
        '',
        '[model_providers.openrouter]',
        'name = "OpenRouter"',
        'base_url = "https://openrouter.example.invalid/v1"',
        'models = ["openai/gpt-oss-120b", \'anthropic/claude-via-or\']',
        '',
        '[model_providers.internal.models."llama-4-local"]',
        'name = "Llama Local"',
        '',
        '[profiles.review]',
        'model = "gpt-5.3-codex"',
        '',
        '[profiles.fast]',
        'model = "o3-mini"',
      ].join('\n')
    )

    const result = discoverPresetModels(makePreset('codex'))
    expect(result.default_model).toBe('gpt-5.2-codex')
    expect(result.models).toEqual([
      { id: 'gpt-5.2-codex', source: 'config' },
      { id: 'openai/gpt-oss-120b', source: 'config' },
      { id: 'anthropic/claude-via-or', source: 'config' },
      { id: 'llama-4-local', source: 'config' },
      { id: 'gpt-5.3-codex', source: 'config' },
      { id: 'o3-mini', source: 'config' },
      { id: 'gpt-5-codex', source: 'builtin' },
      { id: 'o3', source: 'builtin' },
    ])
  })

  it('parses claude settings.json model and ANTHROPIC_*_MODEL env entries with JSONC support', () => {
    writeConfig(
      '.claude/settings.json',
      `{
        // default model
        "model": "claude-sonnet-4-6",
        "env": {
          "ANTHROPIC_MODEL": "bedrock/custom-claude",
          "ANTHROPIC_DEFAULT_OPUS_MODEL": "proxy-opus",
          "ANTHROPIC_DEFAULT_HAIKU_MODEL": "claude-haiku-4-5",
          "ANTHROPIC_API_KEY": "ignored",
        },
      }`
    )

    const result = discoverPresetModels(makePreset('claude'))
    expect(result.default_model).toBe('claude-sonnet-4-6')
    expect(result.models).toEqual([
      { id: 'claude-sonnet-4-6', source: 'config' },
      { id: 'bedrock/custom-claude', source: 'config' },
      { id: 'proxy-opus', source: 'config' },
      { id: 'claude-haiku-4-5', source: 'config' },
      { id: 'claude-opus-4-6', source: 'builtin' },
      { id: 'opus', source: 'builtin' },
      { id: 'sonnet', source: 'builtin' },
      { id: 'haiku', source: 'builtin' },
    ])
  })

  it('parses gemini, agy, opencode and qwen local settings', () => {
    writeConfig('.gemini/settings.json', JSON.stringify({ selectedModel: 'gemini-custom' }))
    writeConfig(
      '.gemini/antigravity/settings.json',
      JSON.stringify({ model: { name: 'agy-config-model' } })
    )
    writeConfig(
      '.config/opencode/opencode.json',
      JSON.stringify({
        model: 'local/default-model',
        provider: {
          litellm: {
            models: {
              'proxy-alpha': { name: 'Alpha' },
              'litellm/proxy-beta': {},
            },
          },
        },
      })
    )
    writeConfig('.qwen/settings.json', JSON.stringify({ model: 'qwen-local' }))

    expect(discoverPresetModels(makePreset('gemini'))).toEqual({
      default_model: 'gemini-custom',
      models: [
        { id: 'gemini-custom', source: 'config' },
        { id: 'gemini-2.5-pro', source: 'builtin' },
        { id: 'gemini-2.5-flash', source: 'builtin' },
      ],
    })

    expect(discoverPresetModels(makePreset('agy'))).toEqual({
      default_model: 'agy-config-model',
      models: [{ id: 'agy-config-model', source: 'config' }],
    })

    expect(discoverPresetModels(makePreset('opencode'))).toEqual({
      default_model: 'local/default-model',
      models: [
        { id: 'local/default-model', source: 'config' },
        { id: 'litellm/proxy-alpha', source: 'config' },
        { id: 'litellm/proxy-beta', source: 'config' },
      ],
    })

    expect(discoverPresetModels(makePreset('qwen'))).toEqual({
      default_model: 'qwen-local',
      models: [
        { id: 'qwen-local', source: 'config' },
        { id: 'qwen3-coder-plus', source: 'builtin' },
      ],
    })
  })

  it('discovers BYOK models from preset.env for aliases and custom commands', () => {
    const alias = makePreset('my-openai-alias', {
      base_preset_id: 'codex',
      env: { OPENAI_MODEL: 'my-gateway/gpt-custom', MODEL: 'my-gateway/gpt-custom' },
    })
    const aliasResult = discoverPresetModels(alias)
    expect(aliasResult.default_model).toBe('my-gateway/gpt-custom')
    expect(aliasResult.models[0]).toEqual({ id: 'my-gateway/gpt-custom', source: 'config' })
    expect(aliasResult.models.at(-1)).toEqual({ id: 'o3', source: 'builtin' })

    const custom = discoverPresetModels(
      makePreset('pure-custom', { env: { MODEL: 'custom-shell-model' } })
    )
    expect(custom).toEqual({
      default_model: 'custom-shell-model',
      models: [{ id: 'custom-shell-model', source: 'config' }],
    })
  })

  it('falls back silently and cleanly when config files are missing or malformed', () => {
    writeConfig('.codex/config.toml', 'model = [broken')
    writeConfig('.claude/settings.json', '{not json')

    expect(discoverPresetModels(makePreset('codex'))).toEqual({
      default_model: null,
      models: [
        { id: 'gpt-5.3-codex', source: 'builtin' },
        { id: 'gpt-5.2-codex', source: 'builtin' },
        { id: 'gpt-5-codex', source: 'builtin' },
        { id: 'o3', source: 'builtin' },
      ],
    })
    expect(discoverPresetModels(makePreset('claude')).default_model).toBeNull()
    expect(discoverPresetModels(makePreset('kimi'))).toEqual({
      default_model: null,
      models: [],
    })
  })
})
