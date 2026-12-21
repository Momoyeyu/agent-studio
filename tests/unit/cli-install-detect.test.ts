import { describe, expect, it } from 'vitest'
import {
  createKernelTransport,
  KernelRpcError,
} from '../../src/renderer/src/bridge/kernel-transport.ts'
import {
  CLI_NOT_INSTALLED_CODE,
  type DetectedCommandPreset,
  findNextSelectablePresetId,
  formatCliInstallToast,
  getInstallHint,
  getPresetAvailability,
  isLaunchBlockedByInstall,
  isPresetInstalled,
  orderPresetsForPicker,
  parseCliNotInstalledError,
  resolveRovingTabPresetId,
  resolveSelectedPresetId,
} from '../../src/renderer/src/preset-availability.ts'
import type { CommandPreset } from '../../src/shared/types.ts'

const preset = (
  id: string,
  overrides: Partial<DetectedCommandPreset> = {}
): DetectedCommandPreset => ({
  id,
  base_preset_id: null,
  display_name: id,
  command: id,
  args: [],
  env: {},
  is_builtin: true,
  created_at: 0,
  updated_at: 0,
  ...overrides,
})

describe('preset availability semantics', () => {
  it('treats only installed === false as uninstalled so unprobed presets stay selectable', () => {
    expect(isPresetInstalled({})).toBe(true)
    expect(isPresetInstalled({ installed: undefined })).toBe(true)
    expect(isPresetInstalled({ installed: true })).toBe(true)
    expect(isPresetInstalled({ installed: false })).toBe(false)
  })

  it('reads the frozen CommandPreset availability fields structurally and trims install hints', () => {
    const detected: DetectedCommandPreset = preset('codex', {
      installed: false,
      install_hint: '  npm install -g @openai/codex  ',
    })
    const asShared: CommandPreset = detected
    const availability = getPresetAvailability(asShared)
    expect(availability.installed).toBe(false)
    expect(availability.install_hint).toBe('  npm install -g @openai/codex  ')
    expect(getInstallHint(detected)).toBe('npm install -g @openai/codex')
    expect(getInstallHint(preset('claude'))).toBe('')
    expect(getInstallHint(preset('x', { install_hint: '   ' }))).toBe('')
  })
})

describe('PresetPicker roving, selection retention and submit guard', () => {
  const ordered = orderPresetsForPicker([
    preset('alias-b', { is_builtin: false, installed: false }),
    preset('claude', { installed: true }),
    preset('codex', { installed: false }),
    preset('gemini'),
    preset('alias-a', { is_builtin: false, installed: true }),
  ])

  it('orders builtins before aliases', () => {
    expect(ordered.map((p) => p.id)).toEqual(['claude', 'codex', 'gemini', 'alias-b', 'alias-a'])
  })

  it('skips uninstalled presets while roving forward/backward and wraps around', () => {
    expect(findNextSelectablePresetId(ordered, 'claude', 1)).toBe('gemini')
    expect(findNextSelectablePresetId(ordered, 'gemini', 1)).toBe('alias-a')
    expect(findNextSelectablePresetId(ordered, 'alias-a', 1)).toBe('claude')
    expect(findNextSelectablePresetId(ordered, 'claude', -1)).toBe('alias-a')
    expect(findNextSelectablePresetId(ordered, 'gemini', -1)).toBe('claude')
    expect(findNextSelectablePresetId(ordered, 'codex', 1)).toBe('gemini')
  })

  it('returns null when no preset is selectable and handles empty lists', () => {
    const none = [preset('a', { installed: false }), preset('b', { installed: false })]
    expect(findNextSelectablePresetId(none, 'a', 1)).toBeNull()
    expect(findNextSelectablePresetId([], 'a', 1)).toBeNull()
  })

  it('never silently switches an uninstalled current value and keeps it as the single tab stop', () => {
    expect(resolveSelectedPresetId(ordered, 'codex')).toBe('codex')
    expect(resolveRovingTabPresetId(ordered, 'codex')).toBe('codex')
    expect(resolveSelectedPresetId(ordered, 'missing')).toBe('claude')
    expect(
      resolveRovingTabPresetId(
        [preset('a', { installed: false }), preset('b', { installed: true })],
        'missing'
      )
    ).toBe('b')
    expect(
      resolveRovingTabPresetId(
        [preset('a', { installed: false }), preset('b', { installed: false })],
        'missing'
      )
    ).toBe('a')
  })

  it('blocks preset-driven launch only when the selected preset is uninstalled', () => {
    expect(isLaunchBlockedByInstall({ installed: false }, false)).toBe(true)
    expect(isLaunchBlockedByInstall({ installed: false }, true)).toBe(false)
    expect(isLaunchBlockedByInstall({ installed: undefined }, false)).toBe(false)
    expect(isLaunchBlockedByInstall({ installed: true }, false)).toBe(false)
    expect(isLaunchBlockedByInstall(undefined, false)).toBe(false)
    const fallback = orderPresetsForPicker([
      preset('claude', { installed: false }),
      preset('codex', { installed: true }),
    ])[0]
    expect(isLaunchBlockedByInstall(fallback, false)).toBe(true)
  })
})

describe('cli_not_installed RPC error parsing', () => {
  const callWithResponse = async (status: number, body: Record<string, unknown>) => {
    const transport = createKernelTransport({
      url: 'http://127.0.0.1:41999',
      token: 'secret-token',
      autoConnect: false,
      fetchFn: (async () => ({
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
      })) as unknown as typeof fetch,
    })
    try {
      await transport.call('node.start', { task_id: 't1', target: 'n1' })
      throw new Error('expected rejection')
    } catch (err) {
      return err
    } finally {
      transport.dispose()
    }
  }

  it('preserves code, installHint, status and redacted Error.message on HTTP 400 cli_not_installed', async () => {
    const err = await callWithResponse(400, {
      ok: false,
      error: 'CLI codex is not installed (secret-token)',
      code: 'cli_not_installed',
      install_hint: '  npm install -g @openai/codex  ',
    })
    expect(err).toBeInstanceOf(Error)
    expect(err).toBeInstanceOf(KernelRpcError)
    const rpcErr = err as KernelRpcError
    expect(rpcErr.message).toBe('CLI codex is not installed ([redacted])')
    expect(rpcErr.code).toBe(CLI_NOT_INSTALLED_CODE)
    expect(rpcErr.installHint).toBe('npm install -g @openai/codex')
    expect(rpcErr.status).toBe(400)
    expect(parseCliNotInstalledError(err)).toEqual({
      message: 'CLI codex is not installed ([redacted])',
      installHint: 'npm install -g @openai/codex',
    })
  })

  it('leaves code/installHint undefined for ordinary kernel errors without changing Error.message', async () => {
    const err = (await callWithResponse(400, {
      ok: false,
      error: 'node is busy',
    })) as KernelRpcError
    expect(err.message).toBe('node is busy')
    expect(err.code).toBeUndefined()
    expect(err.installHint).toBeUndefined()
    expect(parseCliNotInstalledError(err)).toBeNull()
  })

  it('parses snake_case install_hint, ignores non-objects/other codes, and formats toast copy', () => {
    expect(
      parseCliNotInstalledError({
        code: 'cli_not_installed',
        message: 'missing kimi',
        install_hint: 'https://example.com/install',
      })
    ).toEqual({ message: 'missing kimi', installHint: 'https://example.com/install' })
    expect(parseCliNotInstalledError({ code: 'cli_not_installed' })).toEqual({
      message: '该 CLI 未安装，无法启动',
      installHint: '',
    })
    expect(parseCliNotInstalledError(new Error('cli_not_installed'))).toBeNull()
    expect(parseCliNotInstalledError({ code: 'other', install_hint: 'x' })).toBeNull()
    expect(parseCliNotInstalledError(null)).toBeNull()
    expect(formatCliInstallToast({ message: '未安装 codex', installHint: 'npm i -g codex' })).toBe(
      '未安装 codex · 安装方式：npm i -g codex'
    )
    expect(formatCliInstallToast({ message: '未安装 codex', installHint: '' })).toBe('未安装 codex')
  })
})
