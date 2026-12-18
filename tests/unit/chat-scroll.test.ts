import { describe, expect, it } from 'vitest'
import {
  CHAT_BOTTOM_THRESHOLD_PX,
  createStickToBottomController,
  isModifiedScrollKey,
  isNearBottom,
  maxScrollTop,
  nextFollowingEnd,
  readerGestureLeavesEnd,
  type ScrollGeometry,
  shouldShowJumpToLatest,
} from '../../src/renderer/src/components/chat/chat-scroll.ts'

class FakeScroller {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  private queuedScrollEvents = 0

  constructor(scrollHeight: number, clientHeight: number) {
    this.scrollHeight = scrollHeight
    this.clientHeight = clientHeight
    this.scrollTop = Math.max(0, scrollHeight - clientHeight)
  }

  geometry(): ScrollGeometry {
    return {
      scrollTop: this.scrollTop,
      scrollHeight: this.scrollHeight,
      clientHeight: this.clientHeight,
    }
  }

  writeScrollTop(next: number): void {
    const clamped = Math.min(Math.max(0, next), maxScrollTop(this.geometry()))
    if (clamped === this.scrollTop) return
    this.scrollTop = clamped
    this.queuedScrollEvents += 1
  }

  grow(deltaPx: number): void {
    this.scrollHeight += deltaPx
    const max = maxScrollTop(this.geometry())
    if (this.scrollTop > max) {
      this.scrollTop = max
      this.queuedScrollEvents += 1
    }
  }

  resizeViewport(deltaPx: number): void {
    this.clientHeight += deltaPx
    const max = maxScrollTop(this.geometry())
    if (this.scrollTop > max) {
      this.scrollTop = max
      this.queuedScrollEvents += 1
    }
  }

  flushScrollEvents(onScroll: (geometry: ScrollGeometry) => void): number {
    const count = this.queuedScrollEvents
    this.queuedScrollEvents = 0
    for (let i = 0; i < count; i += 1) onScroll(this.geometry())
    return count
  }
}

// Mirrors the pre-0.7.10 ChatView useChatAutoScroll semantics to reproduce the send-time jitter.
const createLegacyAutoScroll = (scroller: FakeScroller) => {
  let atBottom = true
  let lastHeight: number | null = null
  let hasNewBelow = false
  let detachCount = 0
  let pillShows = 0
  return {
    get hasNewBelow() {
      return hasNewBelow
    },
    get detachCount() {
      return detachCount
    },
    get pillShows() {
      return pillShows
    },
    commit() {
      const prevHeight = lastHeight
      lastHeight = scroller.scrollHeight
      if (atBottom) {
        scroller.writeScrollTop(scroller.scrollHeight)
        return
      }
      if (prevHeight !== null && scroller.scrollHeight > prevHeight) {
        if (!hasNewBelow) pillShows += 1
        hasNewBelow = true
      }
    },
    onScroll(geometry: ScrollGeometry) {
      const next = geometry.scrollHeight - geometry.scrollTop - geometry.clientHeight < 48
      if (atBottom && !next) detachCount += 1
      atBottom = next
      if (atBottom) hasNewBelow = false
    },
  }
}

const runSendAndStreamTrace = (
  scroller: FakeScroller,
  handlers: {
    commit: () => void
    onScroll: (geometry: ScrollGeometry) => void
    onResize?: () => void
  }
) => {
  // User sends a multi-line prompt: optimistic echo appends and the composer shrinks back to 44px.
  scroller.grow(120)
  scroller.resizeViewport(180)
  handlers.onResize?.()
  handlers.commit()
  // Browser frame order under 100ms streaming deltas: DOM grows -> queued scroll events from the
  // previous frame's write dispatch against the new scrollHeight -> paint -> effect pins again.
  for (const deltaPx of [300, 180, 240, 160, 220]) {
    scroller.grow(deltaPx)
    scroller.flushScrollEvents(handlers.onScroll)
    handlers.commit()
  }
  scroller.flushScrollEvents(handlers.onScroll)
}

describe('chat stick-to-bottom reproduction (pre-0.7.10 behavior)', () => {
  it('reproduces legacy follow loss and jump-pill flapping when streaming deltas outrun async scroll events', () => {
    const scroller = new FakeScroller(1000, 600)
    const legacy = createLegacyAutoScroll(scroller)
    legacy.commit()
    runSendAndStreamTrace(scroller, legacy)

    expect(legacy.detachCount).toBeGreaterThan(0)
    expect(legacy.hasNewBelow).toBe(true)
    expect(scroller.scrollTop).toBeLessThan(maxScrollTop(scroller.geometry()))
  })
})

describe('chat stick-to-bottom controller', () => {
  const createHarness = (scrollHeight = 1000, clientHeight = 600) => {
    const scroller = new FakeScroller(scrollHeight, clientHeight)
    const controller = createStickToBottomController()
    let showJump = false
    let detachCount = 0
    let pillShows = 0
    const apply = (snapshot: { following: boolean; showJump: boolean }) => {
      if (!showJump && snapshot.showJump) pillShows += 1
      showJump = snapshot.showJump
    }
    const pinIfFollowing = () => {
      if (!controller.isFollowing()) return
      const target = maxScrollTop(scroller.geometry())
      if (target === scroller.scrollTop) return
      controller.noteProgrammaticScroll(target)
      scroller.writeScrollTop(target)
    }
    const commit = () => {
      apply(controller.onContentGrowth(scroller.geometry()))
      pinIfFollowing()
    }
    const onScroll = (geometry: ScrollGeometry) => {
      const before = controller.isFollowing()
      const snapshot = controller.onScroll(geometry)
      if (before && !snapshot.following) detachCount += 1
      apply(snapshot)
    }
    const onResize = () => pinIfFollowing()
    return {
      scroller,
      controller,
      commit,
      onScroll,
      onResize,
      pinIfFollowing,
      get showJump() {
        return showJump
      },
      get detachCount() {
        return detachCount
      },
      get pillShows() {
        return pillShows
      },
    }
  }

  it('stays pinned with zero detaches across the same send-and-stream trace', () => {
    const h = createHarness()
    h.commit()
    runSendAndStreamTrace(h.scroller, h)

    expect(h.controller.isFollowing()).toBe(true)
    expect(h.detachCount).toBe(0)
    expect(h.pillShows).toBe(0)
    expect(h.showJump).toBe(false)
    expect(h.scroller.scrollTop).toBe(maxScrollTop(h.scroller.geometry()))
  })

  it('detaches on an upward wheel gesture and keeps the reader position while showing the jump pill on growth', () => {
    const h = createHarness()
    h.commit()
    const beforeWheel = h.scroller.scrollTop

    h.controller.onGesture({ kind: 'wheel', deltaY: -120, zoom: false }, h.scroller.geometry())
    h.scroller.writeScrollTop(beforeWheel - 120)
    h.scroller.flushScrollEvents(h.onScroll)
    expect(h.controller.isFollowing()).toBe(false)

    h.scroller.grow(260)
    h.commit()
    expect(h.scroller.scrollTop).toBe(beforeWheel - 120)
    expect(h.showJump).toBe(true)
  })

  it('re-arms following only when a detached reader returns within the tail threshold', () => {
    const h = createHarness()
    h.commit()
    h.controller.onGesture({ kind: 'wheel', deltaY: -200, zoom: false }, h.scroller.geometry())
    h.scroller.writeScrollTop(200)
    h.scroller.flushScrollEvents(h.onScroll)
    expect(h.controller.isFollowing()).toBe(false)

    h.scroller.grow(100)
    h.commit()
    h.scroller.writeScrollTop(maxScrollTop(h.scroller.geometry()) - 2)
    h.scroller.flushScrollEvents(h.onScroll)
    expect(h.controller.isFollowing()).toBe(true)
    expect(h.showJump).toBe(false)
  })

  it('does not detach on intermediate frames of a smooth jump to latest', () => {
    const h = createHarness()
    h.commit()
    h.controller.onGesture({ kind: 'wheel', deltaY: -300, zoom: false }, h.scroller.geometry())
    h.scroller.writeScrollTop(100)
    h.scroller.flushScrollEvents(h.onScroll)
    h.scroller.grow(200)
    h.commit()
    expect(h.showJump).toBe(true)

    h.controller.engage()
    h.controller.beginSettling()
    const target = maxScrollTop(h.scroller.geometry())
    for (const step of [160, 260, 360, target]) {
      h.scroller.grow(20)
      h.scroller.writeScrollTop(step)
      h.scroller.flushScrollEvents(h.onScroll)
    }
    h.scroller.writeScrollTop(maxScrollTop(h.scroller.geometry()))
    h.scroller.flushScrollEvents(h.onScroll)

    expect(h.controller.isFollowing()).toBe(true)
    expect(h.showJump).toBe(false)
  })

  it('re-engages following when the user sends a message while scrolled up', () => {
    const h = createHarness()
    h.commit()
    h.controller.onGesture({ kind: 'wheel', deltaY: -300, zoom: false }, h.scroller.geometry())
    h.scroller.writeScrollTop(50)
    h.scroller.flushScrollEvents(h.onScroll)
    expect(h.controller.isFollowing()).toBe(false)

    h.controller.engage()
    h.scroller.grow(90)
    h.commit()
    h.scroller.flushScrollEvents(h.onScroll)
    expect(h.controller.isFollowing()).toBe(true)
    expect(h.scroller.scrollTop).toBe(maxScrollTop(h.scroller.geometry()))
  })

  it('detaches on an upward non-programmatic scroll with unchanged extent (scrollbar drag)', () => {
    const h = createHarness()
    h.commit()
    h.scroller.flushScrollEvents(h.onScroll)
    h.scroller.writeScrollTop(h.scroller.scrollTop - 40)
    h.scroller.flushScrollEvents(h.onScroll)
    h.scroller.writeScrollTop(h.scroller.scrollTop - 120)
    h.scroller.flushScrollEvents(h.onScroll)
    expect(h.controller.isFollowing()).toBe(false)
  })

  it('ignores browser scrollTop clamping when the composer shrinks before a delta lands', () => {
    const h = createHarness()
    h.commit()
    h.scroller.resizeViewport(180)
    h.onResize()
    h.scroller.grow(300)
    h.scroller.flushScrollEvents(h.onScroll)
    h.commit()
    expect(h.controller.isFollowing()).toBe(true)
    expect(h.scroller.scrollTop).toBe(maxScrollTop(h.scroller.geometry()))
  })

  it('keeps the last message fully visible when the attachment strip or a wrapped line shrinks the viewport', () => {
    const h = createHarness()
    h.commit()
    // Attachment strip mounts (+56px thumb + padding) and the textarea wraps one line (+22px).
    h.scroller.resizeViewport(-70)
    h.onResize()
    expect(h.scroller.scrollTop).toBe(maxScrollTop(h.scroller.geometry()))
    h.scroller.resizeViewport(-22)
    h.onResize()
    h.scroller.flushScrollEvents(h.onScroll)
    expect(h.controller.isFollowing()).toBe(true)
    expect(h.scroller.scrollTop).toBe(maxScrollTop(h.scroller.geometry()))

    // Removing the attachment grows the viewport again; the browser clamps scrollTop and we stay pinned.
    h.scroller.resizeViewport(70)
    h.onResize()
    h.scroller.grow(140)
    h.scroller.flushScrollEvents(h.onScroll)
    h.commit()
    expect(h.controller.isFollowing()).toBe(true)
    expect(h.scroller.scrollTop).toBe(maxScrollTop(h.scroller.geometry()))
  })

  it('exposes pure threshold and gesture helpers matching the chat contract', () => {
    const atTail: ScrollGeometry = { scrollTop: 552, scrollHeight: 1200, clientHeight: 600 }
    expect(isNearBottom(atTail, CHAT_BOTTOM_THRESHOLD_PX)).toBe(true)
    expect(shouldShowJumpToLatest(true, atTail)).toBe(false)
    expect(shouldShowJumpToLatest(false, atTail)).toBe(false)
    expect(
      shouldShowJumpToLatest(false, { scrollTop: 200, scrollHeight: 1200, clientHeight: 600 })
    ).toBe(true)

    expect(
      nextFollowingEnd({
        following: true,
        programmatic: true,
        settling: false,
        geometry: { scrollTop: 100, scrollHeight: 1200, clientHeight: 600 },
        previous: { scrollTop: 400, scrollHeight: 1000, clientHeight: 600 },
        previousDistanceFromEnd: 0,
      })
    ).toBe(true)

    expect(isModifiedScrollKey({ key: 'PageUp', metaKey: true })).toBe(true)
    expect(isModifiedScrollKey({ key: ' ', shiftKey: true })).toBe(false)
    const mid: ScrollGeometry = { scrollTop: 200, scrollHeight: 1200, clientHeight: 600 }
    expect(readerGestureLeavesEnd({ kind: 'wheel', deltaY: -1, zoom: false }, mid)).toBe(true)
    expect(readerGestureLeavesEnd({ kind: 'wheel', deltaY: 1, zoom: false }, mid)).toBe(false)
    expect(readerGestureLeavesEnd({ kind: 'wheel', deltaY: -1, zoom: true }, mid)).toBe(false)
    expect(readerGestureLeavesEnd({ kind: 'key', key: 'PageUp' }, mid)).toBe(true)
    expect(readerGestureLeavesEnd({ kind: 'key', key: 'End' }, mid)).toBe(true)
    const tail: ScrollGeometry = { scrollTop: 600, scrollHeight: 1200, clientHeight: 600 }
    expect(readerGestureLeavesEnd({ kind: 'key', key: 'End' }, tail)).toBe(false)
    expect(readerGestureLeavesEnd({ kind: 'key', key: 'PageUp' }, tail)).toBe(true)
  })
})
