import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import type { LiveNode } from '../../src/kernel/pty-types.ts'
import { SessionBindingArbiter } from '../../src/kernel/session-binding.ts'
import { parseModelCommandLine } from '../../src/kernel/session-model-tracker.ts'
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

const isoAt = (ms: number): string => new Date(ms).toISOString()

const touchAt = (file: string, ms: number) => {
  utimesSync(file, ms / 1000, ms / 1000)
}

type Brand = 'claude' | 'codex'

interface HarnessOptions {
  brand: Brand
  model: string | null
  startupCommand?: string | null
  /** `null` starts with an empty transcript so no session model has been reported yet. */
  sessionModel: string | null
  claudeSettings?: Record<string, unknown>
}

const createHarness = (options: HarnessOptions) => {
  const home = mkdtempSync(join(tmpdir(), `studio-writeback-${options.brand}-`))
  tempDirs.push(home)
  process.env.HOME = home
  const cwd = join(home, 'workspace')
  mkdirSync(cwd, { recursive: true })
  const sessionId = '44444444-5555-4666-8777-888888888888'
  const t0 = Date.now()
  const transcript =
    options.brand === 'claude'
      ? join(home, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`)
      : join(
          home,
          '.codex',
          'sessions',
          '2027',
          '01',
          '15',
          `rollout-2027-01-15T00-00-00-${sessionId}.jsonl`
        )
  mkdirSync(join(transcript, '..'), { recursive: true })
  const initialRecord =
    options.brand === 'claude'
      ? {
          type: 'assistant',
          timestamp: isoAt(t0 - 5000),
          message: { model: options.sessionModel, content: 'earlier reply' },
        }
      : {
          type: 'turn_context',
          timestamp: isoAt(t0 - 5000),
          payload: { cwd, model: options.sessionModel },
        }
  writeFileSync(
    transcript,
    options.sessionModel === null ? '' : `${JSON.stringify(initialRecord)}\n`
  )
  touchAt(transcript, t0 - 1000)
  if (options.claudeSettings) {
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify(options.claudeSettings))
  }

  const db = new StudioDb(':memory:')
  const project = db.createProject({ name: 'writeback', root_dir: home })
  const root: AgentNode = {
    id: `node-${options.brand}`,
    task_id: `task-${options.brand}`,
    parent_id: null,
    name: 'worker',
    role: 'worker',
    emoji: null,
    preset_id: options.brand,
    model: options.model,
    mode: 'default',
    startup_command: options.startupCommand ?? null,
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
    'token-writeback'
  )
  const preset: CommandPreset = {
    id: options.brand,
    base_preset_id: options.brand,
    display_name: options.brand,
    command: options.brand,
    args: [],
    env: { HOME: home, USERPROFILE: home },
    is_builtin: true,
    created_at: 0,
    updated_at: 0,
  }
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
    boundAt: t0,
    startedAt: t0,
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

  const startCapture = () => {
    const node = db.getNode(root.id)
    if (!node) throw new Error('missing node')
    entry.abortCapture = new AbortController()
    entry.sessionCapture = arbiter.startCapture(node, {
      spec: PUBLIC_CLI_CAPABILITIES[options.brand]?.session_capture,
      brand: options.brand,
      preset,
      startedAt: Date.now(),
      initialSessionId: sessionId,
      signal: entry.abortCapture.signal,
      getLiveRef: () => entry,
      isActive: () => true,
      trackModel: true,
    })
  }
  startCapture()

  return {
    db,
    arbiter,
    entry,
    t0,
    transcript,
    startCapture,
    node: () => {
      const node = db.getNode(root.id)
      if (!node) throw new Error('missing node')
      return node
    },
    submit: (line: string) => arbiter.recordSubmittedPrompt(entry, line),
    emit: (chunk: string) => {
      entry.bufferChunks.push(chunk)
      entry.totalCharOffset += chunk.length
      entry.sessionCapture?.noteOutput()
      vi.advanceTimersByTime(150)
    },
    appendRecord: (record: Record<string, unknown>, atMs: number) => {
      appendFileSync(transcript, `${JSON.stringify(record)}\n`)
      touchAt(transcript, atMs)
      entry.sessionCapture?.flushNow()
    },
    close: () => {
      arbiter.stop(entry, false)
      db.close()
    },
  }
}

describe('parseModelCommandLine', () => {
  it('separates targeted, picker and flag-only /model forms from other commands', () => {
    expect(parseModelCommandLine('/model')).toEqual({ model: null, picker: true })
    expect(parseModelCommandLine('/MODEL opus')).toEqual({ model: 'opus', picker: false })
    expect(parseModelCommandLine('/model gpt-fake-2 --reasoning=xhigh --speed=fast')).toEqual({
      model: 'gpt-fake-2',
      picker: false,
    })
    expect(parseModelCommandLine('/model --reasoning=high')).toEqual({
      model: null,
      picker: false,
    })
    expect(parseModelCommandLine('/effort max')).toBeNull()
    expect(parseModelCommandLine('/models opus')).toBeNull()
    expect(parseModelCommandLine('plain prompt')).toBeNull()
  })
})

describe('confirmed /model write-back', () => {
  it('persists a confirmed Claude /model switch and syncs a drifted node.model on re-confirm', () => {
    const h = createHarness({ brand: 'claude', model: 'alpha-model', sessionModel: 'beta-model' })
    try {
      h.entry.sessionCapture?.flushNow()
      expect(h.node()).toMatchObject({
        model: 'alpha-model',
        detected_model: 'beta-model',
        detected_model_source: 'session',
      })

      // Confirming the model the session already runs still updates the drifted launch authority.
      vi.setSystemTime(h.t0 + 1000)
      h.submit('/model beta-model')
      h.emit('⏺ Set model to beta-model and saved as your default for new sessions\r\n')
      expect(h.node()).toMatchObject({ model: 'beta-model', detected_model: 'beta-model' })

      // The consumed request does not let a later repaint of another switch overwrite it.
      h.emit('⏺ Set model to gamma-model\r\n')
      expect(h.node()).toMatchObject({ model: 'beta-model', detected_model: 'gamma-model' })
    } finally {
      h.close()
    }
  })

  it('ignores rejected commands and maps a confirmed Claude /model default back to null', () => {
    const h = createHarness({ brand: 'claude', model: 'alpha-model', sessionModel: 'alpha-model' })
    try {
      h.entry.sessionCapture?.flushNow()
      h.submit('/model missing-model')
      h.emit('⏺ Unknown model: missing-model\r\n')
      h.emit('⏺ Set model to other-model\r\n')
      expect(h.node()).toMatchObject({ model: 'alpha-model', detected_model: 'other-model' })

      vi.setSystemTime(h.t0 + 20_000)
      h.submit('/model default')
      h.emit('⏺ Set model to Default (recommended) and saved as your default for new sessions\r\n')
      expect(h.node()).toMatchObject({ model: null, detected_model: 'Default' })
    } finally {
      h.close()
    }
  })

  it('keeps unresolved display labels and custom startup commands out of node.model', () => {
    const picker = createHarness({
      brand: 'claude',
      model: 'alpha-model',
      sessionModel: 'alpha-model',
    })
    try {
      picker.entry.sessionCapture?.flushNow()
      picker.submit('/model')
      picker.emit('  ⎿  Set model to Custom Experimental Model\r\n')
      expect(picker.node()).toMatchObject({
        model: 'alpha-model',
        detected_model: 'Custom Experimental Model',
      })
    } finally {
      picker.close()
    }

    const custom = createHarness({
      brand: 'claude',
      model: null,
      startupCommand: 'claude --model custom-flag',
      sessionModel: 'alpha-model',
    })
    try {
      custom.entry.sessionCapture?.flushNow()
      custom.submit('/model beta-model')
      custom.emit('⏺ Set model to beta-model\r\n')
      expect(custom.node()).toMatchObject({ model: null, detected_model: 'beta-model' })
    } finally {
      custom.close()
    }
  })

  it('never writes node.model from passive output or transcripts without a Studio /model', () => {
    const h = createHarness({ brand: 'claude', model: 'alpha-model', sessionModel: 'alpha-model' })
    try {
      h.entry.sessionCapture?.flushNow()
      h.emit('⏺ Set model to external-model\r\n')
      expect(h.node()).toMatchObject({ model: 'alpha-model', detected_model: 'external-model' })

      h.appendRecord(
        {
          type: 'assistant',
          timestamp: isoAt(h.t0 + 2000),
          message: { model: 'drifted-model', content: 'reply' },
        },
        h.t0 + 2000
      )
      expect(h.node()).toMatchObject({ model: 'alpha-model', detected_model: 'drifted-model' })
    } finally {
      h.close()
    }
  })

  it('does not carry a pending /model request across a PTY restart', () => {
    const h = createHarness({ brand: 'claude', model: 'alpha-model', sessionModel: 'alpha-model' })
    try {
      h.entry.sessionCapture?.flushNow()
      h.submit('/model beta-model')
      h.arbiter.stop(h.entry, false)
      vi.setSystemTime(h.t0 + 1000)
      h.startCapture()
      h.emit('⏺ Set model to beta-model\r\n')
      expect(h.node()).toMatchObject({ model: 'alpha-model', detected_model: 'beta-model' })
    } finally {
      h.close()
    }
  })

  it('confirms Codex inline /model from the footer, rejecting unavailable slugs and flag-only changes', () => {
    const h = createHarness({ brand: 'codex', model: 'gpt-a', sessionModel: 'gpt-old' })
    try {
      h.entry.sessionCapture?.flushNow()
      expect(h.node()).toMatchObject({ model: 'gpt-a', detected_model: 'gpt-old' })

      // Rejected: the footer keeps reporting the old session model, which must not become intent.
      vi.setSystemTime(h.t0 + 1000)
      h.submit('/model gpt-missing')
      h.emit("Model 'gpt-missing' is unavailable. Use /model to see available models.\n")
      h.emit('  model: gpt-old\n')
      expect(h.node()).toMatchObject({ model: 'gpt-a', detected_model: 'gpt-old' })

      // Flag-only effort change keeps the model untouched.
      vi.setSystemTime(h.t0 + 20_000)
      h.submit('/model --reasoning=high')
      h.emit('  model: gpt-old\n')
      expect(h.node().model).toBe('gpt-a')

      // Accepted inline switch confirmed by the post-command footer.
      vi.setSystemTime(h.t0 + 40_000)
      h.submit('/model gpt-new --reasoning=xhigh')
      h.emit('  model: gpt-new\n')
      expect(h.node()).toMatchObject({ model: 'gpt-new', detected_model: 'gpt-new' })
    } finally {
      h.close()
    }
  })

  it('confirms Codex inline /model from a fresh turn_context record, ignoring pre-command records', () => {
    const h = createHarness({ brand: 'codex', model: 'gpt-a', sessionModel: 'gpt-old' })
    try {
      h.entry.sessionCapture?.flushNow()
      vi.setSystemTime(h.t0 + 5000)
      h.submit('/model gpt-new')
      h.appendRecord(
        { type: 'turn_context', timestamp: isoAt(h.t0 + 1000), payload: { model: 'gpt-old' } },
        h.t0 + 5000
      )
      expect(h.node().model).toBe('gpt-a')

      h.appendRecord(
        { type: 'turn_context', timestamp: isoAt(h.t0 + 6000), payload: { model: 'gpt-new' } },
        h.t0 + 6000
      )
      expect(h.node()).toMatchObject({ model: 'gpt-new', detected_model: 'gpt-new' })
    } finally {
      h.close()
    }
  })

  it('confirms a Codex picker only when the selected model differs from the current one', () => {
    const h = createHarness({ brand: 'codex', model: 'gpt-a', sessionModel: 'gpt-old' })
    try {
      h.entry.sessionCapture?.flushNow()
      vi.setSystemTime(h.t0 + 1000)
      h.submit('/model')
      h.emit('  model: gpt-old\n')
      expect(h.node().model).toBe('gpt-a')

      vi.setSystemTime(h.t0 + 20_000)
      h.submit('/model')
      h.emit('  model: gpt-picked\n')
      expect(h.node()).toMatchObject({ model: 'gpt-picked', detected_model: 'gpt-picked' })
    } finally {
      h.close()
    }
  })

  it('confirms a Claude family alias from an explicit notice even with several versions in the catalog', () => {
    const h = createHarness({
      brand: 'claude',
      model: 'claude-haiku-4-5',
      sessionModel: 'claude-haiku-4-5',
      claudeSettings: {
        model: 'claude-opus-4-5',
        availableModels: ['claude-opus-4-5', 'claude-opus-4-6'],
      },
    })
    try {
      h.entry.sessionCapture?.flushNow()
      vi.setSystemTime(h.t0 + 1000)
      // A passive assistant record does not prove which version `/model opus` resolved to.
      h.submit('/model opus')
      h.appendRecord(
        {
          type: 'assistant',
          timestamp: isoAt(h.t0 + 1100),
          message: { model: 'claude-opus-4-6', content: 'reply' },
        },
        h.t0 + 1100
      )
      expect(h.node().model).toBe('claude-haiku-4-5')

      vi.setSystemTime(h.t0 + 2000)
      h.submit('/model opus')
      h.emit('Set model to Opus 4.6 and saved as your default for new sessions\n')
      expect(h.node()).toMatchObject({
        model: 'claude-opus-4-6',
        detected_model: 'claude-opus-4-6',
      })
    } finally {
      h.close()
    }
  })

  it('does not let a passive first-turn record confirm a bare picker before any model is known', () => {
    const passive = createHarness({ brand: 'claude', model: null, sessionModel: null })
    try {
      passive.entry.sessionCapture?.flushNow()
      vi.setSystemTime(passive.t0 + 1000)
      passive.submit('/model')
      passive.appendRecord(
        {
          type: 'assistant',
          timestamp: isoAt(passive.t0 + 1200),
          message: { model: 'claude-sonnet-4-6', content: 'queued turn reply' },
        },
        passive.t0 + 1200
      )
      expect(passive.node()).toMatchObject({
        model: null,
        detected_model: 'claude-sonnet-4-6',
        detected_model_source: 'session',
      })
    } finally {
      passive.close()
    }

    const picked = createHarness({ brand: 'claude', model: null, sessionModel: null })
    try {
      picked.entry.sessionCapture?.flushNow()
      vi.setSystemTime(picked.t0 + 1000)
      picked.submit('/model')
      picked.emit('Set model to Opus 4.6\n')
      expect(picked.node()).toMatchObject({ model: 'claude-opus-4-6' })
    } finally {
      picked.close()
    }
  })
})
