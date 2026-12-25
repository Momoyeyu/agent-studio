export type ReferenceKind = 'node' | 'file' | 'folder' | 'image'

export interface NodeReference {
  kind: 'node'
  nodeId: string
  /** Captured at creation time; shown only when the node is absent from the live directory. */
  fallbackName: string
}

export interface FileReference {
  kind: 'file'
  /** Path relative to the composer's node cwd, POSIX separators. */
  path: string
}

export interface FolderReference {
  kind: 'folder'
  /** Directory path relative to the composer's node cwd, POSIX separators, no trailing slash. */
  path: string
}

export interface ImageReference {
  kind: 'image'
  /** Stable attachment id (`ChatAttachment.filePath`). Null only for legacy index-only tokens. */
  attachmentId: string | null
  /** 1-based attachment index; resolved live from `attachmentId` whenever it is set. */
  index: number
}

export type ReferenceTarget = NodeReference | FileReference | FolderReference | ImageReference

export interface ReferenceToken {
  target: ReferenceTarget
  /** Exact source slice. Never rewritten except by an explicit serializer. */
  raw: string
  start: number
  end: number
}

/** Private clipboard flavor carrying structured segments losslessly between in-app composers. */
export const REFERENCE_CLIPBOARD_MIME = 'application/x-agent-studio-refs'

const NODE_TOKEN_RE = /^@\[node:([A-Za-z0-9_-]+) "((?:[^"\\\n]|\\.)*)"\]/
const FILE_TOKEN_RE = /^@\[file:"((?:[^"\\\n]|\\.)*)"\]/
const FOLDER_TOKEN_RE = /^@\[folder:"((?:[^"\\\n]|\\.)*)"\]/
const IMAGE_ID_TOKEN_RE = /^@\[image:"((?:[^"\\\n]|\\.)*)"\]/
const IMAGE_INDEX_TOKEN_RE = /^@?\[图片\s*(\d+)\]/
const NODE_ID_RE = /^[A-Za-z0-9_-]+$/

const escapeQuoted = (value: string): string =>
  value
    .replace(/[\r\n]+/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')

const unescapeQuoted = (value: string): string => value.replace(/\\(.)/g, '$1')

export const imageRefLabel = (index: number): string => `图片 ${index}`

export const fileBaseName = (path: string): string => {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '')
  return normalized.slice(normalized.lastIndexOf('/') + 1) || path
}

/**
 * Canonical wire form. Plain typed `@worker` or `@src/main.ts` never matches this grammar, so a
 * chip can only come from an explicit pick, an image `@` button, or a chip-bearing paste.
 */
export const formatReferenceToken = (target: ReferenceTarget): string => {
  if (target.kind === 'node') {
    return `@[node:${target.nodeId} "${escapeQuoted(target.fallbackName)}"]`
  }
  if (target.kind === 'file') return `@[file:"${escapeQuoted(target.path)}"]`
  if (target.kind === 'folder') return `@[folder:"${escapeQuoted(target.path)}"]`
  if (target.attachmentId) return `@[image:"${escapeQuoted(target.attachmentId)}"]`
  return `@[${imageRefLabel(target.index)}]`
}

/** Stable identity key for React lists and chip reconciliation. */
export const referenceIdentity = (target: ReferenceTarget): string => {
  if (target.kind === 'node') return `node:${target.nodeId}`
  if (target.kind === 'file') return `file:${target.path}`
  if (target.kind === 'folder') return `folder:${target.path}`
  return target.attachmentId ? `image:${target.attachmentId}` : `image:#${target.index}`
}

export const isSameReference = (a: ReferenceTarget, b: ReferenceTarget): boolean =>
  referenceIdentity(a) === referenceIdentity(b)

/**
 * Resolves an image chip's live 1-based index. Returns null when the attachment is gone (or the
 * legacy positional index is out of range), which callers render as the invalid chip state.
 */
export const resolveImageIndex = (
  target: ImageReference,
  attachmentIds: readonly string[]
): number | null => {
  if (target.attachmentId) {
    const found = attachmentIds.indexOf(target.attachmentId)
    return found >= 0 ? found + 1 : null
  }
  return target.index >= 1 && target.index <= attachmentIds.length ? target.index : null
}

const matchStructuredToken = (
  text: string,
  i: number
): Omit<ReferenceToken, 'start' | 'end'> | null => {
  const rest = text.slice(i)
  const node = NODE_TOKEN_RE.exec(rest)
  if (node?.[1] !== undefined && node[2] !== undefined) {
    return {
      target: { kind: 'node', nodeId: node[1], fallbackName: unescapeQuoted(node[2]) },
      raw: node[0],
    }
  }
  const file = FILE_TOKEN_RE.exec(rest)
  if (file?.[1]) return { target: { kind: 'file', path: unescapeQuoted(file[1]) }, raw: file[0] }
  const folder = FOLDER_TOKEN_RE.exec(rest)
  if (folder?.[1]) {
    return { target: { kind: 'folder', path: unescapeQuoted(folder[1]) }, raw: folder[0] }
  }
  const image = IMAGE_ID_TOKEN_RE.exec(rest)
  if (image?.[1]) {
    return {
      target: { kind: 'image', attachmentId: unescapeQuoted(image[1]), index: 1 },
      raw: image[0],
    }
  }
  return null
}

const matchImageIndexToken = (
  text: string,
  i: number
): Omit<ReferenceToken, 'start' | 'end'> | null => {
  const ch = text[i]
  if (ch === '@') {
    if (text[i + 1] !== '[') return null
  } else if (ch !== '[' || text[i - 1] === '@' || text[i - 1] === '!') {
    return null
  }
  const match = IMAGE_INDEX_TOKEN_RE.exec(text.slice(i))
  if (!match?.[1]) return null
  if (ch === '[' && text[i + match[0].length] === '(') return null
  const index = Number(match[1])
  if (!Number.isInteger(index) || index < 1) return null
  return { target: { kind: 'image', attachmentId: null, index }, raw: match[0] }
}

/**
 * Matches a canonical reference sentinel at `text[i]`. Structured sentinels match at any offset
 * (CJK prose has no spaces before a chip); ordinary `@name` / `@path` text never matches.
 * Callers remain responsible for skipping code spans and fenced code blocks.
 */
export const matchReferenceToken = (text: string, i: number): ReferenceToken | null => {
  const ch = text[i]
  if (ch !== '@' && ch !== '[') return null
  const matched =
    (ch === '@' ? matchStructuredToken(text, i) : null) ?? matchImageIndexToken(text, i)
  if (!matched) return null
  return { ...matched, start: i, end: i + matched.raw.length }
}

export const parseReferenceTokens = (text: string): ReferenceToken[] => {
  const tokens: ReferenceToken[] = []
  let i = 0
  while (i < text.length) {
    const token = matchReferenceToken(text, i)
    if (!token) {
      i += 1
      continue
    }
    tokens.push(token)
    i = token.end
  }
  return tokens
}

/** Serializes a node reference's display label from the live directory, falling back when gone. */
export const nodeReferenceLabel = (
  target: NodeReference,
  liveName: string | undefined
): { label: string; missing: boolean } => {
  if (liveName) return { label: liveName, missing: false }
  return { label: target.fallbackName || target.nodeId, missing: true }
}

export const isValidNodeId = (value: string): boolean => NODE_ID_RE.test(value)

export const REF_DATA_ATTR = 'data-as-ref'
export const REF_ID_ATTR = 'data-as-ref-id'
export const REF_NAME_ATTR = 'data-as-ref-name'
export const REF_INDEX_ATTR = 'data-as-ref-index'

/** Shared by React chips and imperative composer chips so `text/html` clipboard round-trips. */
export const referenceDataAttributes = (target: ReferenceTarget): Record<string, string> => {
  if (target.kind === 'node') {
    return {
      [REF_DATA_ATTR]: 'node',
      [REF_ID_ATTR]: target.nodeId,
      [REF_NAME_ATTR]: target.fallbackName,
    }
  }
  if (target.kind === 'file') return { [REF_DATA_ATTR]: 'file', [REF_ID_ATTR]: target.path }
  if (target.kind === 'folder') return { [REF_DATA_ATTR]: 'folder', [REF_ID_ATTR]: target.path }
  const attrs: Record<string, string> = {
    [REF_DATA_ATTR]: 'image',
    [REF_INDEX_ATTR]: String(target.index),
  }
  if (target.attachmentId) attrs[REF_ID_ATTR] = target.attachmentId
  return attrs
}

/** Inverse of `referenceDataAttributes`; returns null for foreign or malformed elements. */
export const readReferenceDataAttributes = (
  getAttr: (name: string) => string | null
): ReferenceTarget | null => {
  const kind = getAttr(REF_DATA_ATTR)
  const id = getAttr(REF_ID_ATTR)
  if (kind === 'node' && id && NODE_ID_RE.test(id)) {
    return { kind: 'node', nodeId: id, fallbackName: getAttr(REF_NAME_ATTR) ?? id }
  }
  if (kind === 'file' && id) return { kind: 'file', path: id }
  if (kind === 'folder' && id) return { kind: 'folder', path: id }
  if (kind === 'image') {
    const index = Number.parseInt(getAttr(REF_INDEX_ATTR) ?? '', 10)
    if (!id && (!Number.isInteger(index) || index < 1)) return null
    return { kind: 'image', attachmentId: id || null, index: index >= 1 ? index : 1 }
  }
  return null
}
