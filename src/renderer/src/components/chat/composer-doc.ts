import {
  formatReferenceToken,
  imageRefLabel,
  matchReferenceToken,
  parseReferenceTokens,
  REFERENCE_CLIPBOARD_MIME,
  type ReferenceTarget,
} from '../../reference-tokens.ts'

export type ComposerSegment =
  | { type: 'text'; text: string }
  | { type: 'ref'; target: ReferenceTarget }

export interface ReferenceClipboardPayload {
  version: 1
  segments: ComposerSegment[]
}

const MAX_CLIPBOARD_SEGMENTS = 512

const isValidTarget = (value: unknown): value is ReferenceTarget => {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Record<string, unknown>
  if (candidate.kind === 'node') {
    return (
      typeof candidate.nodeId === 'string' &&
      /^[A-Za-z0-9_-]+$/.test(candidate.nodeId) &&
      typeof candidate.fallbackName === 'string'
    )
  }
  if (candidate.kind === 'file' || candidate.kind === 'folder') {
    return typeof candidate.path === 'string' && candidate.path !== ''
  }
  if (candidate.kind === 'image') {
    const idOk = candidate.attachmentId === null || typeof candidate.attachmentId === 'string'
    const index = candidate.index
    return idOk && typeof index === 'number' && Number.isInteger(index) && index >= 1
  }
  return false
}

/** Merges adjacent text runs and drops empty ones so segment lists stay canonical. */
export const normalizeSegments = (segments: readonly ComposerSegment[]): ComposerSegment[] => {
  const out: ComposerSegment[] = []
  for (const segment of segments) {
    if (segment.type === 'ref') {
      out.push(segment)
      continue
    }
    if (!segment.text) continue
    const last = out[out.length - 1]
    if (last?.type === 'text') last.text += segment.text
    else out.push({ type: 'text', text: segment.text })
  }
  return out
}

/** Parses canonical wire text into text + structured chip segments. Plain `@foo` stays text. */
export const parseComposerWire = (wire: string): ComposerSegment[] => {
  if (!wire) return []
  const tokens = parseReferenceTokens(wire)
  if (tokens.length === 0) return [{ type: 'text', text: wire }]
  const segments: ComposerSegment[] = []
  let cursor = 0
  for (const token of tokens) {
    if (token.start > cursor) segments.push({ type: 'text', text: wire.slice(cursor, token.start) })
    segments.push({ type: 'ref', target: token.target })
    cursor = token.end
  }
  if (cursor < wire.length) segments.push({ type: 'text', text: wire.slice(cursor) })
  return normalizeSegments(segments)
}

export const serializeComposerSegments = (segments: readonly ComposerSegment[]): string =>
  segments
    .map((segment) =>
      segment.type === 'text' ? segment.text : formatReferenceToken(segment.target)
    )
    .join('')

export const encodeClipboardPayload = (segments: readonly ComposerSegment[]): string =>
  JSON.stringify({
    version: 1,
    segments: normalizeSegments(segments),
  } satisfies ReferenceClipboardPayload)

/** Strictly validates the private clipboard flavor; anything malformed returns null. */
export const decodeClipboardPayload = (raw: string): ComposerSegment[] | null => {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<ReferenceClipboardPayload> | null
    if (parsed?.version !== 1 || !Array.isArray(parsed.segments)) return null
    if (parsed.segments.length > MAX_CLIPBOARD_SEGMENTS) return null
    const segments: ComposerSegment[] = []
    for (const entry of parsed.segments) {
      if (!entry || typeof entry !== 'object') return null
      if (entry.type === 'text' && typeof entry.text === 'string') {
        segments.push({ type: 'text', text: entry.text })
      } else if (entry.type === 'ref' && isValidTarget(entry.target)) {
        segments.push({ type: 'ref', target: entry.target })
      } else {
        return null
      }
    }
    return normalizeSegments(segments)
  } catch {
    return null
  }
}

export { REFERENCE_CLIPBOARD_MIME }

/**
 * Builds the outgoing `StudioMessage.body`. Node, file, and folder sentinels travel verbatim; image
 * chips collapse to the existing `[图片 N]` + manifest wire format. Unattached image chips are dropped.
 */
export const serializeDraftForSend = (
  wire: string,
  attachmentIds: readonly string[],
  imagePaths: readonly string[]
): string => {
  const parts: string[] = []
  for (const segment of parseComposerWire(wire)) {
    if (segment.type === 'text') {
      parts.push(segment.text)
      continue
    }
    const { target } = segment
    if (target.kind !== 'image') {
      parts.push(formatReferenceToken(target))
      continue
    }
    if (target.attachmentId) {
      const index = attachmentIds.indexOf(target.attachmentId) + 1
      if (index >= 1) parts.push(`[${imageRefLabel(index)}]`)
      continue
    }
    if (target.index >= 1 && target.index <= imagePaths.length) {
      parts.push(`[${imageRefLabel(target.index)}]`)
    }
  }
  const body = parts.join('').trim()
  if (imagePaths.length === 0) return body
  const manifest = imagePaths.map((path, i) => `${imageRefLabel(i + 1)}: ${path}`).join('\n')
  return body ? `${body}\n\n${manifest}` : manifest
}

/**
 * Matches `serializeDraftForSend`: a draft holding only an unattached image chip (left behind by
 * removing an attachment or restoring a persisted draft) serializes to `''`, so it must not enable
 * Send.
 */
export const hasSendableDraft = (wire: string, attachmentCount: number): boolean => {
  if (attachmentCount > 0) return true
  // Most edits start with sendable text. Only skip leading orphan image
  // references, using the same matcher as the serializer.
  for (let i = 0; i < wire.length; ) {
    if (/\s/.test(wire[i] ?? '')) {
      i++
      continue
    }
    const token = matchReferenceToken(wire, i)
    if (token?.target.kind !== 'image') return true
    i = token.end
  }
  return false
}

const MANIFEST_LABEL_PREFIX = imageRefLabel(1).replace(/\d+$/, '')
const IMAGE_MANIFEST_TAIL_RE = new RegExp(
  `(?:^|\\n\\n)${MANIFEST_LABEL_PREFIX}\\d+: [^\\n]+(?:\\n${MANIFEST_LABEL_PREFIX}\\d+: [^\\n]+)*\\n?$`
)

/**
 * Removes the trailing image-path manifest appended by `serializeDraftForSend` so sent bubbles
 * never render internal clipboard paths. Display-only: the wire body sent to agents keeps it.
 */
export const stripImageManifest = (text: string): string => text.replace(IMAGE_MANIFEST_TAIL_RE, '')
