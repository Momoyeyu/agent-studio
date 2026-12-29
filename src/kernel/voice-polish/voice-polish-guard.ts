const THINK_BLOCK = /<think>[\s\S]*?<\/think>/gi
const THINK_TRAILING = /<think>[\s\S]*$/i
const CONTROL_TOKENS = /<\|(?:im_start|im_end|endoftext|eot_id)\|>/gi
const CODE_FENCE = /^```[^\n]*\n([\s\S]*?)\n?```$/
const OUTPUT_WRAPPER = /^<output>([\s\S]*?)<\/output>$/i
const TRUNCATED_OUTPUT_CLOSE = /\s*<\/o?u?t?p?u?t?$/i
const INPUT_WRAPPER = /^<input>([\s\S]*?)<\/input>$/i
const RESIDUAL_MARKUP = /<think|<input|<output|<\|/i
const HAS_LETTER_OR_DIGIT = /[\p{L}\p{N}]/u

const QUOTE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['"', '"'],
  ["'", "'"],
  ['“', '”'],
  ['‘', '’'],
  ['「', '」'],
]

const unwrapQuotes = (text: string): string => {
  for (const [open, close] of QUOTE_PAIRS) {
    if (text.length >= 2 && text.startsWith(open) && text.endsWith(close)) {
      return text.slice(open.length, -close.length).trim()
    }
  }
  return text
}

const isWrappedInQuotes = (text: string): boolean => unwrapQuotes(text.trim()) !== text.trim()

/** Strips reasoning blocks, control tokens, fences, echoed tags, and stray quotes from model output. */
export const cleanPolishOutput = (rawOutput: string, rawInput: string): string => {
  let text = rawOutput.replace(THINK_BLOCK, '').replace(THINK_TRAILING, '')
  text = text.replace(CONTROL_TOKENS, '').trim()
  const fence = CODE_FENCE.exec(text)
  if (fence) text = (fence[1] ?? '').trim()
  if (!rawInput.includes('<output>')) {
    const wrapped = OUTPUT_WRAPPER.exec(text)
    if (wrapped) text = (wrapped[1] ?? '').trim()
    text = text.replace(TRUNCATED_OUTPUT_CLOSE, '').trim()
  }
  const echoed = INPUT_WRAPPER.exec(text)
  if (echoed) text = (echoed[1] ?? '').trim()
  if (!isWrappedInQuotes(rawInput)) text = unwrapQuotes(text)
  return text.trim()
}

const META_PREAMBLES = ['好的', '以下是', '这是整理', 'Sure,', 'Here is', "Here's", 'Certainly']

const hasAddedMetaPreamble = (cleaned: string, rawInput: string): boolean => {
  const raw = rawInput.trimStart()
  return META_PREAMBLES.some((prefix) => cleaned.startsWith(prefix) && !raw.startsWith(prefix))
}

/**
 * Rejects empty, punctuation-only, wildly resized, markup-leaking, or meta-prefaced rewrites.
 * The `<0.3x` floor only applies from 20 chars up so heavy filler removal on short utterances
 * (e.g. "嗯嗯嗯好的" → "好") is not false-rejected.
 */
export const acceptPolishOutput = (cleaned: string, rawInput: string): boolean => {
  if (!cleaned || !HAS_LETTER_OR_DIGIT.test(cleaned)) return false
  if (cleaned.length > Math.max(2 * rawInput.length, rawInput.length + 16)) return false
  if (rawInput.length >= 20 && cleaned.length < 0.3 * rawInput.length) return false
  if (RESIDUAL_MARKUP.test(cleaned)) return false
  if (hasAddedMetaPreamble(cleaned, rawInput)) return false
  return true
}

/** Returns the cleaned text when it passes every guard, or `null` so the caller falls back to raw. */
export const evaluatePolishOutput = (rawOutput: string, rawInput: string): string | null => {
  const cleaned = cleanPolishOutput(rawOutput, rawInput)
  return acceptPolishOutput(cleaned, rawInput) ? cleaned : null
}
