import { CLI_NOT_INSTALLED_CODE } from '../../shared/cli-installation.ts'
import type { CommandPreset } from '../../shared/types.ts'

export { CLI_NOT_INSTALLED_CODE }

/** Narrow availability input; `CommandPreset` satisfies it directly. */
export type PresetAvailability = Pick<CommandPreset, 'installed' | 'install_hint'>

export type PresetWithAvailability = Pick<CommandPreset, 'id' | 'installed'>

export const UNINSTALLED_LABEL = '未安装'

/** `undefined` means detection has not reported yet, so the preset stays selectable. */
export const isPresetInstalled = (preset: PresetAvailability): boolean => preset.installed !== false

export const getInstallHint = (preset: PresetAvailability): string =>
  typeof preset.install_hint === 'string' ? preset.install_hint.trim() : ''

export const orderPresetsForPicker = <T extends Pick<CommandPreset, 'is_builtin'>>(
  presets: readonly T[]
): T[] => [...presets.filter((p) => p.is_builtin), ...presets.filter((p) => !p.is_builtin)]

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

export const resolveSelectedPresetId = <T extends Pick<CommandPreset, 'id'>>(
  ordered: readonly T[],
  value: string
): string => (ordered.some((p) => p.id === value) ? value : (ordered[0]?.id ?? ''))

/** Wraps around `ordered` and skips uninstalled presets; returns `null` when none is selectable. */
export const findNextSelectablePresetId = (
  ordered: readonly PresetWithAvailability[],
  currentId: string,
  delta: number
): string | null => {
  const count = ordered.length
  if (count === 0) return null
  const currentIndex = ordered.findIndex((p) => p.id === currentId)
  const start = currentIndex >= 0 ? currentIndex : 0
  for (let step = 1; step <= count; step += 1) {
    const candidate = ordered[(((start + delta * step) % count) + count) % count]
    if (candidate && isPresetInstalled(candidate)) return candidate.id
  }
  return null
}

/** Keeps exactly one roving tab stop even when the current value is uninstalled or missing. */
export const resolveRovingTabPresetId = (
  ordered: readonly PresetWithAvailability[],
  selectedId: string
): string => {
  if (ordered.some((p) => p.id === selectedId)) return selectedId
  return ordered.find(isPresetInstalled)?.id ?? ordered[0]?.id ?? ''
}

/** Custom startup commands run the user's own binary, so only preset-driven launches are blocked. */
export const isLaunchBlockedByInstall = (
  preset: PresetAvailability | undefined,
  usingCustomCommand: boolean
): boolean => !usingCustomCommand && preset !== undefined && !isPresetInstalled(preset)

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
