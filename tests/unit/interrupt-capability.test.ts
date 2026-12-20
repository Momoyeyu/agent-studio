import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { formatInterruptResult } from '../../src/cli/commands/messaging.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { NodeInputWriter, type WriterTarget } from '../../src/kernel/input-writer.ts'
import { deliverUrgentPrompt } from '../../src/kernel/interrupt-delivery.ts'
import { resolvePreset } from '../../src/kernel/presets.ts'
import type { LiveNode } from '../../src/kernel/pty-types.ts'
import {
  DEFAULT_INTERRUPT_CAPABILITY,
  resolveInterruptCapability,
} from '../../src/shared/interrupt.ts'
import { inferPresetFromStartupCommand, PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'
import type { PresetCapabilities } from '../../src/shared/types.ts'

const SCREENS = {
  kimiBusy: '⠙ Thinking... 1s\nPress Ctrl+C to interrupt\n│ >  │',
  kimiIdle: 'Done.\n│ > Type a message │',
  claudeBusy:
    '✶ Thinking… (1s)\n────────────────────\n❯ \n────────────────────\n  esc to interrupt',
  claudeIdle: 'Done.\n❯ ',
  opencodeBusy: '⠋ Working (1s · esc interrupt)\n> \n  ctrl+p commands',
  trust:
    'Do you trust the files in this folder?\n/workspace/demo\n❯ 1. Yes, I trust this folder\n  2. No, exit\nEnter to confirm · Esc to exit',
}

const createTarget = (getScreen: () => string) => {
  const written: string[] = []
  let output = ''
  let alive = true
  const target: WriterTarget = {
    isAlive: () => alive,
    write: (data) => {
      written.push(data)
      if (data === '\u001b[200~' || data.startsWith('\u001b[200~')) output += '[Pasted text #1]'
    },
    getOutputLength: () => output.length,
    getOutputSince: (offset) => output.slice(offset),
    getTail: () => output.slice(-2048),
    getScreen,
    isBracketedPasteEnabled: () => true,
  }
  return { target, written, kill: () => (alive = false) }
}

const createLiveNode = (
  capabilities: PresetCapabilities | null,
  getScreen: () => string,
  status: LiveNode['status'] = 'running'
) => {
  const fake = createTarget(getScreen)
  const writer = new NodeInputWriter(fake.target, capabilities)
  const liveNode = {
    nodeId: 'n-test',
    status,
    userStopped: false,
    writer,
    capabilities,
  } as unknown as LiveNode
  const live = new Map<string, LiveNode>([[liveNode.nodeId, liveNode]])
  return { ...fake, writer, liveNode, live }
}

describe('interrupt capability resolution & inheritance', () => {
  it('declares per-CLI interrupt capabilities for all 7 public CLIs', () => {
    expect(PUBLIC_CLI_CAPABILITIES.kimi?.interrupt).toEqual({
      busy_delivery: 'steer',
      steer_keys: '\u0013',
      stop_keys: ['\u001b'],
    })
    expect(PUBLIC_CLI_CAPABILITIES.qwen?.interrupt).toEqual({
      busy_delivery: 'steer',
      steer_keys: '\r',
      stop_keys: ['\u001b'],
    })
    expect(PUBLIC_CLI_CAPABILITIES.opencode?.interrupt).toMatchObject({
      busy_delivery: 'interrupt',
      stop_keys: ['\u001b', '\u001b'],
      stop_key_delay_ms: 250,
      stop_timeout_ms: 6000,
    })
    for (const brand of ['claude', 'codex', 'gemini', 'agy'] as const) {
      expect(PUBLIC_CLI_CAPABILITIES[brand]?.interrupt).toEqual({
        busy_delivery: 'interrupt',
        stop_keys: ['\u001b'],
      })
    }
  })

  it('inherits interrupt capability through custom aliases via base_preset_id and falls back for unknown CLIs', () => {
    const db = new StudioDb(':memory:')
    try {
      db.upsertPreset({
        id: 'team-kimi',
        base_preset_id: 'kimi',
        display_name: 'Team Kimi',
        command: 'custom-agent-wrapper',
        args: ['--profile', 'fast'],
      })
      const resolved = resolvePreset(db, 'team-kimi')
      expect(resolved.capabilities?.brand).toBe('kimi')
      expect(resolved.capabilities?.interrupt?.steer_keys).toBe('\u0013')

      const inferred = inferPresetFromStartupCommand(
        db.listPresets(),
        'custom-agent-wrapper --profile fast'
      )
      expect(inferred.capabilities?.interrupt?.busy_delivery).toBe('steer')

      db.upsertPreset({
        id: 'plain-custom',
        display_name: 'Plain Custom',
        command: 'my-own-cli',
        args: [],
      })
      const custom = resolvePreset(db, 'plain-custom')
      expect(custom.capabilities).toBeNull()
      expect(resolveInterruptCapability(custom.capabilities)).toEqual(DEFAULT_INTERRUPT_CAPABILITY)
    } finally {
      db.close()
    }
  })
})

describe('NodeInputWriter & deliverUrgentPrompt', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('skips Esc on an already idle prompt and reports already_idle', async () => {
    const { writer, written } = createLiveNode(
      PUBLIC_CLI_CAPABILITIES.claude ?? null,
      () => SCREENS.claudeIdle
    )
    const pending = writer.interrupt()
    await vi.advanceTimersByTimeAsync(400)
    await expect(pending).resolves.toBe('already_idle')
    expect(written).toEqual([])
  })

  it('writes two separated Esc presses for OpenCode stop_keys', async () => {
    let screen = SCREENS.opencodeBusy
    const harness = createLiveNode(PUBLIC_CLI_CAPABILITIES.opencode ?? null, () => screen)
    const origWrite = harness.target.write
    harness.target.write = (data) => {
      origWrite(data)
      if (data === '\u001b' && harness.written.filter((w) => w === '\u001b').length === 2) {
        screen = 'Done.\n> Ask anything\n  ctrl+p commands'
      }
    }
    const pending = harness.writer.interrupt()
    await vi.advanceTimersByTimeAsync(100)
    expect(harness.written).toEqual(['\u001b'])
    await vi.advanceTimersByTimeAsync(800)
    await expect(pending).resolves.toBe('interrupted')
    expect(harness.written).toEqual(['\u001b', '\u001b'])
  })

  it('reports still_busy when a pure interrupt cannot stop the turn, and blocked without Esc on dialogs', async () => {
    const stubborn = createLiveNode(
      PUBLIC_CLI_CAPABILITIES.claude ?? null,
      () => SCREENS.claudeBusy
    )
    const stubbornPending = stubborn.writer.interrupt()
    await vi.advanceTimersByTimeAsync(2500)
    await expect(stubbornPending).resolves.toBe('still_busy')
    expect(stubborn.written).toEqual(['\u001b', '\u001b'])

    const dialog = createLiveNode(PUBLIC_CLI_CAPABILITIES.kimi ?? null, () => SCREENS.trust)
    const dialogPending = dialog.writer.interrupt()
    await vi.advanceTimersByTimeAsync(100)
    await expect(dialogPending).resolves.toBe('blocked')
    expect(dialog.written).toEqual([])
  })

  it('supports resolveSubmitKey on the plain-paste path (paste_style: plain)', async () => {
    const written: string[] = []
    const target: WriterTarget = {
      isAlive: () => true,
      write: (data) => written.push(data),
      getOutputLength: () => 0,
      getOutputSince: () => '',
      getTail: () => SCREENS.kimiBusy,
      getScreen: () => SCREENS.kimiBusy,
      isBracketedPasteEnabled: () => false,
    }
    const writer = new NodeInputWriter(target, {
      ...(PUBLIC_CLI_CAPABILITIES.qwen ?? {
        brand: 'qwen',
        display_name: 'Q',
        command: 'q',
        permission_modes: [],
      }),
      paste_style: 'plain',
    })
    const pending = writer.submitPromptNow('line1\nline2', { resolveSubmitKey: () => '\u0013' })
    await vi.advanceTimersByTimeAsync(300)
    await pending
    expect(written).toEqual(['line1  line2', '\u0013'])
  })

  it('treats a just-submitted running node with a stale idle screen as busy for steer', async () => {
    let screen = SCREENS.kimiIdle
    const harness = createLiveNode(PUBLIC_CLI_CAPABILITIES.kimi ?? null, () => screen, 'running')
    harness.liveNode.lastSubmitAt = Date.now()
    const pending = deliverUrgentPrompt({
      live: harness.live,
      liveNode: harness.liveNode,
      text: 'immediate redirect',
      options: {},
      markSubmitted: () => {},
      onFinish: () => {},
    })
    await vi.advanceTimersByTimeAsync(60)
    screen = SCREENS.kimiBusy
    await vi.advanceTimersByTimeAsync(1000)
    await expect(pending).resolves.toEqual({
      delivery: 'delivered',
      action: 'steered',
      written: true,
    })
    expect(harness.written).toEqual(['\u001b[200~immediate redirect\u001b[201~', '\u0013'])
  })

  it('steers a busy Kimi node with Ctrl-S and no Esc', async () => {
    const harness = createLiveNode(PUBLIC_CLI_CAPABILITIES.kimi ?? null, () => SCREENS.kimiBusy)
    let submitted = 0
    const pending = deliverUrgentPrompt({
      live: harness.live,
      liveNode: harness.liveNode,
      text: 'urgent course correction',
      options: {},
      markSubmitted: () => {
        submitted += 1
      },
      onFinish: () => {},
    })
    await vi.advanceTimersByTimeAsync(1000)
    await expect(pending).resolves.toEqual({
      delivery: 'delivered',
      action: 'steered',
      written: true,
    })
    expect(harness.written).toEqual(['\u001b[200~urgent course correction\u001b[201~', '\u0013'])
    expect(submitted).toBe(1)
  })

  it('falls back to Enter when a busy steer CLI turns idle before the submit key', async () => {
    let screen = SCREENS.kimiBusy
    const harness = createLiveNode(PUBLIC_CLI_CAPABILITIES.kimi ?? null, () => screen)
    const pending = deliverUrgentPrompt({
      live: harness.live,
      liveNode: harness.liveNode,
      text: 'late steer',
      options: {},
      markSubmitted: () => {},
      onFinish: () => {},
    })
    await vi.advanceTimersByTimeAsync(50)
    screen = SCREENS.kimiIdle
    await vi.advanceTimersByTimeAsync(1000)
    await expect(pending).resolves.toEqual({
      delivery: 'delivered',
      action: 'submitted',
      written: true,
    })
    expect(harness.written).toEqual(['\u001b[200~late steer\u001b[201~', '\r'])
  })

  it('sends a single Esc for Claude when the first Esc returns the CLI to ready (no double-Esc rewind)', async () => {
    let screen = SCREENS.claudeBusy
    const harness = createLiveNode(PUBLIC_CLI_CAPABILITIES.claude ?? null, () => screen)
    const origWrite = harness.target.write
    harness.target.write = (data) => {
      origWrite(data)
      if (data === '\u001b') screen = SCREENS.claudeIdle
    }
    const pending = deliverUrgentPrompt({
      live: harness.live,
      liveNode: harness.liveNode,
      text: 'stop and do X',
      options: {},
      markSubmitted: () => {},
      onFinish: () => {},
    })
    await vi.advanceTimersByTimeAsync(2000)
    await expect(pending).resolves.toEqual({
      delivery: 'delivered',
      action: 'interrupted',
      written: true,
    })
    expect(harness.written).toEqual(['\u001b', '\u001b[200~stop and do X\u001b[201~', '\r'])
  })

  it('retries Esc once only while still busy, then delivers when the second Esc settles', async () => {
    let screen = SCREENS.claudeBusy
    let escCount = 0
    const harness = createLiveNode(PUBLIC_CLI_CAPABILITIES.claude ?? null, () => screen)
    const origWrite = harness.target.write
    harness.target.write = (data) => {
      origWrite(data)
      if (data === '\u001b') {
        escCount += 1
        if (escCount === 2) screen = SCREENS.claudeIdle
      }
    }
    const pending = deliverUrgentPrompt({
      live: harness.live,
      liveNode: harness.liveNode,
      text: 'dismiss popup then stop',
      options: { readyTimeoutMs: 600 },
      markSubmitted: () => {},
      onFinish: () => {},
    })
    await vi.advanceTimersByTimeAsync(4000)
    await expect(pending).resolves.toEqual({
      delivery: 'delivered',
      action: 'interrupted',
      written: true,
    })
    expect(harness.written).toEqual([
      '\u001b',
      '\u001b',
      '\u001b[200~dismiss popup then stop\u001b[201~',
      '\r',
    ])
  })

  it('honestly reports queued/still_busy with written=true when the turn never stops', async () => {
    const harness = createLiveNode(PUBLIC_CLI_CAPABILITIES.claude ?? null, () => SCREENS.claudeBusy)
    const pending = deliverUrgentPrompt({
      live: harness.live,
      liveNode: harness.liveNode,
      text: 'fallback to native queue',
      options: { readyTimeoutMs: 400 },
      markSubmitted: () => {},
      onFinish: () => {},
    })
    await vi.advanceTimersByTimeAsync(5000)
    await expect(pending).resolves.toEqual({
      delivery: 'queued',
      action: 'submitted',
      reason: 'still_busy',
      written: true,
    })
    expect(harness.written).toEqual([
      '\u001b',
      '\u001b',
      '\u001b[200~fallback to native queue\u001b[201~',
      '\r',
    ])
  })

  it('defers without writing when an interactive dialog is open', async () => {
    const harness = createLiveNode(PUBLIC_CLI_CAPABILITIES.kimi ?? null, () => SCREENS.trust)
    const pending = deliverUrgentPrompt({
      live: harness.live,
      liveNode: harness.liveNode,
      text: 'do not paste into modal',
      options: {},
      markSubmitted: () => {},
      onFinish: () => {},
    })
    await vi.advanceTimersByTimeAsync(200)
    await expect(pending).resolves.toEqual({
      delivery: 'queued',
      action: 'blocked',
      reason: 'interaction_blocked',
      written: false,
    })
    expect(harness.written).toEqual([])
  })

  it('submits directly without Esc when interrupt is requested on an idle node', async () => {
    const harness = createLiveNode(
      PUBLIC_CLI_CAPABILITIES.claude ?? null,
      () => SCREENS.claudeIdle,
      'idle'
    )
    const pending = deliverUrgentPrompt({
      live: harness.live,
      liveNode: harness.liveNode,
      text: 'idle message',
      options: {},
      markSubmitted: () => {},
      onFinish: () => {},
    })
    await vi.advanceTimersByTimeAsync(1000)
    await expect(pending).resolves.toEqual({
      delivery: 'delivered',
      action: 'submitted',
      written: true,
    })
    expect(harness.written).toEqual(['\u001b[200~idle message\u001b[201~', '\r'])
  })
})

describe('formatInterruptResult CLI output', () => {
  const base = { node_id: 'n-1234', name: 'worker' }

  it('renders truthful human-readable lines for each outcome', () => {
    expect(formatInterruptResult({ ...base, interrupt: 'steered', delivery: 'delivered' })).toBe(
      'Steered worker (n-1234): message delivered into the running turn'
    )
    expect(
      formatInterruptResult({ ...base, interrupt: 'interrupted', delivery: 'delivered' })
    ).toBe('Interrupted worker (n-1234): message delivered')
    expect(formatInterruptResult({ ...base, interrupt: 'interrupted' })).toBe(
      'Interrupted worker (n-1234)'
    )
    expect(formatInterruptResult({ ...base, interrupt: 'already_idle' })).toBe(
      'worker (n-1234) is already idle (nothing to interrupt)'
    )
    expect(
      formatInterruptResult({
        ...base,
        interrupt: 'queued',
        delivery: 'queued',
        reason: 'still_busy',
      })
    ).toBe('Queued for worker (n-1234): turn did not stop in time; message left in the CLI queue')
    expect(formatInterruptResult({ ...base, interrupt: 'not_running' })).toBe(
      'worker (n-1234) is not running (no active turn to interrupt)'
    )
    expect(formatInterruptResult({ ...base, interrupt: 'blocked' })).toBe(
      'Skipped interrupt for worker (n-1234): interactive prompt is open (resolve it first)'
    )
    expect(formatInterruptResult({ ...base, interrupt: 'still_busy' })).toBe(
      'Interrupt sent to worker (n-1234): turn is still busy'
    )
    expect(
      formatInterruptResult({
        ...base,
        interrupt: 'queued',
        delivery: 'queued',
        reason: 'preempted',
      })
    ).toBe(
      'Queued for worker (n-1234): preempted by an urgent interrupt; message deferred until the node is ready'
    )
    expect(
      formatInterruptResult({
        ...base,
        interrupt: 'not_running',
        delivery: 'failed',
        reason: 'boom',
      })
    ).toBe('Interrupt failed for worker (n-1234): boom')
  })
})
