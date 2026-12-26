import { SerializeAddon } from '@xterm/addon-serialize'
import { Terminal } from '@xterm/headless'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { hydrateTerminalSession } from '../../src/renderer/src/components/terminal-hydration.ts'
import {
  type TerminalBootOffsets,
  takeNewChunkText,
  writeTerminalBatch,
} from '../../src/renderer/src/components/terminal-write-batch.ts'

const mocks = vi.hoisted(() => ({
  terminalHistory: vi.fn(),
  resetTerminalSessionState: vi.fn((session: { term: Terminal }) => session.term.reset()),
  drainPendingChunks: vi.fn(
    (
      session: {
        term: Terminal
        pendingChunks: Array<{ data: string; endCharOffset: number }>
      } & TerminalBootOffsets
    ) => {
      const pending = session.pendingChunks
      session.pendingChunks = []
      for (const chunk of pending) {
        const data = takeNewChunkText(session, chunk)
        if (data) session.term.write(data)
      }
    }
  ),
}))

vi.mock('../../src/renderer/src/api.ts', () => ({
  api: { terminalHistory: mocks.terminalHistory },
}))
vi.mock('../../src/renderer/src/components/terminal-session.ts', () => ({
  resetTerminalSessionState: mocks.resetTerminalSessionState,
  drainPendingChunks: mocks.drainPendingChunks,
}))

const flushTerm = (term: Terminal) =>
  new Promise<void>((resolve) => {
    term.write('', () => resolve())
  })

const visibleLines = (term: Terminal): string[] => {
  const buf = term.buffer.active
  return Array.from({ length: term.rows }, (_, row) =>
    (buf.getLine(buf.baseY + row)?.translateToString(true) ?? '').trimEnd()
  ).filter((line) => line.length > 0)
}

const buildNarrowSnapshot = async (cols: number, rows: number) => {
  const source = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 100 })
  const serialize = new SerializeAddon()
  source.loadAddon(serialize)
  await flushTerm(source)
  source.write(`Working on workspace sync\r\nStatus: ${'x'.repeat(cols - 14)}`)
  await flushTerm(source)
  const data = serialize.serialize()
  serialize.dispose()
  source.dispose()
  return data
}

const STAGE_COLS = 130
const SNAPSHOT_COLS = 70
const ROWS = 12

const createHeadlessSession = () => {
  const term = new Terminal({ cols: 120, rows: ROWS, allowProposedApi: true, scrollback: 100 })
  const session = {
    nodeId: 'n-hydration-order',
    term,
    fit: { proposeDimensions: () => ({ cols: STAGE_COLS, rows: ROWS }), fit: () => {} },
    kitty: { flags: 0, stack: [], mainFlags: 0, mainStack: [], altFlags: 0, altStack: [] },
    hydrated: false,
    hydrating: false,
    bootId: null,
    consumedCharOffset: 0,
    queuedEndOffset: 0,
    pendingChunks: [] as Array<{ data: string; endCharOffset: number }>,
    recoveryResetPending: false,
    shouldDeferReset: null,
  }
  return session
}

describe('hydrateTerminalSession resize ordering', () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it('replaces a startup preview on first output even outside automatic recovery', async () => {
    const session = createHeadlessSession()
    const { term } = session
    mocks.terminalHistory.mockResolvedValueOnce({
      data: 'previous screen\r\nstartup marker\r\n',
      serialized: false,
      startup_preview: true,
      total_chars: 42,
    })
    hydrateTerminalSession({
      session: session as never,
      container: {} as HTMLElement,
      isCurrent: () => true,
      isActive: () => false,
      onHydrated: () => {},
    })
    await vi.waitFor(() => expect(session.hydrated).toBe(true))
    expect(visibleLines(term)).toContain('startup marker')
    const push = (text: string) =>
      writeTerminalBatch(
        session,
        text,
        () => term.reset(),
        (s) => term.write(s)
      )
    push('Ready\r\n')
    await flushTerm(term)
    push('❯ ')
    await flushTerm(term)
    expect(visibleLines(term)).toEqual(['Ready', '❯'])
    expect(session.consumedCharOffset).toBe(42)
    term.dispose()
  })

  it('fits to Stage columns BEFORE draining live Ink cursor-delta chunks from a narrow snapshot', async () => {
    const snapshotData = await buildNarrowSnapshot(SNAPSHOT_COLS, ROWS)
    mocks.terminalHistory.mockResolvedValue({
      data: snapshotData,
      serialized: true,
      cols: SNAPSHOT_COLS,
      rows: ROWS,
      total_chars: 100,
      kitty_flags: 0,
    })

    const session = createHeadlessSession()
    const wideRedraw = `\u001b[1A\r\u001b[2KStatus: ${'y'.repeat(100)}`
    session.pendingChunks.push({ data: wideRedraw, endCharOffset: 100 + wideRedraw.length })

    const colsAtHydrated: number[] = []
    const colsAtDrain: number[] = []
    mocks.drainPendingChunks.mockImplementationOnce((s) => {
      colsAtDrain.push(s.term.cols)
      const pending = s.pendingChunks
      s.pendingChunks = []
      for (const chunk of pending) {
        const data = takeNewChunkText(s, chunk)
        if (data) s.term.write(data)
      }
    })

    hydrateTerminalSession({
      session: session as never,
      container: { clientWidth: 1200, clientHeight: 600 } as HTMLElement,
      isCurrent: () => true,
      isActive: () => true,
      onHydrated: () => {
        colsAtHydrated.push(session.term.cols)
        session.term.resize(STAGE_COLS, ROWS)
      },
    })
    await vi.waitFor(() => expect(session.hydrated).toBe(true))
    await flushTerm(session.term)
    expect(colsAtDrain).toEqual([STAGE_COLS])
    expect(session.term.cols).toBe(STAGE_COLS)
    const lines = visibleLines(session.term)
    expect(lines.some((line) => line === `Status: ${'y'.repeat(100)}`)).toBe(true)
    session.term.dispose()
  })

  it('demonstrates why draining before fitting corrupts wide Ink cursor deltas (old order)', async () => {
    const term = new Terminal({
      cols: SNAPSHOT_COLS,
      rows: ROWS,
      allowProposedApi: true,
      scrollback: 100,
    })
    await flushTerm(term)
    term.write(`Working on workspace sync\r\nStatus: ${'x'.repeat(SNAPSHOT_COLS - 14)}`)
    await flushTerm(term)

    // Old order: replay live cursor delta while still at snapshot.cols=70, then reflow to 130.
    term.write(`\u001b[1A\r\u001b[2KStatus: ${'y'.repeat(100)}`)
    await flushTerm(term)
    term.resize(STAGE_COLS, ROWS)
    await flushTerm(term)

    const lines = visibleLines(term)
    expect(lines.some((line) => line === `Status: ${'y'.repeat(100)}`)).toBe(false)
    term.dispose()
  })
})
