// Portions derived from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.

export interface ScrollGeometry {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
}

export const CHAT_BOTTOM_THRESHOLD_PX = 48
const CHAT_READ_BOTTOM_TOLERANCE_PX = 1
export const CHAT_FOLLOW_REARM_PX = 4
export const CHAT_PROGRAMMATIC_TOLERANCE_PX = 2
const MAX_PENDING_PROGRAMMATIC = 8

export const maxScrollTop = (geometry: ScrollGeometry): number =>
  Math.max(0, geometry.scrollHeight - geometry.clientHeight)

export const distanceFromBottom = (geometry: ScrollGeometry): number =>
  Math.max(0, maxScrollTop(geometry) - geometry.scrollTop)

export const isNearBottom = (
  geometry: ScrollGeometry,
  threshold = CHAT_BOTTOM_THRESHOLD_PX
): boolean => distanceFromBottom(geometry) <= threshold

export const shouldShowJumpToLatest = (
  following: boolean,
  geometry: ScrollGeometry,
  threshold = CHAT_BOTTOM_THRESHOLD_PX
): boolean => !following && distanceFromBottom(geometry) > threshold

export interface FollowIntent {
  following: boolean
  /** Scroll event matches an offset the app wrote itself. */
  programmatic: boolean
  /** A smooth jump is still animating toward the tail. */
  settling: boolean
  geometry: ScrollGeometry
  previous: ScrollGeometry | null
  previousDistanceFromEnd: number
}

export const nextFollowingEnd = (intent: FollowIntent): boolean => {
  if (intent.programmatic || intent.settling) return intent.following
  const { previous, geometry } = intent
  if (intent.following) {
    const extentUnchanged =
      previous !== null &&
      previous.scrollHeight === geometry.scrollHeight &&
      previous.clientHeight === geometry.clientHeight
    if (
      extentUnchanged &&
      geometry.scrollTop < previous.scrollTop &&
      !isNearBottom(geometry, CHAT_FOLLOW_REARM_PX)
    ) {
      return false
    }
    return true
  }
  if (distanceFromBottom(geometry) > intent.previousDistanceFromEnd) return false
  return isNearBottom(geometry, CHAT_FOLLOW_REARM_PX)
}

export type ReaderGesture =
  | { kind: 'wheel'; deltaY: number; zoom: boolean }
  | { kind: 'touch-drag' }
  | { kind: 'scrollbar-press' }
  | { kind: 'content-press' }
  | { kind: 'key'; key: string; shift?: boolean }

const KEYS_AWAY_FROM_END = new Set(['PageUp', 'Home', 'ArrowUp'])
const KEYS_TOWARD_END = new Set(['PageDown', 'End', 'ArrowDown'])
export const READER_SCROLL_KEYS: ReadonlySet<string> = new Set([
  ...KEYS_AWAY_FROM_END,
  ...KEYS_TOWARD_END,
  ' ',
])

export const isModifiedScrollKey = (event: {
  key: string
  altKey?: boolean
  ctrlKey?: boolean
  metaKey?: boolean
  shiftKey?: boolean
}): boolean =>
  Boolean(event.altKey || event.ctrlKey || event.metaKey || (event.shiftKey && event.key !== ' '))

export const readerGestureDirection = (gesture: ReaderGesture): -1 | 0 | 1 => {
  if (gesture.kind === 'wheel') {
    if (gesture.zoom || gesture.deltaY === 0) return 0
    return gesture.deltaY < 0 ? -1 : 1
  }
  if (gesture.kind === 'key') {
    if (gesture.key === ' ') return gesture.shift ? -1 : 1
    if (KEYS_AWAY_FROM_END.has(gesture.key)) return -1
    if (KEYS_TOWARD_END.has(gesture.key)) return 1
  }
  return 0
}

export const readerGestureLeavesEnd = (
  gesture: ReaderGesture,
  geometry: ScrollGeometry
): boolean => {
  const contentAbove = geometry.scrollTop > 0
  const awayFromEnd = !isNearBottom(geometry, CHAT_FOLLOW_REARM_PX)
  switch (gesture.kind) {
    case 'wheel':
      return readerGestureDirection(gesture) < 0 && contentAbove
    case 'scrollbar-press':
    case 'touch-drag':
    case 'content-press':
      return awayFromEnd
    case 'key': {
      const direction = readerGestureDirection(gesture)
      if (direction < 0) return contentAbove
      return direction > 0 && awayFromEnd
    }
  }
}

export interface StickToBottomSnapshot {
  following: boolean
  showJump: boolean
  atBottom: boolean
}

export interface StickToBottomController {
  isFollowing: () => boolean
  snapshot: (geometry: ScrollGeometry) => StickToBottomSnapshot
  reset: () => void
  engage: () => void
  detach: () => void
  beginSettling: () => void
  noteProgrammaticScroll: (targetTop: number) => void
  isProgrammatic: (scrollTop: number) => boolean
  onScroll: (geometry: ScrollGeometry) => StickToBottomSnapshot
  onGesture: (gesture: ReaderGesture, geometry: ScrollGeometry) => StickToBottomSnapshot
  onContentGrowth: (geometry: ScrollGeometry) => StickToBottomSnapshot
}

export const createStickToBottomController = (): StickToBottomController => {
  let following = true
  let settling = false
  let previous: ScrollGeometry | null = null
  let hasNewBelow = false
  let pendingProgrammatic: number[] = []

  const toSnapshot = (geometry: ScrollGeometry): StickToBottomSnapshot => ({
    following,
    showJump: hasNewBelow && shouldShowJumpToLatest(following, geometry),
    atBottom: isNearBottom(geometry, CHAT_READ_BOTTOM_TOLERANCE_PX),
  })

  const consumeProgrammatic = (scrollTop: number): boolean => {
    const index = pendingProgrammatic.findIndex(
      (top) => Math.abs(top - scrollTop) <= CHAT_PROGRAMMATIC_TOLERANCE_PX
    )
    if (index < 0) return false
    pendingProgrammatic = pendingProgrammatic.slice(index + 1)
    return true
  }

  return {
    isFollowing: () => following,
    snapshot: toSnapshot,
    reset: () => {
      following = true
      settling = false
      previous = null
      hasNewBelow = false
      pendingProgrammatic = []
    },
    engage: () => {
      following = true
      hasNewBelow = false
    },
    detach: () => {
      following = false
      settling = false
    },
    beginSettling: () => {
      settling = true
      hasNewBelow = false
    },
    noteProgrammaticScroll: (targetTop) => {
      pendingProgrammatic = [...pendingProgrammatic, targetTop].slice(-MAX_PENDING_PROGRAMMATIC)
    },
    isProgrammatic: (scrollTop) =>
      pendingProgrammatic.some(
        (top) => Math.abs(top - scrollTop) <= CHAT_PROGRAMMATIC_TOLERANCE_PX
      ),
    onScroll: (geometry) => {
      const programmatic = consumeProgrammatic(geometry.scrollTop)
      const previousDistanceFromEnd = previous
        ? distanceFromBottom(previous)
        : distanceFromBottom(geometry)
      following = nextFollowingEnd({
        following,
        programmatic,
        settling,
        geometry,
        previous,
        previousDistanceFromEnd,
      })
      if (settling && isNearBottom(geometry, CHAT_FOLLOW_REARM_PX)) {
        settling = false
        following = true
      }
      if (following) hasNewBelow = false
      previous = geometry
      return toSnapshot(geometry)
    },
    onGesture: (gesture, geometry) => {
      if (readerGestureLeavesEnd(gesture, geometry)) {
        following = false
        settling = false
      }
      return toSnapshot(geometry)
    },
    onContentGrowth: (geometry) => {
      if (!following && shouldShowJumpToLatest(false, geometry)) hasNewBelow = true
      if (following) hasNewBelow = false
      return toSnapshot(geometry)
    },
  }
}
