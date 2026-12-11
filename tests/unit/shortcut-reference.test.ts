import { describe, expect, it } from 'vitest'
import { SHORTCUT_REFERENCE_GROUPS } from '../../src/shared/keyboard-shortcuts.ts'

const allItems = SHORTCUT_REFERENCE_GROUPS.flatMap((group) =>
  group.items.map((item) => ({ groupId: group.id, ...item }))
)

describe('shared/keyboard-shortcuts: settings shortcut reference registry', () => {
  it('exposes workbench, line-editing, and agent CLI groups with unique non-empty entries', () => {
    const groupIds = SHORTCUT_REFERENCE_GROUPS.map((group) => group.id)
    expect(groupIds).toEqual(expect.arrayContaining(['studio', 'editing', 'agent-tui']))
    expect(new Set(groupIds).size).toBe(groupIds.length)

    const itemIds = new Set<string>()
    for (const group of SHORTCUT_REFERENCE_GROUPS) {
      expect(group.title.trim().length).toBeGreaterThan(0)
      expect(group.items.length).toBeGreaterThanOrEqual(3)
      for (const item of group.items) {
        expect(item.id.trim()).toBe(item.id)
        expect(itemIds.has(item.id)).toBe(false)
        itemIds.add(item.id)
        expect(item.description.trim().length).toBeGreaterThan(0)
        expect(item.keys.darwin.trim().length).toBeGreaterThan(0)
        expect(item.keys.win32.trim().length).toBeGreaterThan(0)
      }
    }
  })

  it('documents the core Studio and CLI shortcuts on both macOS and Windows', () => {
    const byId = new Map(allItems.map((item) => [item.id, item]))
    expect(byId.get('open-settings')?.keys.darwin).toContain('⌘')
    expect(byId.get('open-settings')?.keys.win32).toContain('Ctrl + ,')
    expect(byId.get('send-now')?.keys.darwin).toContain('Ctrl + S')
    expect(byId.get('send-now')?.keys.win32).toContain('Ctrl + Enter')
    expect(byId.get('newline')?.keys.darwin).toContain('Shift + Enter')
    expect(byId.get('cycle-mode')?.keys.win32).toContain('Shift + Tab')
    expect(byId.get('paste')?.keys.darwin).toContain('⌘ V')
  })

  it('contains only printable, vendor-neutral display text (no raw escapes or internal URLs)', () => {
    for (const group of SHORTCUT_REFERENCE_GROUPS) {
      for (const item of group.items) {
        const text = `${group.title} ${item.description} ${item.keys.darwin} ${item.keys.win32}`
        const printable = Array.from(text).every((ch) => {
          const code = ch.codePointAt(0) ?? 0
          return code > 0x1f && code !== 0x7f
        })
        expect(printable).toBe(true)
        expect(text).not.toMatch(/https?:\/\//i)
        expect(text).not.toMatch(/msh\.team|recode/i)
      }
    }
  })
})
