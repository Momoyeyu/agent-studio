import { ChevronDown, Download, Pencil, RotateCw, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { Badge, Button, cn, IconButton } from '@/ui'
import { permissionModesForPreset } from '../../../../shared/presets.ts'
import type { CommandPreset } from '../../../../shared/types.ts'
import type { CliInstallAction, CliInstallJob } from '../../cli-install-types.ts'
import {
  resolveCliInstallButtonState,
  resolveManualInstallCommand,
  tailCliInstallOutput,
} from '../../cli-install-view.ts'
import { CliIcon } from '../icons.tsx'
import { InstallHintCopyRow } from '../PresetInstallHint.tsx'
import { SettingRow } from './SettingRow.tsx'

const CliInstallFailurePanel = ({
  preset,
  job,
  onRetry,
  onDismiss,
}: {
  preset: CommandPreset
  job: CliInstallJob
  onRetry: () => void
  onDismiss: () => void
}) => {
  const [outputOpen, setOutputOpen] = useState(false)
  const verb = job.action === 'install' ? '安装' : '更新'
  const reason = job.error?.trim() ?? ''
  const outputTail = tailCliInstallOutput(job.output)
  const manualHint = resolveManualInstallCommand(job, preset)

  return (
    <div
      role="alert"
      data-testid={`cli-install-failure-${preset.id}`}
      className="mt-2.5 space-y-2 rounded-[var(--as-radius-sm)] border border-danger/25 bg-danger-soft/50 px-3 py-2.5 text-[12px]"
    >
      <p className="break-words text-danger">
        <span className="font-medium">
          {preset.display_name} {verb}失败
        </span>
        {reason ? `：${reason}` : ''}
      </p>
      {outputTail && (
        <div className="space-y-1">
          <Button
            variant="ghost"
            size="sm"
            aria-expanded={outputOpen}
            onClick={() => setOutputOpen((prev) => !prev)}
            className="h-6 px-1.5 text-[12px] text-muted"
          >
            <ChevronDown
              className={cn('transition-transform duration-150', !outputOpen && '-rotate-90')}
            />
            {outputOpen ? '收起输出' : '查看输出末尾'}
          </Button>
          {outputOpen && (
            <pre className="as-scroll max-h-[160px] overflow-auto rounded-[var(--as-radius-xs)] border border-line bg-app px-2.5 py-2 font-mono text-[11px] leading-relaxed break-all whitespace-pre-wrap text-muted select-text">
              {outputTail}
            </pre>
          )}
        </div>
      )}
      {manualHint && (
        <div className="flex flex-wrap items-center gap-1.5 text-muted">
          <span className="shrink-0">手动执行</span>
          <InstallHintCopyRow hint={manualHint} />
        </div>
      )}
      <div className="flex items-center justify-end gap-2 pt-0.5">
        <Button variant="ghost" size="sm" onClick={onDismiss}>
          关闭
        </Button>
        <Button
          variant="secondary"
          size="sm"
          data-testid={`cli-install-retry-${preset.id}`}
          onClick={onRetry}
        >
          <RotateCw />
          重试
        </Button>
      </div>
    </div>
  )
}

export const BuiltinPresetRow = ({
  preset,
  presets,
  installJob,
  installPending = false,
  onInstall,
  onDismissInstallJob,
}: {
  preset: CommandPreset
  presets: CommandPreset[]
  installJob?: CliInstallJob
  installPending?: boolean
  onInstall: (presetId: string, action: CliInstallAction) => void
  onDismissInstallJob: (presetId: string) => void
}) => {
  const modes = permissionModesForPreset(preset)
    .map((m) => m.label)
    .join(' · ')
  const button = resolveCliInstallButtonState(preset.installed, installJob, installPending)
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
        <>
          <code className="rounded-[var(--as-radius-xs)] border border-line bg-app px-2.5 py-1 font-mono text-[12px] text-muted">
            {preset.command}
          </code>
          <Button
            variant={button.action === 'install' ? 'secondary' : 'ghost'}
            size="sm"
            loading={button.loading}
            data-testid={`preset-install-${preset.id}`}
            onClick={() => onInstall(preset.id, button.action)}
          >
            {!button.loading && (button.action === 'install' ? <Download /> : <RotateCw />)}
            {button.label}
          </Button>
        </>
      }
    >
      {installJob?.status === 'failed' && !installPending && (
        <CliInstallFailurePanel
          key={`${installJob.preset_id}:${installJob.started_at}`}
          preset={preset}
          job={installJob}
          onRetry={() => onInstall(preset.id, installJob.action)}
          onDismiss={() => onDismissInstallJob(preset.id)}
        />
      )}
    </SettingRow>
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
