import { Pencil, Trash2 } from 'lucide-react'
import { Badge, Button, cn, IconButton } from '@/ui'
import { permissionModesForPreset } from '../../../../shared/presets.ts'
import type { CommandPreset } from '../../../../shared/types.ts'
import {
  getInstallHint,
  getPresetAvailability,
  isPresetInstalled,
} from '../../preset-availability.ts'
import { CliIcon } from '../icons.tsx'
import { InstallHintCopyRow, UninstalledBadge } from '../PresetInstallHint.tsx'
import { SettingRow } from './SettingRow.tsx'

const InstallHintLine = ({ hint }: { hint: string }) => (
  <span className="flex flex-wrap items-center gap-1.5">
    <span className="text-faint">{hint ? '安装方式' : '未在本机 PATH 中检测到该命令'}</span>
    {hint && <InstallHintCopyRow hint={hint} />}
  </span>
)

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
  const availability = getPresetAvailability(preset)
  const installed = isPresetInstalled(availability)
  const hint = getInstallHint(availability)
  return (
    <SettingRow
      title={
        <span className={cn('inline-flex items-center gap-2.5', !installed && 'text-muted')}>
          <CliIcon
            presetId={preset.id}
            presets={presets}
            size={18}
            className={cn(!installed && 'opacity-50 grayscale')}
          />
          {preset.display_name}
        </span>
      }
      badge={installed ? undefined : <UninstalledBadge />}
      description={
        modes || !installed ? (
          <span className="flex flex-col gap-1">
            {modes && <span>权限模式：{modes}</span>}
            {!installed && <InstallHintLine hint={hint} />}
          </span>
        ) : undefined
      }
      control={
        <code
          className={cn(
            'rounded-[var(--as-radius-xs)] border border-line bg-app px-2.5 py-1 font-mono text-[12px] text-muted',
            !installed && 'opacity-60'
          )}
        >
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
}) => {
  const availability = getPresetAvailability(preset)
  const installed = isPresetInstalled(availability)
  const hint = getInstallHint(availability)
  return (
    <SettingRow
      title={
        <span className={cn('inline-flex items-center gap-2.5', !installed && 'text-muted')}>
          <CliIcon
            presetId={preset.id}
            presets={presets}
            size={18}
            className={cn(!installed && 'opacity-50 grayscale')}
          />
          {preset.display_name}
        </span>
      }
      badge={
        <>
          <Badge mono>{preset.id}</Badge>
          {preset.base_preset_id && <Badge surface="fill-1">继承 {preset.base_preset_id}</Badge>}
          {!installed && <UninstalledBadge />}
        </>
      }
      description={
        <span className="flex flex-col gap-1">
          <code
            className={cn('font-mono text-[12px] break-all text-muted', !installed && 'opacity-60')}
          >
            {[preset.command, ...preset.args].join(' ')}
          </code>
          {!installed && <InstallHintLine hint={hint} />}
        </span>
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
}
