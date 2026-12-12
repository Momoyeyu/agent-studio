import { Pencil, Trash2 } from 'lucide-react'
import { Badge, Button, IconButton } from '@/ui'
import { permissionModesForPreset } from '../../../../shared/presets.ts'
import type { CommandPreset } from '../../../../shared/types.ts'
import { CliIcon } from '../icons.tsx'
import { SettingRow } from './SettingRow.tsx'

export const BuiltinPresetRow = ({
  preset,
  presets,
}: {
  preset: CommandPreset
  presets: CommandPreset[]
}) => {
  const modes = permissionModesForPreset(preset)
    .map((m) => m.label)
    .join(' · ')
  return (
    <SettingRow
      title={
        <span className="inline-flex items-center gap-2.5">
          <CliIcon presetId={preset.id} presets={presets} size={18} />
          {preset.display_name}
        </span>
      }
      description={modes ? `权限模式：${modes}` : undefined}
      control={
        <code className="rounded-[var(--as-radius-xs)] border border-line bg-app px-2.5 py-1 font-mono text-[12px] text-muted">
          {preset.command}
        </code>
      }
    />
  )
}

export const CustomPresetRow = ({
  preset,
  presets,
  onEdit,
  onDelete,
}: {
  preset: CommandPreset
  presets: CommandPreset[]
  onEdit: (preset: CommandPreset) => void
  onDelete: (preset: CommandPreset) => void
}) => (
  <SettingRow
    title={
      <span className="inline-flex items-center gap-2.5">
        <CliIcon presetId={preset.id} presets={presets} size={18} />
        {preset.display_name}
      </span>
    }
    badge={
      <>
        <Badge mono>{preset.id}</Badge>
        {preset.base_preset_id && <Badge surface="fill-1">继承 {preset.base_preset_id}</Badge>}
      </>
    }
    description={
      <code className="font-mono text-[12px] break-all text-muted">
        {[preset.command, ...preset.args].join(' ')}
      </code>
    }
    control={
      <>
        <Button variant="ghost" size="sm" onClick={() => onEdit(preset)}>
          <Pencil />
          编辑
        </Button>
        <IconButton
          size="sm"
          tooltip={`删除 ${preset.id}`}
          aria-label={`删除 ${preset.id}`}
          onClick={() => onDelete(preset)}
          className="hover:text-danger"
        >
          <Trash2 />
        </IconButton>
      </>
    }
  />
)
