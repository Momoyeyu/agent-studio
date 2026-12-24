export type ReferenceKind = 'image' | 'node' | 'path'

export interface ReferenceToken {
  kind: ReferenceKind
  /** Exact source slice (`@[图片 1]`, `@Dev-Lead`, `@"a b.png"`). Never rewritten on the wire. */
  raw: string
  /** Opening syntax hidden visually by chip rendering (`@[`, `[`, `@`, `@"`). */
  prefix: string
  /** Closing syntax hidden visually by chip rendering (`]`, `"`, or ''). */
  suffix: string
  /** Exact source slice between prefix and suffix (`图片 1`, `Dev-Lead`, `a b.png`). */
  label: string
  /** Parsed 1-based attachment index when kind === 'image'. */
  imageIndex: number | null
}

const IMAGE_REF_RE = /^@?\[图片\s*(\d+)\]/
const QUOTED_PATH_RE = /^@"((?:[^"\\\n]|\\.)+)"/
// A slash is required so unquoted `@path` never collides with `@node` mentions or bare `@file.ext`.
const SLASH_PATH_RE = /^@(?=[A-Za-z0-9_./+-]*\/)([A-Za-z0-9_./+-]*[A-Za-z0-9_/+-])/
// Lookahead also rejects word chars so `@package.json` cannot backtrack into a bogus `@packag`.
const NODE_MENTION_RE = /^@([\p{Script=Han}A-Za-z0-9_-]+)(?![\p{Script=Han}A-Za-z0-9_./\\@-])/u
// Only start-of-text, whitespace, or opening/clause punctuation may precede `@`; this rejects
// emails (`a@b.com`), URLs (`https://u@h`), and escaped `\@` without a denylist.
const MENTION_BOUNDARY_RE = /[\s([{'"“‘（【「『，,、:：;；>。！？!?]/

const isMentionBoundary = (prev: string | undefined): boolean =>
  prev === undefined || MENTION_BOUNDARY_RE.test(prev)

const buildToken = (
  kind: ReferenceKind,
  prefix: string,
  label: string,
  suffix: string,
  imageIndex: number | null = null
): ReferenceToken => ({
  kind,
  raw: `${prefix}${label}${suffix}`,
  prefix,
  label,
  suffix,
  imageIndex,
})

const matchImageRef = (text: string, i: number): ReferenceToken | null => {
  const ch = text[i]
  if (ch === '@') {
    if (text[i + 1] !== '[') return null
  } else if (ch !== '[' || text[i - 1] === '@' || text[i - 1] === '!') {
    return null
  }
  const match = IMAGE_REF_RE.exec(text.slice(i))
  if (!match) return null
  if (ch === '[' && text[i + match[0].length] === '(') return null
  const index = Number(match[1])
  if (!Number.isInteger(index) || index < 1) return null
  const prefix = ch === '@' ? '@[' : '['
  return buildToken('image', prefix, match[0].slice(prefix.length, -1), ']', index)
}

const matchAtReference = (text: string, i: number): ReferenceToken | null => {
  if (!isMentionBoundary(text[i - 1])) return null
  const rest = text.slice(i)
  const quoted = QUOTED_PATH_RE.exec(rest)
  if (quoted?.[1]) return buildToken('path', '@"', quoted[1], '"')
  const path = SLASH_PATH_RE.exec(rest)
  if (path?.[1]) return buildToken('path', '@', path[1], '')
  const node = NODE_MENTION_RE.exec(rest)
  if (node?.[1]) return buildToken('node', '@', node[1], '')
  return null
}

/**
 * Matches a display-only inline reference at `text[i]`. Shared by the composer overlay and
 * Markdown rendering so every surface chips the exact same syntaxes; callers remain responsible
 * for skipping code spans/fences and for preserving `raw` byte-for-byte.
 */
export const matchReferenceToken = (text: string, i: number): ReferenceToken | null => {
  const ch = text[i]
  if (ch !== '@' && ch !== '[') return null
  const image = matchImageRef(text, i)
  if (image) return image
  return ch === '@' ? matchAtReference(text, i) : null
}
