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

const digitRuns = (text: string): string[] => text.match(/[0-9]+/g) ?? []

const hasOnlyOriginalDigitRuns = (cleaned: string, rawInput: string): boolean => {
  const available = new Map<string, number>()
  for (const run of digitRuns(rawInput)) available.set(run, (available.get(run) ?? 0) + 1)
  for (const run of digitRuns(cleaned)) {
    const count = available.get(run) ?? 0
    if (count === 0) return false
    available.set(run, count - 1)
  }
  return true
}

const ASCII_TOKEN = /[A-Za-z0-9_./-]+/g
const HAS_ASCII_ALNUM = /[A-Za-z0-9]/
const IDENTIFIER_MARKER = /.\/.|._.|--|[A-Za-z0-9]\.[A-Za-z0-9]|[a-z][A-Z]/

const extractIdentifiers = (rawInput: string): string[] => {
  const identifiers = new Set<string>()
  for (const match of rawInput.match(ASCII_TOKEN) ?? []) {
    const token = match
      .replace(/^[./]+/, '')
      .replace(/[./-]+$/, '')
      .replace(/^-(?!-)/, '')
    if (HAS_ASCII_ALNUM.test(token) && IDENTIFIER_MARKER.test(token)) identifiers.add(token)
  }
  return [...identifiers]
}

const hasPreservedIdentifiers = (cleaned: string, rawInput: string): boolean =>
  extractIdentifiers(rawInput).every((identifier) => cleaned.includes(identifier))

const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu
const LATIN_WORD = /[A-Za-z]{2,}/g
const LATIN_LETTER = /[A-Za-z]/

const countMatches = (text: string, pattern: RegExp): number => (text.match(pattern) ?? []).length

// Translation/rewrite drops a whole script; faithful code-mixed repair keeps the surrounding script.
const hasDroppedSourceScript = (cleaned: string, rawInput: string): boolean => {
  const rawCjk = countMatches(rawInput, CJK_CHAR)
  const cleanedCjk = countMatches(cleaned, CJK_CHAR)
  if (rawCjk >= 4 && cleanedCjk === 0 && LATIN_LETTER.test(cleaned)) return true
  return countMatches(rawInput, LATIN_WORD) >= 2 && cleanedCjk >= 4 && !LATIN_LETTER.test(cleaned)
}

const MARKDOWN_PATTERNS = [
  /^#{1,6}\s+\S/m,
  /^[ \t]*[-*+]\s+\S/m,
  /^[ \t]*\d+[.)]\s+\S/m,
  /^>\s?\S/m,
  /\*\*[^\s*][^\n]*?\*\*|__[^\s_][^\n]*?__/,
  /`[^`\n]+`/,
]

const introducesMarkdown = (cleaned: string, rawInput: string): boolean =>
  MARKDOWN_PATTERNS.some((pattern) => pattern.test(cleaned) && !pattern.test(rawInput))

export const acceptPolishOutput = (cleaned: string, rawInput: string): boolean => {
  if (!cleaned || !HAS_LETTER_OR_DIGIT.test(cleaned)) return false
  if (cleaned.length > Math.max(2 * rawInput.length, rawInput.length + 16)) return false
  if (rawInput.length >= 20 && cleaned.length < 0.3 * rawInput.length) return false
  if (RESIDUAL_MARKUP.test(cleaned)) return false
  if (hasAddedMetaPreamble(cleaned, rawInput)) return false
  if (!hasOnlyOriginalDigitRuns(cleaned, rawInput)) return false
  if (!hasPreservedIdentifiers(cleaned, rawInput)) return false
  if (hasDroppedSourceScript(cleaned, rawInput)) return false
  if (introducesMarkdown(cleaned, rawInput)) return false
  return true
}

export const evaluatePolishOutput = (rawOutput: string, rawInput: string): string | null => {
  const cleaned = cleanPolishOutput(rawOutput, rawInput)
  return acceptPolishOutput(cleaned, rawInput) ? cleaned : null
}
