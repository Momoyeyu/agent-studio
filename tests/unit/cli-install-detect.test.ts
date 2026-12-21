import { describe, expect, it, vi } from 'vitest'
import {
  createKernelTransport,
  KernelRpcError,
} from '../../src/renderer/src/bridge/kernel-transport.ts'
import {
  CLI_NOT_INSTALLED_CODE,
  closeAndOpenPresetSettings,
  closeDialogIfIdle,
  formatCliInstallToast,
  getInstallHint,
  isLaunchBlockedByInstall,
  isLaunchBlockedForPresets,
  isPresetInstalled,
  nextVisiblePresetId,
  orderPresetsForPicker,
  parseCliNotInstalledError,
  pickHandoffPresetId,
  pickInitialPresetId,
  resolveUntouchedHandoffPresetId,
  resolveUntouchedPresetId,
  visiblePickerPresets,
} from '../../src/renderer/src/preset-availability.ts'
import { CLI_INSTALL_HINTS } from '../../src/shared/cli-installation.ts'
import type { CommandPreset } from '../../src/shared/types.ts'

const preset = (id: string, overrides: Partial<CommandPreset> = {}): CommandPreset => ({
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

  it('reads CommandPreset availability fields directly and trims install hints', () => {
    const detected = preset('codex', {
      installed: false,
      install_hint: '  npm install -g @openai/codex  ',
    })
    expect(isPresetInstalled(detected)).toBe(false)
    expect(getInstallHint(detected)).toBe('npm install -g @openai/codex')
    expect(getInstallHint(preset('claude'))).toBe('')
    expect(getInstallHint(preset('x', { install_hint: '   ' }))).toBe('')
  })
})

describe('pickInitialPresetId and resolveUntouchedPresetId', () => {
  const legacyDefault = (presets: readonly CommandPreset[], preferredId?: string) =>
    preferredId ?? presets.find((p) => !p.is_builtin)?.id ?? presets[0]?.id ?? 'claude'

  it('preselects an installed CLI when the legacy default is uninstalled (e.g. only kimi installed)', () => {
    const onlyKimi = [
      preset('claude', { installed: false }),
      preset('codex', { installed: false }),
      preset('kimi', { installed: true }),
    ]
    expect(pickInitialPresetId(onlyKimi)).toBe('kimi')
    expect(pickInitialPresetId(onlyKimi, 'claude')).toBe('kimi')
    expect(pickInitialPresetId(onlyKimi, 'custom')).toBe('kimi')
  })

  it('prefers an installed alias, then any installed preset, and keeps an installed preferredId', () => {
    const list = [
      preset('claude', { installed: false }),
      preset('kimi', { installed: true }),
      preset('kimi-fast', { is_builtin: false, base_preset_id: 'kimi', installed: true }),
    ]
    expect(pickInitialPresetId(list)).toBe('kimi-fast')
    expect(pickInitialPresetId(list, 'kimi')).toBe('kimi')
  })

  it('matches the legacy default when every preset is installed or not yet probed', () => {
    for (const installed of [true, undefined]) {
      const list = [
        preset('claude', { installed }),
        preset('kimi', { installed }),
        preset('my-alias', { is_builtin: false, installed }),
      ]
      expect(pickInitialPresetId(list)).toBe(legacyDefault(list))
      expect(pickInitialPresetId(list, 'kimi')).toBe('kimi')
    }
    expect(pickInitialPresetId([])).toBe('claude')
  })

  it('falls back to the legacy default when nothing is installed, ignoring non-existent preferredId', () => {
    const none = [
      preset('claude', { installed: false }),
      preset('my-alias', { is_builtin: false, installed: false }),
    ]
    expect(pickInitialPresetId(none)).toBe('my-alias')
    expect(pickInitialPresetId(none, 'claude')).toBe('claude')
    expect(pickInitialPresetId(none, 'custom')).toBe('my-alias')
  })

  it('re-picks untouched forms on open or after a late probe, and keeps installed selections', () => {
    const probed = [preset('claude', { installed: false }), preset('kimi', { installed: true })]
    expect(resolveUntouchedPresetId(probed, 'claude', undefined, true)).toBe('kimi')
    expect(resolveUntouchedPresetId(probed, 'claude', undefined, false)).toBe('kimi')
    expect(resolveUntouchedPresetId(probed, 'kimi', undefined, false)).toBeNull()
    expect(
      resolveUntouchedPresetId([preset('claude', { installed: false })], 'claude', undefined, true)
    ).toBeNull()
  })
})

describe('PresetPicker visibility, handoff default and submit guard', () => {
  const all = [
    preset('alias-b', { is_builtin: false, installed: false }),
    preset('claude', { installed: true }),
    preset('codex', { installed: false }),
    preset('gemini'),
    preset('alias-a', { is_builtin: false, installed: true }),
  ]

  it('hides uninstalled builtins and aliases alike while keeping unprobed presets visible', () => {
    expect(visiblePickerPresets(all).map((p) => p.id)).toEqual(['claude', 'gemini', 'alias-a'])
    expect(
      visiblePickerPresets([
        preset('claude', { installed: false }),
        preset('kimi', { installed: false }),
      ])
    ).toEqual([])
  })

  it('preselects the first visible preset for handoff when the source preset is uninstalled', () => {
    expect(pickHandoffPresetId(all, 'claude')).toBe('claude')
    expect(pickHandoffPresetId(all, 'codex')).toBe('claude')
    expect(pickHandoffPresetId(all, 'custom')).toBe('claude')
    const noneInstalled = [
      preset('claude', { installed: false }),
      preset('codex', { installed: false }),
    ]
    expect(pickHandoffPresetId(noneInstalled, 'codex')).toBe('codex')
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

  it('wraps roving across visible presets and returns null for a single visible preset', () => {
    const visible = visiblePickerPresets(all)
    expect(nextVisiblePresetId(visible, 'claude', 1)).toBe('gemini')
    expect(nextVisiblePresetId(visible, 'alias-a', 1)).toBe('claude')
    expect(nextVisiblePresetId(visible, 'claude', -1)).toBe('alias-a')
    expect(nextVisiblePresetId([preset('kimi', { installed: true })], 'kimi', 1)).toBeNull()
    expect(nextVisiblePresetId([], 'kimi', 1)).toBeNull()
  })

  it('blocks launch when presets are loaded but none is visible, unless a custom command is set', () => {
    const noneInstalled = [preset('claude', { installed: false })]
    expect(isLaunchBlockedForPresets(noneInstalled, undefined, false)).toBe(true)
    expect(isLaunchBlockedForPresets(noneInstalled, noneInstalled[0], true)).toBe(false)
    expect(isLaunchBlockedForPresets([], undefined, false)).toBe(false)
    expect(isLaunchBlockedForPresets(all, all[1], false)).toBe(false)
  })

  it('closes the dialog before opening Settings presets, and skips opening when close is blocked', () => {
    const order: string[] = []
    const open = () => order.push('open')
    const close = vi.fn(() => {
      order.push('close')
    })

    closeAndOpenPresetSettings(closeDialogIfIdle(false, close), open)?.()
    expect(order).toEqual(['close', 'open'])

    order.length = 0
    close.mockClear()
    closeAndOpenPresetSettings(closeDialogIfIdle(true, close), open)?.()
    expect(close).not.toHaveBeenCalled()
    expect(order).toEqual([])
    expect(closeAndOpenPresetSettings(closeDialogIfIdle(false, close))).toBeUndefined()
  })

  it('re-picks untouched Handoff targets only when the current target is uninstalled', () => {
    const probed = [preset('claude', { installed: true }), preset('codex', { installed: false })]
    expect(resolveUntouchedHandoffPresetId(probed, 'codex', 'codex')).toBe('claude')
    expect(resolveUntouchedHandoffPresetId(probed, 'claude', 'codex')).toBeNull()
    const noneInstalled = [preset('codex', { installed: false })]
    expect(resolveUntouchedHandoffPresetId(noneInstalled, 'codex', 'codex')).toBeNull()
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

  it('shows the install hint exactly once for the real kernel CliNotInstalledError payload', async () => {
    const hint = CLI_INSTALL_HINTS.claude ?? ''
    expect(hint).not.toBe('')
    const err = await callWithResponse(400, {
      ok: false,
      error: `CLI "claude" (Claude Code) is not installed or not on PATH. ${hint}`,
      code: CLI_NOT_INSTALLED_CODE,
      install_hint: hint,
    })
    expect(err).toBeInstanceOf(KernelRpcError)
    const info = parseCliNotInstalledError(err)
    expect(info).toEqual({
      message: 'CLI "claude" (Claude Code) is not installed or not on PATH.',
      installHint: hint,
    })
    if (!info) throw new Error('expected cli_not_installed info')
    const toast = formatCliInstallToast(info)
    expect(toast.split(hint)).toHaveLength(2)
    expect(toast).toBe(
      `CLI "claude" (Claude Code) is not installed or not on PATH. · 安装方式：${hint}`
    )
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
