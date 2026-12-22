// Some TUIs (e.g. Codex) re-send an identical text-free synchronized-output frame many times per
// second: `?2026h` + SGR/CUP/cursor-visibility + `?2026l`. xterm repaints every row on each
// `?2026l`, so the repeats compete with trackpad scrolling. A repeat that directly follows the
// same frame (at most complete title updates in between) is idempotent — the parser is back in
// ground state and SGR/CUP/DECTCEM restate absolute values — so dropping it is lossless. The first
// copy, and any frame after other output (including split sequences), is always written.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matches raw VT control sequences
const IDLE_FRAME_RE = /\x1b\[\?2026h(?:\x1b\[[0-9;]*[mH]|\x1b\[\?25[hl])*\x1b\[\?2026l/g
// Complete window/icon title updates (spinners) between repeats don't touch screen or cursor state.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matches raw OSC title sequences
const TITLE_ONLY_RE = /^(?:\x1b\][012];[^\x07\x1b]*(?:\x07|\x1b\\))+$/

const passThrough = (state: IdleFrameState, text: string): string => {
  if (text && !TITLE_ONLY_RE.test(text)) state.lastIdleFrame = null
  return text
}

export interface IdleFrameState {
  lastIdleFrame: string | null
}

export const dropRepeatedIdleFrames = (state: IdleFrameState, data: string): string => {
  if (!data.includes('\x1b[?2026l')) return passThrough(state, data)
  let out = ''
  let cursor = 0
  for (const match of data.matchAll(IDLE_FRAME_RE)) {
    const frame = match[0]
    out += passThrough(state, data.slice(cursor, match.index))
    if (frame !== state.lastIdleFrame) out += frame
    state.lastIdleFrame = frame
    cursor = match.index + frame.length
  }
  return out + passThrough(state, data.slice(cursor))
}
