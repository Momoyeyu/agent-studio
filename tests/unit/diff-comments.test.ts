import { describe, expect, it } from 'vitest'
import {
  buildCommentDraft,
  buildCommitOrPrInstruction,
  buildReviewCommentsMessage,
  DIFF_MESSAGE_SOFT_LIMIT,
  formatCommentLocation,
  isMessageNearLimit,
  measureMessageBytes,
  parseDiffPatch,
  REVIEW_MESSAGE_HEADER,
  relocateComment,
} from '../../src/renderer/src/components/diff/diff-comments.ts'

const SAMPLE_PATCH = [
  'diff --git a/src/foo.ts b/src/foo.ts',
  'index 1111111..2222222 100644',
  '--- a/src/foo.ts',
  '+++ b/src/foo.ts',
  '@@ -8,7 +8,9 @@ export const run = () => {',
  ' const a = 1;',
  '-const oldFlag = true;',
  '-const legacy = 2;',
  '+const nextFlag = false;',
  '+const current = 3;',
  '+const extra = 4;',
  ' return a;',
  ' };',
  '@@ -30,3 +32,4 @@ export const tail = () => {',
  ' const z = 9;',
  '+return z + 1;',
  ' }',
].join('\n')

describe('diff-comments parsing and line mapping', () => {
  it('maps context, added, and deleted lines to old/new line numbers', () => {
    const hunks = parseDiffPatch(SAMPLE_PATCH)
    expect(hunks).toHaveLength(2)
    const first = hunks[0]
    expect(first?.header).toBe('@@ -8,7 +8,9 @@ export const run = () => {')
    expect(first?.lines.map((l) => [l.kind, l.oldLine, l.newLine])).toEqual([
      ['context', 8, 8],
      ['del', 9, null],
      ['del', 10, null],
      ['add', null, 9],
      ['add', null, 10],
      ['add', null, 11],
      ['context', 11, 12],
      ['context', 12, 13],
    ])
    expect(hunks[1]?.lines[1]).toMatchObject({ kind: 'add', newLine: 33, oldLine: null })
  })

  it('builds right-side and deleted-line comment drafts with excerpts', () => {
    const hunk = parseDiffPatch(SAMPLE_PATCH)[0]
    expect(hunk).toBeDefined()
    if (!hunk) return
    const right = buildCommentDraft({
      id: 'c1',
      path: 'src/foo.ts',
      side: 'right',
      startLine: 9,
      endLine: 11,
      hunk,
    })
    expect(right).toMatchObject({
      path: 'src/foo.ts',
      side: 'right',
      start_line: 9,
      end_line: 11,
      excerpt: '+const nextFlag = false;\n+const current = 3;\n+const extra = 4;',
    })

    const left = buildCommentDraft({
      id: 'c2',
      path: 'src/foo.ts',
      side: 'left',
      startLine: 9,
      endLine: 10,
      hunk,
    })
    expect(left).toMatchObject({
      side: 'left',
      start_line: 9,
      end_line: 10,
      excerpt: '-const oldFlag = true;\n-const legacy = 2;',
    })
  })
})

describe('diff-comments relocation on refresh', () => {
  it('keeps unchanged comments clean and marks shifted or missing excerpts stale', () => {
    const hunk = parseDiffPatch(SAMPLE_PATCH)[0]
    if (!hunk) throw new Error('missing hunk')
    const draft = buildCommentDraft({
      id: 'c1',
      path: 'src/foo.ts',
      side: 'right',
      startLine: 10,
      endLine: 11,
      hunk,
    })
    if (!draft) throw new Error('missing draft')
    const withBody = { ...draft, body: '这里命名再清晰一点' }

    const same = relocateComment(withBody, parseDiffPatch(SAMPLE_PATCH))
    expect(same.stale).toBeFalsy()
    expect(same.start_line).toBe(10)

    // Simulate five new lines inserted above the hunk, and one line added inside it.
    const shiftedPatch = SAMPLE_PATCH.replace(
      '@@ -8,7 +8,9 @@ export const run = () => {',
      '@@ -13,8 +13,11 @@ export const run = () => {\n const inserted = 0;'
    )
    const shifted = relocateComment(withBody, parseDiffPatch(shiftedPatch))
    expect(shifted.stale).toBe(true)
    expect(shifted.start_line).toBe(16)
    expect(shifted.end_line).toBe(17)

    // Simulate the commented lines being rewritten entirely.
    const removed = relocateComment(withBody, [])
    expect(removed.stale).toBe(true)
    expect(removed.body).toBe('这里命名再清晰一点')
    expect(removed.excerpt).toBe(withBody.excerpt)
  })
})

describe('diff-comments Markdown assembly and size guard', () => {
  it('formats right-side path:line ranges and deleted-line context', () => {
    const message = buildReviewCommentsMessage([
      {
        id: 'c1',
        path: 'src/foo.ts',
        side: 'right',
        start_line: 10,
        end_line: 15,
        hunk_header: '@@ -8,7 +8,9 @@',
        excerpt: '+const x = 1;',
        body: '建议提取常量',
      },
      {
        id: 'c2',
        path: 'src/bar.ts',
        side: 'left',
        start_line: 4,
        end_line: 4,
        hunk_header: '@@ -4,2 +4,0 @@',
        excerpt: '-console.error(err);',
        body: '保留这个错误日志',
        stale: true,
      },
    ])
    expect(message.startsWith(REVIEW_MESSAGE_HEADER)).toBe(true)
    expect(message).toContain('`src/foo.ts:10-15`')
    expect(message).toContain('`src/bar.ts` (deleted line 4)')
    expect(message).toContain('```diff\n-console.error(err);\n```')
    expect(message).toContain('Line numbers may have shifted')
    expect(message).toContain('Do not commit or push')
    expect(message).toContain('保留这个错误日志')
  })

  it('flags messages approaching the 32KB limit and includes no-force-push guard', () => {
    expect(DIFF_MESSAGE_SOFT_LIMIT).toBe(32768)
    expect(isMessageNearLimit(1000)).toBe(false)
    expect(isMessageNearLimit(30000)).toBe(true)
    expect(measureMessageBytes('中文')).toBe(6)
    expect(
      formatCommentLocation({
        id: 'x',
        path: 'a.ts',
        side: 'right',
        start_line: 7,
        end_line: 7,
        hunk_header: '',
        excerpt: '',
        body: '',
      })
    ).toBe('`a.ts:7`')

    const instruction = buildCommitOrPrInstruction('feat/demo')
    expect(instruction).toContain('Do not force-push (--force)')
    expect(instruction).not.toMatch(/\p{Script=Han}/u)
    expect(instruction).toContain('feat/demo')
  })
})
