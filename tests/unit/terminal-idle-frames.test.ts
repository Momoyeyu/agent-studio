import { Terminal } from '@xterm/headless'
import { describe, expect, it } from 'vitest'
import {
  dropRepeatedIdleFrames,
  type IdleFrameState,
} from '../../src/renderer/src/components/terminal-idle-frames.ts'

const IDLE = '\x1b[?2026h\x1b[39m\x1b[49m\x1b[0m\x1b[31;3H\x1b[?25h\x1b[?2026l'
const OTHER_IDLE = '\x1b[?2026h\x1b[0m\x1b[12;5H\x1b[?25h\x1b[?2026l'
const BODY_FRAME = '\x1b[?2026h\x1b[31;3Hhi\x1b[?2026l'

const run = (chunks: string[]) => {
  const state: IdleFrameState = { lastIdleFrame: null }
  return chunks.map((chunk) => dropRepeatedIdleFrames(state, chunk))
}

const screen = async (chunks: string[]) => {
  const term = new Terminal({ cols: 40, rows: 32, allowProposedApi: true })
  for (const chunk of chunks) await new Promise<void>((resolve) => term.write(chunk, resolve))
  const buffer = term.buffer.active
  const lines = Array.from({ length: buffer.length }, (_, i) =>
    buffer.getLine(i)?.translateToString(true)
  )
  const state = { lines, x: buffer.cursorX, y: buffer.cursorY, modes: { ...term.modes } }
  term.dispose()
  return state
}

describe('dropRepeatedIdleFrames', () => {
  it('keeps the first idle frame and drops adjacent identical repeats within and across chunks', () => {
    expect(run([`a${IDLE}${IDLE}${IDLE}`, IDLE, `${IDLE}b`])).toEqual([`a${IDLE}`, '', 'b'])
  })

  it('writes the frame again after any intervening output, different frame, or partial bytes', () => {
    expect(run([IDLE, 'x', IDLE])).toEqual([IDLE, 'x', IDLE])
    expect(run([IDLE, OTHER_IDLE, IDLE])).toEqual([IDLE, OTHER_IDLE, IDLE])
    expect(run([IDLE, IDLE.slice(0, 9), IDLE.slice(9)])).toEqual([
      IDLE,
      IDLE.slice(0, 9),
      IDLE.slice(9),
    ])
  })

  it('treats complete title updates between repeats as transparent, but not partial ones', () => {
    const title = '\x1b]0;⠸ working\x07'
    const stTitle = '\x1b]2;done\x1b\\'
    expect(run([IDLE, `${title}${IDLE}`, `${stTitle}${IDLE}`])).toEqual([IDLE, title, stTitle])
    expect(run([IDLE, '\x1b]0;half', `\x07${IDLE}`])).toEqual([IDLE, '\x1b]0;half', `\x07${IDLE}`])
    expect(run([IDLE, `\x1b]8;;https://x\x07${IDLE}`])).toEqual([
      IDLE,
      `\x1b]8;;https://x\x07${IDLE}`,
    ])
  })

  it('never drops frames that carry text, erase, or other controls', () => {
    const erase = '\x1b[?2026h\x1b[2J\x1b[?2026l'
    expect(run([BODY_FRAME, BODY_FRAME, erase, erase])).toEqual([
      BODY_FRAME,
      BODY_FRAME,
      erase,
      erase,
    ])
  })

  it('passes plain output through unchanged', () => {
    expect(run(['hello\r\n', '', 'world'])).toEqual(['hello\r\n', '', 'world'])
  })

  it('produces the same xterm screen, cursor, and modes as the unfiltered stream', async () => {
    const stream = [
      'line 1\r\nline 2\r\n',
      `${IDLE}${IDLE}`,
      `${IDLE}${OTHER_IDLE}${OTHER_IDLE}`,
      IDLE.slice(0, 12),
      `${IDLE.slice(12)}${IDLE}tail`,
      `${BODY_FRAME}${IDLE}${IDLE}`,
      '\x1b]0;title',
      `${IDLE}\x07${IDLE}${IDLE}`,
      `\x1b]0;spin\x07${IDLE}\x1b]2;spin2\x1b\\${IDLE}`,
    ]
    const filtered = run(stream)
    expect(filtered.join('').length).toBeLessThan(stream.join('').length)
    expect(await screen(filtered)).toEqual(await screen(stream))
  })
})
