import { type RefObject, useEffect } from 'react'
import { TERMINAL_MODE_RESET } from '../../../shared/terminal.ts'
import type { RecoveryStatus } from '../../../shared/types.ts'
import {
  disposeSession,
  enqueueTerminalWrite,
  readTerminalTheme,
  syncSessionBoot,
  type TerminalSession,
} from './terminal-session.ts'

export interface TerminalRefs {
  sessionsRef: RefObject<Map<string, TerminalSession>>
  activeIdRef: RefObject<string | null>
  activeWebglSessionRef: RefObject<TerminalSession | null>
  syncActiveSizeRef: RefObject<(() => void) | null>
  sendInputRef: RefObject<((data: string) => void) | null>
  recoveryStatusRef: RefObject<RecoveryStatus | null | undefined>
  kernelBootIdRef: RefObject<string | null | undefined>
  hydrateActiveRef: RefObject<((session: TerminalSession) => void) | null>
  lruClockRef: RefObject<number>
}

export type TerminalDataSubscriber = (
  listener: (nodeId: string, data: string, endCharOffset: number, bootId?: string) => void
) => () => void

export type NodeLifecycleSubscriber = (
  listener: (nodeId: string, live: boolean | null) => void
) => () => void

export const useTerminalStream = (refs: TerminalRefs, onTerminalData: TerminalDataSubscriber) => {
  const { sessionsRef, activeIdRef, kernelBootIdRef, hydrateActiveRef } = refs
  useEffect(() => {
    return onTerminalData((id, data, endCharOffset, bootId) => {
      const session = sessionsRef.current.get(id)
      if (!session) return
      if (bootId) kernelBootIdRef.current = bootId
      const needsRehydrate = syncSessionBoot(session, bootId)
      if (id !== activeIdRef.current) {
        if (session.hydrated) session.stale = true
        return
      }
      if (!session.hydrated) {
        session.pendingChunks.push({ data, endCharOffset })
        if (needsRehydrate) hydrateActiveRef.current?.(session)
        return
      }
      enqueueTerminalWrite(session, { data, endCharOffset })
    })
  }, [onTerminalData, sessionsRef, activeIdRef, kernelBootIdRef, hydrateActiveRef])
}

export const useKernelBootSync = (
  { sessionsRef, activeIdRef, hydrateActiveRef }: TerminalRefs,
  bootId: string | null | undefined
) => {
  useEffect(() => {
    if (!bootId) return
    for (const [id, session] of sessionsRef.current) {
      if (syncSessionBoot(session, bootId) && id === activeIdRef.current) {
        hydrateActiveRef.current?.(session)
      }
    }
  }, [bootId, sessionsRef, activeIdRef, hydrateActiveRef])
}

export const useNodeLifecycleSync = (
  refs: TerminalRefs,
  onNodeLifecycle: NodeLifecycleSubscriber
) => {
  const { sessionsRef, activeIdRef, activeWebglSessionRef, syncActiveSizeRef } = refs
  useEffect(() => {
    return onNodeLifecycle((id, live) => {
      const session = sessionsRef.current.get(id)
      if (!session) return
      if (live === null) {
        disposeSession(session, activeWebglSessionRef)
        sessionsRef.current.delete(id)
        return
      }
      if (session.wasLive && !live) {
        session.term.write(TERMINAL_MODE_RESET)
      } else if (!session.wasLive && live) {
        session.lastSentCols = 0
        session.lastSentRows = 0
        if (id === activeIdRef.current && session.hydrated) {
          requestAnimationFrame(() => syncActiveSizeRef.current?.())
        }
      }
      session.wasLive = live
    })
  }, [onNodeLifecycle, sessionsRef, activeIdRef, activeWebglSessionRef, syncActiveSizeRef])
}

export const useTerminalTheme = (sessionsRef: RefObject<Map<string, TerminalSession>>) => {
  useEffect(() => {
    const applyPalette = () => {
      const palette = readTerminalTheme()
      for (const session of sessionsRef.current.values()) {
        session.term.options.theme = palette
      }
    }
    applyPalette()
    const observer = new MutationObserver(applyPalette)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    })
    return () => observer.disconnect()
  }, [sessionsRef])
}
