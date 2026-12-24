import { fileBaseName, type ReferenceKind } from '../../reference-tokens.ts'

export interface MentionTrigger {
  /** Offset of the `@` inside the searched text. */
  start: number
  /** Caret offset (end of the query span). */
  end: number
  /** Raw text between `@` and the caret. May contain spaces. */
  query: string
}

export interface MentionMatch {
  score: number
  /** Indices into `target` of the matched characters, ascending, for highlight rendering. */
  indices: number[]
}

const MAX_QUERY_LENGTH = 64
// Start-of-text, whitespace, opening/clause punctuation, or a Han character (Chinese prose has no
// space before `@`). ASCII word chars, `.`, `/`, `\`, `@` and `\` are excluded so emails, paths,
// and escaped `\@` never open the picker.
const TRIGGER_BOUNDARY_RE = /[\s([{'"“‘（【「『，,、:：;；>。！？!?]|\p{Script=Han}/u
const WORD_SEPARATOR_RE = /[/\\_.\-\s()]/
const MAX_ALIGNMENT_STARTS = 8

const isTriggerBoundary = (prev: string | undefined): boolean =>
  prev === undefined || TRIGGER_BOUNDARY_RE.test(prev)

/**
 * Finds an open `@query` span ending at `caret`. Spaces never close the span; newlines, chips
 * (callers pass only the text run preceding the caret), and over-long spans do.
 */
export const findMentionTrigger = (text: string, caret: number): MentionTrigger | null => {
  if (caret <= 0 || caret > text.length) return null
  const floor = Math.max(0, caret - MAX_QUERY_LENGTH - 1)
  for (let i = caret - 1; i >= floor; i -= 1) {
    const ch = text[i]
    if (ch === '\n' || ch === '\r') return null
    if (ch !== '@') continue
    if (!isTriggerBoundary(text[i - 1])) return null
    const query = text.slice(i + 1, caret)
    if (query.length > MAX_QUERY_LENGTH) return null
    return { start: i, end: caret, query }
  }
  return null
}

const isWordStart = (target: string, index: number): boolean => {
  if (index === 0) return true
  const prev = target[index - 1] ?? ''
  if (WORD_SEPARATOR_RE.test(prev)) return true
  const ch = target[index] ?? ''
  return prev >= 'a' && prev <= 'z' && ch >= 'A' && ch <= 'Z'
}

const greedyIndices = (
  lowerTarget: string,
  needle: string,
  from: number,
  out: number[]
): boolean => {
  out.length = 0
  let cursor = from
  for (let n = 0; n < needle.length; n += 1) {
    const found = lowerTarget.indexOf(needle[n] ?? '', cursor)
    if (found === -1) return false
    out.push(found)
    cursor = found + 1
  }
  return true
}

const scoreAlignment = (target: string, indices: readonly number[]): number => {
  let score = 0
  let previous = -2
  for (const index of indices) {
    if (isWordStart(target, index)) score += 25
    if (index === previous + 1) score += 12
    previous = index
  }
  const first = indices[0] ?? 0
  const last = indices[indices.length - 1] ?? first
  const span = last - first + 1
  const gaps = span - indices.length
  score -= Math.min(40, gaps * 2)
  score -= Math.min(30, first)
  return score
}

/**
 * Case-insensitive in-order character-skip match (`roua` matches `Router A`). Whitespace in the
 * query is ignored so multi-word names match whether or not the user types the space.
 */
export const matchMentionText = (query: string, target: string): MentionMatch | null => {
  const needle = query.toLowerCase().replace(/\s+/g, '')
  if (!needle) return { score: 0, indices: [] }
  const lowerTarget = target.toLowerCase()
  const scratch: number[] = []
  if (!greedyIndices(lowerTarget, needle, 0, scratch)) return null

  const exact = lowerTarget.replace(/\s+/g, '') === needle
  if (exact) {
    const all = Array.from({ length: target.length }, (_, index) => index)
    return { score: 1000, indices: all }
  }

  let best = scratch.slice()
  let bestScore = scoreAlignment(target, best)
  let searchFrom = best[0] ?? 0
  for (let attempt = 1; attempt < MAX_ALIGNMENT_STARTS; attempt += 1) {
    const next = lowerTarget.indexOf(needle[0] ?? '', searchFrom + 1)
    if (next === -1) break
    searchFrom = next
    if (!greedyIndices(lowerTarget, needle, next, scratch)) break
    const candidateScore = scoreAlignment(target, scratch)
    if (candidateScore > bestScore) {
      bestScore = candidateScore
      best = scratch.slice()
    }
  }

  const contiguous = (best[best.length - 1] ?? 0) - (best[0] ?? 0) + 1 === needle.length
  let tier = 200
  if (contiguous) tier = (best[0] ?? 0) === 0 ? 700 : 500
  return { score: tier + bestScore, indices: best }
}

export const compareLex = (a: string, b: string): number => {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

export interface ScoredCandidate<T> {
  item: T
  kind: ReferenceKind
  /** Primary display text; `indices` point into this string. */
  text: string
  match: MentionMatch
}

const compareCandidates = <T>(a: ScoredCandidate<T>, b: ScoredCandidate<T>): number => {
  if (b.match.score !== a.match.score) return b.match.score - a.match.score
  if (a.text.length !== b.text.length) return a.text.length - b.text.length
  return compareLex(a.text, b.text)
}

export const rankMentionCandidates = <T>(
  query: string,
  candidates: readonly { item: T; kind: ReferenceKind; text: string; bonus?: number }[],
  limit: number
): ScoredCandidate<T>[] => {
  const scored: ScoredCandidate<T>[] = []
  for (const candidate of candidates) {
    const match = matchMentionText(query, candidate.text)
    if (!match) continue
    scored.push({
      item: candidate.item,
      kind: candidate.kind,
      text: candidate.text,
      match: candidate.bonus ? { ...match, score: match.score + candidate.bonus } : match,
    })
  }
  scored.sort(compareCandidates)
  return scored.slice(0, Math.max(0, limit))
}

/**
 * Scores a file path against the query using whichever of the full path or its basename matches
 * better. Basename indices are projected back onto the full path so highlights stay accurate.
 */
export const matchFilePath = (query: string, path: string): MentionMatch | null => {
  const full = matchMentionText(query, path)
  const base = fileBaseName(path)
  if (base === path) return full
  const baseMatch = matchMentionText(query, base)
  if (!baseMatch) return full
  const offset = path.length - base.length
  const projected: MentionMatch = {
    score: baseMatch.score + 120,
    indices: baseMatch.indices.map((index) => index + offset),
  }
  if (!full || projected.score > full.score) return projected
  return full
}

/** Splits `text` into consecutive highlighted / plain runs from sorted match indices. */
export const splitHighlightRuns = (
  text: string,
  indices: readonly number[]
): { text: string; matched: boolean }[] => {
  if (indices.length === 0) return [{ text, matched: false }]
  const runs: { text: string; matched: boolean }[] = []
  let cursor = 0
  let i = 0
  while (i < indices.length) {
    const start = indices[i] ?? 0
    let end = start + 1
    while (i + 1 < indices.length && indices[i + 1] === end) {
      i += 1
      end += 1
    }
    if (start > cursor) runs.push({ text: text.slice(cursor, start), matched: false })
    runs.push({ text: text.slice(start, end), matched: true })
    cursor = end
    i += 1
  }
  if (cursor < text.length) runs.push({ text: text.slice(cursor), matched: false })
  return runs
}
