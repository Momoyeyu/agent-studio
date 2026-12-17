import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearChatDisclosures,
  getChatDisclosures,
  MAX_CHAT_DISCLOSURE_SCOPES,
  MAX_CHAT_DISCLOSURES,
  readChatDisclosure,
  subscribeChatDisclosures,
  writeChatDisclosure,
} from '../../src/renderer/src/components/chat/chat-disclosure.ts'

const nodeIdAt = (index: number): string => `n-${String(index).padStart(4, '0')}`

const fillScopes = (count: number, startIndex = 0) => {
  for (let i = 0; i < count; i += 1) {
    writeChatDisclosure(nodeIdAt(startIndex + i), 'process:t1', true)
  }
}

describe('chat-disclosure scope LRU bound', () => {
  beforeEach(() => {
    clearChatDisclosures()
  })

  afterEach(() => {
    clearChatDisclosures()
  })

  it('evicts the least recently used scope beyond MAX_CHAT_DISCLOSURE_SCOPES while keeping the active scope', () => {
    fillScopes(MAX_CHAT_DISCLOSURE_SCOPES)

    const overflow = nodeIdAt(MAX_CHAT_DISCLOSURE_SCOPES)
    writeChatDisclosure(overflow, 'process:t9', true)

    expect(readChatDisclosure(nodeIdAt(0), 'process:t1')).toBeUndefined()
    expect(readChatDisclosure(nodeIdAt(1), 'process:t1')).toBe(true)
    expect(readChatDisclosure(overflow, 'process:t9')).toBe(true)
  })

  it('refreshes LRU order on writes so recently toggled nodes survive eviction', () => {
    fillScopes(MAX_CHAT_DISCLOSURE_SCOPES)
    writeChatDisclosure(nodeIdAt(0), 'process:t2', true)

    writeChatDisclosure(nodeIdAt(MAX_CHAT_DISCLOSURE_SCOPES), 'process:t1', true)

    expect(readChatDisclosure(nodeIdAt(0), 'process:t1')).toBe(true)
    expect(readChatDisclosure(nodeIdAt(0), 'process:t2')).toBe(true)
    expect(readChatDisclosure(nodeIdAt(1), 'process:t1')).toBeUndefined()
    expect(readChatDisclosure(nodeIdAt(2), 'process:t1')).toBe(true)
  })

  it('refreshes LRU order on reads so the node currently being viewed is not evicted', () => {
    fillScopes(MAX_CHAT_DISCLOSURE_SCOPES)
    expect(readChatDisclosure(nodeIdAt(0), 'process:t1')).toBe(true)

    writeChatDisclosure(nodeIdAt(MAX_CHAT_DISCLOSURE_SCOPES), 'process:t1', true)

    expect(readChatDisclosure(nodeIdAt(0), 'process:t1')).toBe(true)
    expect(readChatDisclosure(nodeIdAt(1), 'process:t1')).toBeUndefined()
  })

  it('never evicts the default scope even when it is the oldest entry', () => {
    writeChatDisclosure(null, 'process:default', true)
    fillScopes(MAX_CHAT_DISCLOSURE_SCOPES + 5)

    expect(readChatDisclosure(undefined, 'process:default')).toBe(true)
    expect(readChatDisclosure('', 'process:default')).toBe(true)
    expect(readChatDisclosure(nodeIdAt(0), 'process:t1')).toBeUndefined()
    expect(readChatDisclosure(nodeIdAt(MAX_CHAT_DISCLOSURE_SCOPES + 4), 'process:t1')).toBe(true)
  })

  it('keeps the per-scope key cap and clearChatDisclosures semantics intact', () => {
    for (let i = 0; i < MAX_CHAT_DISCLOSURES + 3; i += 1) {
      writeChatDisclosure('n-a', `process:${i}`, true)
    }
    expect(getChatDisclosures('n-a').size).toBe(MAX_CHAT_DISCLOSURES)
    expect(readChatDisclosure('n-a', 'process:0')).toBeUndefined()
    expect(readChatDisclosure('n-a', `process:${MAX_CHAT_DISCLOSURES + 2}`)).toBe(true)

    writeChatDisclosure('n-b', 'process:t1', true)
    const listener = vi.fn()
    const unsubscribe = subscribeChatDisclosures(listener)

    clearChatDisclosures('n-a')
    expect(readChatDisclosure('n-a', `process:${MAX_CHAT_DISCLOSURES + 2}`)).toBeUndefined()
    expect(readChatDisclosure('n-b', 'process:t1')).toBe(true)
    expect(listener).toHaveBeenCalledTimes(1)

    clearChatDisclosures('n-missing')
    expect(listener).toHaveBeenCalledTimes(1)

    clearChatDisclosures()
    expect(readChatDisclosure('n-b', 'process:t1')).toBeUndefined()
    expect(listener).toHaveBeenCalledTimes(2)

    clearChatDisclosures()
    expect(listener).toHaveBeenCalledTimes(2)
    unsubscribe()
  })
})
