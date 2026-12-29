import type { IBuffer, Terminal } from '@xterm/xterm'
import type { StudioEvent, TerminalSnapshot } from '../../../../shared/types.ts'
import { syncTerminalBootId, takeNewChunkText } from '../terminal-write-batch.ts'

type Output = Extract<StudioEvent, { type: 'terminal' }>

// Native PTY rows must stay fixed for cursor-addressed TUIs. Follow the last painted row,
// including a trailing input line, rather than the unused bottom of the terminal grid.
export const takeoverContentRows = (buffer: IBuffer, rows: number): number => {
  const cursor = buffer.baseY + buffer.cursorY - buffer.viewportY
  for (let row = rows - 1; row >= 0; row--) {
    const line = buffer.getLine(buffer.viewportY + row)
    if (line?.translateToString(true).trim()) return Math.min(rows, row + (cursor > row ? 2 : 1))
  }
  return 0
}

export const followTakeoverOutput = (term: Terminal, scroller: HTMLElement) => {
  const screen = term.element?.querySelector('.xterm-screen')
  const reveal = () => {
    if (!screen || scroller.scrollHeight <= scroller.clientHeight) return
    const rect = screen.getBoundingClientRect()
    const rowHeight = rect.height / term.rows
    const top = rect.top - scroller.getBoundingClientRect().top + scroller.scrollTop
    const rows = takeoverContentRows(term.buffer.active, term.rows)
    scroller.scrollTop = Math.max(0, top + (rows + 0.5) * rowHeight - scroller.clientHeight)
  }
  const observer = new ResizeObserver(reveal)
  observer.observe(scroller)
  const listener = term.onWriteParsed(reveal)
  return () => {
    observer.disconnect()
    listener.dispose()
  }
}

// History and real-time output overlap while the snapshot is in flight. Use the same
// monotonic character offsets as the main terminal, including on a kernel restart.
export const createTakeoverOutput = (write: (data: string) => void) => {
  const offsets = { bootId: null as string | null, consumedCharOffset: 0, queuedEndOffset: 0 }
  let pending: Output[] | null = []
  const consume = (event: Output) => {
    syncTerminalBootId(offsets, event.boot_id)
    return takeNewChunkText(offsets, { data: event.data, endCharOffset: event.end_offset })
  }
  return {
    append: (event: Output) => {
      if (pending) return void pending.push(event)
      const text = consume(event)
      if (text) write(text)
    },
    hydrate: (snapshot?: TerminalSnapshot) => {
      if (!pending) return
      offsets.bootId = snapshot?.boot_id ?? null
      offsets.queuedEndOffset = snapshot?.total_chars ?? 0
      const tail = pending
        .filter(
          (event) => !snapshot?.boot_id || !event.boot_id || event.boot_id === snapshot.boot_id
        )
        .map(consume)
        .join('')
      pending = null
      const text = (snapshot?.data ?? '') + tail
      if (text) write(text)
    },
  }
}
