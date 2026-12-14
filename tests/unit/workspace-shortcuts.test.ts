import { describe, expect, it } from 'vitest'
import {
  isEditableOrTerminalTarget,
  resolveWorkspaceShortcut,
  shouldRestoreReportsOverlayOnEscape,
} from '../../src/renderer/src/components/workspace-shortcuts.ts'

const keyEvent = (
  key: string,
  mods: Partial<Parameters<typeof resolveWorkspaceShortcut>[0]> = {}
) => ({
  key,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  ...mods,
})

describe('workspace-shortcuts', () => {
  it('resolves sidebar and reports toggles per platform with strict modifiers', () => {
    const mac = { platform: 'darwin', targetEditable: false }
    const win = { platform: 'win32', targetEditable: false }

    expect(resolveWorkspaceShortcut(keyEvent('b', { metaKey: true }), mac)).toBe('toggle-sidebar')
    expect(resolveWorkspaceShortcut(keyEvent('.', { metaKey: true }), mac)).toBe('toggle-reports')
    expect(resolveWorkspaceShortcut(keyEvent('B', { ctrlKey: true, shiftKey: true }), win)).toBe(
      'toggle-sidebar'
    )
    expect(
      resolveWorkspaceShortcut(
        keyEvent('>', { code: 'Period', ctrlKey: true, shiftKey: true }),
        win
      )
    ).toBe('toggle-reports')
  })

  it('never intercepts bare terminal control keys', () => {
    for (const platform of ['darwin', 'win32', 'linux']) {
      const opts = { platform, targetEditable: false }
      expect(resolveWorkspaceShortcut(keyEvent('f', { ctrlKey: true }), opts)).toBeNull()
      expect(resolveWorkspaceShortcut(keyEvent('f', { metaKey: true }), opts)).toBeNull()
      expect(resolveWorkspaceShortcut(keyEvent('b', { ctrlKey: true }), opts)).toBeNull()
      expect(resolveWorkspaceShortcut(keyEvent('.', { ctrlKey: true }), opts)).toBeNull()
      expect(resolveWorkspaceShortcut(keyEvent('[', { ctrlKey: true }), opts)).toBeNull()
      expect(resolveWorkspaceShortcut(keyEvent('\\', { ctrlKey: true }), opts)).toBeNull()
      expect(resolveWorkspaceShortcut(keyEvent('r', { ctrlKey: true }), opts)).toBeNull()
      expect(
        resolveWorkspaceShortcut(keyEvent('b', { metaKey: true, shiftKey: true }), opts)
      ).toBeNull()
      expect(
        resolveWorkspaceShortcut(keyEvent('b', { ctrlKey: true, shiftKey: true }), {
          ...opts,
          platform: 'darwin',
        })
      ).toBeNull()
    }
  })

  it('focuses agent search via Cmd/Ctrl+Shift+F or slash outside editable targets', () => {
    expect(
      resolveWorkspaceShortcut(keyEvent('F', { metaKey: true, shiftKey: true }), {
        platform: 'darwin',
        targetEditable: true,
      })
    ).toBe('search-agents')
    expect(
      resolveWorkspaceShortcut(keyEvent('F', { ctrlKey: true, shiftKey: true }), {
        platform: 'linux',
        targetEditable: true,
      })
    ).toBe('search-agents')
    expect(
      resolveWorkspaceShortcut(keyEvent('/'), { platform: 'darwin', targetEditable: false })
    ).toBe('search-agents')
    expect(
      resolveWorkspaceShortcut(keyEvent('/'), { platform: 'darwin', targetEditable: true })
    ).toBeNull()
  })

  it('ignores IME composition events and detects editable/terminal targets', () => {
    expect(
      resolveWorkspaceShortcut(keyEvent('/', { isComposing: true }), {
        platform: 'darwin',
        targetEditable: false,
      })
    ).toBeNull()
    expect(
      resolveWorkspaceShortcut(keyEvent('Process', { keyCode: 229 }), {
        platform: 'darwin',
        targetEditable: false,
      })
    ).toBeNull()

    expect(isEditableOrTerminalTarget({ tagName: 'INPUT' })).toBe(true)
    expect(isEditableOrTerminalTarget({ tagName: 'TEXTAREA' })).toBe(true)
    expect(isEditableOrTerminalTarget({ tagName: 'DIV', isContentEditable: true })).toBe(true)
    expect(
      isEditableOrTerminalTarget({
        tagName: 'TEXTAREA',
        parentElement: {
          tagName: 'DIV',
          closest: (s: string) => (s.includes('.xterm') ? {} : null),
        },
      })
    ).toBe(true)
    expect(isEditableOrTerminalTarget({ tagName: 'BUTTON' })).toBe(false)
  })

  it('restores overlay on Escape outside inputs and dialogs', () => {
    expect(shouldRestoreReportsOverlayOnEscape({ key: 'Escape' }, { tagName: 'BODY' })).toBe(true)
    expect(shouldRestoreReportsOverlayOnEscape({ key: 'Escape' }, { tagName: 'INPUT' })).toBe(false)
    expect(
      shouldRestoreReportsOverlayOnEscape({ key: 'Escape', isComposing: true }, { tagName: 'BODY' })
    ).toBe(false)
    expect(shouldRestoreReportsOverlayOnEscape({ key: 'a' }, { tagName: 'BODY' })).toBe(false)
  })
})
