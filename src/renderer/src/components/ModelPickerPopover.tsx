import { Check, Loader2, Pin, Search, Terminal } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { cn, formatErrorMessage, Input, useToast } from '@/ui'
import type {
  AgentNode,
  CommandPreset,
  DiscoveredModel,
  NodeInteractionState,
} from '../../../shared/types.ts'
import { api } from '../api.ts'
import {
  buildSlashModelInput,
  formatModelIdLabel,
  resolveModelBadgeSummary,
  resolveModelPickerRowState,
  resolvePresetPasteStyle,
  resolveSessionModelSendGuard,
  type SessionModelSendGuard,
  supportsSessionModelSlashCommand,
} from '../node-settings-form.ts'

const POPOVER_WIDTH = 340

const usePopoverPosition = (anchorEl: HTMLElement | null) => {
  const [style, setStyle] = useState<{ top: number; left: number } | null>(null)
  useEffect(() => {
    const update = () => {
      const rect = anchorEl?.getBoundingClientRect()
      if (!rect) return
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - POPOVER_WIDTH - 8))
      const belowTop = rect.bottom + 6
      const top =
        belowTop + 340 > window.innerHeight && rect.top > 340
          ? Math.max(8, rect.top - 346)
          : belowTop
      setStyle({ top, left })
    }
    update()
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
    }
  }, [anchorEl])
  return style
}

const useDismissOnOutside = (
  rootRef: React.RefObject<HTMLDivElement | null>,
  anchorEl: HTMLElement | null,
  onClose: () => void
) => {
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (rootRef.current?.contains(target) || anchorEl?.contains(target)) return
      onClose()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onClose()
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [rootRef, anchorEl, onClose])
}

const useDiscoveredModels = (presetId: string) => {
  const [models, setModels] = useState<DiscoveredModel[]>([])
  const [defaultModel, setDefaultModel] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let cancelled = false
    api
      .listModels(presetId)
      .then((result) => {
        if (cancelled) return
        setModels(result.models)
        setDefaultModel(result.default_model)
        setLoading(false)
      })
      .catch(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [presetId])

  return { models, defaultModel, loading }
}

const useRevealSessionRow = (loading: boolean) => {
  const sessionRowRef = useRef<HTMLDivElement>(null)
  const revealedRef = useRef(false)
  useEffect(() => {
    if (loading || revealedRef.current) return
    revealedRef.current = true
    sessionRowRef.current?.scrollIntoView({ block: 'nearest' })
  }, [loading])
  return sessionRowRef
}

const useFilteredModels = (models: DiscoveredModel[], startup: string | null, query: string) =>
  useMemo(() => {
    const current = startup ?? ''
    const all =
      current && !models.some((m) => m.id === current)
        ? [{ id: current, source: 'config' as const, description: '当前指定' }, ...models]
        : models
    const q = query.trim().toLowerCase()
    return q
      ? all.filter((m) => [m.id, m.label, m.description].some((s) => s?.toLowerCase().includes(q)))
      : all
  }, [models, startup, query])

const ModelRow = ({
  rowRef,
  label,
  sublabel,
  isSession,
  showStartupPin,
  slashCommand,
  guard,
  sending,
  onSelect,
  onSendSlash,
}: {
  rowRef?: React.Ref<HTMLDivElement>
  label: string
  sublabel?: string
  isSession: boolean
  showStartupPin: boolean
  slashCommand?: string
  guard?: SessionModelSendGuard
  sending: boolean
  onSelect: () => void
  onSendSlash?: () => void
}) => (
  <div
    ref={rowRef}
    className={cn(
      'group flex w-full min-w-0 items-center gap-1.5 rounded-[var(--as-radius-sm)] px-1.5 py-1',
      isSession ? 'bg-accent-soft/80 hover:bg-accent-soft' : 'hover:bg-fill-2'
    )}
  >
    <button
      type="button"
      onClick={onSelect}
      aria-current={isSession ? 'true' : undefined}
      className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 overflow-hidden text-left"
    >
      <Check
        size={14}
        role={isSession ? 'img' : undefined}
        aria-hidden={!isSession}
        aria-label={isSession ? '当前会话模型' : undefined}
        className={cn('shrink-0 text-accent', !isSession && 'opacity-0')}
      />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-1.5">
          <span
            title={label}
            className={cn(
              'min-w-0 overflow-hidden whitespace-nowrap font-mono text-[12px] leading-snug',
              isSession ? 'font-medium text-accent' : 'text-ink'
            )}
          >
            {formatModelIdLabel(label, 24)}
          </span>
          {showStartupPin && (
            <span
              title="启动默认（下次新建会话或接力时生效）"
              className="inline-flex shrink-0 text-faint"
            >
              <Pin size={11} strokeWidth={1.75} role="img" aria-label="启动默认" />
            </span>
          )}
        </span>
        {sublabel && (
          <span title={sublabel} className="block truncate text-[11px] leading-snug text-faint">
            {sublabel}
          </span>
        )}
      </span>
    </button>
    {slashCommand && guard?.visible && onSendSlash && (
      <button
        type="button"
        disabled={!guard.enabled || sending}
        title={guard.enabled ? `在当前会话发送 ${slashCommand}` : (guard.reason ?? undefined)}
        onClick={onSendSlash}
        className="titlebar-no-drag inline-flex shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[10.5px] text-muted hover:bg-panel hover:text-ink disabled:cursor-not-allowed disabled:opacity-45"
      >
        {sending ? <Loader2 size={11} className="animate-spin" /> : <Terminal size={11} />}
        /model
      </button>
    )}
  </div>
)

const resolveSlashModelFeedback = (
  sendStatus: 'idle' | 'waiting' | 'settled',
  sentModel: string | null,
  sessionModel: string | null
) => {
  if (sendStatus === 'idle' || !sentModel) return null
  if (sessionModel === sentModel) return `会话已切换到 ${sentModel}`
  if (sendStatus === 'waiting') return '已在终端发送切换指令，等待会话确认…'
  return '已发送 /model，可在终端查看是否生效'
}

const PopoverFooterNote = ({
  feedback,
  guard,
}: {
  feedback: string | null
  guard: SessionModelSendGuard
}) => {
  let message = '点选型号设为启动默认，将在下次新建会话或接力时生效；会话内可用 /model 即时切换。'
  if (feedback) {
    message = feedback
  } else if (guard.visible) {
    const prefix = guard.reason ? `${guard.reason}。` : '点右侧 /model 可在当前会话即时切换；'
    message = `${prefix}点选型号仅设为下次启动/接力的默认模型。`
  }
  return (
    <div className="border-t border-line px-2 pt-2 text-[11px] leading-relaxed text-faint">
      <p className={feedback ? 'text-muted' : undefined}>{message}</p>
    </div>
  )
}

const useSaveStartupDefault = (node: AgentNode, onClose: () => void) => {
  const toast = useToast()
  const [saving, setSaving] = useState(false)
  return async (model: string | null) => {
    if (saving) return
    setSaving(true)
    try {
      await api.updateNodeSettings({ task_id: node.task_id, target: node.id, model })
      onClose()
      toast.success('已设为启动默认模型，下次新建会话或接力时生效')
    } catch (err) {
      toast.error(formatErrorMessage(err))
      setSaving(false)
    }
  }
}

const useSlashModelSender = (
  node: AgentNode,
  preset: CommandPreset | null | undefined,
  presets: CommandPreset[],
  interaction: NodeInteractionState | null | undefined,
  sessionModel: string | null
) => {
  const toast = useToast()
  const [sending, setSending] = useState(false)
  const [sentModel, setSentModel] = useState<string | null>(null)
  const [sendStatus, setSendStatus] = useState<'idle' | 'waiting' | 'settled'>('idle')
  const supported = supportsSessionModelSlashCommand(node, preset ?? undefined, presets)
  const guard = resolveSessionModelSendGuard({ status: node.status, interaction, supported })

  useEffect(() => {
    if (sendStatus !== 'waiting') return
    const timer = window.setTimeout(() => setSendStatus('settled'), 10_000)
    return () => window.clearTimeout(timer)
  }, [sendStatus])

  const sendSlash = async (modelId: string) => {
    if (!guard.enabled || sending) return
    const payload = buildSlashModelInput(
      modelId,
      resolvePresetPasteStyle(node, preset ?? undefined, presets)
    )
    if (!payload) return
    setSending(true)
    setSentModel(modelId)
    try {
      await api.terminalInput(node.id, payload.text)
      await new Promise((resolve) => window.setTimeout(resolve, 60))
      await api.terminalInput(node.id, payload.submit)
      setSendStatus('waiting')
    } catch (err) {
      toast.error(formatErrorMessage(err))
    } finally {
      setSending(false)
    }
  }

  const feedback = resolveSlashModelFeedback(sendStatus, sentModel, sessionModel)
  return { guard, sending, sentModel, feedback, sendSlash }
}

export const ModelPickerPopover = ({
  node,
  preset,
  presets,
  interaction,
  anchorEl,
  onClose,
}: {
  node: AgentNode
  preset?: CommandPreset | null
  presets: CommandPreset[]
  interaction?: NodeInteractionState | null
  anchorEl: HTMLElement | null
  onClose: () => void
}) => {
  const rootRef = useRef<HTMLDivElement>(null)
  const style = usePopoverPosition(anchorEl)
  useDismissOnOutside(rootRef, anchorEl, onClose)
  const { models, defaultModel, loading } = useDiscoveredModels(node.preset_id)
  const sessionRowRef = useRevealSessionRow(loading)
  const [query, setQuery] = useState('')
  const summary = resolveModelBadgeSummary(node, preset, presets)
  const items = useFilteredModels(models, summary.startupDefault, query)
  const selectDefault = useSaveStartupDefault(node, onClose)
  const slash = useSlashModelSender(node, preset, presets, interaction, summary.sessionModel)
  const cliRow = resolveModelPickerRowState('', summary.sessionModel, summary.startupDefault)
  const sessionHeader = summary.sessionModel ?? summary.display.model

  return (
    <div
      ref={rootRef}
      role="dialog"
      aria-label="模型选择"
      style={{ width: POPOVER_WIDTH, top: style?.top ?? -9999, left: style?.left ?? -9999 }}
      className="fixed z-[80] rounded-[var(--as-radius-md)] border border-line bg-panel p-2 shadow-lg"
    >
      <div className="border-b border-line px-2 pb-2 text-[11px] leading-relaxed text-muted">
        <div className="truncate" title={sessionHeader ?? undefined}>
          当前会话：{sessionHeader ?? '待会话上报'}
        </div>
        <div className="truncate text-faint" title={`启动默认：${summary.startupLabel}`}>
          启动默认：{summary.startupLabel}
        </div>
      </div>
      {models.length > 8 && (
        <div className="relative py-1.5">
          <Search
            size={12}
            className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-faint"
          />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="筛选模型…"
            aria-label="筛选模型"
            className="h-7 pl-7 text-[12px]"
          />
        </div>
      )}
      <div className="max-h-[240px] space-y-0.5 overflow-y-auto py-1">
        <ModelRow
          rowRef={cliRow.isSession ? sessionRowRef : undefined}
          label="跟随 CLI 默认"
          sublabel={defaultModel ?? '使用预设默认模型'}
          isSession={cliRow.isSession}
          showStartupPin={cliRow.showStartupPin}
          sending={false}
          onSelect={() => void selectDefault(null)}
        />
        {loading && <div className="px-3 py-2 text-[12px] text-faint">正在读取本地模型…</div>}
        {!loading && items.length === 0 && (
          <div className="px-3 py-2 text-[12px] text-faint">未找到匹配的本地模型</div>
        )}
        {items.map((m) => {
          const row = resolveModelPickerRowState(m.id, summary.sessionModel, summary.startupDefault)
          return (
            <ModelRow
              key={m.id}
              rowRef={row.isSession ? sessionRowRef : undefined}
              label={m.id}
              sublabel={m.label && m.label !== m.id ? m.label : m.description}
              isSession={row.isSession}
              showStartupPin={row.showStartupPin}
              slashCommand={`/model ${m.id}`}
              guard={slash.guard}
              sending={slash.sending && slash.sentModel === m.id}
              onSelect={() => void selectDefault(m.id)}
              onSendSlash={() => void slash.sendSlash(m.id)}
            />
          )
        })}
      </div>
      <PopoverFooterNote feedback={slash.feedback} guard={slash.guard} />
    </div>
  )
}
