import { describe, expect, it } from 'vitest'
import { shouldAutoFillEarlier } from '../../src/renderer/src/components/chat/use-chat-history.ts'

describe('shouldAutoFillEarlier', () => {
  it('retries an empty first tail within the page budget', () => {
    expect(shouldAutoFillEarlier({ remaining: 3, first: undefined }, undefined)).toBe(true)
    expect(shouldAutoFillEarlier({ remaining: 1, first: undefined }, undefined)).toBe(true)
    expect(shouldAutoFillEarlier({ remaining: 0, first: undefined }, undefined)).toBe(false)
  })

  it('fetches again only when a page actually prepended a new first row', () => {
    expect(shouldAutoFillEarlier({ remaining: 2, first: 'a' }, 'a')).toBe(false)
    expect(shouldAutoFillEarlier({ remaining: 2, first: 'a' }, 'b')).toBe(true)
    expect(shouldAutoFillEarlier({ remaining: 0, first: 'a' }, 'b')).toBe(false)
  })
})
