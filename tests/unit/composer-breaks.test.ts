import { describe, expect, it } from 'vitest'
import { createHeadlessComposer } from './helpers/cm-headless-editor.ts'

// Replacing the old execCommand line-break path: literal single-newline inserts everywhere plus
// stepwise CM6 history undo/redo (previously WebKit swallowed Enter/newlines or wiped drafts).
describe('composer literal line breaks and history', () => {
  it('inserts exactly one newline at start, middle, end, mid-document, and after trailing newlines', () => {
    const h = createHeadlessComposer({ doc: 'alpha\nbeta' })
    h.setCaret(5)
    h.shiftEnter()
    expect(h.text()).toBe('alpha\n\nbeta')
    h.setCaret(0)
    h.shiftEnter()
    expect(h.text()).toBe('\nalpha\n\nbeta')
    h.setCaret(6)
    h.shiftEnter()
    const expected = '\nalpha\n\nbeta'
    expect(h.text()).toBe(`${expected.slice(0, 6)}\n${expected.slice(6)}`)
    const fresh = createHeadlessComposer({ doc: 'a' })
    fresh.setCaret(1)
    fresh.shiftEnter()
    fresh.shiftEnter()
    fresh.type('b')
    expect(fresh.text()).toBe('a\n\nb')
    expect(fresh.wire()).toBe(fresh.text())
  })

  it('undoes and redoes stepwise across newlines and edits without wiping the draft', () => {
    const h = createHeadlessComposer({ doc: '' })
    h.type('one')
    h.shiftEnter()
    h.type('two')
    expect(h.text()).toBe('one\ntwo')
    h.undo()
    expect(h.text()).not.toBe('')
    h.redo()
    expect(h.text()).toBe('one\ntwo')
    const afterWipe = createHeadlessComposer({ doc: 'wipe me' })
    afterWipe.rawView.dispatch({ changes: { from: 0, to: 7 } })
    expect(afterWipe.text()).toBe('')
    afterWipe.shiftEnter()
    expect(afterWipe.text()).toBe('\n')
    afterWipe.type('next')
    expect(afterWipe.text()).toBe('\nnext')
  })
})
