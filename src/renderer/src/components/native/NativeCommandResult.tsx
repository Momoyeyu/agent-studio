import {
  Ban,
  CircleCheck,
  CircleHelp,
  CircleX,
  SendHorizontal,
  SquareTerminal,
  TriangleAlert,
} from 'lucide-react'
import { useLayoutEffect, useRef } from 'react'
import { Badge, Button, cn } from '@/ui'
import type { NativeCommandResult, NativeCommandStatus } from '../../../../shared/types.ts'
import {
  NATIVE_STATUS_META,
  nativeResultReasonText,
  resultEvidence,
  sideEffectTexts,
} from '../../native-controls-view.ts'
import { scrollRowIntoView } from '../../scroll-row-into-view.ts'

const STATUS_ICONS: Record<NativeCommandStatus, typeof Ban> = {
  applied: CircleCheck,
  sent: SendHorizontal,
  awaiting_input: CircleHelp,
  rejected: CircleX,
  blocked: Ban,
}

const STATUS_COLOR: Record<NativeCommandStatus, string> = {
  applied: 'text-success',
  sent: 'text-accent',
  awaiting_input: 'text-warning',
  rejected: 'text-danger',
  blocked: 'text-muted',
}

/** What the kernel observed after a command: status, reason, bounded CLI lines, side effects. */
export const NativeCommandResultCard = ({
  result,
  brand,
  onOpenTerminal,
}: {
  result: NativeCommandResult
  brand: string
  onOpenTerminal: () => void
}) => {
  const cardRef = useRef<HTMLElement | null>(null)
  const headerRef = useRef<HTMLDivElement | null>(null)
  const reasonRef = useRef<HTMLParagraphElement | null>(null)
  const actionRef = useRef<HTMLDivElement | null>(null)
  const meta = NATIVE_STATUS_META[result.status]
  const Icon = STATUS_ICONS[result.status]
  const reason = nativeResultReasonText(result, brand)
  const evidence = resultEvidence(result)
  const effects = sideEffectTexts(brand, result.side_effects)
  const pickerLabel = result.interaction?.label ?? null

  useLayoutEffect(() => {
    const scroller = cardRef.current?.closest<HTMLElement>('.as-scroll')
    const header = headerRef.current
    if (!scroller || !header) return
    const summaryEnd =
      result.status === 'awaiting_input'
        ? (actionRef.current ?? header)
        : (reasonRef.current ?? header)
    if (summaryEnd !== header) scrollRowIntoView(scroller, summaryEnd)
    scrollRowIntoView(scroller, header)
  }, [result])

  return (
    <section
      ref={cardRef}
      aria-label="命令结果"
      aria-live="polite"
      data-native-result={result.status}
      className="space-y-2 rounded-[var(--as-radius-md)] border border-line bg-fill-1/60 px-3.5 py-3"
    >
      <div ref={headerRef} className="flex min-w-0 items-center gap-2">
        <Icon
          size={15}
          className={cn('shrink-0', STATUS_COLOR[result.status])}
          aria-hidden="true"
        />
        <Badge tone={meta.tone}>{meta.label}</Badge>
        <span className="truncate font-mono text-[12.5px] text-ink">{result.command}</span>
      </div>
      {reason && (
        <p ref={reasonRef} className="text-[12.5px] leading-relaxed text-muted">
          {reason}
        </p>
      )}
      {result.status === 'awaiting_input' && (
        <div
          ref={actionRef}
          className="flex items-center justify-between gap-2 rounded-[var(--as-radius-sm)] bg-warning/10 px-3 py-2"
        >
          <span
            className="min-w-0 truncate font-mono text-[12px] text-ink"
            title={pickerLabel ?? undefined}
          >
            {pickerLabel}
          </span>
          <Button
            variant="secondary"
            size="sm"
            className="h-7 px-2.5 text-[12px]"
            onClick={onOpenTerminal}
          >
            <SquareTerminal />
            前往终端
          </Button>
        </div>
      )}
      {evidence.length > 0 && (
        <div className="space-y-1">
          <div className="text-[11.5px] text-faint">CLI 输出</div>
          <pre className="max-h-[160px] overflow-auto rounded-[var(--as-radius-sm)] border border-line bg-terminal px-2.5 py-2 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap text-ink/90 select-text">
            {evidence.join('\n')}
          </pre>
        </div>
      )}
      {effects.length > 0 && (
        <ul className="space-y-1" aria-label="附带影响">
          {effects.map(({ text, verbatim }) => (
            <li key={text} className="flex items-start gap-1.5 text-[12px] text-warning">
              <TriangleAlert size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
              <span className={cn('min-w-0', verbatim && 'font-mono')}>{text}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
