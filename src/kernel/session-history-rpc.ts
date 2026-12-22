import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import type {
  AgentNode,
  ChatSessionSegment,
  SessionHistoryPage,
  SessionSources,
  Task,
} from '../shared/types.ts'
import { locateCodexHistoryTranscripts, locateSegmentTranscript } from './chat-source.ts'
import { getHandoffLink, listSessionHistory } from './db-handoff-links.ts'
import { getSessionSegment } from './db-session-segments.ts'
import { getHandoffReturnEligibility, runHandoffReturn } from './handoff-return.ts'
import { resolveTaskStorageDir } from './paths.ts'
import {
  type CallerContext,
  master,
  optionalString,
  type RpcBody,
  type RpcHandler,
  resolveTaskScope,
} from './rpc-helpers.ts'
import type { StudioService } from './service.ts'
import { normalizePathKey } from './session-capture/fs.ts'

const MAX_SOURCE_TRANSCRIPTS = 4

const finiteNumber = (value: unknown): number | null => {
  const parsed = typeof value === 'string' && value.trim() ? Number(value) : value
  return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : null
}

/** Agents may only read their own history; the desktop may read any node of the task. */
const resolveHistoryNode = (
  ctx: CallerContext,
  body: RpcBody,
  service: StudioService
): { task: Task; node: AgentNode } => {
  const task = service.requireTask(resolveTaskScope(ctx, body))
  const target = optionalString(body.target, body.node_id)?.trim() || (ctx.node ? 'self' : '')
  if (!target) throw new Error('target is required')
  const node = service.resolveNode(task.id, target, ctx.node?.id ?? null)
  if (ctx.node && node.id !== ctx.node.id) {
    throw new Error('Permission denied: agents can only read their own session history')
  }
  return { task, node }
}

/** Regular files only: a symlinked sibling could point anywhere, so it is never offered. */
const regularFile = (path: string): string | null => {
  try {
    return lstatSync(path).isFile() ? path : null
  } catch {
    return null
  }
}

/** `<stamp>-<node id>` plus the optional random suffix that `mkdtemp` appends. */
const isArtifactDirOf = (name: string, nodeId: string): boolean => {
  const stamp = /^\d{8}T\d{6}Z-/.exec(name)?.[0]
  if (!stamp) return false
  const rest = name.slice(stamp.length)
  if (rest === nodeId) return true
  return rest.startsWith(`${nodeId}-`) && /^[A-Za-z0-9]+$/.test(rest.slice(nodeId.length + 1))
}

/**
 * Accepts only `<task storage>/handoffs/<stamp>-<node id>-<suffix>/handoff.md` as the kernel wrote
 * it. Neither the file nor its directory may be a symlink swapped in later, and the parent is
 * compared by canonical key, so Windows separators and drive-letter case cannot split one path.
 */
const validateHandoffBrief = (task: Task, nodeId: string, file: string | null): string | null => {
  if (!file || !isAbsolute(file) || basename(file) !== 'handoff.md') return null
  try {
    const dir = dirname(file)
    if (!lstatSync(file).isFile() || !lstatSync(dir).isDirectory()) return null
    if (!isArtifactDirOf(basename(dir), nodeId)) return null
    const root = normalizePathKey(join(resolveTaskStorageDir(task), 'handoffs'))
    return normalizePathKey(dirname(dir)) === root ? realpathSync(file) : null
  } catch {
    return null
  }
}

const segmentTranscripts = (
  service: StudioService,
  node: AgentNode,
  segment: ChatSessionSegment
): string[] => {
  if (!segment.session_id) return []
  const brand = segment.base_preset_id ?? segment.preset_id
  const files =
    brand === 'codex'
      ? locateCodexHistoryTranscripts(service.db, node, segment, null)
      : [locateSegmentTranscript(service.db, node, segment)].filter((file) => file !== null)
  return [...new Set(files.map((file) => file.realPath))].slice(0, MAX_SOURCE_TRANSCRIPTS)
}

const requireNodeSegment = (nodeId: string, segmentId: string, service: StudioService) => {
  const segment = getSessionSegment(service.db.db, segmentId)
  if (!segment || segment.node_id !== nodeId) throw new Error('Unknown session segment')
  return segment
}

export const readSessionSources = (
  service: StudioService,
  task: Task,
  node: AgentNode,
  segmentId: string
): SessionSources => {
  const segment = requireNodeSegment(node.id, segmentId, service)
  const link = getHandoffLink(service.db.db, segment.id)
  const brief =
    link?.node_id === node.id ? validateHandoffBrief(task, node.id, link.handoff_file) : null
  const artifactDir = brief ? dirname(brief) : null
  const previous =
    link?.node_id === node.id && link.previous_segment_id
      ? getSessionSegment(service.db.db, link.previous_segment_id)
      : null
  return {
    segment_id: segment.id,
    handoff_file: brief,
    note_file: artifactDir ? regularFile(join(artifactDir, 'handoff-note.txt')) : null,
    terminal_file: artifactDir ? regularFile(join(artifactDir, 'predecessor-terminal.txt')) : null,
    transcripts: segmentTranscripts(service, node, segment),
    previous:
      previous && previous.node_id === node.id
        ? { segment_id: previous.id, transcripts: segmentTranscripts(service, node, previous) }
        : null,
  }
}

export const sessionHistoryRoutes: Record<string, RpcHandler> = {
  'node.sessionHistory': (ctx, body, { service }) => {
    const { node } = resolveHistoryNode(ctx, body, service)
    const beforeSeq = finiteNumber(body.before_seq)
    const page = listSessionHistory(service.db.db, node.id, {
      beforeSeq,
      limit: finiteNumber(body.limit),
    })
    const result: SessionHistoryPage = {
      node_id: node.id,
      entries: page.entries,
      next_before_seq: page.nextBeforeSeq,
    }
    // Only the desktop's first page carries eligibility; it checks the latest segment alone.
    if (ctx.isMaster && beforeSeq === null) {
      result.return_eligibility = getHandoffReturnEligibility(service, node)
    }
    return result
  },
  'node.sessionSources': (ctx, body, { service }) => {
    const { task, node } = resolveHistoryNode(ctx, body, service)
    return readSessionSources(service, task, node, String(body.segment_id ?? ''))
  },
  'node.returnHandoff': master((body, { service }) =>
    runHandoffReturn(
      service,
      {
        task_id: String(body.task_id ?? ''),
        target: String(body.target ?? body.node_id ?? ''),
        segment_id: String(body.segment_id ?? ''),
      },
      (nodeId) => service.dismissHandoff(nodeId)
    )
  ),
}
