import { createContext, useCallback, useContext, useState } from 'react'
import { type ChatDisclosure, useChatDisclosure } from './chat-disclosure.ts'

export const ChatNodeScopeContext = createContext<string | null>(null)

/** Keyed rows persist per node in the disclosure store; keyless rows keep local state. */
export const useChatRowDisclosure = (
  key: string | undefined,
  initialOpen = false,
  group?: string
): ChatDisclosure => {
  const nodeId = useContext(ChatNodeScopeContext)
  const isKeyed = key !== undefined
  const stored = useChatDisclosure(isKeyed ? nodeId : null, key ?? '', initialOpen, group)
  const [localOpen, setLocalOpen] = useState(initialOpen)
  const toggleLocal = useCallback(() => setLocalOpen((v) => !v), [])
  if (isKeyed) return stored
  return { open: localOpen, toggle: toggleLocal, setOpen: setLocalOpen }
}
