import { describe, expect, it } from 'vitest'
import { nextComboboxActiveIndex } from '../../src/ui/combobox-navigation.ts'

describe('nextComboboxActiveIndex', () => {
  it('enters at the first item on ArrowDown and the last item on ArrowUp when nothing is active', () => {
    expect(nextComboboxActiveIndex(-1, 1, 5)).toBe(0)
    expect(nextComboboxActiveIndex(-1, -1, 5)).toBe(4)
    expect(nextComboboxActiveIndex(-1, -1, 2)).toBe(1)
    expect(nextComboboxActiveIndex(-1, -1, 1)).toBe(0)
  })

  it('wraps around both ends of the list', () => {
    expect(nextComboboxActiveIndex(0, -1, 3)).toBe(2)
    expect(nextComboboxActiveIndex(2, 1, 3)).toBe(0)
    expect(nextComboboxActiveIndex(1, 1, 3)).toBe(2)
    expect(nextComboboxActiveIndex(1, -1, 3)).toBe(0)
  })

  it('re-enters bounds when the list shrinks after filtering and handles empty lists', () => {
    expect(nextComboboxActiveIndex(4, -1, 2)).toBe(1)
    expect(nextComboboxActiveIndex(4, 1, 2)).toBe(0)
    expect(nextComboboxActiveIndex(-1, 1, 0)).toBe(-1)
    expect(nextComboboxActiveIndex(0, -1, 0)).toBe(-1)
  })
})
