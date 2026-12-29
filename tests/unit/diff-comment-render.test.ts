import { type ComponentType, createElement, type PropsWithChildren } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  buildCommentDraft,
  parseDiffPatch,
  relocateComment,
} from '../../src/renderer/src/components/diff/diff-comments.ts'
import type {
  DiffCommentDraft,
  DiffCommentSide,
  NodeDiffFilePatch,
} from '../../src/shared/diff-types.ts'

vi.mock('@/ui', () => vi.importActual('../../src/ui/index.ts'))
const { TooltipProvider } = await vi.importActual<{
  TooltipProvider: ComponentType<PropsWithChildren>
}>('../../src/ui/Tooltip.tsx')
const { DiffPatchView } = await vi.importActual<{
  DiffPatchView: ComponentType<{
    patch: NodeDiffFilePatch
    loading: boolean
    error: string | null
    readOnly: boolean
    comments: DiffCommentDraft[]
    onAddComment: () => void
    onUpdateComment: () => void
    onRemoveComment: () => void
    onRetry: () => void
  }>
}>('../../src/renderer/src/components/diff/DiffPatchView.tsx')

const patch = [
  '--- a/client.ts',
  '+++ b/client.ts',
  '@@ -24,4 +24,6 @@',
  ' const previous = state.size',
  '-connectNow()',
  '+await reconnect()',
  '+if (!connected) return',
  '+await flushQueue()',
  ' checkStatus()',
  ' refreshList()',
  '',
].join('\n')
const hunks = parseDiffPatch(patch)
const comment = (body: string, start: number, end = start, side: DiffCommentSide = 'right') => {
  const draft = buildCommentDraft({
    id: body,
    path: 'client.ts',
    side,
    startLine: start,
    endLine: end,
    hunk: hunks[0]!,
  })
  if (!draft) throw new Error('Expected draft')
  return { ...draft, body }
}
const render = (comments: DiffCommentDraft[], text = patch) =>
  renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(DiffPatchView, {
        patch: {
          node_id: 'worker',
          path: 'client.ts',
          status: 'modified',
          patch: text,
          binary: false,
          too_large: false,
          truncated: false,
          added: 3,
          deleted: 1,
        },
        loading: false,
        error: null,
        readOnly: false,
        comments,
        onAddComment: vi.fn(),
        onRemoveComment: vi.fn(),
        onUpdateComment: vi.fn(),
        onRetry: vi.fn(),
      })
    )
  )

describe('review comment placement', () => {
  it('shows each draft once, including multiple notes on the same line and different sides', () => {
    const html = render([
      comment('old side', 25, 25, 'left'),
      comment('new side', 25),
      comment('range review', 25, 26),
      comment('another note', 26),
    ])
    expect(html).not.toContain('代码片段已变化')
    expect(html.match(/<textarea/g)).toHaveLength(4)
    expect(html.indexOf('old side')).toBeLessThan(html.indexOf('new side'))
    expect(html.indexOf('range review')).toBeGreaterThan(html.indexOf('if (!connected) return'))
    expect(html.indexOf('another note')).toBeGreaterThan(html.indexOf('range review'))
  })
  it('keeps only a displaced draft in the warning when its code has disappeared', () => {
    const html = render(
      [comment('anchored', 25), { ...comment('detached', 26), stale: true }],
      patch.replace('if (!connected) return', 'recover()')
    )
    expect(html).toContain('代码片段已变化')
    expect(html.match(/<textarea/g)).toHaveLength(2)
    expect(html.indexOf('detached')).toBeLessThan(html.indexOf('const previous'))
    expect(html.indexOf('anchored')).toBeGreaterThan(html.indexOf('await reconnect()'))
  })
  it('does not create a phantom line or comment target for Git’s terminating newline', () => {
    expect(hunks[0]?.lines.at(-1)?.newLine).toBe(29)
    expect(render([])).not.toContain('批注第 30 行')
  })
  it('keeps an unchanged note on the intended occurrence of a repeated line', () => {
    const repeated = parseDiffPatch(patch.replace('await flushQueue()', 'await reconnect()'))
    const original = buildCommentDraft({
      id: 'second',
      path: 'client.ts',
      side: 'right',
      startLine: 27,
      endLine: 27,
      hunk: repeated[0]!,
    })!
    expect(relocateComment(original, repeated)).toBe(original)
  })
  it('renders a relocated draft inline with the line review action but no orphan warning', () => {
    const shifted = patch.replace('@@ -24,4 +24,6 @@', '@@ -40,4 +40,6 @@')
    const moved = relocateComment(comment('moved', 26), parseDiffPatch(shifted))
    const html = render([moved], shifted)
    expect(html).toContain('行 42')
    expect(html).toContain('已核对')
    expect(html).not.toContain('代码片段已变化')
    expect(html.match(/<textarea/g)).toHaveLength(1)
  })
})
