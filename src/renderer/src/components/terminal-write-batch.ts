import { TERMINAL_SESSION_RESET } from '../../../shared/terminal.ts'

export interface TerminalResetGate {
  recoveryResetPending: boolean
  shouldDeferReset: (() => boolean) | null
}

export interface TerminalBootOffsets {
  bootId: string | null
  consumedCharOffset: number
  queuedEndOffset: number
}

// A new kernel process restarts per-node char offsets from 0; reset local dedup offsets on boot
// change so post-restart chunks aren't dropped as already consumed, and signal rehydration.
export const syncTerminalBootId = (
  offsets: TerminalBootOffsets,
  bootId: string | null | undefined
): boolean => {
  if (!bootId || offsets.bootId === bootId) return false
  const rebooted = offsets.bootId !== null
  offsets.bootId = bootId
  if (rebooted) {
    offsets.consumedCharOffset = 0
    offsets.queuedEndOffset = 0
  }
  return rebooted
}

export const takeNewChunkText = (
  offsets: Pick<TerminalBootOffsets, 'queuedEndOffset'>,
  chunk: { data: string; endCharOffset: number }
): string => {
  if (chunk.endCharOffset <= offsets.queuedEndOffset) return ''
  const startCharOffset = chunk.endCharOffset - chunk.data.length
  const skipChars = Math.max(0, offsets.queuedEndOffset - startCharOffset)
  offsets.queuedEndOffset = chunk.endCharOffset
  return chunk.data.slice(skipChars)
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
    if (!afterReset && gate.shouldDeferReset?.()) {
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
