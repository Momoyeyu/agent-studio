import { Terminal } from '@xterm/xterm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  disposeSession,
  enqueueTerminalWrite,
  type TerminalSession,
} from '../../src/renderer/src/components/terminal-session.ts'
import type { TerminalRefs } from '../../src/renderer/src/components/terminal-stream.ts'
import { attachActiveTerminal } from '../../src/renderer/src/components/terminal-view-attach.ts'
import type { TerminalSnapshot } from '../../src/shared/types.ts'

vi.hoisted(() => {
  ;(globalThis as { self?: unknown }).self ??= globalThis
})

const api = vi.hoisted(() => ({
  platform: 'win32',
  terminalHistory: vi.fn(),
  terminalInput: vi.fn(async () => undefined),
  terminalResize: vi.fn(async () => undefined),
  terminalComposing: vi.fn(async () => undefined),
}))
vi.mock('../../src/renderer/src/api.ts', () => ({ api }))

// Replace only DOM-dependent fitting. The actual browser xterm parser, onData, paste,
// hydration and renderer write batching run without a mounted WebView.
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    private term: Terminal | null = null
    activate(term: Terminal) {
      this.term = term
    }
    proposeDimensions() {
      return { cols: 144, rows: 38 }
    }
    fit() {
      this.term?.resize(144, 38)
    }
    dispose() {}
  },
}))

const flushTerm = (term: Terminal) => new Promise<void>((resolve) => term.write('', resolve))
const firstLine = (term: Terminal) => term.buffer.active.getLine(0)?.translateToString(true)

const MODE_QUERY = '\u001b[?2004$p'
const ENABLE_BRACKETED_PASTE = '\u001b[?2004h'
const SNAPSHOT_COLS = 70

const snapshot = (data: string, totalChars: number): TerminalSnapshot => ({
  data,
  total_chars: totalChars,
  cols: SNAPSHOT_COLS,
  rows: 24,
  serialized: true,
  boot_id: 'boot-1',
})

const createHarness = () => {
  const frames = new Map<number, FrameRequestCallback>()
  let nextFrame = 0
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback)
    return nextFrame
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
  const container = Object.assign(new EventTarget(), {
    clientWidth: 1440,
    clientHeight: 820,
    offsetParent: {},
    replaceChildren: vi.fn(),
  }) as unknown as HTMLElement
  const refs: TerminalRefs = {
    sessionsRef: { current: new Map() },
    activeIdRef: { current: null },
    activeWebglSessionRef: { current: null },
    syncActiveSizeRef: { current: null },
    recoveryStatusRef: { current: null },
    kernelBootIdRef: { current: 'boot-1' },
    hydrateActiveRef: { current: null },
    lruClockRef: { current: 0 },
  }
  const histories: Array<{ nodeId: string; resolve: (value: TerminalSnapshot) => void }> = []
  api.terminalHistory.mockImplementation(
    (nodeId: string) =>
      new Promise<TerminalSnapshot>((resolve) => histories.push({ nodeId, resolve }))
  )
  const allSessions = new Set<TerminalSession>()
  let detach: (() => void) | undefined

  return {
    refs,
    histories,
    select(nodeId: string) {
      detach?.()
      refs.activeIdRef.current = nodeId
      detach = attachActiveTerminal({
        nodeId,
        node: null,
        container,
        refs,
        isVisible: () => true,
        getTarget: () => null,
        getPresets: () => undefined,
        getProjectRootDir: () => null,
      })
      const session = refs.sessionsRef.current.get(nodeId)!
      allSessions.add(session)
      return session
    },
    async finishHistory(session: TerminalSession, value: TerminalSnapshot) {
      const index = histories.findIndex((history) => history.nodeId === session.nodeId)
      expect(index).toBeGreaterThanOrEqual(0)
      histories.splice(index, 1)[0]!.resolve(value)
      await Promise.resolve()
      await flushTerm(session.term)
      await flushTerm(session.term)
    },
    flushFrames() {
      for (const [id, callback] of [...frames]) {
        if (frames.delete(id)) callback(0)
      }
    },
    dispose() {
      detach?.()
      for (const session of allSessions) disposeSession(session, refs.activeWebglSessionRef)
    },
  }
}

describe('cached terminal subscriptions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('document', {
      documentElement: {},
      body: { style: { cursor: '' } },
      createElement: () =>
        Object.assign(new EventTarget(), { style: {}, isConnected: false, remove: vi.fn() }),
      querySelector: () => null,
    })
    vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }))
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    )
    vi.spyOn(Terminal.prototype, 'open').mockImplementation(function (this: Terminal) {
      // xterm paste clears the input textarea after emitting onData.
      const core = (this as unknown as { _core: { textarea: unknown } })._core
      core.textarea = Object.assign(new EventTarget(), { value: '', focus: vi.fn() })
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('isolates delayed parser replies and user input while preserving input and paste on revisit', async () => {
    const h = createHarness()
    try {
      const a = h.select('A')
      await h.finishHistory(a, snapshot(`A${ENABLE_BRACKETED_PASTE}`, 1))
      enqueueTerminalWrite(a, { data: '.', endCharOffset: 2 })
      enqueueTerminalWrite(a, { data: MODE_QUERY, endCharOffset: 2 + MODE_QUERY.length })

      const b = h.select('B')
      await h.finishHistory(b, snapshot('B', 1))
      h.flushFrames()
      await flushTerm(a.term)
      a.term.input('汉', true)
      expect(api.terminalInput).not.toHaveBeenCalled()

      enqueueTerminalWrite(b, { data: MODE_QUERY, endCharOffset: 1 + MODE_QUERY.length })
      await flushTerm(b.term)
      expect(api.terminalInput.mock.calls).toEqual([['B', '\u001b[?2004;2$y']])

      expect(h.select('A')).toBe(a)
      a.term.input('during hydration', true)
      await h.finishHistory(a, snapshot(`A.${ENABLE_BRACKETED_PASTE}`, 2 + MODE_QUERY.length))
      a.term.input('字', true)
      a.term.paste('line 1\nline 2')
      expect(api.terminalInput.mock.calls).toEqual([
        ['B', '\u001b[?2004;2$y'],
        ['A', '字'],
        ['A', '\u001b[200~line 1\rline 2\u001b[201~'],
      ])
    } finally {
      h.dispose()
    }
  })

  it('skips repeated idle sync frames on the real write path without losing offsets or output', async () => {
    const IDLE = '\u001b[?2026h\u001b[39m\u001b[49m\u001b[0m\u001b[1;3H\u001b[?25h\u001b[?2026l'
    const h = createHarness()
    try {
      const a = h.select('A')
      await h.finishHistory(a, snapshot('A', 1))
      const write = vi.spyOn(a.term, 'write')
      let offset = 1
      const push = (data: string) => {
        offset += data.length
        enqueueTerminalWrite(a, { data, endCharOffset: offset })
      }
      push(IDLE)
      for (let i = 0; i < 20; i++) push(IDLE)
      h.flushFrames()
      push(`${IDLE}${IDLE}`)
      h.flushFrames()
      expect(write.mock.calls.map(([data]) => data)).toEqual([IDLE])
      expect(a.consumedCharOffset).toBe(offset)
      expect(a.queuedEndOffset).toBe(offset)

      // A replayed (already-consumed) chunk is still deduped by offset, new output always lands.
      enqueueTerminalWrite(a, { data: IDLE, endCharOffset: offset })
      push('new')
      h.flushFrames()
      push(IDLE)
      h.flushFrames()
      expect(write.mock.calls.map(([data]) => data)).toEqual([IDLE, 'new', IDLE])
      await flushTerm(a.term)
      expect(firstLine(a.term)).toBe('A new')
      expect(a.consumedCharOffset).toBe(offset)
    } finally {
      h.dispose()
    }
  })

  it('rejects input from a replaced terminal instance even when its node ID is active', async () => {
    const h = createHarness()
    try {
      const old = h.select('A')
      await h.finishHistory(old, snapshot('old', 3))
      h.refs.sessionsRef.current.delete('A')
      const replacement = h.select('A')
      expect(replacement).not.toBe(old)
      await h.finishHistory(replacement, snapshot('new', 3))
      old.term.input('late', true)
      replacement.term.input('current', true)
      expect(api.terminalInput.mock.calls).toEqual([['A', 'current']])
    } finally {
      h.dispose()
    }
  })

  it.each(['before', 'after'])('rehydrates when old history returns %s revisit', async (order) => {
    const h = createHarness()
    try {
      const a = h.select('A')
      const b = h.select('B')
      await h.finishHistory(b, snapshot('B', 1))
      if (order === 'before') await h.finishHistory(a, snapshot('OLD', 3))

      // A produced "-MID" while unsubscribed. The previous history request predates this gap.
      expect(h.select('A')).toBe(a)
      a.pendingChunks.push({ data: 'ID', endCharOffset: 7 })
      if (order === 'after') await h.finishHistory(a, snapshot('OLD', 3))
      expect(h.histories.map((history) => history.nodeId)).toEqual(['A'])
      expect(a.hydrating).toBe(true)

      // Live frames received during the new request overlap the snapshot and each other.
      a.pendingChunks.push({ data: 'ID!', endCharOffset: 8 }, { data: '!', endCharOffset: 8 })
      await h.finishHistory(a, {
        ...snapshot(`OLD-MID${ENABLE_BRACKETED_PASTE}`, 7),
        kitty_state: {
          main_flags: 7,
          main_stack: [],
          alt_flags: 0,
          alt_stack: [],
          alt_active: false,
        },
      })
      expect(h.histories).toHaveLength(0)
      expect(a.hydrated).toBe(true)
      expect(a.stale).toBe(false)
      expect(a.term.cols).toBe(144)
      expect(a.kitty.flags).toBe(7)
      expect(firstLine(a.term)).toBe('OLD-MID!')
      expect(a.consumedCharOffset).toBe(8)

      // The renderer's Kitty encoder agrees with the restored state; kernel answered the query.
      const parserReply = vi.fn()
      const stop = a.term.onData(parserReply)
      a.term.write('\u001b[?u')
      await flushTerm(a.term)
      expect(parserReply).toHaveBeenCalledExactlyOnceWith('\u001b[?7u')
      expect(api.terminalInput).not.toHaveBeenCalled()
      stop.dispose()

      enqueueTerminalWrite(a, { data: '!', endCharOffset: 8 })
      enqueueTerminalWrite(a, { data: '?', endCharOffset: 9 })
      h.flushFrames()
      await flushTerm(a.term)
      expect(firstLine(a.term)).toBe('OLD-MID!?')
      expect(a.consumedCharOffset).toBe(9)
      expect(a.queuedEndOffset).toBe(9)
    } finally {
      h.dispose()
    }
  })

  it('repulls the new kernel history after an old-boot snapshot returns on revisit', async () => {
    const h = createHarness()
    try {
      const a = h.select('A')
      const b = h.select('B')
      await h.finishHistory(b, snapshot('B', 1))
      h.refs.kernelBootIdRef.current = 'boot-2'

      expect(h.select('A')).toBe(a)
      await h.finishHistory(a, snapshot('\u001b[=7;1uold session', 500_000))
      expect(h.histories.map((history) => history.nodeId)).toEqual(['A'])

      a.pendingChunks.push({ data: 'fresh!', endCharOffset: 6 })
      await h.finishHistory(a, { ...snapshot('fresh', 5), boot_id: 'boot-2', kitty_flags: 0 })
      expect(a.bootId).toBe('boot-2')
      expect(a.kitty.flags).toBe(0)
      expect(firstLine(a.term)).toBe('fresh!')
      expect(a.consumedCharOffset).toBe(6)
      expect(a.queuedEndOffset).toBe(6)
    } finally {
      h.dispose()
    }
  })
})
