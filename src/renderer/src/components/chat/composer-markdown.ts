export type ComposerLineKind = 'heading' | 'blockquote' | 'list' | 'code' | 'text'

export interface ComposerPreviewLine {
  kind: ComposerLineKind
  inCode: boolean
  isFence: boolean
  marker: string
  body: string
}

const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})(.*)$/
const HEADING_LINE_RE = /^(\s{0,3}#{1,6}[ \t]+)(.*)$/
const BLOCKQUOTE_LINE_RE = /^(\s{0,3}>[ \t]?)(.*)$/
const LIST_LINE_RE = /^(\s*(?:[-*+]|\d{1,3}[.)])[ \t]+)(.*)$/

const matchFenceClose = (line: string, fence: string): boolean => {
  const match = FENCE_OPEN_RE.exec(line)
  if (!match) return false
  const run = match[1] ?? ''
  const rest = (match[2] ?? '').trim()
  return run[0] === fence[0] && run.length >= fence.length && rest === ''
}

const classifyLine = (line: string): Pick<ComposerPreviewLine, 'kind' | 'marker' | 'body'> => {
  const rules: Array<[ComposerLineKind, RegExp]> = [
    ['heading', HEADING_LINE_RE],
    ['blockquote', BLOCKQUOTE_LINE_RE],
    ['list', LIST_LINE_RE],
  ]
  for (const [kind, re] of rules) {
    const match = re.exec(line)
    if (match) return { kind, marker: match[1] ?? '', body: match[2] ?? '' }
  }
  return { kind: 'text', marker: '', body: line }
}

// One output entry per textarea line keeps vertical rhythm and wrap points 1:1 with the native
// textarea so the visible caret and selection never drift away from the highlighted text.
export const splitComposerLines = (draft: string): ComposerPreviewLine[] => {
  const lines = draft.split('\n')
  const result: ComposerPreviewLine[] = []
  let openFence: string | null = null
  for (const line of lines) {
    if (openFence) {
      const isFence = matchFenceClose(line, openFence)
      if (isFence) openFence = null
      result.push({ kind: 'code', inCode: true, isFence, marker: '', body: line })
      continue
    }
    const fenceMatch = FENCE_OPEN_RE.exec(line)
    if (fenceMatch) {
      openFence = fenceMatch[1] ?? '```'
      result.push({ kind: 'code', inCode: true, isFence: true, marker: '', body: line })
      continue
    }
    result.push({ ...classifyLine(line), inCode: false, isFence: false })
  }
  return result
}
