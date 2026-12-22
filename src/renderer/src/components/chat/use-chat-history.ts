import { type RefObject, useCallback, useEffect, useRef } from 'react'
import type { StickToBottomController } from './chat-scroll.ts'

export interface PrependAnchor {
  row: HTMLElement | null
  top: number
  height: number
}

interface ReaderSession {
  controller: StickToBottomController
  prependAnchor: PrependAnchor | null
}

const capturePrependAnchor = (scroller: HTMLElement): PrependAnchor => {
  const viewportTop = scroller.getBoundingClientRect().top
  const rows = scroller.querySelectorAll<HTMLElement>('[data-chat-turn-row]')
  const row = Array.from(rows).find(
    (candidate) => candidate.getBoundingClientRect().bottom > viewportTop
  )
  return {
    row: row ?? null,
    top: row?.getBoundingClientRect().top ?? 0,
    height: scroller.scrollHeight,
  }
}

interface AutoFill {
  remaining: number
  first: string | undefined
}

// Many tool calls can collapse into a single row. Fetch only a few pages automatically, then let
// the user ask for more, including after errors. An empty first tail (newest windows hold no
// messages) still retries within that budget instead of waiting for a click.
export const shouldAutoFillEarlier = (fill: AutoFill, first: string | undefined): boolean =>
  fill.remaining > 0 && (first === undefined || first !== fill.first)

interface HistoryInput {
  nodeId: string
  hasMore: boolean
  loading: boolean
  loadingMore: boolean
  items: readonly { id: string }[]
  onLoadEarlier: () => void
}

export const useEarlierPage = (
  scrollRef: RefObject<HTMLDivElement | null>,
  sessionRef: RefObject<ReaderSession>,
  { nodeId, hasMore, loading, loadingMore, items, onLoadEarlier }: HistoryInput
) => {
  const enabled = !loading && hasMore && !loadingMore
  const first = items[0]?.id
  const fill = useRef({ nodeId, remaining: 3, first: undefined as string | undefined })
  useEffect(() => {
    if (loading || fill.current.nodeId !== nodeId) {
      fill.current = { nodeId, remaining: 3, first: undefined }
    }
    const el = scrollRef.current
    if (!enabled || !el?.clientHeight || el.scrollHeight > el.clientHeight) return
    if (!shouldAutoFillEarlier(fill.current, first)) return
    fill.current.first = first
    fill.current.remaining -= 1
    onLoadEarlier()
  }, [nodeId, loading, enabled, first, onLoadEarlier, scrollRef])

  return useCallback(() => {
    const session = sessionRef.current
    const el = scrollRef.current
    if (!el || !enabled || session.prependAnchor) return
    session.controller.detach()
    session.prependAnchor = capturePrependAnchor(el)
    onLoadEarlier()
  }, [enabled, onLoadEarlier, scrollRef, sessionRef])
}
