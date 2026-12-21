import { useEffect, useMemo, useRef, useState } from 'react'
import type { AgentNode, NodeRole } from '../../../shared/types.ts'
import {
  findFirstUnreadReportId,
  formatReportTimestamp,
  type UserReport,
} from '../reports-types.ts'

interface ReportSender {
  name: string
  role: NodeRole
  presetId: string | null
  startupCommand: string | null
}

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

export const useUnreadReportDivider = (
  reports: readonly UserReport[],
  viewKey: string,
  reportsLastReadByTask: Readonly<Record<string, number | null>>
): string | null => {
  const snapshotRef = useRef<{
    viewKey: string
    lastRead: Record<string, number | null>
  } | null>(null)
  if (snapshotRef.current?.viewKey !== viewKey) snapshotRef.current = { viewKey, lastRead: {} }
  const { lastRead } = snapshotRef.current
  return useMemo(() => {
    for (const [taskId, watermark] of Object.entries(reportsLastReadByTask)) {
      if (!Object.hasOwn(lastRead, taskId)) lastRead[taskId] = watermark
    }
    return findFirstUnreadReportId(reports, lastRead)
  }, [lastRead, reports, reportsLastReadByTask])
}
