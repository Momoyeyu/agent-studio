import type { DiffCommentDraft, DiffCommentSide } from '../../../../shared/diff-types.ts'

export type DiffLineKind = 'context' | 'add' | 'del' | 'meta'

export interface DiffLine {
  kind: DiffLineKind
  content: string
  oldLine: number | null
  newLine: number | null
}

export interface DiffHunk {
  header: string
  oldStart: number
  newStart: number
  lines: DiffLine[]
}

export interface DiffSelectionRange {
  hunkIndex: number
  side: DiffCommentSide
  startLine: number
  endLine: number
}

export interface PendingCommentEditor extends DiffSelectionRange {
  key: string
  body: string
}

export const DIFF_MESSAGE_SOFT_LIMIT = 32 * 1024
export const DIFF_MESSAGE_WARN_RATIO = 0.85
const EXCERPT_MAX_CHARS = 2000

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/

export const diffLinePrefix = (kind: DiffLineKind): string => {
  if (kind === 'add') return '+'
  if (kind === 'del') return '-'
  if (kind === 'context') return ' '
  return '\\'
}

const parseHunkLines = (rawLines: string[], oldStart: number, newStart: number): DiffLine[] => {
  let oldLine = oldStart
  let newLine = newStart
  const lines: DiffLine[] = []
  for (const raw of rawLines) {
    const tag = raw.charAt(0)
    const content = raw.slice(1)
    if (tag === '+') {
      lines.push({ kind: 'add', content, oldLine: null, newLine })
      newLine += 1
    } else if (tag === '-') {
      lines.push({ kind: 'del', content, oldLine, newLine: null })
      oldLine += 1
    } else if (tag === '\\') {
      lines.push({ kind: 'meta', content: raw, oldLine: null, newLine: null })
    } else {
      const body = raw.startsWith(' ') ? content : raw
      lines.push({ kind: 'context', content: body, oldLine, newLine })
      oldLine += 1
      newLine += 1
    }
  }
  return lines
}

export const parseDiffPatch = (patch: string): DiffHunk[] => {
  const hunks: DiffHunk[] = []
  let current: { header: string; oldStart: number; newStart: number; raw: string[] } | null = null
  const flush = () => {
    if (!current) return
    hunks.push({
      header: current.header,
      oldStart: current.oldStart,
      newStart: current.newStart,
      lines: parseHunkLines(current.raw, current.oldStart, current.newStart),
    })
    current = null
  }
  for (const raw of patch.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n')) {
    const match = HUNK_HEADER_RE.exec(raw)
    if (match) {
      flush()
      current = {
        header: raw,
        oldStart: Number(match[1]),
        newStart: Number(match[2]),
        raw: [],
      }
    } else if (current) {
      current.raw.push(raw)
    }
  }
  flush()
  return hunks
}

export const lineNumberForSide = (line: DiffLine, side: DiffCommentSide): number | null =>
  side === 'right' ? line.newLine : line.oldLine

export const buildCommentDraft = (input: {
  id: string
  path: string
  side: DiffCommentSide
  startLine: number
  endLine: number
  hunk: DiffHunk
}): DiffCommentDraft | null => {
  const low = Math.min(input.startLine, input.endLine)
  const high = Math.max(input.startLine, input.endLine)
  const selected = input.hunk.lines.filter((line) => {
    if (line.kind === 'meta') return false
    const num = lineNumberForSide(line, input.side)
    return num !== null && num >= low && num <= high
  })
  const first = selected.at(0)
  const last = selected.at(-1)
  if (!first || !last) return null
  const firstNum = lineNumberForSide(first, input.side)
  const lastNum = lineNumberForSide(last, input.side)
  return {
    id: input.id,
    path: input.path,
    side: input.side,
    start_line: firstNum ?? low,
    end_line: lastNum ?? high,
    hunk_header: input.hunk.header,
    excerpt: lineExcerpt(selected),
    body: '',
  }
}

const formatDiffLine = (line: DiffLine) => `${diffLinePrefix(line.kind)}${line.content}`

const lineExcerpt = (lines: DiffLine[]) =>
  lines.map(formatDiffLine).join('\n').slice(0, EXCERPT_MAX_CHARS)

const sideLines = (hunk: DiffHunk, side: DiffCommentSide) =>
  hunk.lines.filter((line) => lineNumberForSide(line, side) !== null)

const anchorLine = (
  hunk: DiffHunk,
  lines: DiffLine[],
  draft: DiffCommentDraft
): DiffLine | undefined => {
  const first = draft.side === 'left' ? hunk.oldStart : hunk.newStart
  const start = draft.start_line - first
  const end = draft.end_line - first
  if (start < 0 || start > end || end >= lines.length) return
  if (draft.excerpt !== lineExcerpt(lines.slice(start, end + 1))) return
  return lines[end]
}

// Decide placement before React renders any children. Left and right line numbers
// can be identical, and a refreshed patch may reuse a number for unrelated code.
export const placeDiffComments = (hunks: readonly DiffHunk[], comments: DiffCommentDraft[]) => {
  const byLine = new Map<DiffLine, DiffCommentDraft[]>()
  const orphans: DiffCommentDraft[] = []
  if (!comments.length) return { byLine, orphans }
  const byHeader = new Map(hunks.map((hunk) => [hunk.header, hunk]))
  const sides = new Map<DiffHunk, Partial<Record<DiffCommentSide, DiffLine[]>>>()
  for (const draft of comments) {
    const hunk = byHeader.get(draft.hunk_header)
    if (!hunk) {
      orphans.push(draft)
      continue
    }
    const cached = sides.get(hunk) ?? {}
    sides.set(hunk, cached)
    const lines = cached[draft.side] ?? sideLines(hunk, draft.side)
    cached[draft.side] = lines
    const line = anchorLine(hunk, lines, draft)
    if (!line) {
      orphans.push(draft)
      continue
    }
    const group = byLine.get(line)
    if (group) group.push(draft)
    else byLine.set(line, [draft])
  }
  return { byLine, orphans }
}

const findExcerptInHunk = (
  hunk: DiffHunk,
  draft: DiffCommentDraft,
  excerptLines: string[]
): { start: number; end: number } | null => {
  const candidates = sideLines(hunk, draft.side)
  if (hunk.header === draft.hunk_header && anchorLine(hunk, candidates, draft)) {
    return { start: draft.start_line, end: draft.end_line }
  }
  if (!excerptLines.length) return null
  const first = draft.side === 'left' ? hunk.oldStart : hunk.newStart
  for (let i = 0; i <= candidates.length - excerptLines.length; i += 1) {
    if (
      excerptLines.every((text, offset) => {
        const line = candidates[i + offset]
        return line && formatDiffLine(line) === text
      })
    )
      return { start: first + i, end: first + i + excerptLines.length - 1 }
  }
  return null
}

export const relocateComment = (
  draft: DiffCommentDraft,
  hunks: readonly DiffHunk[]
): DiffCommentDraft => {
  const excerptLines = draft.excerpt.split('\n').filter((line) => line.length > 0)
  const ordered = [
    ...hunks.filter((h) => h.header === draft.hunk_header),
    ...hunks.filter((h) => h.header !== draft.hunk_header),
  ]
  for (const hunk of ordered) {
    const found = findExcerptInHunk(hunk, draft, excerptLines)
    if (!found) continue
    const drifted =
      found.start !== draft.start_line ||
      found.end !== draft.end_line ||
      hunk.header !== draft.hunk_header
    if (!drifted) return draft
    return {
      ...draft,
      start_line: found.start,
      end_line: found.end,
      hunk_header: hunk.header,
      stale: true,
    }
  }
  return draft.stale ? draft : { ...draft, stale: true }
}

export const formatLineRange = (startLine: number, endLine: number): string =>
  startLine === endLine ? `${startLine}` : `${startLine}-${endLine}`

export const formatCommentLocation = (draft: DiffCommentDraft): string => {
  const range = formatLineRange(draft.start_line, draft.end_line)
  if (draft.side === 'left') {
    const label = draft.start_line === draft.end_line ? 'deleted line' : 'deleted lines'
    return `\`${draft.path}\` (${label} ${range})`
  }
  return `\`${draft.path}:${range}\``
}

export const REVIEW_MESSAGE_HEADER =
  'Address the review comments below. Make code changes only. Do not commit or push. Report what you changed.'

export const buildReviewCommentsMessage = (drafts: readonly DiffCommentDraft[]): string => {
  const sections = drafts.map((draft, index) => {
    const note = draft.stale
      ? '\nThe code has changed. Line numbers may have shifted. Use the excerpt to locate the code.'
      : ''
    const body = draft.body.trim() || 'Review this code.'
    const excerpt = draft.excerpt.trimEnd()
    const snippet = excerpt ? `\n\`\`\`diff\n${excerpt.replaceAll('```', '` ` `')}\n\`\`\`` : ''
    return `### ${index + 1}. ${formatCommentLocation(draft)}${note}\n${body}${snippet}`
  })
  return [REVIEW_MESSAGE_HEADER, ...sections].join('\n\n')
}

export const measureMessageBytes = (text: string): number => new TextEncoder().encode(text).length

export const isMessageNearLimit = (bytes: number, limit = DIFF_MESSAGE_SOFT_LIMIT): boolean =>
  bytes >= Math.floor(limit * DIFF_MESSAGE_WARN_RATIO)

export const buildCommitOrPrInstruction = (branch?: string | null): string => {
  const branchHint = branch ? ` on branch \`${branch}\`` : ''
  return [
    `Review the current workspace changes${branchHint}.`,
    '1. Check the changes and any unpushed commits. Commit the verified changes with a clear message.',
    '2. Push the branch to update its PR, or create a PR if there is none.',
    '3. Do not force-push (--force), alter or discard unrelated work, or merge into the main branch.',
    '4. Report the commit SHA and PR link.',
  ].join('\n')
}
