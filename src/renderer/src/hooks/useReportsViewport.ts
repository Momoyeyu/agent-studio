import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type WheelEvent,
} from 'react'
import { isModifiedScrollKey, readerGestureDirection } from '../components/chat/chat-scroll.ts'
import { isReadWindowActive } from '../read-state.ts'
import { isReportUnread, type UserReport } from '../reports-types.ts'

const DIVIDER_TOP_PX = 18
const CARD_END_TOLERANCE_PX = 8
const BOTTOM_TOLERANCE_PX = 1
const TOP_ANCHOR_MIN_VISIBLE_PX = 24

interface ReportsViewportOptions {
  viewKey: string
  visible: boolean
  overlay: boolean
  reports: readonly UserReport[]
  firstUnreadId: string | null
  lastReadByTask: Readonly<Record<string, number | null>>
  onMarkRead: (taskId: string, readAt: number) => void
  onFlushRead: () => void
}

const viewportSize = (viewport: HTMLElement) => ({
  width: viewport.clientWidth,
  height: viewport.clientHeight,
  contentHeight: viewport.scrollHeight,
})

interface ReportsAnchor {
  reportId: string
  offsetTop: number
}

interface ReportsScrollPosition {
  viewport: HTMLElement
  viewKey: string
  overlay: boolean
  dividerId: string | null
  size: ReturnType<typeof viewportSize>
  top: number
  hasUserScrolled: boolean
  atBottom: boolean
  anchor: ReportsAnchor | null
}

const sizeChanged = (a: ReportsScrollPosition['size'], b: ReportsScrollPosition['size']) =>
  a.width !== b.width || a.height !== b.height || a.contentHeight !== b.contentHeight

const viewportTop = (viewport: HTMLElement) =>
  viewport.getBoundingClientRect().top + viewport.clientTop

const alignUnreadDivider = (viewport: HTMLElement) => {
  const divider = viewport.querySelector('[data-reports-unread-divider="true"]')
  if (!divider) return
  viewport.scrollTop += divider.getBoundingClientRect().top - viewportTop(viewport) - DIVIDER_TOP_PX
}

// Ignore a thin sliver of a mostly scrolled-past card so the card being read stays put.
const captureTopAnchor = (viewport: HTMLElement): ReportsAnchor | null => {
  const top = viewportTop(viewport)
  const cards = viewport.querySelectorAll<HTMLElement>('[data-report-id]')
  for (let index = 0; index < cards.length; index += 1) {
    const card = cards[index]
    if (!card) continue
    const rect = card.getBoundingClientRect()
    if (rect.bottom <= top + TOP_ANCHOR_MIN_VISIBLE_PX) continue
    const reportId = card.dataset.reportId
    return reportId ? { reportId, offsetTop: rect.top - top } : null
  }
  return null
}

const restoreTopAnchor = (viewport: HTMLElement, anchor: ReportsAnchor) => {
  const cards = viewport.querySelectorAll<HTMLElement>('[data-report-id]')
  for (let index = 0; index < cards.length; index += 1) {
    const card = cards[index]
    if (card?.dataset.reportId !== anchor.reportId) continue
    viewport.scrollTop +=
      card.getBoundingClientRect().top - viewportTop(viewport) - anchor.offsetTop
    return
  }
}

type LayoutTarget = Omit<ReportsScrollPosition, 'top' | 'atBottom' | 'anchor'>

const applyLayoutPosition = (previous: ReportsScrollPosition | null, target: LayoutTarget) => {
  const { viewport, viewKey, overlay, dividerId, size, hasUserScrolled } = target
  const sameView = previous?.viewport === viewport && previous.viewKey === viewKey
  const reflowed = !sameView || sizeChanged(previous.size, size) || previous.overlay !== overlay
  const dividerChanged = !sameView || previous.dividerId !== dividerId
  if (dividerId && !hasUserScrolled && (reflowed || dividerChanged)) {
    alignUnreadDivider(viewport)
    return
  }
  if (!reflowed) return
  if (!sameView || previous.atBottom) {
    viewport.scrollTop = maxScrollTop(viewport)
    return
  }
  if (previous.anchor) restoreTopAnchor(viewport, previous.anchor)
}

const maxScrollTop = (viewport: HTMLElement) =>
  Math.max(0, viewport.scrollHeight - viewport.clientHeight)

const isAtBottom = (viewport: HTMLElement) =>
  maxScrollTop(viewport) - viewport.scrollTop <= BOTTOM_TOLERANCE_PX

const measureVisibleReports = (
  viewport: HTMLElement,
  reports: ReportsViewportOptions['reports'],
  lastReadByTask: ReportsViewportOptions['lastReadByTask']
) => {
  let cards: NodeListOf<HTMLElement> | undefined
  const bottom = viewportTop(viewport) + viewport.clientHeight + CARD_END_TOLERANCE_PX
  const seenByTask = new Map<string, { readAt: number; previousReadAt: number }>()
  let unreadBelow = 0

  for (const [index, report] of reports.entries()) {
    if (!isReportUnread(report, lastReadByTask)) continue
    const { task_id: taskId, created_at: createdAt } = report
    const seen = seenByTask.get(taskId)
    cards ??= viewport.querySelectorAll<HTMLElement>('[data-report-id]')
    const card = cards[index]
    if (unreadBelow > 0 || !card || card.getBoundingClientRect().bottom > bottom) {
      unreadBelow += 1
      // A timestamp covers its entire group. Wait until its last card is visible.
      if (seen?.readAt === createdAt) seen.readAt = seen.previousReadAt
      continue
    }
    if (seen?.readAt !== createdAt) {
      seenByTask.set(taskId, { readAt: createdAt, previousReadAt: seen?.readAt ?? 0 })
    }
  }

  return { seenByTask, unreadBelow }
}

const useReportsViewportEffects = (
  scrollRef: React.RefObject<HTMLElement | null>,
  visible: boolean,
  updateLayout: () => void,
  onFlushRead: () => void
) => {
  useLayoutEffect(() => {
    const viewport = scrollRef.current
    if (!viewport || !visible) return
    updateLayout()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(updateLayout)
    observer.observe(viewport)
    if (viewport.firstElementChild) observer.observe(viewport.firstElementChild)
    return () => observer.disconnect()
  }, [scrollRef, updateLayout, visible])

  useLayoutEffect(() => {
    if (visible) return () => onFlushRead()
  }, [visible, onFlushRead])

  useEffect(() => {
    if (!visible) return
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') updateLayout()
      else onFlushRead()
    }
    const onBlur = () => onFlushRead()
    window.addEventListener('focus', updateLayout)
    window.addEventListener('blur', onBlur)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.removeEventListener('focus', updateLayout)
      window.removeEventListener('blur', onBlur)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [updateLayout, onFlushRead, visible])
}

export const useReportsViewport = ({
  viewKey,
  visible,
  overlay,
  reports,
  firstUnreadId,
  lastReadByTask,
  onMarkRead,
  onFlushRead,
}: ReportsViewportOptions) => {
  const scrollRef = useRef<HTMLElement>(null)
  const lastPositionRef = useRef<ReportsScrollPosition | null>(null)
  const [unreadBelow, setUnreadBelow] = useState(0)

  const updateLayout = useCallback(() => {
    const viewport = scrollRef.current
    if (
      !viewport ||
      !visible ||
      viewport.clientHeight === 0 ||
      viewport.closest('[hidden], [inert], [aria-hidden="true"]')
    ) {
      return
    }

    const size = viewportSize(viewport)
    const previous = lastPositionRef.current
    const sameView = previous?.viewport === viewport && previous.viewKey === viewKey
    if (previous && previous.viewKey !== viewKey) onFlushRead()
    const hasUserScrolled = sameView && previous.hasUserScrolled
    const target: LayoutTarget = {
      viewport,
      viewKey,
      overlay,
      dividerId: firstUnreadId,
      size,
      hasUserScrolled,
    }
    applyLayoutPosition(previous, target)
    lastPositionRef.current = {
      ...target,
      top: viewport.scrollTop,
      atBottom: isAtBottom(viewport),
      anchor: captureTopAnchor(viewport),
    }
    const progress = measureVisibleReports(viewport, reports, lastReadByTask)
    setUnreadBelow(progress.unreadBelow)
    if (!isReadWindowActive()) return
    for (const [taskId, { readAt }] of progress.seenByTask) {
      if (readAt > 0) onMarkRead(taskId, readAt)
    }
  }, [viewKey, visible, overlay, reports, firstUnreadId, lastReadByTask, onMarkRead, onFlushRead])

  useReportsViewportEffects(scrollRef, visible, updateLayout, onFlushRead)

  const handleScroll = () => {
    const viewport = scrollRef.current
    const previous = lastPositionRef.current
    if (
      viewport &&
      previous?.viewport === viewport &&
      !sizeChanged(previous.size, viewportSize(viewport))
    ) {
      if (Math.abs(previous.top - viewport.scrollTop) > BOTTOM_TOLERANCE_PX) {
        previous.hasUserScrolled = true
      }
      previous.atBottom = isAtBottom(viewport)
    }
    updateLayout()
  }

  const stopAligningToDivider = (direction: number) => {
    const viewport = scrollRef.current
    const position = lastPositionRef.current
    if (!viewport || position?.viewport !== viewport) return
    if ((direction < 0 && viewport.scrollTop > 0) || (direction > 0 && !isAtBottom(viewport))) {
      position.hasUserScrolled = true
    }
  }

  const handleWheel = (event: WheelEvent<HTMLElement>) => {
    if (event.defaultPrevented || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return
    stopAligningToDivider(
      readerGestureDirection({
        kind: 'wheel',
        deltaY: event.deltaY,
        zoom: event.ctrlKey || event.shiftKey,
      })
    )
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (
      event.target !== event.currentTarget ||
      event.defaultPrevented ||
      isModifiedScrollKey(event)
    )
      return
    stopAligningToDivider(
      readerGestureDirection({ kind: 'key', key: event.key, shift: event.shiftKey })
    )
  }

  const scrollToBottom = () => {
    const viewport = scrollRef.current
    if (!viewport) return
    stopAligningToDivider(1)
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    viewport.scrollTo({ top: maxScrollTop(viewport), behavior: reduceMotion ? 'auto' : 'smooth' })
  }

  return { scrollRef, unreadBelow, scrollToBottom, handleScroll, handleWheel, handleKeyDown }
}
