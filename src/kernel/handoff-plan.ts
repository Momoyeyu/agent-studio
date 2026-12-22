import { isAbsolute, relative, sep } from 'node:path'
import { quoteCommandArg } from '../shared/command-tokens.ts'
import { stripSessionResumeArgs } from '../shared/handoff-command.ts'
import { scanSessionResumeArgs } from '../shared/session-command-scan.ts'
import type {
  AgentNode,
  ChatSessionSegment,
  CommandPreset,
  HandoffNodeInput,
  NativeLaunchOptions,
  PermissionMode,
  Task,
} from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import { toHandoffSourceLaunch } from './db-handoff-links.ts'
import { recordHandoffSegment } from './db-handoff-segments.ts'
import {
  buildHandoffPrompt,
  createHandoffArtifact,
  toHandoffPromptPath,
  validateHandoffRequest,
} from './handoff.ts'
import type { HandoffContext } from './handoff-brief.ts'
import { getHandoffContext } from './handoff-context.ts'
import { extractTranscriptDigest } from './handoff-transcript.ts'
import { nextLaunchOptions, validateNativeLaunch } from './native-launch.ts'
import { resolveDirectory } from './paths.ts'
import { inferPresetFromStartupCommand, resolvePreset } from './presets.ts'
import type { PtyManager } from './pty-manager.ts'
import { normalizePathKey } from './session-capture/fs.ts'
import { extractSessionIdFromCommand, locateSessionTranscripts } from './session-capture.ts'
import { getFreshStartupCommand } from './session-issue.ts'

export interface PresetMetadata {
  preset: CommandPreset | null
  brand: string
  label: string
}

export interface HandoffPlan {
  task: Task
  prevNode: AgentNode
  handoff: boolean
  shouldStart: boolean
  prevMeta: PresetMetadata
  prevSessionId: string | null
  callerId?: string | null
  waiting?: HandoffContext['waiting']
  prevLog: { path: string; bytes: number }
  prevHistory: string
  prevLabel: string
  nextLabel: string
  nextPresetId: string
  nextMeta: PresetMetadata
  nextStartupCmd: string | null
  nextModel: string | null
  nextLaunch: Required<NativeLaunchOptions>
  nextMode: PermissionMode
  nextSessionId: string | null
  nextCwd: string
  presets: CommandPreset[]
  note: string | null
}

export interface HandoffArtifacts {
  handoffFilePath: string | null
  promptFilePath: string | null
  frozenTerminalPath: string | null
  context?: HandoffContext
}

export const EMPTY_HANDOFF_ARTIFACTS: HandoffArtifacts = {
  handoffFilePath: null,
  promptFilePath: null,
  frozenTerminalPath: null,
}

interface PlanDeps {
  db: StudioDb
  pty: PtyManager
  getInteraction?: (nodeId: string) => HandoffContext['waiting']
  resolvePresetId: (
    presets: CommandPreset[],
    presetRef: string | null | undefined,
    startupCommand: string | null
  ) => string
}

const CUSTOM_COMMAND_LABEL = 'Custom command'

/**
 * Labels reach prompts, handoff files, banners, messages and history, so they never embed a raw
 * startup command (it may carry credentials). The command itself stays in the launch path.
 */
export const resolvePresetMetadata = (
  db: StudioDb,
  presets: CommandPreset[],
  presetId: string,
  startupCommand: string | null
): PresetMetadata => {
  if (startupCommand?.trim()) {
    const inferred = inferPresetFromStartupCommand(presets, startupCommand)
    return {
      preset: inferred.preset,
      brand: inferred.brand,
      label: inferred.preset?.display_name ?? CUSTOM_COMMAND_LABEL,
    }
  }
  if (presetId && presetId !== 'custom') {
    try {
      const resolved = resolvePreset(db, presetId, presets)
      return {
        preset: resolved.preset,
        brand: resolved.capabilities?.brand ?? resolved.preset.id,
        label: resolved.preset.display_name,
      }
    } catch {
      // Fallback when preset was removed after node creation.
    }
  }
  return { preset: null, brand: presetId || 'custom', label: presetId || 'custom' }
}

const cliLabel = (meta: PresetMetadata, model: string | null | undefined): string =>
  model ? `${meta.label} (${model})` : meta.label

const assertNewWorkspaceSession = (
  meta: PresetMetadata,
  startupCommand: string | null,
  sessionId: string | null
): void => {
  if (sessionId) throw new Error('更换工作目录必须开启全新会话，请留空目标 Session ID')
  if (startupCommand || !meta.preset) return
  const { command, args } = meta.preset
  const executable = meta.preset.base_preset_id ?? command
  if (
    args.some((arg) => /^--(?:session-id|fork-session)(?:=|$)/.test(arg)) ||
    scanSessionResumeArgs([executable, ...args].map(quoteCommandArg).join(' ')).found.length
  ) {
    throw new Error('目标预设含会话恢复参数，请选择可开启全新会话的预设')
  }
}

export const planHandoff = (
  deps: PlanDeps,
  input: HandoffNodeInput,
  task: Task,
  prevNode: AgentNode,
  handoff: boolean,
  callerId?: string | null
): HandoffPlan => {
  const { db, pty } = deps
  const requestedCwd = input.cwd?.trim() ? resolveDirectory(input.cwd, prevNode.cwd) : prevNode.cwd
  const changesCwd = normalizePathKey(requestedCwd) !== normalizePathKey(prevNode.cwd)
  const nextCwd = changesCwd ? requestedCwd : prevNode.cwd
  if (changesCwd && !handoff) throw new Error('更换工作目录必须通过新会话接力')
  const presets = db.listPresets()
  const prevMeta = resolvePresetMetadata(db, presets, prevNode.preset_id, prevNode.startup_command)
  const prevSessionId =
    prevNode.session_id?.trim() || extractSessionIdFromCommand(prevNode.startup_command)
  const prevLog = pty.getLogFileInfo(prevNode)
  const hasMessages = Boolean(
    db
      .prepare('SELECT 1 FROM messages WHERE task_id = ? AND to_node_id = ? LIMIT 1')
      .get(task.id, prevNode.id)
  )

  const rawStartupCmd = input.startup_command?.trim() || null
  let nextStartupCmd = rawStartupCmd
  if (handoff && rawStartupCmd) {
    nextStartupCmd = changesCwd
      ? getFreshStartupCommand(db, rawStartupCmd)
      : stripSessionResumeArgs(rawStartupCmd).command.trim() || null
  }
  let nextPresetId = prevNode.preset_id
  if (nextStartupCmd || input.preset_id?.trim()) {
    nextPresetId = deps.resolvePresetId(presets, input.preset_id, nextStartupCmd)
  } else if (nextPresetId === 'custom') {
    throw new Error('请选择目标 CLI 预设或填写自定义启动指令')
  }

  const nextMeta = resolvePresetMetadata(db, presets, nextPresetId, nextStartupCmd)
  const sameCli = prevNode.preset_id === nextPresetId && prevMeta.brand === nextMeta.brand
  const fallbackModel = sameCli ? prevNode.model : null
  const requestedModel = input.model !== undefined ? input.model?.trim() || null : fallbackModel
  const nextModel = nextStartupCmd ? null : requestedModel
  const nextLaunch = nextLaunchOptions(input, prevNode, sameCli && !nextStartupCmd)
  validateNativeLaunch(nextMeta.brand, nextStartupCmd, nextLaunch, nextModel)
  const nextMode: PermissionMode = nextStartupCmd
    ? 'default'
    : (input.mode ?? prevNode.mode ?? 'default')
  const requestedSessionId =
    input.session_id !== undefined ? input.session_id?.trim() || null : null
  const nextSessionId = nextStartupCmd
    ? (extractSessionIdFromCommand(nextStartupCmd) ?? requestedSessionId)
    : requestedSessionId
  if (changesCwd) assertNewWorkspaceSession(nextMeta, nextStartupCmd, nextSessionId)

  validateHandoffRequest({
    handoff,
    previousPresetId: prevNode.preset_id,
    previousBrand: prevMeta.brand,
    previousStartupCommand: prevNode.startup_command,
    previousSessionId: prevSessionId,
    previousHasLog: prevLog.bytes > 0,
    previousHasMessages: hasMessages,
    allowEmptyPredecessor: changesCwd && prevNode.status === 'stopped' && !prevSessionId,
    nextPresetId,
    nextBrand: nextMeta.brand,
    nextStartupCommand: nextStartupCmd,
    nextSessionId,
  })

  return {
    task,
    prevNode,
    handoff,
    shouldStart: handoff || input.restart !== false,
    prevMeta,
    prevSessionId,
    callerId,
    waiting: handoff ? deps.getInteraction?.(prevNode.id) : null,
    prevLog,
    prevHistory: handoff ? pty.getHistory(prevNode) : '',
    prevLabel: cliLabel(prevMeta, prevNode.model),
    nextLabel: cliLabel(nextMeta, nextModel),
    nextPresetId,
    nextMeta,
    nextStartupCmd,
    nextModel,
    nextLaunch,
    nextMode,
    nextSessionId,
    nextCwd,
    presets,
    note: input.handoff_note?.trim() || null,
  }
}

export const writeHandoffArtifact = (
  deps: Pick<PlanDeps, 'db' | 'pty'>,
  plan: HandoffPlan,
  sessionId: string | null,
  transcripts: string[]
): HandoffArtifacts => {
  const { db, pty } = deps
  const { prevNode, task } = plan
  const digest = extractTranscriptDigest({
    brand: plan.prevMeta.brand,
    transcriptPaths: transcripts,
    sessionId,
  })
  const context: HandoffContext = {
    ...getHandoffContext(db, prevNode, plan.nextCwd, plan.callerId),
    waiting: plan.waiting,
    turns: digest.turns,
    sampled: digest.sampled,
  }
  try {
    const artifact = createHandoffArtifact(
      {
        task,
        nodeId: prevNode.id,
        nodeName: prevNode.name,
        nodeRole: prevNode.role,
        previousCliLabel: plan.prevLabel,
        previousBrand: plan.prevMeta.brand,
        previousSessionId: sessionId,
        nextCliLabel: plan.nextLabel,
        transcriptPaths: transcripts,
        terminalRawHistory: plan.prevHistory || pty.getHistory(prevNode),
        handoffNote: plan.note,
        context,
      },
      digest
    )
    const relativePath = relative(plan.nextCwd, artifact.handoffFilePath)
    const insideCwd =
      relativePath &&
      !isAbsolute(relativePath) &&
      relativePath !== '..' &&
      !relativePath.startsWith(`..${sep}`)
    const promptPath = insideCwd ? relativePath : artifact.handoffFilePath
    return {
      handoffFilePath: artifact.handoffFilePath,
      promptFilePath: toHandoffPromptPath(promptPath),
      frozenTerminalPath: artifact.frozenTerminalPath,
      context,
    }
  } catch {
    // A read-only task directory must not strand the stopped predecessor.
    return { ...EMPTY_HANDOFF_ARTIFACTS, context }
  }
}

// The prompt is built after the destination segment is recorded, so it is the newest handoff row.
// Walking the (node_id, seq) index from the newest stops at a second handoff row: an older one.
export const OLDER_HANDOFF_SQL = `SELECT 1 FROM node_session_segments WHERE node_id = ? AND kind = 'handoff'
  ORDER BY seq DESC LIMIT 1 OFFSET 1`

export const hasOlderHandoff = (db: StudioDb, nodeId: string): boolean =>
  db.prepare(OLDER_HANDOFF_SQL).get(nodeId) !== undefined

export const buildNodeHandoffPrompt = (
  db: StudioDb,
  plan: HandoffPlan,
  updatedNode: AgentNode,
  artifacts: HandoffArtifacts,
  transcripts: string[]
): string =>
  buildHandoffPrompt({
    nodeId: updatedNode.id,
    nodeName: updatedNode.name,
    nodeRole: updatedNode.role,
    taskName: plan.task.name,
    isTeamTask: db.listNodes(plan.task.id).length > 1,
    previousCliLabel: plan.prevLabel,
    previousBrand: plan.prevMeta.brand,
    previousSessionId: plan.prevSessionId,
    transcriptPaths: transcripts,
    terminalLogPath: plan.prevLog.bytes > 0 ? plan.prevLog.path : null,
    terminalLogBytes: plan.prevLog.bytes,
    handoffNote: plan.note,
    handoffFilePath: artifacts.promptFilePath,
    frozenTerminalPath: artifacts.frozenTerminalPath,
    hasOlderHandoffs: hasOlderHandoff(db, updatedNode.id),
    context: artifacts.context,
  })

export const handoffWorkspace = (plan: HandoffPlan) => ({
  ...plan.nextLaunch,
  cwd: plan.nextCwd,
  ...(plan.nextCwd !== plan.prevNode.cwd
    ? {
        worktree_managed: null,
        worktree_branch: null,
        worktree_base: null,
        worktree_repo_root: null,
      }
    : {}),
})

export const captureHandoffLaunch = (node: AgentNode, sessionId: string | null) => ({
  preset_id: node.preset_id,
  model: node.model,
  mode: node.mode,
  startup_command: node.startup_command,
  session_id: sessionId,
  detected_model: node.detected_model,
  detected_model_source: node.detected_model_source,
  cwd: node.cwd,
  worktree_managed: node.worktree_managed ?? null,
  worktree_branch: node.worktree_branch ?? null,
  worktree_base: node.worktree_base ?? null,
  worktree_repo_root: node.worktree_repo_root ?? null,
  effort: node.effort ?? null,
  swarm: node.swarm ?? null,
})

/** Opens the destination segment; a context handoff also links it to its predecessor. */
export const recordHandoffDestination = (
  db: StudioDb,
  plan: HandoffPlan,
  previousSessionId: string | null,
  artifacts: HandoffArtifacts
): ChatSessionSegment | null =>
  recordHandoffSegment(db.db, plan.prevNode.id, {
    handoff: plan.handoff,
    fromPresetId: plan.prevNode.preset_id,
    previousSessionId,
    note: plan.handoff ? `${plan.prevLabel} → ${plan.nextLabel}` : null,
    link: plan.handoff
      ? {
          handoffFile: artifacts.handoffFilePath,
          sourceLaunch: toHandoffSourceLaunch(plan.prevNode),
        }
      : undefined,
  })

/** Native records of the predecessor session; a plain switch reads none. */
export const findHandoffTranscripts = (plan: HandoffPlan, sessionId: string | null): string[] => {
  if (!plan.handoff) return []
  return locateSessionTranscripts({
    brand: plan.prevMeta.brand,
    preset: plan.prevMeta.preset,
    cwd: plan.prevNode.cwd,
    sessionId,
  })
}
