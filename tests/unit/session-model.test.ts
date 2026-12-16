import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import type { LiveNode } from '../../src/kernel/pty-types.ts'
import { SessionBindingArbiter } from '../../src/kernel/session-binding.ts'
import type { InitialSessionModel } from '../../src/kernel/session-capture/types.ts'
import { startSessionCapture } from '../../src/kernel/session-capture.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'
import type { AgentNode, CommandPreset } from '../../src/shared/types.ts'

const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_MODEL',
  'CODEX_MODEL',
  'OPENAI_MODEL',
  'MODEL',
  'CUSTOM_MODELS',
  'AGENT_STUDIO_MODELS',
] as const

const tempDirs: string[] = []
let savedEnv: Record<string, string | undefined> = {}

const makeDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const makePreset = (brand: string, home: string): CommandPreset => ({
  id: brand,
  base_preset_id: brand,
  display_name: brand,
  command: brand,
  args: [],
  env: { HOME: home, USERPROFILE: home },
  is_builtin: true,
  created_at: 0,
  updated_at: 0,
})

const isoAt = (ms: number): string => new Date(ms).toISOString()

const touchAt = (file: string, ms: number) => {
  utimesSync(file, ms / 1000, ms / 1000)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(1_800_000_000_000)
  savedEnv = {}
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
})

afterEach(() => {
  vi.useRealTimers()
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('in-session /model capture', () => {
  it('updates Claude detected_model immediately on /model and ignores pre-switch transcript records until a new assistant reply', () => {
    const home = makeDir('studio-claude-model-')
    process.env.HOME = home
    const cwd = join(home, 'workspace')
    const projectDir = join(home, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
    mkdirSync(projectDir, { recursive: true })
    const sessionId = '11111111-2222-4333-8444-555555555555'
    const transcript = join(projectDir, `${sessionId}.jsonl`)
    const t0 = Date.now()
    writeFileSync(
      transcript,
      `${JSON.stringify({
        type: 'assistant',
        timestamp: isoAt(t0 - 5000),
        message: { model: 'claude-sonnet-4-6', content: 'earlier reply' },
      })}\n`
    )
    touchAt(transcript, t0 - 1000)

    let output = ''
    let totalLength = 0
    const models: string[] = []
    const controller = new AbortController()
    const start = (initialModel: InitialSessionModel | null = null) =>
      startSessionCapture({
        spec: PUBLIC_CLI_CAPABILITIES.claude?.session_capture,
        brand: 'claude',
        preset: makePreset('claude', home),
        cwd,
        startedAt: Date.now(),
        initialSessionId: sessionId,
        initialModel,
        getOutput: () => output,
        getOutputLength: () => totalLength,
        signal: controller.signal,
        onCapture: () => {},
        onModelDetected: (model) => models.push(model),
      })
    const emitOutput = (chunk: string) => {
      output += chunk
      totalLength += chunk.length
    }

    const handle = start()
    try {
      handle.flushNow()
      expect(models).toEqual(['claude-sonnet-4-6'])

      vi.setSystemTime(t0 + 10_000)
      emitOutput('\x1b[2')
      handle.noteOutput()
      vi.advanceTimersByTime(120)
      emitOutput('K\r⏺ Set model to Opus 4.')
      handle.noteOutput()
      vi.advanceTimersByTime(120)
      expect(models).toEqual(['claude-sonnet-4-6'])
      emitOutput('6\r\n')
      handle.noteOutput()
      vi.advanceTimersByTime(150)
      expect(models).toEqual(['claude-sonnet-4-6', 'claude-opus-4-6'])

      // A late-flushed pre-switch assistant line plus newer user activity must NOT roll the
      // model back to Sonnet.
      appendFileSync(
        transcript,
        `${JSON.stringify({
          type: 'assistant',
          timestamp: isoAt(t0 + 9500),
          message: { model: 'claude-sonnet-4-6', content: 'flushed late' },
        })}\n${JSON.stringify({ type: 'user', timestamp: isoAt(t0 + 11_000), message: { content: 'next' } })}\n`
      )
      touchAt(transcript, t0 + 11_000)
      handle.flushNow()
      expect(models).toEqual(['claude-sonnet-4-6', 'claude-opus-4-6'])

      // Same-session restart/resume before any new assistant reply keeps the switched model.
      handle.stop(false)
      output = ''
      totalLength = 0
      vi.setSystemTime(t0 + 20_000)
      const resumed = start({ sessionId, model: 'claude-opus-4-6', switchedAt: t0 + 10_000 })
      resumed.flushNow()
      expect(models).toEqual(['claude-sonnet-4-6', 'claude-opus-4-6'])

      // A post-switch assistant record releases the lock and hands authority back to the transcript.
      appendFileSync(
        transcript,
        `${JSON.stringify({
          type: 'assistant',
          timestamp: isoAt(t0 + 21_000),
          message: { model: 'claude-opus-4-6', content: 'opus reply' },
        })}\n`
      )
      touchAt(transcript, t0 + 21_000)
      resumed.flushNow()
      appendFileSync(
        transcript,
        `${JSON.stringify({
          type: 'assistant',
          timestamp: isoAt(t0 + 25_000),
          message: { model: 'claude-haiku-4-5', content: 'haiku reply' },
        })}\n`
      )
      touchAt(transcript, t0 + 25_000)
      resumed.flushNow()
      expect(models).toEqual(['claude-sonnet-4-6', 'claude-opus-4-6', 'claude-haiku-4-5'])
      resumed.stop(false)
    } finally {
      controller.abort()
      handle.stop(false)
    }
  })

  it('handles Codex /model confirmation and rollout turn_context metadata, keeping raw text for unknown names', () => {
    const home = makeDir('studio-codex-model-')
    process.env.HOME = home
    const cwd = join(home, 'workspace')
    const sessionsDir = join(home, '.codex', 'sessions', '2027', '01', '15')
    mkdirSync(sessionsDir, { recursive: true })
    const sessionId = '22222222-3333-4444-8555-666666666666'
    const rollout = join(sessionsDir, `rollout-2027-01-15T00-00-00-${sessionId}.jsonl`)
    const t0 = Date.now()
    writeFileSync(
      rollout,
      `${JSON.stringify({ type: 'session_meta', timestamp: isoAt(t0 - 4000), payload: { id: sessionId, cwd, model: 'gpt-5.2-codex' } })}\n` +
        `${JSON.stringify({ type: 'turn_context', timestamp: isoAt(t0 - 3000), payload: { cwd, model: 'gpt-5.2-codex' } })}\n`
    )
    touchAt(rollout, t0 - 1000)

    let output = ''
    let totalLength = 0
    let hasModelSignal = false
    const models: string[] = []
    const controller = new AbortController()
    const handle = startSessionCapture({
      spec: PUBLIC_CLI_CAPABILITIES.codex?.session_capture,
      brand: 'codex',
      preset: makePreset('codex', home),
      cwd,
      startedAt: t0,
      initialSessionId: sessionId,
      getOutput: () => output,
      getOutputLength: () => totalLength,
      hasModelCommandSignal: () => hasModelSignal,
      signal: controller.signal,
      onCapture: () => {},
      onModelDetected: (model) => models.push(model),
    })
    const emitOutput = (chunk: string) => {
      output += chunk
      totalLength += chunk.length
    }

    try {
      handle.flushNow()
      expect(models).toEqual(['gpt-5.2-codex'])

      vi.setSystemTime(t0 + 5000)
      hasModelSignal = true
      emitOutput('› Model changed to gpt-5.3-codex\n')
      handle.noteOutput()
      vi.advanceTimersByTime(150)
      expect(models).toEqual(['gpt-5.2-codex', 'gpt-5.3-codex'])

      // A stale TUI status header repaint must not clobber the confirmed switch.
      emitOutput('  model: gpt-5.2-codex\n')
      handle.noteOutput()
      vi.advanceTimersByTime(150)
      expect(models).toEqual(['gpt-5.2-codex', 'gpt-5.3-codex'])

      appendFileSync(
        rollout,
        `${JSON.stringify({ type: 'response_item', timestamp: isoAt(t0 + 6000), payload: { type: 'message', role: 'user' } })}\n`
      )
      touchAt(rollout, t0 + 6000)
      handle.flushNow()
      expect(models).toEqual(['gpt-5.2-codex', 'gpt-5.3-codex'])

      appendFileSync(
        rollout,
        `${JSON.stringify({ type: 'turn_context', timestamp: isoAt(t0 + 7000), payload: { cwd, model: 'gpt-5.3-codex' } })}\n`
      )
      touchAt(rollout, t0 + 7000)
      handle.flushNow()

      vi.setSystemTime(t0 + 12_000)
      emitOutput('  model: Custom Experimental Model\n')
      handle.noteOutput()
      vi.advanceTimersByTime(150)
      expect(models).toEqual(['gpt-5.2-codex', 'gpt-5.3-codex', 'Custom Experimental Model'])
    } finally {
      controller.abort()
      handle.stop(false)
    }
  })

  it('persists the switched model in StudioDb across warm restarts and cold kernel recovery without touching node.model', () => {
    const home = makeDir('studio-arbiter-model-')
    process.env.HOME = home
    const cwd = join(home, 'workspace')
    const projectDir = join(home, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
    mkdirSync(projectDir, { recursive: true })
    const sessionId = '33333333-4444-4555-8666-777777777777'
    const transcript = join(projectDir, `${sessionId}.jsonl`)
    const t0 = Date.now()
    writeFileSync(
      transcript,
      `${JSON.stringify({
        type: 'assistant',
        timestamp: isoAt(t0 - 5000),
        message: { model: 'claude-sonnet-4-6', content: 'earlier reply' },
      })}\n`
    )
    touchAt(transcript, t0 - 1000)

    const db = new StudioDb(':memory:')
    const project = db.createProject({ name: 'model-probe', root_dir: home })
    const root: AgentNode = {
      id: 'node-model-1',
      task_id: 'task-model-1',
      parent_id: null,
      name: 'worker',
      role: 'worker',
      emoji: null,
      preset_id: 'claude',
      model: 'claude-haiku-4-5',
      mode: 'default',
      startup_command: null,
      cwd,
      status: 'running',
      session_id: sessionId,
      sort_order: 0,
      unread_count: 0,
      last_active_at: null,
      exit_code: null,
      created_at: t0 - 10_000,
      updated_at: t0 - 10_000,
    }
    db.insertTaskWithRoot(
      {
        id: root.task_id,
        project_id: project.id,
        name: 'task',
        root_node_id: root.id,
        created_at: root.created_at,
        updated_at: root.updated_at,
      },
      root,
      'token-model-1'
    )

    const preset = makePreset('claude', home)
    const makeHarness = () => {
      const live = new Map<string, LiveNode>()
      const broadcasts: string[] = []
      const arbiter = new SessionBindingArbiter(
        db,
        live,
        (entry) => entry.bufferChunks.join(''),
        (taskId) => broadcasts.push(taskId)
      )
      const entry = {
        nodeId: root.id,
        taskId: root.task_id,
        proc: { pid: 43210 },
        bufferChunks: [] as string[],
        totalCharOffset: 0,
        boundSessionId: sessionId,
        boundFile: transcript,
        boundAt: Date.now(),
        startedAt: Date.now(),
        lastSessionSignalAt: 0,
        pendingSwitchAt: 0,
        hasCapturedSessionSinceStart: true,
        recentPrompts: [],
        promptDraft: '',
        userStopped: false,
        disposed: false,
        sessionFlushTimer: null,
        promptProbeTimer: null,
        sessionCapture: null,
        abortCapture: new AbortController(),
      } as unknown as LiveNode
      live.set(root.id, entry)
      const node = db.getNode(root.id)
      if (!node) throw new Error('missing node')
      const capture = arbiter.startCapture(node, {
        spec: PUBLIC_CLI_CAPABILITIES.claude?.session_capture,
        brand: 'claude',
        preset,
        startedAt: Date.now(),
        initialSessionId: sessionId,
        signal: entry.abortCapture.signal,
        getLiveRef: () => entry,
        isActive: () => true,
        trackModel: true,
      })
      entry.sessionCapture = capture
      return {
        arbiter,
        entry,
        broadcasts,
        emitOutput: (chunk: string) => {
          entry.bufferChunks.push(chunk)
          entry.totalCharOffset += chunk.length
          capture?.noteOutput()
        },
        stop: () => arbiter.stop(entry, false),
      }
    }

    try {
      const first = makeHarness()
      first.arbiter.recordSubmittedPrompt(first.entry, '/model opus')
      vi.setSystemTime(t0 + 10_000)
      first.emitOutput('⏺ Set model to Opus 4.6\r\n')
      vi.advanceTimersByTime(150)

      expect(db.getNode(root.id)?.detected_model).toBe('claude-opus-4-6')
      expect(db.getNode(root.id)?.detected_model_source).toBe('session')
      expect(db.getNode(root.id)?.model).toBe('claude-haiku-4-5')
      expect(first.broadcasts).toContain(root.task_id)

      first.stop()
      touchAt(transcript, t0 + 12_000)
      vi.setSystemTime(t0 + 20_000)

      // Warm PTY restart in the same kernel process.
      const warm = makeHarness()
      warm.entry.sessionCapture?.flushNow()
      expect(db.getNode(root.id)?.detected_model).toBe('claude-opus-4-6')
      expect(db.getNode(root.id)?.detected_model_source).toBe('session')
      warm.stop()

      // Cold kernel recovery: brand-new arbiter with no in-memory switch timestamps.
      vi.setSystemTime(t0 + 30_000)
      const cold = makeHarness()
      cold.entry.sessionCapture?.flushNow()
      expect(db.getNode(root.id)?.detected_model).toBe('claude-opus-4-6')
      expect(db.getNode(root.id)?.detected_model_source).toBe('session')
      expect(db.getNode(root.id)?.model).toBe('claude-haiku-4-5')
      cold.stop()
    } finally {
      db.close()
    }
  })
})
