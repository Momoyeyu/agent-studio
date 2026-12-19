import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import * as rendererImeGuard from '../../src/renderer/src/components/ime-guard.ts'
import {
  createImeCompositionTracker,
  IME_COMPOSITION_GRACE_MS,
  isImeComposingKey,
} from '../../src/ui/ime-guard.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const readRepo = (rel: string) => readFileSync(join(REPO_ROOT, rel), 'utf8')

const plainEnter = { key: 'Enter', keyCode: 13, isComposing: false }
const plainEscape = { key: 'Escape', keyCode: 27, isComposing: false }

describe('shared src/ui IME guard patterns', () => {
  it('keeps a single pure implementation re-exported to renderer without crossing boundaries', () => {
    expect(rendererImeGuard.isImeComposingKey).toBe(isImeComposingKey)
    expect(rendererImeGuard.createImeCompositionTracker).toBe(createImeCompositionTracker)
    expect(rendererImeGuard.IME_COMPOSITION_GRACE_MS).toBe(IME_COMPOSITION_GRACE_MS)

    const pure = readRepo('src/ui/ime-guard.ts')
    expect(pure).not.toMatch(/^import /m)
    const hook = readRepo('src/ui/useImeCompositionGuard.ts')
    expect(hook).not.toMatch(/renderer/)
    const index = readRepo('src/ui/index.ts')
    expect(index).toContain("export * from './ime-guard.ts'")
    expect(index).toContain("export * from './useImeCompositionGuard.ts'")
    for (const file of ['src/ui/Modal.tsx', 'src/ui/useComboboxController.ts']) {
      expect(readRepo(file)).not.toMatch(/from '.*renderer/)
    }
  })

  it('form implicit-submit pattern blocks while composing and within 100ms, then submits', () => {
    let now = 5_000
    const ime = createImeCompositionTracker(() => now)
    const onSubmit = vi.fn()
    const handleSubmit = (e: { preventDefault: () => void }) => {
      e.preventDefault()
      if (ime.isComposingOrWithinGrace()) return
      onSubmit()
    }

    ime.onCompositionStart()
    handleSubmit({ preventDefault: vi.fn() })
    expect(onSubmit).not.toHaveBeenCalled()

    ime.onCompositionEnd()
    now += IME_COMPOSITION_GRACE_MS - 1
    handleSubmit({ preventDefault: vi.fn() })
    expect(onSubmit).not.toHaveBeenCalled()

    now += 1
    handleSubmit({ preventDefault: vi.fn() })
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it('Modal onEscapeKeyDown pattern prevents Radix close for isComposing/229/grace and allows after', () => {
    let now = 9_000
    const ime = createImeCompositionTracker(() => now)
    const pressEscape = (event: { key: string; keyCode: number; isComposing: boolean }) => {
      const e = {
        ...event,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true
        },
      }
      if (ime.isImeKey(e)) e.preventDefault()
      return e.defaultPrevented
    }

    expect(pressEscape({ key: 'Escape', keyCode: 27, isComposing: true })).toBe(true)
    expect(pressEscape({ key: 'Escape', keyCode: 229, isComposing: false })).toBe(true)
    ime.onCompositionEnd()
    now += 50
    expect(pressEscape(plainEscape)).toBe(true)
    now += 50
    expect(pressEscape(plainEscape)).toBe(false)
  })

  it('combobox key pattern ignores Enter/Esc during composition and grace, handles them after', () => {
    let now = 1_000
    const ime = createImeCompositionTracker(() => now)
    const pick = vi.fn()
    const closeList = vi.fn()
    const keyDown = (nativeEvent: typeof plainEnter | typeof plainEscape) => {
      if (ime.isImeKey(nativeEvent)) return
      if (nativeEvent.key === 'Enter') pick()
      if (nativeEvent.key === 'Escape') closeList()
    }

    ime.onCompositionStart()
    keyDown(plainEnter)
    ime.onCompositionEnd()
    now += 99
    keyDown(plainEnter)
    keyDown(plainEscape)
    expect(pick).not.toHaveBeenCalled()
    expect(closeList).not.toHaveBeenCalled()

    now += 1
    keyDown(plainEnter)
    keyDown(plainEscape)
    expect(pick).toHaveBeenCalledTimes(1)
    expect(closeList).toHaveBeenCalledTimes(1)
  })
})

describe('IME Enter/Esc call-site wiring contract', () => {
  it('Modal and Combobox wire composition tracking into Esc/Enter handlers', () => {
    const modal = readRepo('src/ui/Modal.tsx')
    expect(modal).toContain('onCompositionStartCapture={ime.onCompositionStart}')
    expect(modal).toContain('onCompositionEndCapture={ime.onCompositionEnd}')
    expect(modal).toMatch(
      /onEscapeKeyDown=\{\(event\) => \{[\s\S]*?if \(ime\.isImeKey\(event\)\) event\.preventDefault\(\)/
    )
    expect(modal).toContain('ime.reset()')

    const ctrl = readRepo('src/ui/useComboboxController.ts')
    expect(ctrl).toContain('useComboboxDismiss(rootRef, inputRef, open, closeList, ime.isImeKey)')
    expect(ctrl).toContain('!isImeKey(event)')
    expect(ctrl).toContain('if (isImeKey(e.nativeEvent)) return')
    expect(ctrl).toContain('isImeKey: ime.isImeKey')
    const combobox = readRepo('src/ui/Combobox.tsx')
    expect(combobox).toContain('onCompositionStart={ctrl.handleCompositionStart}')
    expect(combobox).toContain('onCompositionEnd={ctrl.handleCompositionEnd}')
  })

  it('guards implicit Enter submit in all six forms and keeps RenameDialog guarded', () => {
    const forms = [
      'src/renderer/src/components/dialogs/ProjectDialog.tsx',
      'src/renderer/src/components/dialogs/TaskDialog.tsx',
      'src/renderer/src/components/dialogs/RecruitDialog.tsx',
      'src/renderer/src/components/dialogs/HandoffDialog.tsx',
      'src/renderer/src/components/dialogs/NodeSettingsDialog.tsx',
      'src/renderer/src/components/settings/PresetAliasForm.tsx',
    ]
    for (const file of forms) {
      const src = readRepo(file)
      expect(src, file).toMatch(/useImeFormGuard\(/)
      expect(src, file).toContain('ime.isBlocked()')
      expect(src, file).toContain('{...ime.formProps}')
    }
    for (const file of forms.slice(0, 2)) {
      expect(readRepo(file), file).toContain('useImeFormGuard(open)')
    }
    const rename = readRepo('src/renderer/src/components/dialogs/RenameDialog.tsx')
    expect(rename).toContain(
      'isComposingRef.current || Date.now() - lastCompositionEndRef.current < 100'
    )
  })

  it('guards RecoverySection Enter-to-blur', () => {
    const src = readRepo('src/renderer/src/components/settings/RecoverySection.tsx')
    expect(src).toContain('onCompositionStart={ime.onCompositionStart}')
    expect(src).toContain('onCompositionEnd={ime.onCompositionEnd}')
    expect(src).toContain("if (e.key !== 'Enter' || ime.isImeKey(e.nativeEvent)) return")
  })
})
