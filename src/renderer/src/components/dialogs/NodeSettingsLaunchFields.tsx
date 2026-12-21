import { useId } from 'react'
import { Field, SegmentedControl } from '@/ui'
import type { CommandPreset } from '../../../../shared/types.ts'
import { visiblePickerPresets } from '../../preset-availability.ts'
import { PresetUnavailableNotice } from '../PresetInstallHint.tsx'
import type { useLaunchConfig } from './LaunchConfigFields.tsx'
import { ModelCombobox, PresetPicker } from './PresetPicker.tsx'

export const NodeSettingsLaunchFields = ({
  presets,
  config,
  onPresetChange,
  onOpenPresetSettings,
}: {
  presets: CommandPreset[]
  config: ReturnType<typeof useLaunchConfig>
  onPresetChange: () => void
  onOpenPresetSettings?: () => void
}) => {
  const presetId = useId()
  const modelId = useId()
  return (
    <div className="space-y-3.5">
      <div className="text-[12px] font-medium text-faint select-none">启动默认配置</div>
      <Field label="CLI 预设" htmlFor={presetId}>
        <PresetPicker
          id={presetId}
          presets={presets}
          value={config.presetId}
          onOpenPresetSettings={onOpenPresetSettings}
          onChange={(id) => {
            config.selectPreset(id)
            onPresetChange()
          }}
        />
      </Field>
      {!config.usingCustomCommand &&
        config.selectedPreset?.installed === false &&
        visiblePickerPresets(presets).length > 0 && (
          <PresetUnavailableNotice
            className="-mt-1.5"
            message={`当前预设 ${config.selectedPreset.display_name} 未安装，重启前请切换或前往设置安装`}
            onOpenPresetSettings={onOpenPresetSettings}
          />
        )}
      <Field label="默认权限模式">
        <SegmentedControl
          aria-label="默认权限模式"
          options={config.permissionModeOptions.map((opt) => ({ value: opt.id, label: opt.label }))}
          value={config.permissionMode}
          onChange={config.setPermissionMode}
          disabled={config.usingCustomCommand}
        />
      </Field>
      <ModelCombobox
        id={modelId}
        presetId={config.presetId}
        value={config.model}
        onChange={config.setModel}
        disabled={config.usingCustomCommand}
      />
    </div>
  )
}
