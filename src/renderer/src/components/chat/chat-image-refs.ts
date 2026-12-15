const SERIALIZE_IMAGE_REF_RE = /@(\[图片\s*\d+\])/g

export interface ImageRefTarget {
  index: number
  label: string
}

export interface ImageMentionQuery {
  start: number
  end: number
  query: string
}

export interface TextEditResult {
  text: string
  caret: number
}

export const imageRefLabel = (index: number): string => `图片 ${index}`

export const imageRefToken = (index: number): string => `@[图片 ${index}]`

const trailingGap = (rest: string): string => (rest && /^\s/.test(rest) ? '' : ' ')

export const insertImageRef = (
  draft: string,
  selectionStart: number,
  selectionEnd: number,
  index: number
): TextEditResult => {
  const before = draft.slice(0, selectionStart)
  const after = draft.slice(selectionEnd)
  const leading = before && !/\s$/.test(before) ? ' ' : ''
  const inserted = `${leading}${imageRefToken(index)}${trailingGap(after)}`
  return { text: `${before}${inserted}${after}`, caret: before.length + inserted.length }
}

export const findImageMentionQuery = (
  draft: string,
  caret: number,
  attachmentCount: number
): ImageMentionQuery | null => {
  if (attachmentCount <= 0 || caret <= 0 || caret > draft.length) return null
  const floor = Math.max(0, caret - 24)
  for (let i = caret - 1; i >= floor; i -= 1) {
    const ch = draft[i] ?? ''
    if (/[\s[\]()`]/.test(ch)) return null
    if (ch !== '@') continue
    const prev = draft[i - 1] ?? ''
    if (prev && !/\s/.test(prev)) return null
    return { start: i, end: caret, query: draft.slice(i + 1, caret) }
  }
  return null
}

export const filterImageMentions = (query: string, attachmentCount: number): ImageRefTarget[] => {
  const needle = query.trim().replace(/^\[/, '').replace(/\s+/g, '')
  const all: ImageRefTarget[] = Array.from({ length: Math.max(0, attachmentCount) }, (_, i) => {
    const index = i + 1
    return { index, label: imageRefLabel(index) }
  })
  if (!needle) return all
  return all.filter(
    (item) => String(item.index) === needle || item.label.replace(/\s+/g, '').includes(needle)
  )
}

export const applyImageMentionCompletion = (
  draft: string,
  mention: ImageMentionQuery,
  index: number
): TextEditResult => {
  const before = draft.slice(0, mention.start)
  const after = draft.slice(mention.end)
  const inserted = `${imageRefToken(index)}${trailingGap(after)}`
  return { text: `${before}${inserted}${after}`, caret: before.length + inserted.length }
}

export const removeImageRefAndRenumber = (draft: string, removedIndex: number): string => {
  if (removedIndex < 1) return draft
  const kept: string[] = []
  for (const line of draft.split('\n')) {
    const next = line.replace(
      /@\[图片\s*(\d+)\] ?| ?@\[图片\s*(\d+)\]/g,
      (match, rightIdx: string | undefined, leftIdx: string | undefined) => {
        const index = Number.parseInt(rightIdx ?? leftIdx ?? '', 10)
        if (index > removedIndex) return match.replace(/\d+/, String(index - 1))
        if (index < removedIndex) return match
        return ''
      }
    )
    if (next.trim() === '' && line.trim() !== '') continue
    kept.push(next)
  }
  return kept.join('\n')
}

export const serializeDraftWithImages = (draft: string, imagePaths: string[]): string => {
  const body = draft.trim().replace(SERIALIZE_IMAGE_REF_RE, '$1')
  if (imagePaths.length === 0) return body
  const manifest = imagePaths.map((path, i) => `${imageRefLabel(i + 1)}: ${path}`).join('\n')
  return body ? `${body}\n\n${manifest}` : manifest
}
