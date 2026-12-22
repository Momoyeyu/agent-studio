import type { DatabaseSync } from 'node:sqlite'
import type { ChatSessionSegment } from '../shared/chat-types.ts'
import { runAtomic } from './db-atomic.ts'
import { insertHandoffLink, type NewHandoffLink } from './db-handoff-links.ts'
import {
  closeSegment,
  closeStaleOpenSegments,
  getSessionSegment,
  hasMaterializedSegment,
  insertSegment,
  latestSegment,
  loadNodeRef,
  notifySessionSegmentTransition,
} from './db-session-segments.ts'
import { closeAllOpenSegmentsForNode } from './session-conflict.ts'

export type HandoffLinkInput = Pick<NewHandoffLink, 'handoffFile' | 'sourceLaunch'>

export const recordHandoffSegment = (
  db: DatabaseSync,
  nodeId: string,
  input: {
    handoff: boolean
    fromPresetId: string
    previousSessionId: string | null
    note: string | null
    /** Links the destination to its predecessor; written in the same transaction. */
    link?: HandoffLinkInput
  },
  now = Date.now()
): ChatSessionSegment | null => {
  const recorded = runAtomic(db, () => insertHandoffSegment(db, nodeId, input, now))
  if (!recorded) return null
  notifySessionSegmentTransition({
    node_id: nodeId,
    task_id: recorded.next.task_id,
    previous: recorded.previous,
    next: recorded.next,
    reason: 'handoff',
  })
  return recorded.next
}

const insertHandoffSegment = (
  db: DatabaseSync,
  nodeId: string,
  input: Parameters<typeof recordHandoffSegment>[2],
  now: number
): { previous: ChatSessionSegment | null; next: ChatSessionSegment } | null => {
  const node = loadNodeRef(db, nodeId)
  if (!node) return null
  const latest = latestSegment(db, nodeId)
  let closed: ChatSessionSegment | null = null
  if (latest) {
    if (!latest.session_id && input.previousSessionId) {
      // Bind and close in one UPDATE so the partial open-session index is never violated even if
      // a peer currently holds an open segment on the previous session.
      const endedAt = latest.ended_at ?? Math.max(latest.started_at, now)
      db.prepare('UPDATE node_session_segments SET session_id = ?, ended_at = ? WHERE id = ?').run(
        input.previousSessionId,
        endedAt,
        latest.id
      )
      closed = { ...latest, session_id: input.previousSessionId, ended_at: endedAt }
    } else {
      closed = closeSegment(db, latest, now)
    }
  }
  const sessionId = node.session_id?.trim() || null
  if (sessionId) closeStaleOpenSegments(db, sessionId, nodeId, now)
  closeAllOpenSegmentsForNode(db, nodeId, now)
  const materialized = Boolean(
    sessionId && sessionId === closed?.session_id && hasMaterializedSegment(db, nodeId, sessionId)
  )
  const next = insertSegment(db, node, {
    kind: input.handoff ? 'handoff' : 'launch',
    sessionId,
    fromPresetId: input.fromPresetId,
    note: input.note,
    startedAt: now,
    materialized,
  })
  if (input.handoff && input.link) {
    insertHandoffLink(
      db,
      {
        segmentId: next.id,
        nodeId,
        previousSegmentId: closed?.id ?? null,
        previousSessionId: input.previousSessionId?.trim() || null,
        ...input.link,
      },
      now
    )
  }
  return { previous: closed, next }
}

/**
 * Closes the current handoff destination and opens a `return` segment on the predecessor session.
 * The node row must already carry the restored predecessor launch. Runs inside the caller's
 * transaction; the caller notifies the transition after commit.
 */
export const openReturnSegment = (
  db: DatabaseSync,
  nodeId: string,
  input: { destinationId: string; sessionId: string; fromPresetId: string },
  now = Date.now()
): { destination: ChatSessionSegment; segment: ChatSessionSegment } => {
  const node = loadNodeRef(db, nodeId)
  const latest = latestSegment(db, nodeId)
  if (!node || latest?.id !== input.destinationId) {
    throw new Error('The handoff destination is no longer the latest session segment')
  }
  const destination = closeSegment(db, latest, now)
  closeAllOpenSegmentsForNode(db, nodeId, now)
  const segment = insertSegment(db, node, {
    kind: 'return',
    sessionId: input.sessionId,
    fromPresetId: input.fromPresetId,
    startedAt: Math.max(now, destination.ended_at ?? now),
    materialized: true,
  })
  return { destination, segment }
}

/**
 * Undoes an unstarted return: removes the return segment and reopens the handoff destination.
 * Refuses when anything else became the latest segment in the meantime.
 */
export const discardReturnSegment = (
  db: DatabaseSync,
  nodeId: string,
  input: { returnSegmentId: string; destinationId: string }
): ChatSessionSegment => {
  const latest = latestSegment(db, nodeId)
  if (latest?.id !== input.returnSegmentId) {
    throw new Error('The return segment is no longer the latest session segment')
  }
  db.prepare('DELETE FROM node_session_segments WHERE id = ? AND node_id = ?').run(
    input.returnSegmentId,
    nodeId
  )
  db.prepare('UPDATE node_session_segments SET ended_at = NULL WHERE id = ? AND node_id = ?').run(
    input.destinationId,
    nodeId
  )
  const reopened = getSessionSegment(db, input.destinationId)
  if (!reopened) throw new Error('The handoff destination segment no longer exists')
  return reopened
}
