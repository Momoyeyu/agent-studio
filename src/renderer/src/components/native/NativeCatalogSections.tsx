import { CornerDownLeft, Info, RotateCw, ScanSearch, TriangleAlert } from 'lucide-react'
import { useState } from 'react'
import { Badge, Button, DisclosureTrigger, IconButton } from '@/ui'
import type {
  NativeCatalog,
  NativeCommandInfo,
  NativeLaunchControl,
} from '../../../../shared/types.ts'
import type { NativeCatalogLoad } from '../../hooks/useNativeCommands.ts'
import {
  launchStateText,
  launchSyntaxText,
  NATIVE_ORIGIN_LABEL,
  NATIVE_SOURCE_LABEL,
  persistenceText,
  unavailableTexts,
} from '../../native-controls-view.ts'

const LAUNCH_ROWS = [
  { key: 'model', label: '模型' },
  { key: 'effort', label: '推理强度' },
  { key: 'swarm', label: 'Swarm' },
] as const

const SectionTitle = ({ children }: { children: React.ReactNode }) => (
  <h3 className="text-[12px] font-medium text-faint select-none">{children}</h3>
)

const LaunchRow = ({
  name,
  label,
  brand,
  control,
  value,
}: {
  name: 'model' | 'effort' | 'swarm'
  label: string
  brand: string
  control: NativeLaunchControl | null
  value: string | boolean | null
}) => (
  <div
    data-launch-control={name}
    className="grid grid-cols-[76px_minmax(0,1fr)] items-start gap-3 px-3 py-2 text-[12.5px]"
  >
    <dt className="pt-px text-muted">{label}</dt>
    <dd className="min-w-0 space-y-1">
      <div className="flex flex-wrap items-center gap-1.5">
        {(control || value != null) && (
          <span className="font-medium text-ink">{launchStateText(value)}</span>
        )}
        {control ? (
          <Badge size="xs">{NATIVE_SOURCE_LABEL[control.source]}</Badge>
        ) : (
          <span className="text-faint">不支持</span>
        )}
      </div>
      {control && (
        <code className="block truncate font-mono text-[11.5px] text-muted" title={control.syntax}>
          {launchSyntaxText(name, control, brand)}
        </code>
      )}
      {control?.values?.length ? (
        <div className="flex flex-wrap gap-1">
          {control.values.map((item) => (
            <Badge key={item} size="xs" mono surface="fill-1">
              {item}
            </Badge>
          ))}
        </div>
      ) : null}
    </dd>
  </div>
)

const ModelLevels = ({ models }: { models: NonNullable<NativeCatalog['models']> }) => {
  const [open, setOpen] = useState(false)
  return (
    <div>
      <DisclosureTrigger open={open} onClick={() => setOpen((value) => !value)}>
        各模型的推理强度（{models.length}）
      </DisclosureTrigger>
      {open && (
        <ul className="as-scroll mt-1 max-h-[140px] space-y-1 overflow-y-auto px-1 text-[12px]">
          {models.map((model) => (
            <li key={model.id} className="flex flex-wrap items-center gap-1.5">
              <span className="font-mono text-ink">{model.id}</span>
              {model.effort_levels.map((level) => (
                <Badge key={level} size="xs" mono surface="fill-1">
                  {level}
                </Badge>
              ))}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/** Current launch settings, each control's exact syntax, known values and where they came from. */
export const NativeLaunchSummary = ({ catalog }: { catalog: NativeCatalog }) => (
  <section aria-label="启动参数" className="space-y-2">
    <SectionTitle>启动参数</SectionTitle>
    <dl className="divide-y divide-line/60 rounded-[var(--as-radius-md)] border border-line">
      {LAUNCH_ROWS.map(({ key, label }) => (
        <LaunchRow
          key={key}
          name={key}
          label={label}
          brand={catalog.brand}
          control={catalog.launch[key]}
          value={catalog.launch_state[key]}
        />
      ))}
    </dl>
    {catalog.models?.length ? <ModelLevels models={catalog.models} /> : null}
  </section>
)

const CommandRow = ({
  command,
  brand,
  onPick,
}: {
  command: NativeCommandInfo
  brand: string
  onPick: (name: string) => void
}) => (
  <li
    data-native-command={command.name}
    data-origin={command.origin}
    className="flex items-start gap-2 px-3 py-2"
  >
    <div className="min-w-0 flex-1 space-y-0.5">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className="font-mono text-[12.5px] font-medium text-ink">{command.name}</span>
        {command.argument_hint && (
          <span className="font-mono text-[11.5px] text-muted">{command.argument_hint}</span>
        )}
        <Badge size="xs" tone={command.origin === 'observed' ? 'accent' : 'neutral'}>
          {NATIVE_ORIGIN_LABEL[command.origin]}
        </Badge>
      </div>
      {command.description && (
        <p className="text-[12px] leading-relaxed text-muted">{command.description}</p>
      )}
      {command.persistence && (
        <p className="flex items-start gap-1 text-[11.5px] text-warning" data-persistence="">
          <TriangleAlert size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
          {persistenceText(brand, command.name)}
        </p>
      )}
    </div>
    <IconButton
      size="xs"
      tooltip="填入命令"
      aria-label={`填入 ${command.name}`}
      onClick={() => onPick(command.name)}
    >
      <CornerDownLeft />
    </IconButton>
  </li>
)

const UnavailableNotes = ({ catalog, observed }: { catalog: NativeCatalog; observed: boolean }) => {
  const items = unavailableTexts(catalog, observed)
  if (items.length === 0) return null
  return (
    <ul className="space-y-1" aria-label="暂不可用的信息">
      {items.map(({ key, kind, label, reason }) => (
        <li
          key={key}
          className="flex items-start gap-1.5 text-[12px] text-muted"
          data-unavailable={kind}
        >
          <Info size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span>
            <span className="text-ink/80">{label}</span>：{reason}
          </span>
        </li>
      ))}
    </ul>
  )
}

/** Known commands with origin and persistence, plus the explicit live observation. */
export const NativeCommandList = ({
  catalog,
  brand,
  loading,
  busy,
  observed,
  onObserve,
  onRefresh,
  onPick,
}: {
  catalog: NativeCatalog
  brand: string
  loading: NativeCatalogLoad | null
  busy: boolean
  observed: boolean
  onObserve: () => void
  onRefresh: () => void
  onPick: (name: string) => void
}) => (
  <section aria-label="命令" className="space-y-2">
    <div className="flex flex-wrap items-center gap-2">
      <SectionTitle>命令</SectionTitle>
      <span className="text-[11.5px] text-faint tabular-nums">{catalog.commands.length}</span>
      <div className="ml-auto flex items-center gap-1.5">
        <span className="text-[11.5px] text-faint">会在 CLI 中短暂输入 / 再按 Esc</span>
        <Button
          variant="secondary"
          size="sm"
          className="h-7 px-2.5 text-[12px]"
          loading={loading === 'observe'}
          disabled={busy || loading !== null}
          onClick={onObserve}
        >
          <ScanSearch />
          观察命令列表
        </Button>
        <IconButton
          size="xs"
          tooltip="重新读取 CLI 帮助"
          disabled={busy || loading !== null}
          onClick={onRefresh}
        >
          <RotateCw className={loading === 'refresh' ? 'motion-safe:animate-spin' : undefined} />
        </IconButton>
      </div>
    </div>
    {catalog.unknown_command === 'prompt' && (
      <p className="flex items-start gap-1.5 text-[12px] text-muted">
        <Info size={13} className="mt-0.5 shrink-0" aria-hidden="true" />该 CLI
        会把未知命令当作消息发给模型，只能发送已知或已观察到的命令
      </p>
    )}
    {catalog.commands.length > 0 && (
      <ul className="divide-y divide-line/60 rounded-[var(--as-radius-md)] border border-line">
        {catalog.commands.map((command) => (
          <CommandRow key={command.name} command={command} brand={brand} onPick={onPick} />
        ))}
      </ul>
    )}
    <UnavailableNotes catalog={catalog} observed={observed} />
  </section>
)
