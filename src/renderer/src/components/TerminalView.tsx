import { ClipboardAddon } from '@xterm/addon-clipboard'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { WebglAddon } from '@xterm/addon-webgl'
import { type ITheme, Terminal } from '@xterm/xterm'
import { useEffect, useRef } from 'react'
import type { AgentNode } from '../../../shared/types.ts'
import { api } from '../api.ts'

interface PendingChunk {
  data: string
  endOffset: number
}

interface TerminalSession {
  term: Terminal
  fit: FitAddon
  host: HTMLDivElement
  hydrated: boolean
  baseOffset: number
  pending: PendingChunk[]
}

const readTerminalTheme = (): ITheme => {
  const styles = getComputedStyle(document.documentElement)
  const token = (name: string) => styles.getPropertyValue(name).trim() || undefined
  return {
    background: token('--as-bg-terminal'),
    foreground: token('--as-term-fg'),
    cursor: token('--as-term-cursor'),
    selectionBackground: token('--as-term-selection'),
    black: token('--as-term-black'),
    brightBlack: token('--as-term-bright-black'),
    red: token('--as-term-red'),
    brightRed: token('--as-term-red'),
    green: token('--as-term-green'),
    brightGreen: token('--as-term-green'),
    yellow: token('--as-term-yellow'),
    brightYellow: token('--as-term-yellow'),
    blue: token('--as-term-blue'),
    brightBlue: token('--as-term-blue'),
    magenta: token('--as-term-magenta'),
    brightMagenta: token('--as-term-magenta'),
    cyan: token('--as-term-cyan'),
    brightCyan: token('--as-term-cyan'),
    white: token('--as-term-white'),
    brightWhite: token('--as-term-white'),
  }
}

const writeWithDedup = (session: TerminalSession, chunk: PendingChunk) => {
  if (chunk.endOffset <= session.baseOffset) return
  const startOffset = chunk.endOffset - chunk.data.length
  const skip = Math.max(0, session.baseOffset - startOffset)
  session.term.write(chunk.data.slice(skip))
  session.baseOffset = chunk.endOffset
}

export const TerminalView = ({
  nodeId,
  nodes,
  onTerminalData,
}: {
  nodeId: string | null
  nodes: AgentNode[]
  onTerminalData: (
    listener: (nodeId: string, data: string, endOffset: number) => void
  ) => () => void
}) => {
  const containerRef = useRef<HTMLDivElement>(null)
  const sessionsRef = useRef(new Map<string, TerminalSession>())
  const activeIdRef = useRef<string | null>(null)

  useEffect(() => {
    return onTerminalData((id, data, endOffset) => {
      const session = sessionsRef.current.get(id)
      if (!session) return
      if (!session.hydrated) {
        session.pending.push({ data, endOffset })
        return
      }
      writeWithDedup(session, { data, endOffset })
    })
  }, [onTerminalData])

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
  }, [])

  useEffect(() => {
    const validIds = new Set(nodes.map((n) => n.id))
    for (const [id, session] of sessionsRef.current) {
      if (!validIds.has(id)) {
        session.term.dispose()
        session.host.remove()
        sessionsRef.current.delete(id)
      }
    }
  }, [nodes])

  useEffect(() => {
    const container = containerRef.current
    if (!container || !nodeId) return
    activeIdRef.current = nodeId

    let session = sessionsRef.current.get(nodeId)
    if (!session) {
      const term = new Terminal({
        fontFamily: "'SF Mono', 'JetBrains Mono', Menlo, monospace",
        fontSize: 14,
        lineHeight: 1.45,
        cursorBlink: true,
        allowProposedApi: true,
        scrollback: 5000,
        theme: readTerminalTheme(),
      })
      const fit = new FitAddon()
      term.loadAddon(fit)
      term.loadAddon(new ClipboardAddon())
      term.loadAddon(new WebLinksAddon())
      const host = document.createElement('div')
      host.style.width = '100%'
      host.style.height = '100%'
      term.open(host)
      try {
        term.loadAddon(new WebglAddon())
      } catch {
        // Fall back to the canvas/DOM renderer when WebGL is unavailable.
      }
      term.onData((data) => {
        void api.terminalInput(nodeId, data).catch(() => undefined)
      })
      session = { term, fit, host, hydrated: false, baseOffset: 0, pending: [] }
      sessionsRef.current.set(nodeId, session)
    }

    const current = session
    container.replaceChildren(current.host)

    if (!current.hydrated) {
      void api
        .terminalHistory(nodeId)
        .then(({ data, total_chars }) => {
          current.baseOffset = total_chars
          if (data) current.term.write(data)
          current.hydrated = true
          const queued = current.pending
          current.pending = []
          for (const chunk of queued) writeWithDedup(current, chunk)
        })
        .catch(() => {
          current.hydrated = true
        })
    }

    const syncSize = () => {
      if (activeIdRef.current !== nodeId) return
      try {
        current.fit.fit()
        if (current.term.cols > 1 && current.term.rows > 1) {
          void api
            .terminalResize(nodeId, current.term.cols, current.term.rows)
            .catch(() => undefined)
        }
      } catch {
        // Host may be mid-layout.
      }
    }

    const onCompositionStart = () => {
      if (activeIdRef.current === nodeId) {
        void api.terminalComposing(nodeId, true).catch(() => undefined)
      }
    }
    const onCompositionEnd = () => {
      if (activeIdRef.current === nodeId) {
        void api.terminalComposing(nodeId, false).catch(() => undefined)
      }
    }
    container.addEventListener('compositionstart', onCompositionStart, true)
    container.addEventListener('compositionend', onCompositionEnd, true)

    const raf = requestAnimationFrame(() => {
      syncSize()
      current.term.focus()
    })
    const observer = new ResizeObserver(() => syncSize())
    observer.observe(container)

    return () => {
      container.removeEventListener('compositionstart', onCompositionStart, true)
      container.removeEventListener('compositionend', onCompositionEnd, true)
      void api.terminalComposing(nodeId, false).catch(() => undefined)
      cancelAnimationFrame(raf)
      observer.disconnect()
    }
  }, [nodeId])

  return (
    <div
      ref={containerRef}
      className="relative z-0 isolate h-full w-full overflow-hidden bg-terminal"
    />
  )
}
