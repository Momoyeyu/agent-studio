import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { AgentNode } from '../../../shared/types.ts'
import type { ReportSender } from '../components/ReportCard.tsx'
import { formatReportTimestamp, type UserReport } from '../reports-types.ts'

const toSender = (node: AgentNode): ReportSender => ({
  name: node.name,
  role: node.role,
  presetId: node.preset_id,
  startupCommand: node.startup_command,
})

const isSameSender = (a: ReportSender, b: ReportSender) =>
  a.name === b.name &&
  a.role === b.role &&
  a.presetId === b.presetId &&
  a.startupCommand === b.startupCommand

// Keep sender identities stable across status/unread flips so memoized ReportCards skip re-parsing.
export const useReportSenders = (nodes: AgentNode[]) => {
  const cacheRef = useRef(new Map<string, ReportSender>())
  return useMemo(() => {
    const prev = cacheRef.current
    const next = new Map<string, ReportSender>()
    for (const node of nodes) {
      const candidate = toSender(node)
      const existing = prev.get(node.id)
      next.set(node.id, existing && isSameSender(existing, candidate) ? existing : candidate)
    }
    cacheRef.current = next
    return next
  }, [nodes])
}

const hasSameRelativeLabels = (reports: UserReport[], prevNow: number, nextNow: number) =>
  reports.every(
    (report) =>
      formatReportTimestamp(report.created_at, prevNow).relative ===
      formatReportTimestamp(report.created_at, nextNow).relative
  )

export const useRelativeClock = (reports: UserReport[]) => {
  const [clock, setClock] = useState(() => ({ reports, now: Date.now() }))
  if (clock.reports !== reports) {
    setClock({ reports, now: Date.now() })
  }
  const hasReports = reports.length > 0
  useEffect(() => {
    if (!hasReports) return
    const syncNow = () => {
      if (document.visibilityState !== 'visible') return
      const nextNow = Date.now()
      setClock((prev) =>
        hasSameRelativeLabels(prev.reports, prev.now, nextNow) ? prev : { ...prev, now: nextNow }
      )
    }
    const timer = window.setInterval(syncNow, 30_000)
    window.addEventListener('focus', syncNow)
    document.addEventListener('visibilitychange', syncNow)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', syncNow)
      document.removeEventListener('visibilitychange', syncNow)
    }
  }, [hasReports])
  return clock.now
}

export const useReportsAutoScroll = (
  viewKey: string,
  loading: boolean,
  lastReportKey: string | null
) => {
  const scrollRef = useRef<HTMLDivElement>(null)
  const stickToBottomRef = useRef(true)
  const prevViewKeyRef = useRef(viewKey)
  const prevLastKeyRef = useRef<string | null>(null)
  const [hasNewBelow, setHasNewBelow] = useState(false)

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'auto') => {
    const el = scrollRef.current
    if (!el) return
    el.scrollTo({ top: el.scrollHeight, behavior })
    stickToBottomRef.current = true
    setHasNewBelow(false)
  }, [])

  useLayoutEffect(() => {
    const viewChanged = prevViewKeyRef.current !== viewKey
    if (viewChanged) {
      prevViewKeyRef.current = viewKey
      stickToBottomRef.current = true
      setHasNewBelow(false)
    }
    if (loading) return

    const isInitialPaint = prevLastKeyRef.current === null
    const hasReportChanged = prevLastKeyRef.current !== lastReportKey
    prevLastKeyRef.current = lastReportKey
    if (!lastReportKey) return

    if (viewChanged || stickToBottomRef.current) {
      scrollToBottom(viewChanged || isInitialPaint ? 'auto' : 'smooth')
    } else if (hasReportChanged) {
      setHasNewBelow(true)
    }
  }, [viewKey, loading, lastReportKey, scrollToBottom])

  const handleScroll = () => {
    const el = scrollRef.current
    if (!el) return
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80
    stickToBottomRef.current = nearBottom
    if (nearBottom) setHasNewBelow(false)
  }

  return { scrollRef, hasNewBelow, scrollToBottom, handleScroll }
}
