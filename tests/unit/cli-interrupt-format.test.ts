import { describe, expect, it } from 'vitest'
import { formatInterruptResult } from '../../src/cli/commands/messaging.ts'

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
      formatInterruptResult({ ...base, interrupt: 'already_idle', delivery: 'delivered' })
    ).toBe('worker (n-1234) was idle: message delivered')
    expect(
      formatInterruptResult({
        ...base,
        interrupt: 'queued',
        delivery: 'queued',
        reason: 'still_busy',
      })
    ).toBe('Queued for worker (n-1234): turn did not stop in time; message left in the CLI queue')
    expect(
      formatInterruptResult({
        ...base,
        interrupt: 'queued',
        delivery: 'queued',
        reason: 'pasted_before_blocker',
      })
    ).toBe(
      'Queued for worker (n-1234): interactive prompt opened after paste; text left unsubmitted in the CLI input box'
    )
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
