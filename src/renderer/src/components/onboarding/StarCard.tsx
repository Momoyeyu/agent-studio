import { ExternalLink, Star, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, IconButton } from '@/ui'
import type { NodeHandoffState, UserReport } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import { useUiSettings } from '../../ui-settings-store.ts'
import { AGENT_STUDIO_REPO_URL, STAR_CARD_COPY } from './onboarding-copy.ts'
import {
  isDeliveredHandoffMilestone,
  NewUserReportDetector,
  shouldShowStarCard,
} from './star-card-state.ts'

export const useStarCard = ({
  ready,
  reportsByTask,
  onHandoffEvent,
}: {
  ready: boolean
  reportsByTask: Record<string, UserReport[]>
  onHandoffEvent: (listener: (handoff: NodeHandoffState) => void) => () => void
}) => {
  const { uiSettings, uiSettingsLoaded, updateUiSettings } = useUiSettings()
  const [visible, setVisible] = useState(false)
  const [thanked, setThanked] = useState(false)
  const detectorRef = useRef<NewUserReportDetector | null>(null)
  const shownRef = useRef(false)
  const starStateRef = useRef(uiSettings.star_card_state)
  starStateRef.current = uiSettings.star_card_state

  const revealOnce = useCallback(() => {
    if (shownRef.current || !shouldShowStarCard(starStateRef.current, true)) return
    shownRef.current = true
    setVisible(true)
    void updateUiSettings({ star_card_state: 'done' }).catch(() => undefined)
  }, [updateUiSettings])

  useEffect(() => {
    if (!ready || !uiSettingsLoaded) return
    if (!detectorRef.current) detectorRef.current = new NewUserReportDetector()
    const activeIds = new Set(Object.keys(reportsByTask))
    for (const [taskId, reports] of Object.entries(reportsByTask)) {
      if (detectorRef.current.observe(taskId, reports)) {
        revealOnce()
        break
      }
    }
    detectorRef.current.prune(activeIds)
  }, [ready, uiSettingsLoaded, reportsByTask, revealOnce])

  useEffect(() => {
    if (!ready || !uiSettingsLoaded) return
    return onHandoffEvent((handoff) => {
      if (isDeliveredHandoffMilestone(handoff)) revealOnce()
    })
  }, [ready, uiSettingsLoaded, onHandoffEvent, revealOnce])

  useEffect(() => {
    if (!thanked) return
    const timer = setTimeout(() => setVisible(false), 2200)
    return () => clearTimeout(timer)
  }, [thanked])

  const starOnGitHub = useCallback(() => {
    setThanked(true)
    void api.openExternal(AGENT_STUDIO_REPO_URL).catch(() => false)
    void updateUiSettings({ star_card_state: 'done' }).catch(() => undefined)
  }, [updateUiSettings])

  const dismiss = useCallback(() => {
    setVisible(false)
    void updateUiSettings({ star_card_state: 'done' }).catch(() => undefined)
  }, [updateUiSettings])

  return { visible, thanked, starOnGitHub, dismiss }
}

export const StarCard = ({
  thanked,
  onStar,
  onDismiss,
}: {
  thanked: boolean
  onStar: () => void
  onDismiss: () => void
}) => (
  <aside
    data-testid="star-card"
    aria-label="支持 Agent Studio"
    className="motion-safe:animate-toast-in pointer-events-auto relative w-[352px] shrink-0 max-w-[calc(100vw-40px)] rounded-[var(--as-radius-md)] border border-line bg-elevated px-4 py-3.5 text-ink shadow-popover"
  >
    <IconButton
      size="sm"
      tooltip={STAR_CARD_COPY.secondary}
      aria-label={STAR_CARD_COPY.secondary}
      onClick={onDismiss}
      className="absolute top-2.5 right-2.5 h-7 w-7"
    >
      <X />
    </IconButton>
    {thanked ? (
      <div role="status" className="flex items-center gap-2.5 py-2 pr-6 select-text">
        <Star size={16} className="shrink-0 fill-warning text-warning" />
        <p className="text-[13.5px] font-medium">{STAR_CARD_COPY.thanks}</p>
      </div>
    ) : (
      <div className="space-y-2 select-text">
        <div className="flex items-start gap-2.5 pr-6">
          <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--as-radius-sm)] bg-warning/15 text-warning">
            <Star size={15} strokeWidth={1.8} />
          </span>
          <div className="space-y-0.5">
            <h3 className="text-[13.5px] leading-snug font-semibold">{STAR_CARD_COPY.title}</h3>
            <p className="text-[11px] text-faint">{STAR_CARD_COPY.subtitle}</p>
          </div>
        </div>
        <p className="text-[12.5px] leading-relaxed text-muted">{STAR_CARD_COPY.body}</p>
        <div className="flex flex-wrap items-center gap-1 pt-0.5">
          <Button size="sm" className="px-3" onClick={onStar}>
            {STAR_CARD_COPY.primary}
            <ExternalLink />
          </Button>
          <Button variant="ghost" size="sm" className="px-2.5" onClick={onDismiss}>
            {STAR_CARD_COPY.secondary}
          </Button>
        </div>
      </div>
    )}
  </aside>
)
