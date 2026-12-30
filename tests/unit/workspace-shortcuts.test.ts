import { describe, expect, it } from 'vitest'
import {
  isEditableOrTerminalTarget,
  resolveWorkspaceShortcut,
  shouldRestoreReportsOverlayOnEscape,
  voiceInputShortcutLabel,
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

  it('toggles voice dictation on Cmd/Ctrl+Shift+M only while Chat is active', () => {
    const macChat = { platform: 'darwin', targetEditable: true, chatActive: true }
    const winChat = { platform: 'win32', targetEditable: true, chatActive: true }
    const linuxChat = { platform: 'linux', targetEditable: true, chatActive: true }

    expect(
      resolveWorkspaceShortcut(keyEvent('M', { metaKey: true, shiftKey: true }), macChat)
    ).toBe('toggle-voice-input')
    expect(
      resolveWorkspaceShortcut(keyEvent('m', { ctrlKey: true, shiftKey: true }), winChat)
    ).toBe('toggle-voice-input')
    expect(
      resolveWorkspaceShortcut(keyEvent('M', { ctrlKey: true, shiftKey: true }), linuxChat)
    ).toBe('toggle-voice-input')
    expect(
      resolveWorkspaceShortcut(
        keyEvent('Unidentified', { code: 'KeyM', metaKey: true, shiftKey: true }),
        macChat
      )
    ).toBe('toggle-voice-input')

    expect(
      resolveWorkspaceShortcut(keyEvent('M', { metaKey: true, shiftKey: true }), {
        platform: 'darwin',
        targetEditable: true,
      })
    ).toBeNull()
    expect(
      resolveWorkspaceShortcut(keyEvent('M', { metaKey: true, shiftKey: true }), {
        ...macChat,
        chatActive: false,
      })
    ).toBeNull()
  })

  it('guards the voice chord against overlays, key repeat, IME, and wrong modifiers', () => {
    const macChat = { platform: 'darwin', targetEditable: true, chatActive: true }
    const chord = keyEvent('M', { metaKey: true, shiftKey: true })

    expect(resolveWorkspaceShortcut(chord, { ...macChat, overlayOpen: true })).toBeNull()
    expect(resolveWorkspaceShortcut({ ...chord, repeat: true }, macChat)).toBeNull()
    expect(resolveWorkspaceShortcut({ ...chord, isComposing: true }, macChat)).toBeNull()
    expect(resolveWorkspaceShortcut({ ...chord, keyCode: 229 }, macChat)).toBeNull()
    expect(
      resolveWorkspaceShortcut(keyEvent('Process', { metaKey: true, shiftKey: true }), macChat)
    ).toBeNull()
    expect(resolveWorkspaceShortcut({ ...chord, type: 'keyup' }, macChat)).toBeNull()

    expect(resolveWorkspaceShortcut(keyEvent('m', { metaKey: true }), macChat)).toBeNull()
    expect(
      resolveWorkspaceShortcut(keyEvent('m', { ctrlKey: true }), {
        ...macChat,
        platform: 'win32',
      })
    ).toBeNull()
    expect(
      resolveWorkspaceShortcut(
        keyEvent('M', { metaKey: true, shiftKey: true, altKey: true }),
        macChat
      )
    ).toBeNull()
    expect(
      resolveWorkspaceShortcut(
        keyEvent('M', { metaKey: true, ctrlKey: true, shiftKey: true }),
        macChat
      )
    ).toBeNull()
    expect(
      resolveWorkspaceShortcut(keyEvent('M', { ctrlKey: true, shiftKey: true }), macChat)
    ).toBeNull()
    expect(
      resolveWorkspaceShortcut(keyEvent('M', { metaKey: true, shiftKey: true }), {
        ...macChat,
        platform: 'win32',
      })
    ).toBeNull()
  })

  it('consults the DOM only for the shortcut that needs it', () => {
    let overlayReads = 0
    let targetReads = 0
    const context = {
      platform: 'darwin',
      chatActive: true,
      get overlayOpen() {
        overlayReads++
        return false
      },
      get targetEditable() {
        targetReads++
        return false
      },
    }
    for (const key of ['a', '中', 'Enter', 'Shift'])
      resolveWorkspaceShortcut(keyEvent(key), context)
    resolveWorkspaceShortcut(keyEvent('K', { metaKey: true, shiftKey: true }), context)
    resolveWorkspaceShortcut(
      keyEvent('M', { metaKey: true, shiftKey: true, repeat: true }),
      context
    )
    expect([overlayReads, targetReads]).toEqual([0, 0])
    expect(
      resolveWorkspaceShortcut(keyEvent('M', { metaKey: true, shiftKey: true }), context)
    ).toBe('toggle-voice-input')
    expect([overlayReads, targetReads]).toEqual([1, 0])
    expect(resolveWorkspaceShortcut(keyEvent('/'), context)).toBe('search-agents')
    expect([overlayReads, targetReads]).toEqual([1, 1])
  })

  it('formats the voice shortcut hint per platform', () => {
    expect(voiceInputShortcutLabel('darwin')).toBe('⌘⇧M')
    expect(voiceInputShortcutLabel('win32')).toBe('Ctrl+Shift+M')
    expect(voiceInputShortcutLabel('linux')).toBe('Ctrl+Shift+M')
    expect(voiceInputShortcutLabel(undefined)).toBe('Ctrl+Shift+M')
  })
})
