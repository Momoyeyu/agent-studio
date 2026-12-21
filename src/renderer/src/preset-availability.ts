import type { CommandPreset } from '../../shared/types.ts'

/**
 * Local mirror of the frozen 0.8.1 `CommandPreset` availability fields (`installed` / `install_hint`).
 * Structurally identical to the Kernel-side extension, so once `src/shared/types.ts` carries them
 * `DetectedCommandPreset` and `CommandPreset` are interchangeable with zero renderer changes.
 */
export interface PresetAvailability {
  installed?: boolean
  install_hint?: string
}

export type DetectedCommandPreset = CommandPreset & PresetAvailability

export type PresetWithAvailability = Pick<CommandPreset, 'id'> & PresetAvailability

export const CLI_NOT_INSTALLED_CODE = 'cli_not_installed'
export const UNINSTALLED_LABEL = '未安装'

export const getPresetAvailability = (preset: CommandPreset): PresetAvailability =>
  preset as DetectedCommandPreset

/** `undefined` means detection has not reported yet, so the preset stays selectable. */
export const isPresetInstalled = (preset: PresetAvailability): boolean => preset.installed !== false

export const getInstallHint = (preset: PresetAvailability): string =>
  typeof preset.install_hint === 'string' ? preset.install_hint.trim() : ''

export const orderPresetsForPicker = <T extends Pick<CommandPreset, 'is_builtin'>>(
  presets: readonly T[]
): T[] => [...presets.filter((p) => p.is_builtin), ...presets.filter((p) => !p.is_builtin)]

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

export const parseCliNotInstalledError = (err: unknown): CliInstallErrorInfo | null => {
  if (!err || typeof err !== 'object') return null
  if (readStringField(err, 'code') !== CLI_NOT_INSTALLED_CODE) return null
  const installHint = readStringField(err, 'installHint') || readStringField(err, 'install_hint')
  return { message: rawErrorMessage(err) || '该 CLI 未安装，无法启动', installHint }
}

/** Single-line toast text (Toast renders without `whitespace-pre-line`). */
export const formatCliInstallToast = (info: CliInstallErrorInfo): string =>
  info.installHint ? `${info.message} · 安装方式：${info.installHint}` : info.message
