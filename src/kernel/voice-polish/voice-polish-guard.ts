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

/** Maximal ASCII digit runs, mirroring `digit_runs` in `src-tauri/src/voice/cleanup.rs`. */
const digitRuns = (text: string): string[] => text.match(/[0-9]+/g) ?? []

/**
 * Polish may drop a self-corrected number ("3 个，不对，5 个" → "5 个"), so unlike the exact
 * equality in `cleanup.rs` this only requires every output run to exist in the raw transcript
 * with at least the same multiplicity ("50" → "5" or "5 个" → "5 个 5 个" are rejected).
 */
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
// Internal `/` or `_`, `--`, `.` between alphanumerics, or camelCase.
const IDENTIFIER_MARKER = /.\/.|._.|--|[A-Za-z0-9]\.[A-Za-z0-9]|[a-z][A-Z]/

/**
 * Extracts identifier-like ASCII tokens (paths, filenames, flags, snake_case, camelCase) straight
 * from raw dictation instead of splitting on whitespace, so unspaced CJK such as
 * "改一下src/main.ts里的bug" yields "src/main.ts". Edge `.`/`/`/`-` and a lone leading `-` are
 * trimmed as punctuation; a leading `--` stays so flags like `--force` cannot be silently dropped.
 */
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

/** Every identifier-like token in the raw transcript must survive verbatim (case-sensitive). */
const hasPreservedIdentifiers = (cleaned: string, rawInput: string): boolean =>
  extractIdentifiers(rawInput).every((identifier) => cleaned.includes(identifier))

/**
 * Rejects empty, punctuation-only, wildly resized, markup-leaking, meta-prefaced, digit-altering,
 * or identifier-corrupting rewrites.
 * The `<0.3x` floor only applies from 20 chars up so heavy filler removal on short utterances
 * (e.g. "嗯嗯嗯好的" → "好") is not false-rejected.
 */
export const acceptPolishOutput = (cleaned: string, rawInput: string): boolean => {
  if (!cleaned || !HAS_LETTER_OR_DIGIT.test(cleaned)) return false
  if (cleaned.length > Math.max(2 * rawInput.length, rawInput.length + 16)) return false
  if (rawInput.length >= 20 && cleaned.length < 0.3 * rawInput.length) return false
  if (RESIDUAL_MARKUP.test(cleaned)) return false
  if (hasAddedMetaPreamble(cleaned, rawInput)) return false
  if (!hasOnlyOriginalDigitRuns(cleaned, rawInput)) return false
  if (!hasPreservedIdentifiers(cleaned, rawInput)) return false
  return true
}

/** Returns the cleaned text when it passes every guard, or `null` so the caller falls back to raw. */
export const evaluatePolishOutput = (rawOutput: string, rawInput: string): string | null => {
  const cleaned = cleanPolishOutput(rawOutput, rawInput)
  return acceptPolishOutput(cleaned, rawInput) ? cleaned : null
}
