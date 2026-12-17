// Portions derived from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.

import {
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
  type TouchEvent,
  type UIEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type WheelEvent,
} from 'react'
import type { ChatTimelineItem } from '../../../../shared/chat-types.ts'
import { setReadSurface } from '../../read-state.ts'
import type { LocalChatEcho } from './chat-echo.ts'
import {
  createStickToBottomController,
  isModifiedScrollKey,
  maxScrollTop,
  READER_SCROLL_KEYS,
  type ReaderGesture,
  readerGestureDirection,
  type ScrollGeometry,
  type StickToBottomController,
  type StickToBottomSnapshot,
} from './chat-scroll.ts'

const NEAR_TOP_PX = 80

interface ScrollSession {
  controller: StickToBottomController
  prependHeight: number | null
  prevEchoCount: number
  scrollbarDrag: boolean
  lastScrollTop: number
}

const geometryOf = (el: HTMLElement): ScrollGeometry => ({
  scrollTop: el.scrollTop,
  scrollHeight: el.scrollHeight,
  clientHeight: el.clientHeight,
})

const isEditableTarget = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement &&
  (target.isContentEditable || target.closest('input, textarea, select') !== null)

const gestureReachesScroller = (
  target: EventTarget | null,
  scroller: HTMLElement,
  direction: -1 | 0 | 1
): boolean => {
  if (!(target instanceof Element) || !scroller.contains(target)) return false
  for (let el: Element | null = target; el && el !== scroller; el = el.parentElement) {
    const style = getComputedStyle(el)
    if (style.overflowY !== 'auto' && style.overflowY !== 'scroll') continue
    const canMove =
      direction < 0 ? el.scrollTop > 0 : el.scrollTop < el.scrollHeight - el.clientHeight
    if (
      canMove ||
      style.overscrollBehaviorY === 'contain' ||
      style.overscrollBehaviorY === 'none'
    ) {
      return false
    }
  }
  return true
}

type GestureHandler = (
  gesture: ReaderGesture,
  event: { target: EventTarget | null; currentTarget: HTMLDivElement }
) => void

export interface ChatScrollerProps {
  tabIndex: number
  onScroll: (event: UIEvent<HTMLDivElement>) => void
  onWheel: (event: WheelEvent<HTMLDivElement>) => void
  onTouchMove: (event: TouchEvent<HTMLDivElement>) => void
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void
  onPointerDown: (event: PointerEvent<HTMLDivElement>) => void
  onPointerUp: () => void
  onPointerCancel: () => void
}

const buildChatScrollerProps = (
  sessionRef: RefObject<ScrollSession>,
  onScroll: (event: UIEvent<HTMLDivElement>) => void,
  onGesture: GestureHandler
): ChatScrollerProps => ({
  tabIndex: 0,
  onScroll,
  onWheel: (event) => {
    if (event.ctrlKey || event.deltaY === 0) return
    onGesture({ kind: 'wheel', deltaY: event.deltaY, zoom: event.ctrlKey }, event)
  },
  onTouchMove: (event) => onGesture({ kind: 'touch-drag' }, event),
  onKeyDown: (event) => {
    if (!READER_SCROLL_KEYS.has(event.key) || isEditableTarget(event.target)) return
    if (isModifiedScrollKey(event) || event.defaultPrevented || event.nativeEvent.isComposing)
      return
    onGesture({ kind: 'key', key: event.key, shift: event.shiftKey }, event)
  },
  onPointerDown: (event) => {
    if (event.target === event.currentTarget) {
      sessionRef.current.scrollbarDrag = true
      onGesture({ kind: 'scrollbar-press' }, event)
      return
    }
    onGesture({ kind: 'content-press' }, event)
  },
  onPointerUp: () => {
    sessionRef.current.scrollbarDrag = false
  },
  onPointerCancel: () => {
    sessionRef.current.scrollbarDrag = false
  },
})

// Composer growth/shrink and takeover cards resize the viewport without firing scroll events.
const useViewportResizePin = (scrollRef: RefObject<HTMLDivElement | null>, pinNow: () => void) => {
  useEffect(() => {
    const el = scrollRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    let height = el.clientHeight
    const observer = new ResizeObserver(() => {
      if (el.clientHeight === height) return
      height = el.clientHeight
      pinNow()
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [pinNow, scrollRef])
}

const useChatContentPin = ({
  nodeId,
  items,
  echoes,
  fallbackScreen,
  loading,
  turnActive,
  scrollRef,
  sessionRef,
  syncSnapshot,
  pinNow,
}: Pick<
  ChatStickToBottomInput,
  'nodeId' | 'items' | 'echoes' | 'fallbackScreen' | 'loading' | 'turnActive'
> & {
  scrollRef: RefObject<HTMLDivElement | null>
  sessionRef: RefObject<ScrollSession>
  syncSnapshot: (snapshot: StickToBottomSnapshot) => void
  pinNow: () => void
}) => {
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset follow state when switching nodes
  useEffect(() => {
    const session = sessionRef.current
    session.controller.reset()
    session.prependHeight = null
    session.prevEchoCount = 0
  }, [nodeId])

  // Pin before paint so streaming deltas never flash an unpinned frame.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-pin after any content commit that can change scrollHeight
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const session = sessionRef.current
    if (echoes.length > session.prevEchoCount) session.controller.engage()
    session.prevEchoCount = echoes.length
    if (session.prependHeight !== null) {
      const target = el.scrollTop + (el.scrollHeight - session.prependHeight)
      session.prependHeight = null
      session.controller.noteProgrammaticScroll(target)
      el.scrollTop = target
      session.lastScrollTop = el.scrollTop
      return
    }
    syncSnapshot(session.controller.onContentGrowth(geometryOf(el)))
    pinNow()
  }, [nodeId, items, echoes, fallbackScreen, loading, turnActive, syncSnapshot, pinNow])
}

export interface ChatStickToBottomInput {
  nodeId: string
  items: readonly ChatTimelineItem[]
  echoes: readonly LocalChatEcho[]
  fallbackScreen: string | null
  loading: boolean
  turnActive: boolean
  hasMore: boolean
  loadingMore: boolean
  onLoadEarlier: () => void
}

export interface ChatStickToBottom {
  scrollRef: RefObject<HTMLDivElement | null>
  showJump: boolean
  jumpToLatest: () => void
  scrollerProps: ChatScrollerProps
}

export const useChatStickToBottom = ({
  nodeId,
  items,
  echoes,
  fallbackScreen,
  loading,
  turnActive,
  hasMore,
  loadingMore,
  onLoadEarlier,
}: ChatStickToBottomInput): ChatStickToBottom => {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const sessionRef = useRef<ScrollSession>({
    controller: createStickToBottomController(),
    prependHeight: null,
    prevEchoCount: echoes.length,
    scrollbarDrag: false,
    lastScrollTop: 0,
  })
  const [showJump, setShowJump] = useState(false)

  const syncSnapshot = useCallback(
    (snapshot: StickToBottomSnapshot) => {
      setShowJump((prev) => (prev === snapshot.showJump ? prev : snapshot.showJump))
      setReadSurface(nodeId, 'chat', snapshot.atBottom)
    },
    [nodeId]
  )

  const pinNow = useCallback(() => {
    const el = scrollRef.current
    const session = sessionRef.current
    if (!el || el.clientHeight === 0 || !session.controller.isFollowing()) return
    const target = maxScrollTop(geometryOf(el))
    if (Math.abs(el.scrollTop - target) < 1) return
    session.controller.noteProgrammaticScroll(target)
    el.scrollTop = target
    session.lastScrollTop = el.scrollTop
  }, [])

  // biome-ignore lint/correctness/useExhaustiveDependencies: hide the jump pill when switching nodes
  useEffect(() => {
    setShowJump(false)
  }, [nodeId])

  useChatContentPin({
    nodeId,
    items,
    echoes,
    fallbackScreen,
    loading,
    turnActive,
    scrollRef,
    sessionRef,
    syncSnapshot,
    pinNow,
  })
  useViewportResizePin(scrollRef, pinNow)

  const onScroll = useCallback(
    (event: UIEvent<HTMLDivElement>) => {
      const session = sessionRef.current
      const geometry = geometryOf(event.currentTarget)
      const draggedUp =
        session.scrollbarDrag &&
        !session.controller.isProgrammatic(geometry.scrollTop) &&
        geometry.scrollTop < session.lastScrollTop
      if (draggedUp) session.controller.detach()
      session.lastScrollTop = geometry.scrollTop
      syncSnapshot(session.controller.onScroll(geometry))
      const readerNearTop =
        !session.controller.isFollowing() &&
        geometry.scrollHeight > geometry.clientHeight &&
        geometry.scrollTop < NEAR_TOP_PX
      if (readerNearTop && hasMore && !loadingMore && session.prependHeight === null) {
        session.prependHeight = geometry.scrollHeight
        onLoadEarlier()
      }
    },
    [hasMore, loadingMore, onLoadEarlier, syncSnapshot]
  )

  const onGesture = useCallback<GestureHandler>((gesture, event) => {
    const scroller = event.currentTarget
    if (!gestureReachesScroller(event.target, scroller, readerGestureDirection(gesture))) return
    const snapshot = sessionRef.current.controller.onGesture(gesture, geometryOf(scroller))
    setShowJump((prev) => (prev === snapshot.showJump ? prev : snapshot.showJump))
  }, [])

  const jumpToLatest = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    const { controller } = sessionRef.current
    controller.engage()
    controller.beginSettling()
    const target = maxScrollTop(geometryOf(el))
    controller.noteProgrammaticScroll(target)
    setShowJump(false)
    el.scrollTo({ top: target, behavior: 'smooth' })
  }, [])

  return {
    scrollRef,
    showJump,
    jumpToLatest,
    scrollerProps: buildChatScrollerProps(sessionRef, onScroll, onGesture),
  }
}
