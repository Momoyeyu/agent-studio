import { resolve } from 'node:path'
import { stripSessionResumeArgs } from '../shared/handoff-command.ts'
import type {
  AgentNode,
  CommandPreset,
  HandoffNodeInput,
  PermissionMode,
  Project,
  StudioMessage,
  Task,
} from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import {
  buildHandoffPrompt,
  createHandoffArtifact,
  toHandoffPromptPath,
  validateHandoffRequest,
} from './handoff.ts'
import { inferPresetFromStartupCommand, resolvePreset } from './presets.ts'
import type { PtyManager } from './pty-manager.ts'
import { extractSessionIdFromCommand } from './session-capture.ts'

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
  prevMessages: StudioMessage[]
  prevLog: { path: string; bytes: number }
  prevHistory: string
  prevLabel: string
  nextLabel: string
  nextPresetId: string
  nextMeta: PresetMetadata
  nextStartupCmd: string | null
  nextModel: string | null
  nextMode: PermissionMode
  nextSessionId: string | null
  presets: CommandPreset[]
  note: string | null
}

export interface HandoffArtifacts {
  handoffFilePath: string | null
  promptFilePath: string | null
  frozenTerminalPath: string | null
}

export const EMPTY_HANDOFF_ARTIFACTS: HandoffArtifacts = {
  handoffFilePath: null,
  promptFilePath: null,
  frozenTerminalPath: null,
}

interface PlanDeps {
  db: StudioDb
  pty: PtyManager
  resolvePresetId: (
    presets: CommandPreset[],
    presetRef: string | null | undefined,
    startupCommand: string | null
  ) => string
}

export const resolvePresetMetadata = (
  db: StudioDb,
  presets: CommandPreset[],
  presetId: string,
  startupCommand: string | null
): PresetMetadata => {
  if (startupCommand?.trim()) {
    const inferred = inferPresetFromStartupCommand(presets, startupCommand)
    if (inferred.preset) {
      return {
        preset: inferred.preset,
        brand: inferred.brand,
        label: `${inferred.preset.display_name} (${startupCommand.trim()})`,
      }
    }
    return { preset: null, brand: inferred.brand, label: startupCommand.trim() }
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

export const planHandoff = (
  deps: PlanDeps,
  input: HandoffNodeInput,
  task: Task,
  prevNode: AgentNode,
  handoff: boolean
): HandoffPlan => {
  const { db, pty } = deps
  const presets = db.listPresets()
  const prevMeta = resolvePresetMetadata(db, presets, prevNode.preset_id, prevNode.startup_command)
  const prevSessionId =
    prevNode.session_id?.trim() || extractSessionIdFromCommand(prevNode.startup_command)
  const prevLog = pty.getLogFileInfo(prevNode)
  const prevMessages = db.listMessages(task.id, prevNode.id)

  const rawStartupCmd = input.startup_command?.trim() || null
  const nextStartupCmd =
    handoff && rawStartupCmd
      ? stripSessionResumeArgs(rawStartupCmd).command.trim() || null
      : rawStartupCmd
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
  const nextMode: PermissionMode = nextStartupCmd
    ? 'default'
    : (input.mode ?? prevNode.mode ?? 'default')
  const requestedSessionId =
    input.session_id !== undefined ? input.session_id?.trim() || null : null
  const nextSessionId = nextStartupCmd
    ? (extractSessionIdFromCommand(nextStartupCmd) ?? requestedSessionId)
    : requestedSessionId

  validateHandoffRequest({
    handoff,
    previousPresetId: prevNode.preset_id,
    previousBrand: prevMeta.brand,
    previousStartupCommand: prevNode.startup_command,
    previousSessionId: prevSessionId,
    previousHasLog: prevLog.bytes > 0,
    previousHasMessages: prevMessages.length > 0,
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
    prevMessages,
    prevLog,
    prevHistory: handoff ? pty.getHistory(prevNode) : '',
    prevLabel: cliLabel(prevMeta, prevNode.model),
    nextLabel: cliLabel(nextMeta, nextModel),
    nextPresetId,
    nextMeta,
    nextStartupCmd,
    nextModel,
    nextMode,
    nextSessionId,
    presets,
    note: input.handoff_note?.trim() || null,
  }
}

export const writeHandoffArtifact = (
  deps: Pick<PlanDeps, 'db' | 'pty'>,
  plan: HandoffPlan,
  project: Project,
  sessionId: string | null,
  transcripts: string[]
): HandoffArtifacts => {
  const { db, pty } = deps
  const { prevNode, task } = plan
  const nodeNamesById = new Map(db.listNodes(task.id).map((n) => [n.id, n.name]))
  const artifact = createHandoffArtifact({
    projectRootDir: project.root_dir,
    taskId: task.id,
    taskName: task.name,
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
    recentStudioMessages: plan.prevMessages.slice(-5).map((m) => ({
      from: m.from_node_id ? (nodeNamesById.get(m.from_node_id) ?? m.from_node_id) : 'system',
      kind: m.kind,
      body: m.body,
    })),
  })
  // Workspace-relative path keeps prompts short and readable inside sandboxed CLIs at project
  // root; worktree / custom cwd nodes fall back to the absolute path (forward slashes work in
  // cmd, PowerShell, and POSIX shells alike).
  const promptPath =
    resolve(prevNode.cwd) === resolve(project.root_dir)
      ? artifact.handoffRelativePath
      : artifact.handoffFilePath
  return {
    handoffFilePath: artifact.handoffFilePath,
    promptFilePath: toHandoffPromptPath(promptPath),
    frozenTerminalPath: artifact.frozenTerminalPath,
  }
}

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
  })
