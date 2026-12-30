import {
  isBackspaceSeq,
  isDraftClearControlSeq,
  isForwardDeleteSeq,
  isKittyKeyReleaseSeq,
  isModifiedNewlineSeq,
  isSubmitEnterSeq,
  isTerminalProtocolReply,
  stripTerminalInputControls,
} from '../../../shared/terminal.ts'
import { decodeKittyPrintableText, isPlainKittyBackspace, matchKittyTokens } from './ime-kitty.ts'

const ESC = '\u001b'
const MAX_CONTEXT_CODE_POINTS = 32

const hasControlChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) < 0x20) return true
  }
  return false
}

const splitTrailingToken = (value: string): { hadSeparator: boolean; trailing: string } => {
  let hadSeparator = false
  let lastSeparatorEnd = 0
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i] ?? ''
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f || /\s/.test(ch)) {
      hadSeparator = true
      lastSeparatorEnd = i + 1
    }
  }
  return { hadSeparator, trailing: value.slice(lastSeparatorEnd) }
}

const takeLastCodePoints = (value: string, max: number): string => {
  const chars = [...value]
  if (chars.length <= max) return value
  return chars.slice(-max).join('')
}

const eraseCodePoints = (prev: string, data: string): string => {
  let count = data.length
  if (data.startsWith(ESC)) {
    const tokens = matchKittyTokens(data)
    if (!tokens || !isPlainKittyBackspace(tokens)) return ''
    count = tokens.length
  }
  const chars = [...prev]
  return chars.slice(0, Math.max(0, chars.length - count)).join('')
}

const extractPrintableInput = (data: string): string | null => {
  const unbracketed = data.replaceAll(`${ESC}[200~`, '').replaceAll(`${ESC}[201~`, '')
  if (!unbracketed.includes(ESC)) return unbracketed
  const tokens = matchKittyTokens(unbracketed)
  return tokens ? decodeKittyPrintableText(tokens) : null
}

export const advanceImeContext = (prev: string, data: string): string | null => {
  if (!data || isTerminalProtocolReply(data) || isKittyKeyReleaseSeq(data)) return null
  if (isForwardDeleteSeq(data)) return prev
  if (isBackspaceSeq(data)) return eraseCodePoints(prev, data)
  if (isSubmitEnterSeq(data) || isModifiedNewlineSeq(data) || isDraftClearControlSeq(data)) {
    return ''
  }

  const hadBracketedPaste = data.includes(`${ESC}[200~`) || data.includes(`${ESC}[201~`)
  const printableInput = hadBracketedPaste
    ? data.replaceAll(`${ESC}[200~`, '').replaceAll(`${ESC}[201~`, '')
    : extractPrintableInput(data)
  if (printableInput === null || (!hadBracketedPaste && hasControlChar(printableInput))) return ''

  const stripped = stripTerminalInputControls(printableInput.replace(/[\r\n\t]/g, ' '))
  if (!stripped) return ''

  const { hadSeparator, trailing } = splitTrailingToken(stripped)
  if (hadSeparator) {
    return takeLastCodePoints(trailing, MAX_CONTEXT_CODE_POINTS)
  }
  return takeLastCodePoints(prev + stripped, MAX_CONTEXT_CODE_POINTS)
}

export const getTextareaContextValue = (contextBuffer: string): string =>
  contextBuffer ? ` ${contextBuffer}` : ''
