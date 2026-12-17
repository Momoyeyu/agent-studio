import type { TerminalKittyState, TerminalSnapshot } from '../../../shared/types.ts'
import { api } from '../api.ts'
import { syncTerminalSize } from './terminal-resize.ts'
import {
  drainPendingChunks,
  resetTerminalSessionState,
  type TerminalSession,
} from './terminal-session.ts'
import { buildKittyBufferRestoreSeq, restoreKittyKeyboardState } from './terminal-shortcuts.ts'
import { syncTerminalBootId } from './terminal-write-batch.ts'

export interface HydrateTerminalOptions {
  session: TerminalSession
  container: HTMLElement
  isCurrent: () => boolean
  isActive: () => boolean
  bootId?: string | null
  onHydrated: () => void
}

const restoreActiveKittyBuffer = (
  session: TerminalSession,
  kittyState: TerminalKittyState,
  isCurrent: () => boolean
) => {
  const isAlt = session.term.buffer.active.type === 'alternate'
  let seq = ''
  if (kittyState.alt_active && !isAlt) seq += '\u001b[?1049h'
  else if (!kittyState.alt_active && isAlt) seq += '\u001b[?1049l'
  seq += kittyState.alt_active
    ? buildKittyBufferRestoreSeq(kittyState.alt_flags, kittyState.alt_stack)
    : buildKittyBufferRestoreSeq(kittyState.main_flags, kittyState.main_stack)
  session.term.write(seq, () => {
    if (isCurrent()) restoreKittyKeyboardState(session.kitty, kittyState)
  })
}

const restoreLegacyKittyFlags = (session: TerminalSession, snapshot: TerminalSnapshot) => {
  if (kittyStateOf(snapshot)) return
  if (typeof snapshot.kitty_flags === 'number' && session.kitty.flags !== snapshot.kitty_flags) {
    session.term.write(`\u001b[=${snapshot.kitty_flags};1u`)
  }
}

const kittyStateOf = (snapshot: TerminalSnapshot): TerminalKittyState | undefined =>
  snapshot.kitty_state ?? undefined

export const hydrateTerminalSession = ({
  session,
  container,
  isCurrent,
  isActive,
  bootId,
  onHydrated,
}: HydrateTerminalOptions) => {
  if (session.hydrated || session.hydrating) return
  session.hydrating = true

  const finish = (snapshot?: TerminalSnapshot) => {
    if (!isCurrent()) return
    if (snapshot) {
      const kittyState = kittyStateOf(snapshot)
      if (kittyState) restoreActiveKittyBuffer(session, kittyState, isCurrent)
      else restoreLegacyKittyFlags(session, snapshot)
      // Manual starts can also hydrate from disk before the CLI writes its first frame.
      // A raw fallback from an already active screen must keep its live content.
      if (snapshot.startup_preview || (!snapshot.serialized && session.shouldDeferReset?.())) {
        session.recoveryResetPending = true
      }
    }
    session.hydrated = true
    session.hydrating = false
    // Fit xterm to the live Stage grid (already sent to the PTY via reportEarlySize) BEFORE
    // draining queued live chunks, so Ink cursor deltas replay at Stage cols instead of being
    // soft-wrapped at snapshot.cols and reflowed afterwards.
    onHydrated()
    drainPendingChunks(session)
  }

  void api
    .terminalHistory(session.nodeId)
    .then((snapshot) => {
      if (!isCurrent()) return
      const snapshotBootId = (snapshot as TerminalSnapshot & { boot_id?: string }).boot_id
      syncTerminalBootId(session, snapshotBootId || bootId)
      session.consumedCharOffset = snapshot.total_chars
      session.queuedEndOffset = snapshot.total_chars
      resetTerminalSessionState(session)
      if (snapshot.cols && snapshot.rows && snapshot.cols >= 2 && snapshot.rows >= 2) {
        // Hydrate serialized snapshots at their serialized dimensions; finish() fits to the
        // live Stage grid via onHydrated() before draining queued live chunks.
        session.term.resize(snapshot.cols, snapshot.rows)
      } else if (isActive()) {
        syncTerminalSize({ container, term: session.term, fit: session.fit })
      }

      // Seed main-screen Kitty flags/stack while still on the normal buffer so that if the
      // serialized snapshot enters alt-screen (?1049h), xterm's own encoder saves mainFlags
      // and restores them when the CLI later exits alt-screen.
      const kittyState = kittyStateOf(snapshot)
      const mainSeed = kittyState
        ? buildKittyBufferRestoreSeq(kittyState.main_flags, kittyState.main_stack)
        : ''
      if (snapshot.data || mainSeed) {
        session.term.write(`${mainSeed}${snapshot.data}`, () => finish(snapshot))
      } else {
        finish(snapshot)
      }
    })
    .catch(() => finish())
}
