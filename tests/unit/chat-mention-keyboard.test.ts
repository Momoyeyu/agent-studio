import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useComposerEditor } from '../../src/renderer/src/components/chat/use-composer-editor.ts'

const hooks = vi.hoisted(() => {
  let index = 0
  const slots: unknown[] = []
  return {
    render<T>(render: () => T): T {
      index = 0
      return render()
    },
    reset() {
      slots.length = 0
    },
    useState<T>(initial: T): [T, (value: T) => void] {
      const slot = index++
      if (!(slot in slots)) slots[slot] = initial
      return [
        slots[slot] as T,
        (value) => {
          slots[slot] = value
        },
      ]
    },
    useRef<T>(initial: T): { current: T } {
      const slot = index++
      slots[slot] ??= { current: initial }
      return slots[slot] as { current: T }
    },
  }
})

vi.mock('react', () => ({
  useState: hooks.useState,
  useRef: hooks.useRef,
  useMemo: <T>(read: () => T) => read(),
  useCallback: <T>(callback: T) => callback,
  useEffect: () => undefined,
  useLayoutEffect: () => undefined,
}))

const textareaRef = { current: null }
const onDraftChange = vi.fn()
const onSend = vi.fn()
const renderEditor = () =>
  hooks.render(() =>
    useComposerEditor({
      draft: '@',
      disabled: false,
      readOnly: false,
      canSend: true,
      attachmentCount: 2,
      nativeFieldSizing: true,
      textareaRef,
      onDraftChange,
      onPasteImage: vi.fn(),
      onSend,
    })
  )

type EditorKeyEvent = Parameters<
  ReturnType<typeof renderEditor>['textareaHandlers']['onKeyDown']
>[0]

const keyEvent = (key: string, shiftKey = false) => {
  const preventDefault = vi.fn()
  const stopPropagation = vi.fn()
  const event = {
    key,
    shiftKey,
    nativeEvent: { key },
    currentTarget: { selectionStart: 1 },
    preventDefault,
    stopPropagation,
  } as unknown as EditorKeyEvent
  return { event, preventDefault, stopPropagation }
}

const openByClick = (editor: ReturnType<typeof renderEditor>) =>
  editor.textareaHandlers.onClick({ currentTarget: { selectionStart: 1 } } as Parameters<
    typeof editor.textareaHandlers.onClick
  >[0])

beforeEach(() => {
  hooks.reset()
  vi.clearAllMocks()
})

describe('Chat attachment mention keyboard navigation', () => {
  it('keeps Escape dismissed through keyup and the unchanged selection', () => {
    openByClick(renderEditor())
    let editor = renderEditor()
    expect(editor.mentions.open).toBe(true)
    const escapePress = keyEvent('Escape')
    editor.textareaHandlers.onKeyDown(escapePress.event)
    expect(escapePress.preventDefault).toHaveBeenCalledOnce()
    expect(escapePress.stopPropagation).toHaveBeenCalledOnce()
    editor = renderEditor()
    expect(editor.mentions.open).toBe(false)
    editor.textareaHandlers.onKeyUp(escapePress.event)
    editor.textareaHandlers.onSelect(escapePress.event)
    expect(renderEditor().mentions.open).toBe(false)
    openByClick(renderEditor())
    expect(renderEditor().mentions.open).toBe(true)
  })

  it('leaves Shift+Tab to focus navigation without inserting or sending', () => {
    openByClick(renderEditor())
    const editor = renderEditor()
    const event = keyEvent('Tab', true)
    editor.textareaHandlers.onKeyDown(event.event)
    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(onDraftChange).not.toHaveBeenCalled()
    expect(onSend).not.toHaveBeenCalled()
  })
})
