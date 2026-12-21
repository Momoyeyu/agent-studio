import { describe, expect, it } from 'vitest'
import { scrollRowIntoView } from '../../src/renderer/src/scroll-row-into-view.ts'

describe('scrollRowIntoView', () => {
  it.each([
    [115, 145, 80],
    [70, 95, 49],
    [183, 217, 96],
  ])('reveals row %i–%i with the smallest list scroll, to %i', (top, bottom, scrollTop) => {
    const list = {
      clientHeight: 100,
      clientTop: 1,
      scrollTop: 80,
      getBoundingClientRect: () => ({ top: 100 }),
    } as Parameters<typeof scrollRowIntoView>[0]
    const row = { getBoundingClientRect: () => ({ top, bottom }) } as Parameters<
      typeof scrollRowIntoView
    >[1]
    scrollRowIntoView(list, row)
    expect(list.scrollTop).toBe(scrollTop)
  })
})
