import type { Terminal as HeadlessTerminal, IBufferCell, IBufferLine } from '@xterm/headless'
import { isCompletedTurnLine, KIMI_QUEUE_FOOTER_RE } from './busy-chrome.ts'
import { hasComposerAutocomplete } from './local-menu.ts'
import {
  COMPOSER_PROMPT_LINE_RE,
  findBottomRegion,
  findPersistentComposer,
} from './screen-activity.ts'

export type ComposerDraftReason = 'text' | 'chip' | 'autocomplete' | 'queued'

export interface ComposerDraftProbeResult {
  hasDraft: boolean
  reason?: ComposerDraftReason
}

export type ComposerScreenSource = Pick<HeadlessTerminal, 'rows' | 'cols' | 'buffer'>

const CM_P16 = 1 << 24
const CM_P256 = 2 << 24
const CM_RGB = 3 << 24
const PROMPT_TOKEN_RE = /^\s*(?:[│┃]\s*)?(?:✨\s*)?[>❯›](?:\s|$)/
const PROMPT_CHAR_RE = /^[>❯›]$/
const COMPOSER_FRAME_CHAR_RE = /^[╭│]$/
const PROMPT_PLACEHOLDER_RE = /^(?:Ask anything|Type your message)$/i
// Claude shows this hint inside its own composer while messages sit in its queue, dim except for
// the block cursor (inverse) on the first letter, which would otherwise read as a pasted chip.
const QUEUED_EDIT_PLACEHOLDER_RE = /^press\s+up\s+to\s+edit(?:\s+queued\s+messages?)?$/i
const QUEUED_HINT_RE =
  /^\s*(?:[│┃]\s*)?(?:[1-9]\d*\s+(?:messages?|prompts?)\s+queued(?:\s*[(·].*)?|queued (?:messages?|prompts?):?|(?:press\s+)?ctrl[+-]x to edit|ctrl[+-]s to (?:queue|send))\s*(?:[│┃]\s*)?$/i
// Canonical-mode PTYs (ECHOCTL) echo control keys such as Esc/Ctrl+C as literal caret pairs
// (`^[`, `^C`, `^?`) after the prompt; a composer holding only those echoes has no real draft.
const CARET_CONTROL_ECHO_ONLY_RE = /^(?:\^[@-_?])+$/

const isGrayPlaceholderColor = (mode: number, color: number): boolean => {
  if (mode === CM_P16) return color === 8
  if (mode === CM_P256) return color === 8 || (color >= 232 && color <= 245)
  if (mode !== CM_RGB) return false
  const r = (color >> 16) & 0xff
  const g = (color >> 8) & 0xff
  const b = color & 0xff
  const max = Math.max(r, g, b)
  return max <= 145 && max - Math.min(r, g, b) <= 24
}

const isRealInputCell = (
  cell: IBufferCell,
  chars: string,
  composerDimmed: boolean
): ComposerDraftReason | null => {
  if (!chars.trim()) return null
  if (cell.isInverse() !== 0 || cell.getBgColorMode() !== 0) return 'chip'
  const fgMode = cell.getFgColorMode()
  if (fgMode !== 0 && isGrayPlaceholderColor(fgMode, cell.getFgColor())) return null
  if (cell.isDim() !== 0 && !composerDimmed) return null
  return 'text'
}

const promptStartCol = (line: IBufferLine | undefined, text: string, cols: number): number => {
  if (!line) return 0
  const match = PROMPT_TOKEN_RE.exec(text)
  if (!match) return 0
  let col = 0
  const target = match[0].length
  while (col < cols) {
    const cell = line.getCell(col)
    if (!cell) break
    col += Math.max(1, cell.getWidth())
    if ([...text.slice(0, target)].length <= col) break
  }
  return Math.min(col, cols)
}

const findBoxCols = (line: IBufferLine | undefined): { left: number; right: number } => {
  if (!line) return { left: -1, right: -1 }
  let left = -1
  let right = -1
  for (let x = 0; x < line.length; x += 1) {
    const chars = line.getCell(x)?.getChars() ?? ''
    if (!chars.trim()) continue
    if (left < 0 && /^[╭┌╰└]$/.test(chars)) left = x
    right = /^[╮┐╯┘]$/.test(chars) ? x : -1
  }
  return { left, right }
}

const isTrailingPipe = (line: IBufferLine, x: number, width: number, chars: string): boolean => {
  if (!/^[│┃]$/.test(chars)) return false
  for (let next = x + width; next < line.length; next += 1) {
    if ((line.getCell(next)?.getChars() ?? '').trim()) return false
  }
  return true
}

const scanComposerLine = (
  line: IBufferLine | undefined,
  startCol: number,
  endCol: number,
  trailingPipeStart: number,
  composerDimmed: boolean,
  textParts: string[]
): 'chip' | null => {
  if (!line) return null
  for (let x = startCol; x < endCol; x += 1) {
    const cell = line.getCell(x)
    if (!cell) break
    const chars = cell.getChars()
    const width = Math.max(1, cell.getWidth())
    if (x >= trailingPipeStart && isTrailingPipe(line, x, width, chars)) break
    const reason = isRealInputCell(cell, chars, composerDimmed)
    if (reason === 'chip') return 'chip'
    if (reason === 'text') textParts.push(chars)
    x += width - 1
  }
  return null
}

interface ComposerWindow {
  start: number
  end: number
  promptIndex: number
  leftCol: number
  rightCol: number
}

const findComposerWindow = (
  nonEmpty: string[],
  lineAt: (i: number) => IBufferLine | undefined,
  composerOnly: boolean
): ComposerWindow | null => {
  const persistent = findPersistentComposer(nonEmpty)
  if (persistent) {
    const topCols = findBoxCols(lineAt(persistent.top))
    const bottomCols = findBoxCols(lineAt(persistent.bottom))
    return {
      start: persistent.top + 1,
      end: persistent.bottom - 1,
      promptIndex: persistent.prompt,
      leftCol: Math.max(topCols.left, bottomCols.left),
      rightCol: Math.max(topCols.right, bottomCols.right),
    }
  }
  const unboxedEnd = (start: number, end: number) => {
    if (!composerOnly) return end
    let last = start
    while (last < end && lineAt(last + 1)?.isWrapped) last += 1
    return last
  }
  const fallback = { leftCol: -1, rightCol: -1 }
  const { composerTop, scanEnd } = findBottomRegion(nonEmpty)
  if (composerTop >= 0 && COMPOSER_PROMPT_LINE_RE.test(nonEmpty[composerTop] ?? '')) {
    return {
      start: composerTop,
      end: unboxedEnd(composerTop, scanEnd),
      promptIndex: composerTop,
      ...fallback,
    }
  }
  for (let i = nonEmpty.length - 1; i >= Math.max(0, nonEmpty.length - 6); i -= 1) {
    if (COMPOSER_PROMPT_LINE_RE.test(nonEmpty[i] ?? '')) {
      return { start: i, end: unboxedEnd(i, nonEmpty.length - 1), promptIndex: i, ...fallback }
    }
  }
  return null
}

/** Non-empty screen rows and the composer window among them. */
const readComposer = (screen: ComposerScreenSource, composerOnly: boolean) => {
  const buf = screen.buffer.active
  const nonEmpty: string[] = []
  const rowIndexes: number[] = []
  for (let row = 0; row < screen.rows; row += 1) {
    const y = buf.baseY + row
    const text = buf.getLine(y)?.translateToString(true) ?? ''
    if (text.trim().length === 0) continue
    nonEmpty.push(text)
    rowIndexes.push(y)
  }
  const lineAt = (i: number) => {
    const y = rowIndexes[i]
    return y === undefined ? undefined : buf.getLine(y)
  }
  return { nonEmpty, lineAt, window: findComposerWindow(nonEmpty, lineAt, composerOnly) }
}

/** A prompt row's text without its prompt marker and box borders. */
const promptText = (row: string) =>
  row
    .replace(PROMPT_TOKEN_RE, '')
    .replace(/[│┃]\s*$/, '')
    .trim()

/** Whether the composer's prompt row holds nothing but `/`, the key that opens a palette. */
export const hasLoneSlashDraft = (screen: ComposerScreenSource): boolean => {
  const { nonEmpty, window } = readComposer(screen, false)
  const row = window ? (nonEmpty[window.promptIndex] ?? '') : ''
  return PROMPT_TOKEN_RE.test(row) && promptText(row) === '/'
}

// Unfocused CLIs (e.g. Kimi on ?1004h focus-out) dim the whole composer including its prompt,
// whereas focused composers dim only placeholder text relative to a bright prompt.
const detectComposerDimmed = (
  window: ComposerWindow,
  nonEmpty: string[],
  lineAt: (i: number) => IBufferLine | undefined,
  cols: number
): boolean => {
  const promptLine = lineAt(window.promptIndex)
  const promptText = nonEmpty[window.promptIndex] ?? ''
  if (promptLine && PROMPT_TOKEN_RE.test(promptText)) {
    const endCol = promptStartCol(promptLine, promptText, cols)
    for (let x = 0; x < endCol; x += 1) {
      const cell = promptLine.getCell(x)
      if (cell && PROMPT_CHAR_RE.test(cell.getChars())) return cell.isDim() !== 0
    }
  }
  for (const idx of [window.promptIndex, window.start - 1]) {
    const line = lineAt(idx)
    if (!line) continue
    for (let x = 0; x < cols; x += 1) {
      const cell = line.getCell(x)
      if (cell && COMPOSER_FRAME_CHAR_RE.test(cell.getChars())) return cell.isDim() !== 0
    }
  }
  return false
}

// Reads cell attributes inside the CLI composer so dim placeholders ("Try ...") never block
// auto-sleep while real text, attachment chips, and autocomplete/queued hints always do.
export const probeComposerDraft = (
  screen: ComposerScreenSource,
  { composerOnly = false } = {}
): ComposerDraftProbeResult => {
  const { nonEmpty, lineAt, window } = readComposer(screen, composerOnly)
  if (!window) return { hasDraft: false }
  if (hasComposerAutocomplete(nonEmpty, window.promptIndex)) {
    return { hasDraft: true, reason: 'autocomplete' }
  }
  if (!composerOnly) {
    for (let i = window.end; i >= Math.max(0, window.start - 3); i -= 1) {
      const line = nonEmpty[i] ?? ''
      if (isCompletedTurnLine(line)) break
      if (QUEUED_HINT_RE.test(line) || KIMI_QUEUE_FOOTER_RE.test(line)) {
        return { hasDraft: true, reason: 'queued' }
      }
    }
  }
  const composerDimmed = detectComposerDimmed(window, nonEmpty, lineAt, screen.cols)
  const textParts: string[] = []
  for (let i = window.start; i <= window.end; i += 1) {
    const line = lineAt(i)
    const text = nonEmpty[i] ?? ''
    if (i === window.promptIndex) {
      const placeholder = promptText(text)
      if (QUEUED_EDIT_PLACEHOLDER_RE.test(placeholder)) continue
      if (composerOnly && PROMPT_PLACEHOLDER_RE.test(placeholder)) continue
    }
    const promptCol = i === window.promptIndex ? promptStartCol(line, text, screen.cols) : 0
    const boxed = window.rightCol > window.leftCol && window.leftCol >= 0
    const startCol = boxed ? Math.max(promptCol, window.leftCol + 1) : promptCol
    const endCol = boxed ? Math.min(screen.cols, window.rightCol) : screen.cols
    // Some composers draw the input row's right border one cell inside its box edge.
    const trailingPipeStart = boxed ? window.rightCol - 1 : startCol
    if (scanComposerLine(line, startCol, endCol, trailingPipeStart, composerDimmed, textParts)) {
      return { hasDraft: true, reason: 'chip' }
    }
  }
  const draftText = textParts.join('').replace(/\s+/g, '')
  if (!draftText || CARET_CONTROL_ECHO_ONLY_RE.test(draftText)) return { hasDraft: false }
  return { hasDraft: true, reason: 'text' }
}
