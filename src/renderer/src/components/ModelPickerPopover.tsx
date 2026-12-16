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
  resolveModelBadgeSummary,
  resolveModelPickerRowState,
  resolvePresetPasteStyle,
  resolveSessionModelSendGuard,
  type SessionModelSendGuard,
  supportsSessionModelSlashCommand,
} from '../node-settings-form.ts'

const POPOVER_WIDTH = 268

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

const ModelRow = ({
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
    className={cn(
      'group flex items-center gap-1 rounded-[var(--as-radius-sm)] px-1.5 py-1 hover:bg-fill-2',
      isSession && 'bg-fill-1'
    )}
  >
    <button
      type="button"
      onClick={onSelect}
      className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
    >
      <Check
        size={13}
        role={isSession ? 'img' : undefined}
        aria-hidden={!isSession}
        aria-label={isSession ? '当前会话模型' : undefined}
        className={cn('shrink-0 text-accent', !isSession && 'opacity-0')}
      />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className="truncate font-mono text-[12px] text-ink">{label}</span>
          {showStartupPin && (
            <span
              title="启动默认（下次新建会话或接力时生效）"
              className="inline-flex shrink-0 text-faint"
            >
              <Pin size={11} strokeWidth={1.75} role="img" aria-label="启动默认" />
            </span>
          )}
        </span>
        {sublabel && <span className="block truncate text-[11px] text-faint">{sublabel}</span>}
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

const ModelSearchInput = ({
  query,
  onChange,
}: {
  query: string
  onChange: (value: string) => void
}) => (
  <div className="relative py-1.5">
    <Search
      size={12}
      className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-faint"
    />
    <Input
      value={query}
      onChange={(e) => onChange(e.target.value)}
      placeholder="筛选模型…"
      aria-label="筛选模型"
      className="h-7 pl-7 text-[12px]"
    />
  </div>
)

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

const useSlashModelSender = (
  node: AgentNode,
  preset: CommandPreset | null | undefined,
  presets: CommandPreset[],
  guard: SessionModelSendGuard
) => {
  const toast = useToast()
  const [sending, setSending] = useState(false)
  const [sentModel, setSentModel] = useState<string | null>(null)
  const [sendStatus, setSendStatus] = useState<'idle' | 'waiting' | 'settled'>('idle')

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

  return { sending, sentModel, sendStatus, sendSlash }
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
  const toast = useToast()
  const rootRef = useRef<HTMLDivElement>(null)
  const style = usePopoverPosition(anchorEl)
  useDismissOnOutside(rootRef, anchorEl, onClose)
  const { models, defaultModel, loading } = useDiscoveredModels(node.preset_id)
  const [query, setQuery] = useState('')
  const [saving, setSaving] = useState(false)

  const summary = resolveModelBadgeSummary(node, preset, presets)
  const supported = supportsSessionModelSlashCommand(node, preset ?? undefined, presets)
  const guard = resolveSessionModelSendGuard({ status: node.status, interaction, supported })
  const { sending, sentModel, sendStatus, sendSlash } = useSlashModelSender(
    node,
    preset,
    presets,
    guard
  )

  const items = useMemo(() => {
    const current = summary.startupDefault ?? ''
    const known = models.some((m) => m.id === current)
    const all =
      current && !known
        ? [{ id: current, source: 'config' as const, description: '当前指定' }, ...models]
        : models
    const q = query.trim().toLowerCase()
    return q
      ? all.filter(
          (m) =>
            m.id.toLowerCase().includes(q) ||
            m.label?.toLowerCase().includes(q) ||
            m.description?.toLowerCase().includes(q)
        )
      : all
  }, [models, summary.startupDefault, query])

  const selectDefault = async (model: string | null) => {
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

  const feedback = resolveSlashModelFeedback(sendStatus, sentModel, summary.sessionModel)
  const cliDefaultRow = resolveModelPickerRowState('', summary.sessionModel, summary.startupDefault)

  return (
    <div
      ref={rootRef}
      role="dialog"
      aria-label="模型选择"
      style={{ width: POPOVER_WIDTH, top: style?.top ?? -9999, left: style?.left ?? -9999 }}
      className="fixed z-[80] rounded-[var(--as-radius-md)] border border-line bg-panel p-2 shadow-lg"
    >
      <div className="border-b border-line px-2 pb-2 text-[11px] leading-relaxed text-muted">
        <div className="truncate">
          当前会话：{summary.sessionModel ?? summary.display.model ?? '待会话上报'}
        </div>
        <div className="truncate text-faint">启动默认：{summary.startupLabel}</div>
      </div>
      {models.length > 8 && <ModelSearchInput query={query} onChange={setQuery} />}
      <div className="max-h-[240px] space-y-0.5 overflow-y-auto py-1">
        <ModelRow
          label="跟随 CLI 默认"
          sublabel={defaultModel ?? '使用预设默认模型'}
          isSession={cliDefaultRow.isSession}
          showStartupPin={cliDefaultRow.showStartupPin}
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
              label={m.label && m.label !== m.id ? `${m.id}` : m.id}
              sublabel={m.label && m.label !== m.id ? m.label : m.description}
              isSession={row.isSession}
              showStartupPin={row.showStartupPin}
              slashCommand={`/model ${m.id}`}
              guard={guard}
              sending={sending && sentModel === m.id}
              onSelect={() => void selectDefault(m.id)}
              onSendSlash={() => void sendSlash(m.id)}
            />
          )
        })}
      </div>
      <PopoverFooterNote feedback={feedback} guard={guard} />
    </div>
  )
}
