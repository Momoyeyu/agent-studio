import { TERMINAL_SESSION_RESET } from '../../../shared/terminal.ts'

export interface TerminalResetGate {
  recoveryResetPending: boolean
  shouldDeferReset: (() => boolean) | null
}

// During cold recovery, hold the hydrated disk-tail frame until the respawned CLI's first output
// arrives so the terminal doesn't flash blank while the transcript loads; offsets still advance.
export const writeTerminalBatch = (
  gate: TerminalResetGate,
  batch: string,
  resetSession: () => void,
  write: (data: string) => void
) => {
  if (!batch) return
  const resetIndex = batch.lastIndexOf(TERMINAL_SESSION_RESET)
  if (resetIndex !== -1) {
    const afterReset = batch.slice(resetIndex + TERMINAL_SESSION_RESET.length)
    if (!afterReset && !gate.recoveryResetPending && gate.shouldDeferReset?.()) {
      gate.recoveryResetPending = true
      return
    }
    gate.recoveryResetPending = false
    resetSession()
    if (afterReset) write(afterReset)
    return
  }
  if (gate.recoveryResetPending) {
    gate.recoveryResetPending = false
    resetSession()
  }
  write(batch)
}
