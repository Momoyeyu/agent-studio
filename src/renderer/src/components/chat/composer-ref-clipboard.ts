import type { ReferenceDisplay } from '../../reference-display.ts'
import {
  REF_DATA_ATTR,
  type ReferenceTarget,
  readReferenceDataAttributes,
  referenceDataAttributes,
} from '../../reference-tokens.ts'
import {
  type ComposerSegment,
  decodeClipboardPayload,
  encodeClipboardPayload,
  normalizeSegments,
  REFERENCE_CLIPBOARD_MIME,
  serializeComposerSegments,
} from './composer-doc.ts'

export type ChipDisplayResolver = (target: ReferenceTarget) => ReferenceDisplay

export interface ClipboardWireRead {
  wire: string
  source: 'mime' | 'html' | 'text'
}

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c] ?? c)

export const hasReferenceSegment = (segments: readonly ComposerSegment[]): boolean =>
  segments.some((segment) => segment.type === 'ref')

const chipHtml = (target: ReferenceTarget, resolve: ChipDisplayResolver): string => {
  const attrs = Object.entries(referenceDataAttributes(target))
    .map(([key, value]) => ` ${key}="${escapeHtml(value)}"`)
    .join('')
  return `<span${attrs}>${escapeHtml(resolve(target).label)}</span>`
}

export const segmentsToClipboardHtml = (
  segments: readonly ComposerSegment[],
  resolve: ChipDisplayResolver
): string => {
  const lines: string[][] = [[]]
  for (const segment of normalizeSegments(segments)) {
    if (segment.type === 'ref') {
      lines[lines.length - 1]?.push(chipHtml(segment.target, resolve))
      continue
    }
    const parts = segment.text.split('\n')
    parts.forEach((part, index) => {
      if (index > 0) lines.push([])
      if (part) lines[lines.length - 1]?.push(escapeHtml(part))
    })
  }
  return lines.map((parts) => `<div>${parts.length > 0 ? parts.join('') : '<br>'}</div>`).join('')
}

export const writeSegmentsToDataTransfer = (
  dataTransfer: DataTransfer,
  segments: readonly ComposerSegment[],
  resolve: ChipDisplayResolver
): void => {
  dataTransfer.setData('text/plain', serializeComposerSegments(segments))
  dataTransfer.setData(REFERENCE_CLIPBOARD_MIME, encodeClipboardPayload(segments))
  dataTransfer.setData('text/html', segmentsToClipboardHtml(segments, resolve))
}

const isLineBlock = (node: Node): boolean =>
  node.nodeType === Node.ELEMENT_NODE && /^(DIV|P|LI|TR|H[1-6])$/.test((node as Element).tagName)

// Reads plain text + reference chips only (no HTML semantics/styling): line breaks from \n, BR,
// and block boundaries; cushions/other elements contribute plain text verbatim.
export const readFragmentSegments = (root: Node): ComposerSegment[] => {
  const segments: ComposerSegment[] = []
  const walk = (node: Node) => {
    for (let i = 0; i < node.childNodes.length; i += 1) {
      const child = node.childNodes[i]
      if (!child) continue
      if (child.nodeType === Node.TEXT_NODE) {
        const text = (child as Text).data.replace(/\r\n?/g, '\n')
        if (text) segments.push({ type: 'text', text })
        continue
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue
      const el = child as Element
      const target = readReferenceDataAttributes((name) => el.getAttribute(name))
      if (target) {
        segments.push({ type: 'ref', target })
        continue
      }
      if (el.tagName === 'BR') {
        segments.push({ type: 'text', text: '\n' })
        continue
      }
      if (isLineBlock(el) && segments.length > 0 && i > 0) {
        segments.push({ type: 'text', text: '\n' })
      }
      walk(el)
    }
  }
  walk(root)
  return normalizeSegments(segments)
}

const readChipsOnlyHtml = (html: string): string | null => {
  if (!html.includes(REF_DATA_ATTR) || typeof DOMParser === 'undefined') return null
  const parsed = new DOMParser().parseFromString(html, 'text/html')
  const segments = readFragmentSegments(parsed.body)
  return hasReferenceSegment(segments) ? serializeComposerSegments(segments) : null
}

export const normalizePastedText = (text: string): string => text.replace(/\r\n?/g, '\n')

// Paste stays plain text; only the private MIME (or our own chip HTML fallback) restores chips.
export const readClipboardWire = (dataTransfer: DataTransfer): ClipboardWireRead | null => {
  const payload = dataTransfer.getData(REFERENCE_CLIPBOARD_MIME)
  const decoded = payload ? decodeClipboardPayload(payload) : null
  if (decoded) {
    return { wire: normalizePastedText(serializeComposerSegments(decoded)), source: 'mime' }
  }
  const html = dataTransfer.getData('text/html')
  const fromHtml = html ? readChipsOnlyHtml(html) : null
  if (fromHtml !== null) return { wire: fromHtml, source: 'html' }
  const text = dataTransfer.getData('text/plain')
  if (text) return { wire: normalizePastedText(text), source: 'text' }
  return null
}

export const hasClipboardImage = (dataTransfer: DataTransfer): boolean =>
  Array.from(dataTransfer.items).some((item) => item.type.startsWith('image/'))
