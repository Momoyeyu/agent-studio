import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import {
  areDiscoveredModelsEquivalent,
  discoverPresetModels,
  resolveDiscoveredModelId,
} from '../../src/kernel/model-discovery.ts'
import { extractModelSwitchFromOutput } from '../../src/kernel/session-capture.ts'
import type { AgentNode, CommandPreset, DiscoveredModel } from '../../src/shared/types.ts'

const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'XDG_CONFIG_HOME',
  'AGENT_STUDIO_CONFIG_DIR',
  'KIMI_CODE_HOME',
  'KIMI_HOME',
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'GEMINI_CLI_HOME',
  'QWEN_HOME',
  'OPENCODE_CONFIG',
  'OPENCODE_CONFIG_DIR',
  'ANTIGRAVITY_HOME',
  'OPENAI_MODEL',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'CLAUDE_CODE_AUTO_MODE_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
  'GEMINI_MODEL',
  'CODEX_MODEL',
  'KIMI_MODEL',
  'QWEN_MODEL',
  'OPENCODE_MODEL',
  'MODEL',
  'CUSTOM_MODELS',
  'AGENT_STUDIO_MODELS',
] as const

const builtins = (ids: string[]): DiscoveredModel[] => ids.map((id) => ({ id, source: 'builtin' }))

const CODEX_BUILTINS = builtins(['gpt-5.3-codex', 'gpt-5.2-codex', 'gpt-5-codex', 'o3'])
const CLAUDE_BUILTINS = builtins([
  'claude-opus-4-6',
  'claude-sonnet-4-6',
  'claude-haiku-4-5',
  'opus',
  'sonnet',
  'haiku',
])
const GEMINI_BUILTINS = builtins([
  'gemini-3-pro-preview',
  'gemini-3-flash-preview',
  'gemini-2.5-pro',
  'gemini-2.5-flash',
])
const KIMI_BUILTINS = builtins(['kimi-for-coding', 'kimi-k2-thinking', 'kimi-k2-turbo-preview'])
const AGY_BUILTINS = builtins(['gemini-3-pro-high', 'gemini-3-flash', 'claude-sonnet-4-5'])
const QWEN_BUILTINS = builtins(['qwen3-coder-plus', 'qwen3-coder-flash'])

let tempHome = ''
let savedEnv: Record<string, string | undefined> = {}

const writeConfig = (relativePath: string, content: string) => {
  const fullPath = join(tempHome, relativePath)
  mkdirSync(dirname(fullPath), { recursive: true })
  writeFileSync(fullPath, content, 'utf8')
}

const makePreset = (
  id: string,
  options: {
    base_preset_id?: string | null
    command?: string
    args?: string[]
    env?: Record<string, string>
  } = {}
): CommandPreset => ({
  id,
  base_preset_id: options.base_preset_id ?? null,
  display_name: id,
  command: options.command ?? id,
  args: options.args ?? [],
  env: options.env ?? {},
  is_builtin: !options.base_preset_id && !options.env && !options.command,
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
  it('parses kimi TOML default_model and quoted [models.*]/[providers.*] sections with rich metadata', () => {
    writeConfig(
      '.kimi-code/config.toml',
      [
        '# user config',
        'default_model = "kimi-custom-default" # inline comment',
        '',
        '[providers."managed:example"]',
        'base_url = "https://example.invalid/v1"',
        '',
        '[models."byok/proxy-model"]',
        'provider = "managed:example"',
        'display_name = "Proxy Model"',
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
      {
        id: 'byok/proxy-model',
        label: 'Proxy Model',
        description: 'managed:example',
        source: 'config',
      },
      { id: 'kimi-k2', description: 'local', source: 'config' },
      { id: 'table-entry', description: 'local', source: 'config' },
      ...KIMI_BUILTINS,
    ])
  })

  it('honors KIMI_CODE_HOME override', () => {
    writeConfig('custom-kimi/config.toml', 'default_model = "override-model"\n')
    process.env.KIMI_CODE_HOME = join(tempHome, 'custom-kimi')
    const result = discoverPresetModels(makePreset('kimi'))
    expect(result.default_model).toBe('override-model')
    expect(result.models).toEqual([{ id: 'override-model', source: 'config' }, ...KIMI_BUILTINS])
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
      { id: 'llama-4-local', label: 'Llama Local', source: 'config' },
      { id: 'gpt-5.3-codex', source: 'config' },
      { id: 'o3-mini', source: 'config' },
      { id: 'gpt-5-codex', source: 'builtin' },
      { id: 'o3', source: 'builtin' },
    ])
  })

  it('parses multi-line TOML arrays with comments, trailing commas and inline tables', () => {
    writeConfig(
      '.codex/config.toml',
      [
        'model = "multi-default"',
        '',
        '[model_providers.multi]',
        'models = [',
        '  "model-a", # trailing comment',
        "  'model-b',",
        '  # full-line comment with [brackets]',
        '  "model[c]-#1",',
        ']',
        '',
        '[model_providers.inline]',
        'models."inline-model" = { name = "Inline Model", description = "Inline table model" }',
        'default_model = "provider-default"',
      ].join('\n')
    )

    const result = discoverPresetModels(makePreset('codex'))
    expect(result.default_model).toBe('multi-default')
    expect(result.models.slice(0, 6)).toEqual([
      { id: 'multi-default', source: 'config' },
      { id: 'model-a', source: 'config' },
      { id: 'model-b', source: 'config' },
      { id: 'model[c]-#1', source: 'config' },
      {
        id: 'inline-model',
        label: 'Inline Model',
        description: 'Inline table model',
        source: 'config',
      },
      { id: 'provider-default', source: 'config' },
    ])
  })

  it('parses codex model_catalog_json plus sibling models_cache.json and models-max-context.json', () => {
    writeConfig(
      '.codex/config.toml',
      ['model = "gpt-5.3-codex"', 'model_catalog_json = "catalog/custom-catalog.json"'].join('\n')
    )
    writeConfig(
      '.codex/catalog/custom-catalog.json',
      JSON.stringify({
        models: [
          {
            slug: 'catalog-alpha',
            display_name: 'Catalog Alpha',
            description: 'Fast reasoning model.',
            visibility: 'list',
          },
          { slug: 'hidden-model', display_name: 'Hidden', visibility: 'hidden' },
          { id: 'catalog-beta', label: 'Catalog Beta' },
        ],
      })
    )
    writeConfig(
      '.codex/models_cache.json',
      JSON.stringify({
        models: [
          { slug: 'catalog-alpha', display_name: 'Duplicate Alpha' },
          { slug: 'cache-model', display_name: 'Cache Model' },
        ],
      })
    )
    writeConfig(
      '.codex/models-max-context.json',
      JSON.stringify({
        models: [
          { slug: 'max-ctx-model', display_name: 'Max Ctx', description: 'Large context window' },
        ],
      })
    )

    const result = discoverPresetModels(makePreset('codex'))
    expect(result.default_model).toBe('gpt-5.3-codex')
    expect(result.models).toEqual([
      { id: 'gpt-5.3-codex', source: 'config' },
      {
        id: 'catalog-alpha',
        label: 'Catalog Alpha',
        description: 'Fast reasoning model.',
        source: 'config',
      },
      { id: 'catalog-beta', label: 'Catalog Beta', source: 'config' },
      { id: 'cache-model', label: 'Cache Model', source: 'config' },
      {
        id: 'max-ctx-model',
        label: 'Max Ctx',
        description: 'Large context window',
        source: 'config',
      },
      ...CODEX_BUILTINS.filter((m) => m.id !== 'gpt-5.3-codex'),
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

  it('honors claude modelPicker.options, replaceBuiltInOptions, settings.local.json and auto/subagent env keys', () => {
    writeConfig(
      '.claude/settings.json',
      JSON.stringify({
        model: 'picker-primary',
        env: { CLAUDE_CODE_AUTO_MODE_MODEL: 'auto-mode-model' },
        modelPicker: {
          replaceBuiltInOptions: true,
          options: [
            { model: 'picker-primary', label: 'Primary Picker', description: 'Main BYOK model' },
            { model: 'picker-secondary', label: 'Secondary Picker' },
          ],
        },
      })
    )
    writeConfig(
      '.claude/settings.local.json',
      JSON.stringify({
        availableModels: [
          'local-available',
          { id: 'local-obj', label: 'Local Obj', description: 'From local settings' },
        ],
        customModels: { 'custom-map-model': { label: 'Custom Map' } },
        env: {
          CLAUDE_CODE_SUBAGENT_MODEL: 'subagent-model',
          ANTHROPIC_DEFAULT_MODEL: 'default-env-model',
          ANTHROPIC_SMALL_FAST_MODEL: 'small-fast-model',
        },
      })
    )

    const result = discoverPresetModels(makePreset('claude'))
    expect(result.default_model).toBe('picker-primary')
    expect(result.models).toEqual([
      {
        id: 'picker-primary',
        label: 'Primary Picker',
        description: 'Main BYOK model',
        source: 'config',
      },
      { id: 'picker-secondary', label: 'Secondary Picker', source: 'config' },
      { id: 'auto-mode-model', source: 'config' },
      { id: 'local-available', source: 'config' },
      { id: 'local-obj', label: 'Local Obj', description: 'From local settings', source: 'config' },
      { id: 'custom-map-model', label: 'Custom Map', source: 'config' },
      { id: 'subagent-model', source: 'config' },
      { id: 'default-env-model', source: 'config' },
      { id: 'small-fast-model', source: 'config' },
    ])
  })

  it('keeps claude builtins when replaceBuiltInOptions has no picker options or is false', () => {
    writeConfig(
      '.claude/settings.json',
      JSON.stringify({ modelPicker: { replaceBuiltInOptions: true, options: [] } })
    )
    expect(discoverPresetModels(makePreset('claude')).models).toEqual(CLAUDE_BUILTINS)

    writeConfig(
      '.claude/settings.json',
      JSON.stringify({
        modelPicker: { replaceBuiltInOptions: false, options: [{ model: 'only-picker' }] },
      })
    )
    expect(discoverPresetModels(makePreset('claude')).models).toEqual([
      { id: 'only-picker', source: 'config' },
      ...CLAUDE_BUILTINS,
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
      models: [{ id: 'gemini-custom', source: 'config' }, ...GEMINI_BUILTINS],
    })

    expect(discoverPresetModels(makePreset('agy'))).toEqual({
      default_model: 'agy-config-model',
      models: [{ id: 'agy-config-model', source: 'config' }, ...AGY_BUILTINS],
    })

    expect(discoverPresetModels(makePreset('opencode'))).toEqual({
      default_model: 'local/default-model',
      models: [
        { id: 'local/default-model', source: 'config' },
        { id: 'litellm/proxy-alpha', label: 'Alpha', source: 'config' },
        { id: 'litellm/proxy-beta', source: 'config' },
      ],
    })

    expect(discoverPresetModels(makePreset('qwen'))).toEqual({
      default_model: 'qwen-local',
      models: [{ id: 'qwen-local', source: 'config' }, ...QWEN_BUILTINS],
    })
  })

  it('discovers antigravity-cli settings and customModelsConfig.customModels map and array forms', () => {
    writeConfig(
      '.gemini/antigravity-cli/settings.json',
      JSON.stringify({
        model: 'agy-default',
        availableModels: [{ modelName: 'array-available', displayName: 'Available Model' }],
        customModelsConfig: {
          customModels: {
            'friendly-key': {
              modelName: 'actual-byok-model',
              label: 'Actual BYOK',
              description: 'Custom endpoint',
            },
            'key-only-model': { label: 'Key Only' },
          },
        },
      })
    )
    writeConfig(
      '.config/agy/settings.json',
      JSON.stringify({
        customModelsConfig: {
          customModels: [{ modelName: 'second-model', label: 'Second Model' }],
        },
      })
    )

    const result = discoverPresetModels(makePreset('agy'))
    expect(result.default_model).toBe('agy-default')
    expect(result.models).toEqual([
      { id: 'agy-default', source: 'config' },
      { id: 'array-available', label: 'Available Model', source: 'config' },
      {
        id: 'actual-byok-model',
        label: 'Actual BYOK',
        description: 'Custom endpoint',
        source: 'config',
      },
      { id: 'key-only-model', label: 'Key Only', source: 'config' },
      { id: 'second-model', label: 'Second Model', source: 'config' },
      ...AGY_BUILTINS,
    ])
  })

  it('discovers wrapper harness homes before standard home roots for generic wrapper aliases', () => {
    writeConfig(
      '.mywrap/harnesses/codex/home/config.toml',
      [
        'model = "wrapped-default"',
        'model_catalog_json = "~/shared-catalog.json"',
        '',
        '[model_providers.wrapped]',
        'models = [',
        '  "wrapped-byok-1",',
        '  "wrapped-byok-2",',
        ']',
      ].join('\n')
    )
    writeConfig(
      'shared-catalog.json',
      JSON.stringify({
        models: [
          {
            slug: 'wrapped-catalog-model',
            display_name: 'Wrapped Catalog',
            description: 'Discovered via wrapper home',
          },
        ],
      })
    )
    writeConfig(
      '.mywrap/harnesses/codex/home/models-max-context.json',
      JSON.stringify({ models: [{ slug: 'wrapped-cache-model', display_name: 'Wrapped Cache' }] })
    )
    writeConfig('.codex/config.toml', 'model = "standard-codex-default"\n')

    const result = discoverPresetModels(
      makePreset('wrapped-codex', {
        base_preset_id: 'codex',
        command: 'mywrap',
        args: ['codex'],
      })
    )
    expect(result.default_model).toBe('wrapped-default')
    expect(result.models).toEqual([
      { id: 'wrapped-default', source: 'config' },
      { id: 'wrapped-byok-1', source: 'config' },
      { id: 'wrapped-byok-2', source: 'config' },
      {
        id: 'wrapped-catalog-model',
        label: 'Wrapped Catalog',
        description: 'Discovered via wrapper home',
        source: 'config',
      },
      { id: 'wrapped-cache-model', label: 'Wrapped Cache', source: 'config' },
      { id: 'standard-codex-default', source: 'config' },
      ...CODEX_BUILTINS,
    ])
  })

  it('discovers wrapper harnesses with executable extensions and nested dot-folders', () => {
    writeConfig(
      '.mywrap/claude/home/.claude/settings.json',
      JSON.stringify({
        model: 'wrapped-claude',
        modelPicker: {
          replaceBuiltInOptions: true,
          options: [{ model: 'wrapped-claude', label: 'Wrapped Claude' }],
        },
      })
    )
    const result = discoverPresetModels(
      makePreset('wrapped-claude-alias', {
        base_preset_id: 'claude',
        command: '/usr/local/bin/mywrap.sh',
        args: ['claude'],
      })
    )
    expect(result.default_model).toBe('wrapped-claude')
    expect(result.models).toEqual([
      { id: 'wrapped-claude', label: 'Wrapped Claude', source: 'config' },
    ])
  })

  it('prioritizes preset.env config dir overrides over process.env and parses CUSTOM_MODELS lists', () => {
    writeConfig('process-codex/config.toml', 'model = "process-env-model"\n')
    writeConfig('preset-codex/config.toml', 'model = "preset-env-model"\n')
    process.env.CODEX_HOME = join(tempHome, 'process-codex')

    const result = discoverPresetModels(
      makePreset('env-codex', {
        base_preset_id: 'codex',
        command: 'codex',
        env: {
          CODEX_HOME: join(tempHome, 'preset-codex'),
          CUSTOM_MODELS: 'custom-a, custom-b\ncustom-c',
          AGENT_STUDIO_MODELS: 'custom-d,custom-a',
        },
      })
    )
    expect(result.default_model).toBe('preset-env-model')
    expect(result.models).toEqual([
      { id: 'preset-env-model', source: 'config' },
      { id: 'process-env-model', source: 'config' },
      { id: 'custom-a', source: 'config' },
      { id: 'custom-b', source: 'config' },
      { id: 'custom-c', source: 'config' },
      { id: 'custom-d', source: 'config' },
      ...CODEX_BUILTINS,
    ])
  })

  it('reads direct settings.json from CLAUDE_CONFIG_DIR and config.toml from KIMI_CODE_HOME in preset.env', () => {
    writeConfig('direct-claude/settings.json', JSON.stringify({ model: 'direct-claude-model' }))
    writeConfig(
      'direct-kimi/config.toml',
      'default_model = "direct-kimi-model"\n[models."byok/extra"]\nlabel = "Extra"\n'
    )
    writeConfig('.kimi-code/config.toml', 'default_model = "home-kimi-model"\n')

    const claudeResult = discoverPresetModels(
      makePreset('claude-direct', {
        base_preset_id: 'claude',
        command: 'claude',
        env: { CLAUDE_CONFIG_DIR: join(tempHome, 'direct-claude') },
      })
    )
    expect(claudeResult.default_model).toBe('direct-claude-model')
    expect(claudeResult.models[0]).toEqual({ id: 'direct-claude-model', source: 'config' })

    const kimiResult = discoverPresetModels(
      makePreset('kimi-direct', {
        base_preset_id: 'kimi',
        command: 'kimi',
        env: { KIMI_CODE_HOME: join(tempHome, 'direct-kimi') },
      })
    )
    expect(kimiResult.default_model).toBe('direct-kimi-model')
    expect(kimiResult.models.slice(0, 3)).toEqual([
      { id: 'direct-kimi-model', source: 'config' },
      { id: 'byok/extra', label: 'Extra', source: 'config' },
      { id: 'home-kimi-model', source: 'config' },
    ])
  })

  it('parses explicit --config, --config-dir, --settings and --model preset args', () => {
    writeConfig('arg-claude.json', JSON.stringify({ availableModels: ['from-cli-settings'] }))
    writeConfig('arg-codex/config.toml', 'model = "from-config-dir"\n')

    const claudeResult = discoverPresetModels(
      makePreset('claude-args', {
        base_preset_id: 'claude',
        command: 'claude',
        args: ['--settings', join(tempHome, 'arg-claude.json'), '--model=cli-arg-model'],
      })
    )
    expect(claudeResult.default_model).toBe('cli-arg-model')
    expect(claudeResult.models.slice(0, 2)).toEqual([
      { id: 'from-cli-settings', source: 'config' },
      { id: 'cli-arg-model', source: 'config' },
    ])

    const codexResult = discoverPresetModels(
      makePreset('codex-args', {
        base_preset_id: 'codex',
        command: 'codex',
        args: ['--config-dir', join(tempHome, 'arg-codex')],
      })
    )
    expect(codexResult.default_model).toBe('from-config-dir')
    expect(codexResult.models[0]).toEqual({ id: 'from-config-dir', source: 'config' })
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

  it('discovers kimi models.json and kimi-bootstrap.json workConfigPath model maps', () => {
    writeConfig('.kimi-code/config.toml', 'default_model = "kimi-toml-default"\n')
    writeConfig(
      '.kimi-code/models.json',
      JSON.stringify({ models: [{ id: 'kimi-json-model', label: 'Kimi JSON' }] })
    )
    writeConfig(
      '.kimi-code/kimi-bootstrap.json',
      JSON.stringify({ workConfigPath: './work-config.json' })
    )
    writeConfig(
      '.kimi-code/work-config.json',
      JSON.stringify({
        model: {
          models: {
            'byok-prov/model-x': { provider: 'byok-prov', model: 'model-x' },
          },
        },
      })
    )

    const result = discoverPresetModels(makePreset('kimi'))
    expect(result.default_model).toBe('kimi-toml-default')
    expect(result.models).toEqual([
      { id: 'kimi-toml-default', source: 'config' },
      { id: 'kimi-json-model', label: 'Kimi JSON', source: 'config' },
      { id: 'byok-prov/model-x', description: 'byok-prov', source: 'config' },
      ...KIMI_BUILTINS,
    ])
  })

  it('discovers gemini, qwen and opencode BYOK collections and env keys', () => {
    writeConfig(
      '.gemini/settings.json',
      JSON.stringify({
        model: { name: 'gemini-obj' },
        customModels: ['gemini-custom-1'],
        env: { GEMINI_MODEL: 'gemini-env' },
      })
    )
    writeConfig(
      '.qwen/settings.json',
      JSON.stringify({
        modelProviders: { openai: [{ id: 'qwen-byok', name: 'Qwen BYOK' }] },
        env: { QWEN_MODEL: 'qwen-env', OPENAI_MODEL: 'qwen-openai-env' },
      })
    )
    writeConfig(
      'custom-opencode.jsonc',
      `{
        // opencode jsonc
        "small_model": "custom/tiny",
        "provider": {
          "custom": {
            "models": ["arr-model", "custom/prefixed-model"],
          },
        },
      }`
    )

    expect(discoverPresetModels(makePreset('gemini')).models.slice(0, 3)).toEqual([
      { id: 'gemini-obj', source: 'config' },
      { id: 'gemini-custom-1', source: 'config' },
      { id: 'gemini-env', source: 'config' },
    ])
    expect(discoverPresetModels(makePreset('qwen')).models.slice(0, 3)).toEqual([
      { id: 'qwen-byok', label: 'Qwen BYOK', source: 'config' },
      { id: 'qwen-env', source: 'config' },
      { id: 'qwen-openai-env', source: 'config' },
    ])
    expect(
      discoverPresetModels(
        makePreset('opencode-custom', {
          base_preset_id: 'opencode',
          command: 'opencode',
          env: { OPENCODE_CONFIG: join(tempHome, 'custom-opencode.jsonc') },
        })
      )
    ).toEqual({
      default_model: null,
      models: [
        { id: 'custom/tiny', source: 'config' },
        { id: 'custom/arr-model', source: 'config' },
        { id: 'custom/prefixed-model', source: 'config' },
      ],
    })
  })

  it('orders and deduplicates config, recent and builtin models', () => {
    writeConfig(
      '.codex/config.toml',
      [
        'model = "config-model"',
        '[model_providers.local]',
        'models = ["shared-config-recent"]',
      ].join('\n')
    )

    const result = discoverPresetModels(makePreset('codex'), {
      recentModels: ['recent-new', 'shared-config-recent', 'gpt-5.3-codex', '   ', 'recent-new'],
    })
    expect(result.models).toEqual([
      { id: 'config-model', source: 'config' },
      { id: 'shared-config-recent', source: 'config' },
      { id: 'recent-new', source: 'recent' },
      { id: 'gpt-5.3-codex', source: 'recent' },
      { id: 'gpt-5.2-codex', source: 'builtin' },
      { id: 'gpt-5-codex', source: 'builtin' },
      { id: 'o3', source: 'builtin' },
    ])
  })

  it('falls back silently and cleanly when config files are missing or malformed', () => {
    writeConfig('.codex/config.toml', 'model = [broken')
    writeConfig('.claude/settings.json', '{not json')

    expect(discoverPresetModels(makePreset('codex'))).toEqual({
      default_model: null,
      models: CODEX_BUILTINS,
    })
    expect(discoverPresetModels(makePreset('claude'))).toEqual({
      default_model: null,
      models: CLAUDE_BUILTINS,
    })
    expect(discoverPresetModels(makePreset('kimi'))).toEqual({
      default_model: null,
      models: KIMI_BUILTINS,
    })
  })
})

describe('StudioDb.listRecentModels', () => {
  it('returns distinct non-empty models for a preset ordered by most recent update', () => {
    const db = new StudioDb(':memory:')
    try {
      const project = db.createProject({ name: 'recent', root_dir: tempHome })
      const now = Date.now()
      const root: AgentNode = {
        id: 'n-root',
        task_id: 't-1',
        parent_id: null,
        name: 'leader',
        role: 'leader',
        emoji: null,
        preset_id: 'codex',
        model: 'alpha-model',
        mode: 'default',
        startup_command: null,
        cwd: tempHome,
        status: 'stopped',
        session_id: null,
        sort_order: 0,
        unread_count: 0,
        last_active_at: null,
        exit_code: null,
        created_at: now,
        updated_at: now,
      }
      db.insertTaskWithRoot(
        {
          id: 't-1',
          project_id: project.id,
          name: 'task',
          root_node_id: root.id,
          created_at: now,
          updated_at: now,
        },
        root,
        'token-root'
      )
      const spawn = (id: string, presetId: string, model: string | null, updatedAt: number) => {
        const { node } = db.createNode({
          ...root,
          id,
          parent_id: root.id,
          name: id,
          role: 'worker',
          preset_id: presetId,
          model,
        })
        db.db.prepare('UPDATE nodes SET updated_at = ? WHERE id = ?').run(updatedAt, node.id)
      }
      db.db.prepare('UPDATE nodes SET updated_at = ? WHERE id = ?').run(now + 10, root.id)
      spawn('n-beta', 'codex', 'beta-model', now + 30)
      spawn('n-alpha-again', 'codex', 'alpha-model', now + 50)
      spawn('n-blank', 'codex', '   ', now + 90)
      spawn('n-null', 'codex', null, now + 95)
      spawn('n-other', 'claude', 'other-preset-model', now + 99)

      expect(db.listRecentModels('codex')).toEqual(['alpha-model', 'beta-model'])
      expect(db.listRecentModels('codex', 1)).toEqual(['alpha-model'])
      expect(db.listRecentModels('unknown')).toEqual([])
    } finally {
      db.close()
    }
  })
})

describe('session model display-name normalization', () => {
  it('maps Claude display names to builtin IDs while strictly distinguishing versions', () => {
    expect(resolveDiscoveredModelId('Opus 4.6', CLAUDE_BUILTINS, 'claude')).toBe('claude-opus-4-6')
    expect(resolveDiscoveredModelId('opus-4-6', CLAUDE_BUILTINS, 'claude')).toBe('claude-opus-4-6')
    expect(resolveDiscoveredModelId('CLAUDE-OPUS-4-6', CLAUDE_BUILTINS, 'claude')).toBe(
      'claude-opus-4-6'
    )
    expect(resolveDiscoveredModelId('Opus 4.5', CLAUDE_BUILTINS, 'claude')).toBe('Opus 4.5')
    expect(resolveDiscoveredModelId('Sonnet 4.5', CLAUDE_BUILTINS, 'claude')).toBe('Sonnet 4.5')
    expect(
      areDiscoveredModelsEquivalent('Opus 4.6', 'claude-opus-4-6', CLAUDE_BUILTINS, 'claude')
    ).toBe(true)
    expect(
      areDiscoveredModelsEquivalent('Opus 4.5', 'claude-opus-4-6', CLAUDE_BUILTINS, 'claude')
    ).toBe(false)
  })

  it('resolves discovered labels case/separator-insensitively and keeps ambiguous or unknown text', () => {
    const discovered: DiscoveredModel[] = [
      { id: 'test-model-a', label: 'Test Model A', source: 'config' },
      { id: 'gw-one/shared', label: 'Shared Name', source: 'config' },
      { id: 'gw-two/shared', label: 'Shared Name', source: 'config' },
    ]
    expect(resolveDiscoveredModelId('test model a', discovered)).toBe('test-model-a')
    expect(resolveDiscoveredModelId('  Test   Model A  ', discovered)).toBe('test-model-a')
    expect(resolveDiscoveredModelId('Shared Name', discovered)).toBe('Shared Name')
    expect(resolveDiscoveredModelId('Custom Experimental Model', discovered)).toBe(
      'Custom Experimental Model'
    )
    expect(areDiscoveredModelsEquivalent('Test Model A', 'test-model-a', discovered)).toBe(true)
  })
})

describe('extractModelSwitchFromOutput', () => {
  it('parses Claude and Codex confirmations and ignores errors or unsolicited bare headers', () => {
    expect(extractModelSwitchFromOutput('⏺ Set model to Opus 4.6\r\n', 'claude')).toEqual({
      model: 'Opus 4.6',
      explicit: true,
    })
    expect(
      extractModelSwitchFromOutput('  ⎿  Set model to claude-sonnet-4-6 (1M context)\r\n', 'claude')
    ).toEqual({ model: 'claude-sonnet-4-6', explicit: true })
    expect(extractModelSwitchFromOutput('› Model changed to gpt-5.3-codex\r\n', 'codex')).toEqual({
      model: 'gpt-5.3-codex',
      explicit: true,
    })
    expect(extractModelSwitchFromOutput('  model: gpt-5.2-codex\r\n', 'codex')).toBeNull()
    expect(
      extractModelSwitchFromOutput('  model: gpt-5.2-codex\r\n', 'codex', {
        hasModelCommandSignal: true,
      })
    ).toEqual({ model: 'gpt-5.2-codex', explicit: false })
    expect(extractModelSwitchFromOutput('Error: model not found\n', 'claude')).toBeNull()
  })
})
