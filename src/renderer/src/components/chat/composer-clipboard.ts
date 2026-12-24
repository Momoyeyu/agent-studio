import type { ReferenceDisplay } from '../../reference-display.ts'
import { type ReferenceTarget, referenceDataAttributes } from '../../reference-tokens.ts'
import { CUSHION } from './composer-chip-guard.ts'
import {
  type ComposerSegment,
  decodeClipboardPayload,
  encodeClipboardPayload,
  normalizeSegments,
  parseComposerWire,
  REFERENCE_CLIPBOARD_MIME,
  serializeComposerSegments,
} from './composer-doc.ts'
import { getHostSelectionRange, readContainerSegments } from './composer-dom.ts'

export type ClipboardSegmentSource = 'mime' | 'html' | 'text'

export interface ClipboardReadResult {
  segments: ComposerSegment[]
  source: ClipboardSegmentSource
}

export type ChipDisplayResolver = (target: ReferenceTarget) => ReferenceDisplay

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

/** One `<div>` per line (empty lines as `<div><br></div>`) so `readContainerSegments` round-trips. */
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

/**
 * Serializes segments into composer-ready HTML using real `contenteditable="false"` chip elements,
 * so `execCommand('insertHTML')` keeps paste and chip insertion on the browser's native undo stack.
 * Lines are separated by literal `\n` (not `<div>`) so inserting mid-line never splits the host's
 * current line or invents a leading newline when read back by `readContainerSegments`. Each chip
 * is wrapped in caret cushions inside the same undo unit so WebKit never has to insert them later.
 */
export const segmentsToEditorHtml = (
  segments: readonly ComposerSegment[],
  createChip: (target: ReferenceTarget) => HTMLElement
): string =>
  normalizeSegments(segments)
    .map((segment) =>
      segment.type === 'ref'
        ? `${CUSHION}${createChip(segment.target).outerHTML}${CUSHION}`
        : escapeHtml(segment.text)
    )
    .join('')

/**
 * Parses clipboard HTML into text + reference chips, discarding every external tag, style and
 * attribute. Returns null when the HTML carries no reference chip, so callers fall back to the
 * lossless `text/plain` flavor (which keeps indentation and blank lines from external editors).
 */
export const parseClipboardHtml = (html: string, doc: Document): ComposerSegment[] | null => {
  if (!html.includes('data-as-ref')) return null
  const parsed = new DOMParser().parseFromString(html, 'text/html')
  const segments = readContainerSegments(parsed.body ?? doc.createElement('div'))
  return hasReferenceSegment(segments) ? segments : null
}

/** Canonical wire text, private JSON payload, and chip-carrying HTML. */
export const writeSegmentsToDataTransfer = (
  dataTransfer: DataTransfer,
  segments: readonly ComposerSegment[],
  resolve: ChipDisplayResolver
): void => {
  dataTransfer.setData('text/plain', serializeComposerSegments(segments))
  dataTransfer.setData(REFERENCE_CLIPBOARD_MIME, encodeClipboardPayload(segments))
  dataTransfer.setData('text/html', segmentsToClipboardHtml(segments, resolve))
}

/**
 * Reads pasted content in fidelity order: private payload → chip-carrying HTML → plain text.
 * Plain text still runs through `parseComposerWire`, so pasting copied wire text from a terminal
 * restores chips while ordinary `@worker` / `@src/main.ts` stays plain text.
 */
export const readClipboardSegments = (
  dataTransfer: DataTransfer,
  doc: Document
): ClipboardReadResult | null => {
  const payload = dataTransfer.getData(REFERENCE_CLIPBOARD_MIME)
  if (payload) {
    const decoded = decodeClipboardPayload(payload)
    if (decoded) return { segments: decoded, source: 'mime' }
  }
  const html = dataTransfer.getData('text/html')
  if (html) {
    const fromHtml = parseClipboardHtml(html, doc)
    if (fromHtml) return { segments: fromHtml, source: 'html' }
  }
  const text = dataTransfer.getData('text/plain')
  if (text) return { segments: parseComposerWire(text.replace(/\r\n?/g, '\n')), source: 'text' }
  return null
}

/** Segments covered by the current selection inside `container`, or null when nothing is selected. */
export const readSelectedSegments = (container: HTMLElement): ComposerSegment[] | null => {
  const range = getHostSelectionRange(container)
  if (!range || range.collapsed) return null
  const segments = readContainerSegments(range.cloneContents())
  return segments.length > 0 ? segments : null
}

/**
 * Overrides native copy only when the selection actually contains a chip (or a stray caret
 * cushion), so ordinary text copy keeps native browser behavior (newlines, bidi, shortcuts).
 */
export const copySelectionWithChips = (
  event: ClipboardEvent,
  container: HTMLElement,
  resolve: ChipDisplayResolver
): boolean => {
  if (!event.clipboardData) return false
  const segments = readSelectedSegments(container)
  if (!segments) return false
  const hasCushion = getHostSelectionRange(container)?.toString().includes(CUSHION) ?? false
  if (!hasReferenceSegment(segments) && !hasCushion) return false
  event.preventDefault()
  writeSegmentsToDataTransfer(event.clipboardData, segments, resolve)
  return true
}

/** Cut = chip-aware copy, then delete the selection. Returns the remaining wire segments. */
export const cutSelectionWithChips = (
  event: ClipboardEvent,
  host: HTMLElement,
  resolve: ChipDisplayResolver
): ComposerSegment[] | null => {
  if (!copySelectionWithChips(event, host, resolve)) return null
  const range = getHostSelectionRange(host)
  range?.deleteContents()
  return readContainerSegments(host)
}
