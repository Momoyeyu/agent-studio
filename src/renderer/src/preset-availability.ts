import { CLI_NOT_INSTALLED_CODE } from '../../shared/cli-installation.ts'
import type { CommandPreset } from '../../shared/types.ts'

export { CLI_NOT_INSTALLED_CODE }

/** Narrow availability input; `CommandPreset` satisfies it directly. */
export type PresetAvailability = Pick<CommandPreset, 'installed' | 'install_hint'>

/** `undefined` means detection has not reported yet, so the preset stays selectable. */
export const isPresetInstalled = (preset: PresetAvailability): boolean => preset.installed !== false

export const getInstallHint = (preset: PresetAvailability): string =>
  typeof preset.install_hint === 'string' ? preset.install_hint.trim() : ''

export const orderPresetsForPicker = <T extends Pick<CommandPreset, 'is_builtin'>>(
  presets: readonly T[]
): T[] => [...presets.filter((p) => p.is_builtin), ...presets.filter((p) => !p.is_builtin)]

/** Picker-visible presets (`installed !== false`), builtins before aliases. */
export const visiblePickerPresets = <T extends CommandPreset>(presets: readonly T[]): T[] =>
  orderPresetsForPicker(presets.filter(isPresetInstalled))

/** Handoff target default: keep the source preset when installed, else the first visible preset. */
export const pickHandoffPresetId = (
  presets: readonly CommandPreset[],
  sourcePresetId: string
): string => {
  const source = presets.find((p) => p.id === sourcePresetId)
  if (source && isPresetInstalled(source)) return source.id
  return visiblePickerPresets(presets)[0]?.id ?? sourcePresetId
}

/**
 * Late-probe re-pick for an untouched Handoff form: when the current target turns out uninstalled,
 * move to `pickHandoffPresetId` (first visible installed preset). Returns `null` when it should stay.
 */
export const resolveUntouchedHandoffPresetId = (
  presets: readonly CommandPreset[],
  currentId: string,
  sourcePresetId: string
): string | null => {
  const current = presets.find((p) => p.id === currentId)
  if (current?.installed !== false) return null
  const next = pickHandoffPresetId(presets, sourcePresetId)
  return next === currentId ? null : next
}

/**
 * Default preset for a blank launch form: keeps `preferredId` when it exists and is installed,
 * otherwise prefers the first installed alias, then any installed preset, then the legacy fallback
 * (`preferredId` if it exists ?? first alias ?? `presets[0]` ?? `'claude'`). Matches the legacy
 * default whenever every preset is installed or not yet probed.
 */
export const pickInitialPresetId = (
  presets: readonly CommandPreset[],
  preferredId?: string
): string => {
  const preferred = preferredId ? presets.find((p) => p.id === preferredId) : undefined
  if (preferred && isPresetInstalled(preferred)) return preferred.id
  return (
    presets.find((p) => !p.is_builtin && isPresetInstalled(p))?.id ??
    presets.find(isPresetInstalled)?.id ??
    preferred?.id ??
    presets.find((p) => !p.is_builtin)?.id ??
    presets[0]?.id ??
    'claude'
  )
}

/**
 * Re-pick target for a launch form the user has not touched yet: on open, or when a late probe
 * marks the untouched selection uninstalled. Returns `null` when the current value should stay.
 */
export const resolveUntouchedPresetId = (
  presets: readonly CommandPreset[],
  currentId: string,
  preferredId: string | undefined,
  justOpened: boolean
): string | null => {
  const current = presets.find((p) => p.id === currentId)
  if (!justOpened && current?.installed !== false) return null
  const next = pickInitialPresetId(presets, preferredId)
  return next === currentId ? null : next
}

/**
 * Next radio when roving over visible presets. Returns `null` when there is nothing to move to
 * (empty list, or the current preset is the only visible one — avoids a redundant `onChange`
 * that would reset the model field).
 */
export const nextVisiblePresetId = <T extends Pick<CommandPreset, 'id'>>(
  ordered: readonly T[],
  currentId: string,
  delta: number
): string | null => {
  if (ordered.length <= 1) return null
  const idx = Math.max(
    0,
    ordered.findIndex((p) => p.id === currentId)
  )
  const next = ordered[(idx + delta + ordered.length) % ordered.length]
  return next && next.id !== currentId ? next.id : null
}

/** Custom startup commands run the user's own binary, so only preset-driven launches are blocked. */
export const isLaunchBlockedByInstall = (
  preset: PresetAvailability | undefined,
  usingCustomCommand: boolean
): boolean => !usingCustomCommand && preset !== undefined && !isPresetInstalled(preset)

/**
 * Launch guard for forms backed by a hiding picker: blocks uninstalled selections, and also blocks
 * when presets are loaded but none is visible (e.g. deleted alias + all builtins uninstalled).
 * An empty `presets` list (pre-hydration) stays unblocked; the kernel still guards at launch.
 */
export const isLaunchBlockedForPresets = (
  presets: readonly CommandPreset[],
  selectedPreset: CommandPreset | undefined,
  usingCustomCommand: boolean
): boolean => {
  if (usingCustomCommand) return false
  if (isLaunchBlockedByInstall(selectedPreset, false)) return true
  return presets.length > 0 && visiblePickerPresets(presets).length === 0
}

/** Close guard for `closeAndOpenPresetSettings`: closes and returns `true` only when not busy. */
export const closeDialogIfIdle =
  (busy: boolean, close: () => void): (() => boolean) =>
  () => {
    if (busy) return false
    close()
    return true
  }

/**
 * Closes the current dialog first, then opens Settings → CLI 预设与别名 — only when `close`
 * actually closed the dialog (returns `true`; e.g. `false` while a save/submit is in flight).
 */
export const closeAndOpenPresetSettings = (
  close: () => boolean,
  openPresetSettings?: () => void
): (() => void) | undefined =>
  openPresetSettings
    ? () => {
        if (close()) openPresetSettings()
      }
    : undefined

export interface CliInstallErrorInfo {
  message: string
  installHint: string
}

const readStringField = (value: object, key: string): string => {
  const raw = (value as Record<string, unknown>)[key]
  return typeof raw === 'string' ? raw.trim() : ''
}

const rawErrorMessage = (err: unknown): string => {
  if (err instanceof Error) return err.message.trim()
  if (err && typeof err === 'object') return readStringField(err, 'message')
  return String(err).trim()
}

// Kernel `CliNotInstalledError` appends `install_hint` to `error` and also returns it as a field.
const stripTrailingInstallHint = (message: string, installHint: string): string => {
  if (!installHint || !message.endsWith(installHint)) return message
  return message.slice(0, -installHint.length).trim()
}

export const parseCliNotInstalledError = (err: unknown): CliInstallErrorInfo | null => {
  if (!err || typeof err !== 'object') return null
  if (readStringField(err, 'code') !== CLI_NOT_INSTALLED_CODE) return null
  const installHint = readStringField(err, 'installHint') || readStringField(err, 'install_hint')
  const message = stripTrailingInstallHint(rawErrorMessage(err), installHint)
  return { message: message || '该 CLI 未安装，无法启动', installHint }
}

/** Single-line toast text (Toast renders without `whitespace-pre-line`). */
export const formatCliInstallToast = (info: CliInstallErrorInfo): string =>
  info.installHint ? `${info.message} · 安装方式：${info.installHint}` : info.message
