import { Terminal as XTerm } from '@xterm/xterm'
import { AlertTriangle, Check, ChevronDown, ExternalLink, Maximize2, Minimize2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Button, cn, IconButton } from '@/ui'
import type { NodeInteractionState } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import { canFocusWorkspaceElement, hasOpenWorkspacePopup } from '../../view-focus.ts'
import { TERMINAL_FONT_FAMILY } from '../terminal-font.ts'
import { readTerminalTheme } from '../terminal-session.ts'
import { CHAT_COLUMN_CLASS } from './chat-layout.ts'

const keyEventToPtyData = (event: React.KeyboardEvent<HTMLDivElement>): string | null => {
  const ctrl = event.ctrlKey && !event.metaKey && !event.altKey
  if (ctrl && event.key.length === 1) {
    const code = event.key.toUpperCase().charCodeAt(0)
    if (code >= 64 && code <= 95) return String.fromCharCode(code - 64)
  }
  if (event.metaKey || (event.ctrlKey && event.altKey)) return null
  switch (event.key) {
    case 'Enter':
      return '\r'
    case 'Backspace':
      return '\x7f'
    case 'Tab':
      return event.shiftKey ? '\x1b[Z' : '\t'
    case 'Escape':
      return '\x1b'
    case 'ArrowUp':
      return '\x1b[A'
    case 'ArrowDown':
      return '\x1b[B'
    case 'ArrowRight':
      return '\x1b[C'
    case 'ArrowLeft':
      return '\x1b[D'
    default:
      return !ctrl && event.key.length === 1 ? event.key : null
  }
}

const isTypingElsewhere = (): boolean => {
  const el = document.activeElement
  if (!el) return false
  const tag = el.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || (el as HTMLElement).isContentEditable
}

const useTakeoverMirror = (
  nodeId: string,
  active: boolean,
  hostRef: React.RefObject<HTMLDivElement | null>,
  scrollRef: React.RefObject<HTMLDivElement | null>
) => {
  useEffect(() => {
    const host = hostRef.current
    if (!active || !host) return
    let disposed = false
    let hydrated = false
    const buffered: string[] = []
    const term = new XTerm({
      cols: 80,
      rows: 24,
      disableStdin: true,
      cursorBlink: false,
      scrollback: 120,
      fontSize: 12,
      fontFamily: TERMINAL_FONT_FAMILY,
      theme: readTerminalTheme(),
    })
    term.open(host)
    const scrollToBottom = () => {
      const scroller = scrollRef.current
      if (scroller) scroller.scrollTop = scroller.scrollHeight
    }
    const unsubscribe = api.onEvent((event) => {
      if (event.type !== 'terminal' || event.node_id !== nodeId) return
      if (!hydrated) {
        buffered.push(event.data)
        return
      }
      term.write(event.data, scrollToBottom)
    })
    void api
      .terminalHistory(nodeId)
      .then((snapshot) => {
        if (disposed) return
        const cols = snapshot.cols && snapshot.cols >= 2 ? snapshot.cols : 80
        const rows = snapshot.rows && snapshot.rows >= 2 ? snapshot.rows : 24
        term.resize(cols, rows)
        const initial =
          typeof snapshot.serialized === 'string' && snapshot.serialized
            ? snapshot.serialized
            : (snapshot.data ?? '')
        term.write(initial, () => {
          if (disposed) return
          hydrated = true
          for (const chunk of buffered) term.write(chunk)
          buffered.length = 0
          scrollToBottom()
        })
      })
      .catch(() => {
        hydrated = true
      })
    return () => {
      disposed = true
      unsubscribe()
      term.dispose()
    }
  }, [active, hostRef, nodeId, scrollRef])
}

interface ChatTakeoverCardProps {
  nodeId: string
  interaction: NodeInteractionState | undefined
  onOpenTerminal: () => void
  onResolved: () => void
}

const useTakeoverResolution = (
  interactionId: string | null,
  setDismissedId: (id: string | null) => void,
  onResolved: () => void
) => {
  const [justResolved, setJustResolved] = useState(false)
  const seenInteractionIdRef = useRef<string | null>(null)
  useEffect(() => {
    if (interactionId && interactionId !== seenInteractionIdRef.current) {
      seenInteractionIdRef.current = interactionId
      setJustResolved(false)
      return
    }
    if (!interactionId && seenInteractionIdRef.current) {
      seenInteractionIdRef.current = null
      setDismissedId(null)
      setJustResolved(true)
      const focusAtResolution = document.activeElement
      let focusMoved = false
      const onFocusIn = () => {
        focusMoved = true
      }
      document.addEventListener('focusin', onFocusIn, { once: true })
      const timer = window.setTimeout(() => {
        document.removeEventListener('focusin', onFocusIn)
        setJustResolved(false)
        if (
          !focusMoved &&
          (!focusAtResolution || focusAtResolution === document.body) &&
          document.activeElement === focusAtResolution &&
          document.hasFocus() &&
          !hasOpenWorkspacePopup()
        )
          onResolved()
      }, 1500)
      return () => {
        window.clearTimeout(timer)
        document.removeEventListener('focusin', onFocusIn)
      }
    }
  }, [interactionId, onResolved, setDismissedId])
  return justResolved
}

const useFocusTakeover = (
  interactionId: string | null,
  focusRef: React.RefObject<HTMLDivElement | null>
) => {
  useEffect(() => {
    if (!interactionId) return
    const previous = document.activeElement
    const frame = requestAnimationFrame(() => {
      const target = focusRef.current
      if (
        previous === document.activeElement &&
        !isTypingElsewhere() &&
        !hasOpenWorkspacePopup() &&
        canFocusWorkspaceElement(target)
      )
        target.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [interactionId, focusRef])
}

export const ChatTakeoverCard = ({
  nodeId,
  interaction,
  onOpenTerminal,
  onResolved,
}: ChatTakeoverCardProps) => {
  const [dismissedId, setDismissedId] = useState<string | null>(null)
  const [tall, setTall] = useState(false)
  const hostRef = useRef<HTMLDivElement | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const focusRef = useRef<HTMLDivElement | null>(null)
  const interactionId = interaction?.id ?? null
  const collapsed = !interaction || dismissedId === interactionId
  const justResolved = useTakeoverResolution(interactionId, setDismissedId, onResolved)
  useTakeoverMirror(nodeId, !collapsed, hostRef, scrollRef)
  useFocusTakeover(collapsed ? null : interactionId, focusRef)

  if (!interaction && !justResolved) return null

  if (justResolved && !interaction) {
    return (
      <div
        className={`${CHAT_COLUMN_CLASS} mb-2 flex items-center gap-2 rounded-[var(--as-radius-md)] border border-line bg-panel px-3.5 py-2 text-[12.5px] text-success`}
      >
        <Check size={14} aria-hidden="true" />
        交互已处理
      </div>
    )
  }

  if (!interaction) return null

  if (collapsed) {
    return (
      <div
        className={`${CHAT_COLUMN_CLASS} mb-2 flex flex-wrap items-center justify-between gap-2 rounded-as-md border border-warning/50 bg-panel px-3.5 py-1.5 text-[12.5px]`}
      >
        <span className="flex min-w-0 items-center gap-2 truncate text-warning">
          <AlertTriangle size={14} aria-hidden="true" className="shrink-0" />
          <span className="truncate">{interaction.label || 'Agent 正在等待确认'}</span>
        </span>
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          <Button size="sm" variant="ghost" onClick={() => setDismissedId(null)}>
            展开处理
          </Button>
          <Button size="sm" variant="secondary" onClick={onOpenTerminal}>
            在完整终端中处理
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div
      className={`${CHAT_COLUMN_CLASS} mb-2 overflow-hidden rounded-[var(--as-radius-md)] border border-warning/60 bg-panel shadow-popover`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-warning/30 bg-warning/10 px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2 text-[12.5px] font-medium text-warning">
          <AlertTriangle size={14} aria-hidden="true" className="shrink-0" />
          <span className="truncate">{interaction.label || 'Agent 正在等待你的按键确认'}</span>
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          <Button size="sm" variant="secondary" onClick={onOpenTerminal}>
            <ExternalLink />
            在完整终端中处理
          </Button>
          <IconButton
            size="xs"
            tooltip={tall ? '收起高度' : '展开更高'}
            aria-label={tall ? '收起高度' : '展开更高'}
            onClick={() => setTall((v) => !v)}
          >
            {tall ? <Minimize2 /> : <Maximize2 />}
          </IconButton>
          <Button size="sm" variant="ghost" onClick={() => setDismissedId(interaction.id)}>
            <ChevronDown />
            稍后处理
          </Button>
        </div>
      </div>
      <div
        ref={focusRef}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: read-only terminal mirror forwards keystrokes to the PTY via terminalInput
        tabIndex={0}
        role="application"
        aria-label="交互终端镜像，直接按键回复 Agent"
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return
          const data = keyEventToPtyData(event)
          if (!data) return
          event.preventDefault()
          void api.terminalInput(nodeId, data).catch(() => undefined)
        }}
        onPaste={(event) => {
          const text = event.clipboardData.getData('text/plain')
          if (!text) return
          event.preventDefault()
          void api.terminalInput(nodeId, text).catch(() => undefined)
        }}
        className="cursor-text outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-inset"
      >
        <div
          ref={scrollRef}
          className={cn(
            'as-scroll overflow-auto bg-terminal px-2 py-1.5',
            tall ? 'h-[min(340px,45vh)] @max-[340px]/chat:max-h-[36vh]' : 'h-[min(180px,30vh)]'
          )}
        >
          <div ref={hostRef} data-chat-takeover="" className="w-fit min-w-full" />
        </div>
      </div>
    </div>
  )
}
