import { useEffect, useMemo, useState } from 'react'
import { api } from '../../api.ts'
import { formatFallbackScreen } from './chat-fallback-screen.ts'

const LEGACY_POLL_MS = 2_500

export const ChatFallbackScreen = ({
  nodeId,
  screen,
}: {
  nodeId: string
  screen: string | null
}) => {
  const [legacyTail, setLegacyTail] = useState<string | null>(null)

  useEffect(() => {
    if (screen !== null) return
    let active = true
    const refresh = () => {
      void api
        .terminalHistory(nodeId)
        .then((snapshot) => {
          if (active) setLegacyTail(snapshot.data ?? '')
        })
        .catch(() => {
          if (active) setLegacyTail('')
        })
    }
    refresh()
    const timer = setInterval(refresh, LEGACY_POLL_MS)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [nodeId, screen])

  const text = useMemo(() => formatFallbackScreen(screen ?? legacyTail ?? ''), [screen, legacyTail])
  return (
    <pre className="as-scroll overflow-x-auto rounded-[var(--as-radius-md)] border border-line bg-terminal p-3.5 font-mono text-[12px] leading-relaxed whitespace-pre text-muted select-text">
      {text || '暂无终端输出'}
    </pre>
  )
}
