import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Field, Input, SegmentedControl } from '@/ui'
import {
  PUBLIC_CLI_CAPABILITIES,
  permissionModesForPreset,
  preferredPermissionMode,
} from '../../../../shared/presets.ts'
import type { CommandPreset, NativeCatalog, PermissionMode } from '../../../../shared/types.ts'
import {
  customCommandHint,
  DEFAULT_NATIVE_DRAFT,
  type NativeLaunchDraft,
  nativeLaunchSupport,
  resolvePresetBrand,
} from '../../native-controls-view.ts'
import { isLaunchBlockedForPresets, visiblePickerPresets } from '../../preset-availability.ts'
import { PresetUnavailableNotice } from '../PresetInstallHint.tsx'
import { NativeLaunchFields } from './NativeLaunchFields.tsx'
import { ModelCombobox, PresetPicker } from './PresetPicker.tsx'
import { StartupCommandSection } from './StartupCommandSection.tsx'

export const SessionIdField = ({
  id,
  label,
  preset,
  value,
  onChange,
  disabled = false,
  placeholder = '留空开启新会话',
}: {
  id?: string
  label: string
  preset: CommandPreset | undefined
  value: string
  onChange: (value: string) => void
  disabled?: boolean
  placeholder?: string
}) => {
  const rootId = preset?.base_preset_id ?? preset?.id
  const capabilities = rootId ? PUBLIC_CLI_CAPABILITIES[rootId] : undefined
  const resumePreview = capabilities?.resume_args?.(value.trim() || '<session-id>').join(' ')

  return (
    <Field
      label={label}
      htmlFor={id}
      hint={
        resumePreview ? (
          <span title={resumePreview} className="break-all font-mono text-[11.5px]">
            启动参数：{resumePreview}
          </span>
        ) : (
          '当前 CLI 未配置会话恢复参数'
        )
      }
    >
      <Input
        id={id}
        aria-label={label}
        spellCheck={false}
        placeholder={placeholder}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        className="font-mono text-[13px]"
      />
    </Field>
  )
}

export interface LaunchConfigInit {
  presetId: string
  permissionMode: PermissionMode
  model?: string
  startupCommand?: string
  sessionId?: string
  /** Effort and swarm shown for a preset before any edit (inherited or current values). */
  nativeFor?: (presetId: string) => NativeLaunchDraft
}

export const useLaunchConfig = (presets: CommandPreset[], initial: LaunchConfigInit) => {
  const [presetId, setPresetId] = useState(initial.presetId)
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(initial.permissionMode)
  const [model, setModel] = useState(initial.model ?? '')
  const [sessionId, setSessionId] = useState(initial.sessionId ?? '')
  const [startupCommand, setStartupCommand] = useState(initial.startupCommand ?? '')
  const nativeFor = useRef(initial.nativeFor)
  nativeFor.current = initial.nativeFor
  const baselineFor = (id: string) => nativeFor.current?.(id) ?? DEFAULT_NATIVE_DRAFT
  const [native, setNative] = useState(() => baselineFor(initial.presetId))

  const selectedPreset = useMemo(() => presets.find((p) => p.id === presetId), [presets, presetId])
  const brand = useMemo(() => resolvePresetBrand(presets, presetId), [presets, presetId])
  const nativeSupport = useMemo(() => nativeLaunchSupport(brand), [brand])
  const permissionModeOptions = useMemo(
    () => permissionModesForPreset(selectedPreset),
    [selectedPreset]
  )
  const usingCustomCommand = Boolean(startupCommand.trim())
  const presetInstallBlocked = isLaunchBlockedForPresets(
    presets,
    selectedPreset,
    usingCustomCommand
  )

  useEffect(() => {
    if (!permissionModeOptions.some((opt) => opt.id === permissionMode)) {
      setPermissionMode(preferredPermissionMode(permissionModeOptions).id)
    }
  }, [permissionModeOptions, permissionMode])

  const selectPreset = (id: string) => {
    setPresetId(id)
    setModel('')
    setNative(baselineFor(id))
  }

  return {
    presetId,
    permissionMode,
    model,
    sessionId,
    startupCommand,
    selectedPreset,
    permissionModeOptions,
    usingCustomCommand,
    presetInstallBlocked,
    brand,
    nativeSupport,
    native,
    nativeBaseline: baselineFor(presetId),
    setNative,
    setPresetId,
    selectPreset,
    setPermissionMode,
    setModel,
    setSessionId,
    setStartupCommand,
  }
}

export type LaunchConfig = ReturnType<typeof useLaunchConfig>

export const LaunchConfigFields = ({
  presets,
  config,
  cliLabel = 'CLI',
  sessionLabel = 'Session ID（可选）',
  sessionPlaceholder,
  sessionHint,
  onPresetChange,
  onSessionIdChange,
  onOpenPresetSettings,
  catalog = null,
  className = 'space-y-4',
}: {
  presets: CommandPreset[]
  config: LaunchConfig
  /** A same-CLI node catalog that may list verified effort values. */
  catalog?: NativeCatalog | null
  cliLabel?: string
  sessionLabel?: string
  sessionPlaceholder?: string
  sessionHint?: string
  onPresetChange?: (id: string) => void
  onSessionIdChange?: (value: string) => void
  onOpenPresetSettings?: () => void
  className?: string
}) => {
  const presetSelectId = useId()
  const modelId = useId()
  const sessionInputId = useId()
  const showUnavailableNotice =
    !config.usingCustomCommand &&
    config.selectedPreset?.installed === false &&
    visiblePickerPresets(presets).length > 0

  return (
    <div className={className}>
      <Field label={cliLabel} htmlFor={presetSelectId}>
        <PresetPicker
          id={presetSelectId}
          presets={presets}
          value={config.presetId}
          onOpenPresetSettings={onOpenPresetSettings}
          onChange={(id) => {
            config.selectPreset(id)
            onPresetChange?.(id)
          }}
        />
      </Field>
      {showUnavailableNotice && config.selectedPreset && (
        <PresetUnavailableNotice
          message={`当前选择的 ${config.selectedPreset.display_name} 未安装，请切换或前往设置安装`}
          onOpenPresetSettings={onOpenPresetSettings}
        />
      )}
      <Field label="权限模式">
        <SegmentedControl
          aria-label="权限模式"
          options={config.permissionModeOptions.map((opt) => ({ value: opt.id, label: opt.label }))}
          value={config.permissionMode}
          onChange={config.setPermissionMode}
          disabled={config.usingCustomCommand}
        />
      </Field>
      <div className="grid grid-cols-2 gap-3.5">
        <ModelCombobox
          id={modelId}
          presetId={config.presetId}
          value={config.model}
          onChange={config.setModel}
          disabled={config.usingCustomCommand}
        />
        <SessionIdField
          id={sessionInputId}
          label={sessionLabel}
          preset={config.selectedPreset}
          value={config.sessionId}
          placeholder={sessionPlaceholder}
          disabled={config.usingCustomCommand}
          onChange={(value) => {
            config.setSessionId(value)
            onSessionIdChange?.(value)
          }}
        />
      </div>
      <NativeLaunchFields
        brand={config.brand}
        draft={config.native}
        onChange={config.setNative}
        disabled={config.usingCustomCommand}
        catalog={catalog}
      />
      {(sessionHint || config.usingCustomCommand) && (
        <p className="text-[12px] text-muted">
          {config.usingCustomCommand ? customCommandHint(config.nativeSupport) : sessionHint}
        </p>
      )}
    </div>
  )
}

/** Shared launch config block (CLI / mode / model / session + collapsible custom startup command). */
export const LaunchConfigWithAdvanced = ({
  presets,
  config,
  catalog,
  onPresetChange,
  onOpenPresetSettings,
}: {
  presets: CommandPreset[]
  config: LaunchConfig
  catalog?: NativeCatalog | null
  onPresetChange?: (id: string) => void
  onOpenPresetSettings?: () => void
}) => {
  const startupCmdId = useId()
  return (
    <>
      <LaunchConfigFields
        presets={presets}
        config={config}
        catalog={catalog}
        onPresetChange={onPresetChange}
        onOpenPresetSettings={onOpenPresetSettings}
      />
      <StartupCommandSection
        id={startupCmdId}
        preset={config.selectedPreset}
        value={config.startupCommand}
        onChange={config.setStartupCommand}
      />
    </>
  )
}
