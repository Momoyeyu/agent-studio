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
  const plain = segments
    .map((segment) => (segment.type === 'ref' ? `@${resolve(segment.target).label}` : segment.text))
    .join('')
  dataTransfer.setData('text/plain', plain)
  dataTransfer.setData(REFERENCE_CLIPBOARD_MIME, encodeClipboardPayload(segments))
  dataTransfer.setData('text/html', segmentsToClipboardHtml(segments, resolve))
}

const isLineBlock = (node: Node | null): boolean =>
  Boolean(node && /^(DIV|P|LI|TR|H[1-6])$/.test(node.nodeName))

export const readFragmentSegments = (root: Node): ComposerSegment[] => {
  const segments: ComposerSegment[] = []
  const walk = (node: Node) => {
    const start = segments.length
    for (let i = 0; i < node.childNodes.length; i += 1) {
      const child = node.childNodes[i]
      if (!child) continue
      if (child.nodeType === Node.TEXT_NODE) {
        const text = (child as Text).data.replace(/\r\n?/g, '\n')
        if (!text.trim() && (isLineBlock(child.previousSibling) || isLineBlock(child.nextSibling)))
          continue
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
      if (isLineBlock(el)) {
        if (segments.length > start || isLineBlock(el.previousElementSibling)) {
          segments.push({ type: 'text', text: '\n' })
        }
        if (el.childNodes.length === 1 && el.firstChild?.nodeName === 'BR') continue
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
