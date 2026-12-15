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
  for (const raw of patch.replace(/\r\n/g, '\n').split('\n')) {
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
  const excerpt = selected
    .map((line) => `${diffLinePrefix(line.kind)}${line.content}`)
    .join('\n')
    .slice(0, EXCERPT_MAX_CHARS)
  return {
    id: input.id,
    path: input.path,
    side: input.side,
    start_line: firstNum ?? low,
    end_line: lastNum ?? high,
    hunk_header: input.hunk.header,
    excerpt,
    body: '',
  }
}

interface SideLine {
  num: number
  prefixed: string
}

const collectSideLines = (hunk: DiffHunk, side: DiffCommentSide): SideLine[] => {
  const result: SideLine[] = []
  for (const line of hunk.lines) {
    if (line.kind === 'meta') continue
    const num = lineNumberForSide(line, side)
    if (num !== null) {
      result.push({ num, prefixed: `${diffLinePrefix(line.kind)}${line.content}` })
    }
  }
  return result
}

const findExcerptInHunk = (
  hunk: DiffHunk,
  side: DiffCommentSide,
  excerptLines: string[]
): { start: number; end: number } | null => {
  const candidates = collectSideLines(hunk, side)
  if (excerptLines.length === 0 || candidates.length < excerptLines.length) return null
  for (let i = 0; i <= candidates.length - excerptLines.length; i += 1) {
    let matched = true
    for (let j = 0; j < excerptLines.length; j += 1) {
      if (candidates[i + j]?.prefixed !== excerptLines[j]) {
        matched = false
        break
      }
    }
    const first = candidates[i]
    const last = candidates[i + excerptLines.length - 1]
    if (matched && first && last) {
      return { start: first.num, end: last.num }
    }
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
    const found = findExcerptInHunk(hunk, draft.side, excerptLines)
    if (!found) continue
    const drifted =
      found.start !== draft.start_line ||
      found.end !== draft.end_line ||
      hunk.header !== draft.hunk_header
    return {
      ...draft,
      start_line: found.start,
      end_line: found.end,
      hunk_header: hunk.header,
      stale: draft.stale === true || drifted,
    }
  }
  return { ...draft, stale: true }
}

export const relocateComments = (
  drafts: readonly DiffCommentDraft[],
  hunksByPath: ReadonlyMap<string, DiffHunk[]>
): DiffCommentDraft[] =>
  drafts.map((draft) => relocateComment(draft, hunksByPath.get(draft.path) ?? []))

export const formatLineRange = (startLine: number, endLine: number): string =>
  startLine === endLine ? `${startLine}` : `${startLine}-${endLine}`

export const formatCommentLocation = (draft: DiffCommentDraft): string => {
  const range = formatLineRange(draft.start_line, draft.end_line)
  if (draft.side === 'left') {
    return `\`${draft.path}\`（已删除行 ${range}）`
  }
  return `\`${draft.path}:${range}\``
}

export const REVIEW_MESSAGE_HEADER =
  '请根据以下代码审阅意见修改（只修改代码，先不要提交或推送，完成后汇报改动）：'

export const buildReviewCommentsMessage = (drafts: readonly DiffCommentDraft[]): string => {
  const sections = drafts.map((draft, index) => {
    const note = draft.stale ? '\n（提示：代码已更新，行号可能漂移，请结合下方片段定位。）' : ''
    const body = draft.body.trim() || '请检查此处代码。'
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
  const branchHint = branch ? `（当前分支 \`${branch}\`）` : ''
  return [
    `请检查并整理当前工作区的改动${branchHint}：`,
    '1. 确认改动无误后创建清晰的 git commit（如已有未推送提交可一并检查）。',
    '2. 若当前分支尚未关联 PR，请推送分支并创建 PR；若已有 PR，请常规推送更新。',
    '3. 不要强推（--force），不要改动或丢弃与本任务无关的文件，不要合并到主干。',
    '4. 完成后汇报 commit SHA 与 PR 链接。',
  ].join('\n')
}
