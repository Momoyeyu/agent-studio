import { useEffect, useId, useMemo, useState } from 'react'
import { Field, Input, SegmentedControl } from '@/ui'
import {
  PUBLIC_CLI_CAPABILITIES,
  permissionModesForPreset,
  preferredPermissionMode,
} from '../../../../shared/presets.ts'
import type { CommandPreset, PermissionMode } from '../../../../shared/types.ts'
import {
  getPresetAvailability,
  isLaunchBlockedByInstall,
  orderPresetsForPicker,
} from '../../preset-availability.ts'
import { ModelCombobox, PresetPicker } from './PresetPicker.tsx'

const CUSTOM_COMMAND_HINT = '使用自定义启动指令时，权限模式、模型与 Session ID 由指令决定'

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
}

export const useLaunchConfig = (presets: CommandPreset[], initial: LaunchConfigInit) => {
  const [presetId, setPresetId] = useState(initial.presetId)
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(initial.permissionMode)
  const [model, setModel] = useState(initial.model ?? '')
  const [sessionId, setSessionId] = useState(initial.sessionId ?? '')
  const [startupCommand, setStartupCommand] = useState(initial.startupCommand ?? '')

  const selectedPreset = useMemo(() => presets.find((p) => p.id === presetId), [presets, presetId])
  const permissionModeOptions = useMemo(
    () => permissionModesForPreset(selectedPreset),
    [selectedPreset]
  )
  const usingCustomCommand = Boolean(startupCommand.trim())
  // Match PresetPicker's displayed fallback when `presetId` no longer exists (e.g. deleted alias).
  const displayedPreset = selectedPreset ?? orderPresetsForPicker(presets)[0]
  const presetInstallBlocked = isLaunchBlockedByInstall(
    displayedPreset ? getPresetAvailability(displayedPreset) : undefined,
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
  className = 'space-y-4',
}: {
  presets: CommandPreset[]
  config: LaunchConfig
  cliLabel?: string
  sessionLabel?: string
  sessionPlaceholder?: string
  sessionHint?: string
  onPresetChange?: (id: string) => void
  onSessionIdChange?: (value: string) => void
  className?: string
}) => {
  const presetSelectId = useId()
  const modelId = useId()
  const sessionInputId = useId()

  return (
    <div className={className}>
      <Field label={cliLabel} htmlFor={presetSelectId}>
        <PresetPicker
          id={presetSelectId}
          presets={presets}
          value={config.presetId}
          onChange={(id) => {
            config.selectPreset(id)
            onPresetChange?.(id)
          }}
        />
      </Field>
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
      {(sessionHint || config.usingCustomCommand) && (
        <p className="text-[12px] text-muted">
          {config.usingCustomCommand ? CUSTOM_COMMAND_HINT : sessionHint}
        </p>
      )}
    </div>
  )
}
