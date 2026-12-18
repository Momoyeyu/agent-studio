import { Terminal } from '@xterm/headless'
import { describe, expect, it } from 'vitest'
import {
  syncTerminalBootId,
  type TerminalBootOffsets,
  type TerminalResetGate,
  takeNewChunkText,
  writeTerminalBatch,
} from '../../src/renderer/src/components/terminal-write-batch.ts'
import { isNodeRecovering } from '../../src/renderer/src/store-events.ts'
import { TERMINAL_SESSION_RESET } from '../../src/shared/terminal.ts'
import type { RecoveryItemState, RecoveryPhase, RecoveryStatus } from '../../src/shared/types.ts'

const NODE_ID = 'node-recovering'

const recoveryWith = (
  phase: RecoveryPhase,
  entries: Array<[nodeId: string, state: RecoveryItemState]>
): RecoveryStatus => ({
  phase,
  source: 'shutdown',
  total: entries.length,
  restored: entries.filter(([, state]) => state === 'restored').length,
  dormant: entries.filter(([, state]) => state === 'dormant').length,
  continue_targets: 0,
  continued: 0,
  failed: 0,
  skipped: 0,
  started_at: 1000,
  finished_at: phase === 'running' ? null : 2000,
  items: entries.map(([nodeId, state]) => ({
    node_id: nodeId,
    task_id: 'task-1',
    project_id: 'project-1',
    node_name: nodeId,
    source: 'shutdown',
    was_status: 'idle',
    needs_continue: false,
    had_interaction: false,
    session_id: null,
    priority: 0,
    state,
    error: null,
    captured_at: 1000,
    continued_at: null,
    updated_at: 1000,
  })),
})

const readScreen = (term: Terminal): string => {
  const buffer = term.buffer.active
  const lines: string[] = []
  for (let row = 0; row < term.rows; row += 1) {
    lines.push(buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? '')
  }
  return lines.join('\n').trimEnd()
}

const createHarness = (getRecovery: () => RecoveryStatus | null) => {
  const term = new Terminal({ cols: 80, rows: 6, allowProposedApi: true })
  let resets = 0
  const gate: TerminalResetGate & { offsets: TerminalBootOffsets } = {
    recoveryResetPending: false,
    shouldDeferReset: () => isNodeRecovering(getRecovery(), NODE_ID),
    offsets: { bootId: null, consumedCharOffset: 0, queuedEndOffset: 0 },
  }
  const pushChunk = async (chunk: { data: string; endCharOffset: number }, bootId?: string) => {
    syncTerminalBootId(gate.offsets, bootId)
    const batch = takeNewChunkText(gate.offsets, chunk)
    gate.offsets.consumedCharOffset = gate.offsets.queuedEndOffset
    await push(batch)
  }
  const push = async (batch: string) => {
    let wrote = false
    let onParsed: () => void = () => undefined
    const parsed = new Promise<void>((resolve) => {
      onParsed = resolve
    })
    writeTerminalBatch(
      gate,
      batch,
      () => {
        resets += 1
        gate.recoveryResetPending = false
        term.reset()
      },
      (data) => {
        wrote = true
        term.write(data, () => onParsed())
      }
    )
    if (!wrote) onParsed()
    await parsed
  }
  return { term, gate, push, pushChunk, resets: () => resets }
}

describe('terminal session reset during cold recovery', () => {
  it('keeps the hydrated history frame across a bare reset until the first real PTY output arrives', async () => {
    const recovery = recoveryWith('running', [[NODE_ID, 'starting']])
    const { term, gate, push, resets } = createHarness(() => recovery)
    try {
      await push('Earlier conversation summary\r\n❯ previous prompt')
      expect(readScreen(term)).toContain('Earlier conversation summary')

      await push(TERMINAL_SESSION_RESET)
      expect(gate.recoveryResetPending).toBe(true)
      expect(resets()).toBe(0)
      expect(readScreen(term)).toContain('Earlier conversation summary')
      expect(readScreen(term)).toContain('❯ previous prompt')

      await push('\u001b[?2004h❯ ')
      expect(gate.recoveryResetPending).toBe(false)
      expect(resets()).toBe(1)
      expect(readScreen(term)).not.toContain('Earlier conversation summary')
      expect(readScreen(term)).toBe('❯')
    } finally {
      term.dispose()
    }
  })

  it('clears immediately for manual Restart/Handoff and for reset batches that already carry output', async () => {
    let recovery: RecoveryStatus | null = recoveryWith('running', [
      [NODE_ID, 'restored'],
      ['node-still-recovering', 'starting'],
    ])
    const { term, gate, push, resets } = createHarness(() => recovery)
    try {
      await push('live output before manual restart')
      await push(TERMINAL_SESSION_RESET)
      expect(gate.recoveryResetPending).toBe(false)
      expect(resets()).toBe(1)
      expect(readScreen(term)).toBe('')

      recovery = null
      await push('handoff source session')
      await push(TERMINAL_SESSION_RESET)
      expect(gate.recoveryResetPending).toBe(false)
      expect(resets()).toBe(2)
      expect(readScreen(term)).toBe('')

      recovery = recoveryWith('running', [[NODE_ID, 'starting']])
      await push(`${TERMINAL_SESSION_RESET}fresh banner`)
      expect(gate.recoveryResetPending).toBe(false)
      expect(resets()).toBe(3)
      expect(readScreen(term)).toBe('fresh banner')
    } finally {
      term.dispose()
    }
  })

  it('matches only pending or starting items of an active recovery run', () => {
    expect(isNodeRecovering(null, NODE_ID)).toBe(false)
    expect(isNodeRecovering(recoveryWith('completed', [[NODE_ID, 'pending']]), NODE_ID)).toBe(false)
    expect(isNodeRecovering(recoveryWith('cancelled', [[NODE_ID, 'starting']]), NODE_ID)).toBe(
      false
    )
    for (const state of ['pending', 'starting'] as const) {
      expect(isNodeRecovering(recoveryWith('running', [[NODE_ID, state]]), NODE_ID)).toBe(true)
    }
    for (const state of [
      'restored',
      'continuing',
      'continued',
      'failed',
      'skipped',
      'dormant',
    ] as const) {
      expect(isNodeRecovering(recoveryWith('running', [[NODE_ID, state]]), NODE_ID)).toBe(false)
    }
  })
})

describe('kernel boot_id synchronization', () => {
  it('resets a stale 500000 offset on boot change so end_offset=120 chunks are accepted', async () => {
    const { term, gate, push, pushChunk } = createHarness(() => null)
    try {
      expect(syncTerminalBootId(gate.offsets, 'boot-1')).toBe(false)
      gate.offsets.queuedEndOffset = 500_000
      gate.offsets.consumedCharOffset = 500_000
      await push('old kernel frame')

      expect(syncTerminalBootId(gate.offsets, 'boot-2')).toBe(true)
      expect(gate.offsets.bootId).toBe('boot-2')
      expect(gate.offsets.queuedEndOffset).toBe(0)
      expect(gate.offsets.consumedCharOffset).toBe(0)

      // Rehydrate lays the new kernel's disk-tail snapshot (101 chars); the next chunk ends at 120.
      gate.offsets.queuedEndOffset = 101
      gate.offsets.consumedCharOffset = 101
      await push('rehydrated disk tail')
      await pushChunk({ data: 'post-restart output', endCharOffset: 120 }, 'boot-2')
      expect(gate.offsets.queuedEndOffset).toBe(120)
      expect(readScreen(term)).toContain('post-restart output')

      const resetData = `${TERMINAL_SESSION_RESET}fresh cli`
      await pushChunk({ data: resetData, endCharOffset: 120 + resetData.length }, 'boot-2')
      expect(readScreen(term)).toBe('fresh cli')
    } finally {
      term.dispose()
    }
  })

  it('preserves offset deduplication while boot_id is unchanged or absent', () => {
    const offsets: TerminalBootOffsets = {
      bootId: null,
      consumedCharOffset: 0,
      queuedEndOffset: 0,
    }
    expect(syncTerminalBootId(offsets, 'boot-1')).toBe(false)
    offsets.queuedEndOffset = 500_000
    offsets.consumedCharOffset = 500_000

    expect(syncTerminalBootId(offsets, 'boot-1')).toBe(false)
    expect(syncTerminalBootId(offsets, undefined)).toBe(false)
    expect(offsets.queuedEndOffset).toBe(500_000)

    expect(takeNewChunkText(offsets, { data: 'duplicate', endCharOffset: 499_990 })).toBe('')
    expect(takeNewChunkText(offsets, { data: '0123456789', endCharOffset: 500_005 })).toBe('56789')
    expect(offsets.queuedEndOffset).toBe(500_005)
    expect(takeNewChunkText(offsets, { data: 'abcde', endCharOffset: 500_010 })).toBe('abcde')
  })

  it('keeps the recovery disk-tail preview across a boot change until the first real output', async () => {
    const recovery = recoveryWith('running', [[NODE_ID, 'starting']])
    const { term, gate, push, pushChunk, resets } = createHarness(() => recovery)
    try {
      syncTerminalBootId(gate.offsets, 'boot-1')
      gate.offsets.queuedEndOffset = 500_000
      gate.offsets.consumedCharOffset = 500_000

      // Boot change resets offsets; hydrate lays the unserialized disk tail and arms the gate.
      expect(syncTerminalBootId(gate.offsets, 'boot-2')).toBe(true)
      await push('pre-restart disk tail')
      gate.recoveryResetPending = true
      expect(readScreen(term)).toContain('pre-restart disk tail')

      const resetEnd = TERMINAL_SESSION_RESET.length + 20
      await pushChunk({ data: TERMINAL_SESSION_RESET, endCharOffset: resetEnd }, 'boot-2')
      expect(gate.recoveryResetPending).toBe(true)
      expect(resets()).toBe(0)
      expect(readScreen(term)).toContain('pre-restart disk tail')

      const prompt = '\u001b[?2004h❯ '
      await pushChunk({ data: prompt, endCharOffset: resetEnd + prompt.length }, 'boot-2')
      expect(gate.recoveryResetPending).toBe(false)
      expect(resets()).toBe(1)
      expect(readScreen(term)).toBe('❯')
    } finally {
      term.dispose()
    }
  })
})
