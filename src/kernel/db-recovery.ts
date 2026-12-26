import type { AgentNode, RecoveryEntry, RecoverySettings } from '../shared/types.ts'
import type { StudioDb } from './db.ts'

export const DEFAULT_RECOVERY_SETTINGS: RecoverySettings = {
  auto_restore_on_startup: true,
  auto_continue_interrupted: true,
  auto_sleep_idle_minutes: 10,
}

const validSleepMinutes = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback

export const recoveryPriority = (node: Pick<AgentNode, 'role'>, needsContinue: boolean): number =>
  (needsContinue ? 100 : 0) + (node.role === 'leader' ? 10 : 0)

export const hasResumableSession = (
  node: Pick<AgentNode, 'session_id' | 'startup_command'>
): boolean => {
  if (node.session_id?.trim()) return true
  const cmd = node.startup_command?.trim()
  if (!cmd) return false
  return (
    /(?:^|\s)--(?:resume|conversation|session|continue)(?:[=:\s]|$)/i.test(cmd) ||
    /(?:^|\s)-[rSc](?:\s|=|$)/.test(cmd) ||
    /(?:^|\s)(?:resume|continue)(?:\s|$)/i.test(cmd)
  )
}

// Validate stored settings and partial updates identically, including JSON null.
export const mergeRecoverySettings = (
  patch: Partial<RecoverySettings> | null,
  current = DEFAULT_RECOVERY_SETTINGS
): RecoverySettings => ({
  auto_restore_on_startup:
    typeof patch?.auto_restore_on_startup === 'boolean'
      ? patch.auto_restore_on_startup
      : current.auto_restore_on_startup,
  auto_continue_interrupted:
    typeof patch?.auto_continue_interrupted === 'boolean'
      ? patch.auto_continue_interrupted
      : current.auto_continue_interrupted,
  auto_sleep_idle_minutes: validSleepMinutes(
    patch?.auto_sleep_idle_minutes,
    current.auto_sleep_idle_minutes ?? 10
  ),
})

export const buildCrashRecoveryEntries = (
  rows: readonly { node: AgentNode; project_id: string | null }[],
  recorded: readonly RecoveryEntry[],
  now: number
): RecoveryEntry[] => {
  const continueGuardMs = 5 * 60 * 1000
  const previous = new Map(recorded.map((entry) => [entry.node_id, entry]))
  const entries = new Map<string, RecoveryEntry>()
  for (const entry of previous.values()) {
    if (entry.state === 'pending' || entry.state === 'starting') {
      entries.set(entry.node_id, { ...entry, state: 'pending' })
    }
  }
  for (const { node, project_id } of rows) {
    // A graceful snapshot already recorded whether the PTY was busy before teardown.
    if (entries.get(node.id)?.source === 'shutdown') continue
    const prevContinuedAt = previous.get(node.id)?.continued_at ?? null
    const continuedRecently =
      prevContinuedAt !== null &&
      now - prevContinuedAt >= 0 &&
      now - prevContinuedAt < continueGuardMs
    const needsContinue =
      node.status === 'running' && hasResumableSession(node) && !continuedRecently
    entries.set(node.id, {
      node_id: node.id,
      task_id: node.task_id,
      project_id,
      node_name: node.name,
      source: 'crash',
      was_status: node.status,
      needs_continue: needsContinue,
      had_interaction: false,
      session_id: node.session_id,
      priority: recoveryPriority(node, needsContinue),
      state: 'pending',
      error: null,
      captured_at: now,
      continued_at: continuedRecently ? prevContinuedAt : null,
      updated_at: now,
    })
  }
  return [...entries.values()]
}

export const writeRecoveryEntries = (
  db: Pick<StudioDb, 'prepare' | 'transaction'>,
  entries: readonly RecoveryEntry[],
  preserveUnresolvedFailed = false
) => {
  db.transaction(() => {
    // node_id is the primary key. REPLACE overwrites any failed row that is present
    // in the new snapshot, so no variable-length NOT IN statement is needed.
    db.prepare(
      preserveUnresolvedFailed
        ? "DELETE FROM recovery_entries WHERE state <> 'failed'"
        : 'DELETE FROM recovery_entries'
    ).run()
    const stmt = db.prepare(
      `INSERT OR REPLACE INTO recovery_entries (
          node_id, task_id, project_id, node_name, source, was_status, needs_continue,
          had_interaction, session_id, priority, state, error, captured_at, continued_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    for (const entry of entries) {
      stmt.run(
        entry.node_id,
        entry.task_id,
        entry.project_id,
        entry.node_name,
        entry.source,
        entry.was_status,
        entry.needs_continue ? 1 : 0,
        entry.had_interaction ? 1 : 0,
        entry.session_id,
        entry.priority,
        entry.state,
        entry.error,
        entry.captured_at,
        entry.continued_at,
        entry.updated_at
      )
    }
  })
}
