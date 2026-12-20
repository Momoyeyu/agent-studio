import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NodeInputWriter, type WriterTarget } from '../../src/kernel/input-writer.ts'
import {
  analyzeRenderedScreen,
  detectInteractivePrompt,
  isAgentBusyScreen,
  isPromptReady,
} from '../../src/kernel/interaction-prompt.ts'
import { deliverUrgentPrompt } from '../../src/kernel/interrupt-delivery.ts'
import type { LiveNode } from '../../src/kernel/pty-types.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'

const BOX_TOP = ` ╭${'─'.repeat(60)}╮`
const BOX_BOTTOM = ` ╰${'─'.repeat(60)}╯`
const STATUS_BAR = ' Never Ask  Coding Model thinking: max  …/work-after  v0.0.0-test'

// Frames captured from real Kimi Code 2.10.1 fullscreen TUI (kitty_flags=7) in Phase 2 probing.
const KIMI_MOON_BUSY = [
  '  42',
  '  🌕 · Tip: /init: generate AGENTS.md',
  BOX_TOP,
  ' │ >                                                          │',
  BOX_BOTTOM,
  STATUS_BAR,
  '                                                   context: 3% (26.8k/1M)',
].join('\n')

const KIMI_BRAILLE_BUSY = [
  '  ⠏ Working for 4s · Tip: @: mention files',
  BOX_TOP,
  ' │ >                                                          │',
  BOX_BOTTOM,
  STATUS_BAR,
  '                                                   context: 3% (26.8k/1M)',
].join('\n')

const KIMI_IDLE = [
  '  Done.',
  BOX_TOP,
  ' │ >                                                          │',
  BOX_BOTTOM,
  STATUS_BAR,
  '                                                     context: 0% (0/1M)',
].join('\n')

describe('Kimi Code 2.10.1 fullscreen busy detection', () => {
  const kimi = PUBLIC_CLI_CAPABILITIES.kimi ?? null

  it('treats moon-phase and braille spinner frames above the composer as busy, and plain composer as idle', () => {
    for (const frame of [KIMI_MOON_BUSY, KIMI_BRAILLE_BUSY]) {
      expect(isAgentBusyScreen(frame, { preRendered: true })).toBe(true)
      expect(isPromptReady(frame, kimi, { preRendered: true })).toBe(false)
      expect(analyzeRenderedScreen(frame, kimi)).toEqual({ prompt: null, busy: true, ready: false })
    }
    expect(analyzeRenderedScreen(KIMI_IDLE, kimi)).toEqual({
      prompt: null,
      busy: false,
      ready: true,
    })
  })

  it('ignores assistant prose starting with a moon emoji without the spinner separator', () => {
    const proseIdle = [
      '  🌕 月亮相关的说明文字，并非状态行。',
      BOX_TOP,
      ' │ >                                                          │',
      BOX_BOTTOM,
      STATUS_BAR,
    ].join('\n')
    expect(isAgentBusyScreen(proseIdle, { preRendered: true })).toBe(false)
    expect(isPromptReady(proseIdle, kimi, { preRendered: true })).toBe(true)
  })

  it('detects an approval dialog rendered below a moon-phase spinner frame', () => {
    const withDialog = [
      '  🌔 · Tip: /init: generate AGENTS.md',
      'Do you want to proceed?',
      '❯ 1. Yes',
      '  2. No',
      'Enter to confirm · Esc to cancel',
    ].join('\n')
    expect(detectInteractivePrompt(withDialog, { preRendered: true })?.kind).toBe('permission')
  })

  describe('urgent steer on moon-spinner frame', () => {
    beforeEach(() => vi.useFakeTimers())
    afterEach(() => vi.useRealTimers())

    it('steers with Ctrl-S instead of misreporting already_idle', async () => {
      const written: string[] = []
      let output = ''
      const target: WriterTarget = {
        isAlive: () => true,
        write: (data) => {
          written.push(data)
          if (data.startsWith('\u001b[200~')) output += '[Pasted text #1]'
        },
        getOutputLength: () => output.length,
        getOutputSince: (offset) => output.slice(offset),
        getTail: () => output,
        getScreen: () => KIMI_MOON_BUSY,
        isBracketedPasteEnabled: () => true,
      }
      const writer = new NodeInputWriter(target, kimi)
      const liveNode = {
        nodeId: 'n-kimi',
        status: 'running',
        userStopped: false,
        lastSubmitAt: Date.now() - 5000,
        writer,
        capabilities: kimi,
      } as unknown as LiveNode
      const live = new Map([[liveNode.nodeId, liveNode]])
      const pending = deliverUrgentPrompt({
        live,
        liveNode,
        text: 'urgent while streaming',
        options: {},
        markSubmitted: () => {},
        onFinish: () => {},
      })
      await vi.advanceTimersByTimeAsync(1000)
      await expect(pending).resolves.toEqual({
        delivery: 'delivered',
        action: 'steered',
        written: true,
      })
      expect(written).toEqual(['\u001b[200~urgent while streaming\u001b[201~', '\u0013'])
    })

    it('rides through a brief spinner redraw blink instead of downgrading Ctrl-S to Enter', async () => {
      const startedAt = Date.now()
      const written: string[] = []
      let output = ''
      const target: WriterTarget = {
        isAlive: () => true,
        write: (data) => {
          written.push(data)
          if (data.startsWith('\u001b[200~')) output += '[Pasted text #1]'
        },
        getOutputLength: () => output.length,
        getOutputSince: (offset) => output.slice(offset),
        getTail: () => output,
        // Spinner disappears across the paste-ack boundary (220ms) and returns within 300ms.
        getScreen: () => {
          const elapsed = Date.now() - startedAt
          return elapsed >= 40 && elapsed < 280 ? KIMI_IDLE : KIMI_MOON_BUSY
        },
        isBracketedPasteEnabled: () => true,
      }
      const writer = new NodeInputWriter(target, kimi)
      const liveNode = {
        nodeId: 'n-blink',
        status: 'running',
        userStopped: false,
        lastSubmitAt: Date.now() - 3000,
        writer,
        capabilities: kimi,
      } as unknown as LiveNode
      const pending = deliverUrgentPrompt({
        live: new Map([[liveNode.nodeId, liveNode]]),
        liveNode,
        text: 'steer across redraw',
        options: {},
        markSubmitted: () => {},
        onFinish: () => {},
      })
      await vi.advanceTimersByTimeAsync(1500)
      await expect(pending).resolves.toEqual({
        delivery: 'delivered',
        action: 'steered',
        written: true,
      })
      expect(written).toEqual(['\u001b[200~steer across redraw\u001b[201~', '\u0013'])
    })
  })
})
