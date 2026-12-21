import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import type { LiveNode } from '../../src/kernel/pty-types.ts'
import { SessionBindingArbiter } from '../../src/kernel/session-binding.ts'
import {
  extractModelSwitchFromOutput,
  normalizeModelOutputLines,
} from '../../src/kernel/session-capture/models.ts'
import { startSessionCapture } from '../../src/kernel/session-capture.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'
import type { AgentNode, CommandPreset } from '../../src/shared/types.ts'

const ESC = '\u001b'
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

const makeClaudeFixture = (sessionId: string) => {
  const home = mkdtempSync(join(tmpdir(), 'studio-model-tui-'))
  tempDirs.push(home)
  process.env.HOME = home
  const cwd = join(home, 'workspace')
  const claudeDir = join(home, '.claude')
  const projectDir = join(claudeDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(projectDir, { recursive: true })
  writeFileSync(
    join(claudeDir, 'settings.json'),
    JSON.stringify({
      model: 'test-model-pro-1211-alpha',
      modelPicker: {
        options: [
          { model: 'test-model-1215', label: 'Test Model 1215' },
          { model: 'test-model-pro-1211-alpha', label: 'Test Model Pro 1211' },
        ],
      },
    })
  )
  const transcript = join(projectDir, `${sessionId}.jsonl`)
  const t0 = Date.now()
  writeFileSync(
    transcript,
    `${JSON.stringify({
      type: 'assistant',
      timestamp: isoAt(t0 - 5000),
      message: { model: 'test-model-pro-1211-alpha', content: 'earlier reply' },
    })}\n`
  )
  touchAt(transcript, t0 - 1000)
  const preset: CommandPreset = {
    id: 'claude',
    base_preset_id: 'claude',
    display_name: 'Claude',
    command: 'claude',
    args: [],
    env: { HOME: home, USERPROFILE: home },
    is_builtin: true,
    created_at: 0,
    updated_at: 0,
  }
  return { home, cwd, transcript, preset, t0 }
}

describe('TUI /model output normalization', () => {
  it('splits Ink cursor-positioned rows without CR/LF while keeping inline SGR and OSC intact', () => {
    const frame =
      `${ESC}[?25l${ESC}[14;1H${ESC}[2K  ${ESC}[2m⎿${ESC}[22m  Set ${ESC}[1mmodel${ESC}[22m to ` +
      `${ESC}[36mTest Model 1215${ESC}[39m and saved as your default for new sessions${ESC}[K` +
      `${ESC}[15;1H${ESC}[2K╭────────────────────╮${ESC}[16;1H${ESC}[2K│ >                │` +
      `${ESC}[4A${ESC}[3C${ESC}[?25h`
    const lines = normalizeModelOutputLines(frame).split('\n')
    expect(lines).toContain(
      '  ⎿  Set model to Test Model 1215 and saved as your default for new sessions'
    )
    expect(lines).toContain('╭────────────────────╮')

    const hyperlinked = `${ESC}]8;;https://example.com\u0007Set model to Opus 4.6${ESC}]8;;\u0007${ESC}]0;title${ESC}\\`
    expect(extractModelSwitchFromOutput(`⎿  ${hyperlinked}`, 'claude')).toEqual({
      model: 'Opus 4.6',
      explicit: true,
    })
  })

  it('rejoins soft-wrapped long model IDs and ignores assistant markdown quoting switch text', () => {
    const wrapped =
      `  ⎿  Set model to test-model-pro-${ESC}[21;1H${ESC}[K` +
      `     1211-alpha and saved as your${ESC}[22;1H${ESC}[K` +
      `     default for new sessions${ESC}[23;1H${ESC}[K╭──────────╮`
    expect(extractModelSwitchFromOutput(wrapped, 'claude')).toEqual({
      model: 'test-model-pro-1211-alpha',
      explicit: true,
    })

    const assistantProse =
      '⏺ You can change models with a slash command:\n\n' +
      '  - Set model to Test Model 1215 and saved as your default for new sessions\n' +
      '  > Model changed to gpt-5.3-codex\n'
    expect(extractModelSwitchFromOutput(assistantProse, 'claude')).toBeNull()
    expect(extractModelSwitchFromOutput(assistantProse, 'codex')).toBeNull()
  })
})

describe('Ink full-screen /model capture', () => {
  it('drops a pending model line and ANSI fragment when an unread range was evicted', () => {
    const sessionId = '88888888-5555-4666-8777-888888888888'
    const { cwd, preset, t0 } = makeClaudeFixture(sessionId)
    const controller = new AbortController()
    let retained = ''
    let end = 90_000
    const models: string[] = []
    const handle = startSessionCapture({
      spec: PUBLIC_CLI_CAPABILITIES.claude?.session_capture,
      brand: 'claude',
      preset,
      cwd,
      startedAt: t0,
      initialSessionId: sessionId,
      getOutput: () => retained,
      getOutputLength: () => end,
      getOutputSince: (offset) => retained.slice(Math.max(0, offset - (end - retained.length))),
      signal: controller.signal,
      onCapture: () => {},
      onModelDetected: (model) => models.push(model),
    })
    try {
      handle.flushNow()
      retained = `  ⎿  Set model to Test Model 12${ESC}[3`
      end += retained.length
      handle.flushNow()
      retained = '9m15 and saved as your default for new sessions\n'
      end += 270_000 + retained.length
      handle.flushNow()
      expect(models).toEqual(['test-model-pro-1211-alpha'])

      const next = `  ⎿  Set model to Test Model 1215${ESC}[39m\n`
      retained += next
      end += next.length
      handle.flushNow()
      expect(models).toEqual(['test-model-pro-1211-alpha', 'test-model-1215'])
    } finally {
      controller.abort()
      handle.stop(false)
    }
  })

  it.each([
    false,
    true,
  ])('resolves partial output and split ANSI when range reads are %s', (useRanges) => {
    const sessionId = '44444444-5555-4666-8777-888888888888'
    const { cwd, transcript, preset, t0 } = makeClaudeFixture(sessionId)
    let output = ''
    let totalLength = 0
    const getOutput = vi.fn(() => output)
    const getOutputSince = vi.fn((offset: number) => output.slice(offset))
    const models: string[] = []
    const controller = new AbortController()
    const handle = startSessionCapture({
      spec: PUBLIC_CLI_CAPABILITIES.claude?.session_capture,
      brand: 'claude',
      preset,
      cwd,
      startedAt: t0,
      initialSessionId: sessionId,
      getOutput,
      getOutputLength: () => totalLength,
      ...(useRanges ? { getOutputSince } : {}),
      signal: controller.signal,
      onCapture: () => {},
      onModelDetected: (model) => models.push(model),
    })
    const emit = (chunk: string) => {
      output += chunk
      totalLength += chunk.length
      handle.noteOutput()
    }

    try {
      handle.flushNow()
      expect(models).toEqual(['test-model-pro-1211-alpha'])

      vi.setSystemTime(t0 + 10_000)
      emit(`${ESC}[?25l${ESC}[12;1H${ESC}[2K  ⎿  Set model to Test Model 12${ESC}[3`)
      const firstEnd = totalLength
      vi.advanceTimersByTime(120)
      expect(models).toEqual(['test-model-pro-1211-alpha'])

      emit(
        `9m15 and saved as your default for new sessions${ESC}[K${ESC}[13;1H${ESC}[2K╭────────╮${ESC}[2A${ESC}[3C${ESC}[?25h`
      )
      vi.advanceTimersByTime(150)
      expect(models).toEqual(['test-model-pro-1211-alpha', 'test-model-1215'])
      if (useRanges) {
        expect(getOutput).not.toHaveBeenCalled()
        expect(getOutputSince.mock.calls).toEqual([[0], [firstEnd]])
      }

      // Old assistant record flushed late must not roll back the TUI-confirmed switch.
      appendFileSync(
        transcript,
        `${JSON.stringify({
          type: 'assistant',
          timestamp: isoAt(t0 + 9500),
          message: { model: 'test-model-pro-1211-alpha', content: 'late flush' },
        })}\n`
      )
      touchAt(transcript, t0 + 11_000)
      handle.flushNow()
      expect(models).toEqual(['test-model-pro-1211-alpha', 'test-model-1215'])
    } finally {
      controller.abort()
      handle.stop(false)
    }
  })

  it('flushes unterminated pending lines ending with SGR reset or a complete confirmation suffix', () => {
    const sessionId = '55555555-6666-4777-8888-999999999999'
    const { cwd, preset, t0 } = makeClaudeFixture(sessionId)
    let output = ''
    let totalLength = 0
    const models: string[] = []
    const controller = new AbortController()
    const handle = startSessionCapture({
      spec: PUBLIC_CLI_CAPABILITIES.claude?.session_capture,
      brand: 'claude',
      preset,
      cwd,
      startedAt: t0,
      initialSessionId: sessionId,
      getOutput: () => output,
      getOutputLength: () => totalLength,
      signal: controller.signal,
      onCapture: () => {},
      onModelDetected: (model) => models.push(model),
    })
    const emit = (chunk: string) => {
      output += chunk
      totalLength += chunk.length
      handle.noteOutput()
      vi.advanceTimersByTime(150)
    }

    try {
      handle.flushNow()
      expect(models).toEqual(['test-model-pro-1211-alpha'])

      emit(`${ESC}[2K  ⎿  Set model to Test Model 1215${ESC}[39m`)
      expect(models).toEqual(['test-model-pro-1211-alpha', 'test-model-1215'])

      emit(`${ESC}[2K  ⎿  Set model to Opus 4.6 and saved as your default for new sessions`)
      expect(models).toEqual(['test-model-pro-1211-alpha', 'test-model-1215', 'claude-opus-4-6'])
    } finally {
      controller.abort()
      handle.stop(false)
    }
  })

  it('ignores out-of-order historical repaints while allowing an explicit /model switch back', () => {
    const sessionId = '66666666-7777-4888-8999-000000000000'
    const { cwd, preset, t0 } = makeClaudeFixture(sessionId)
    let output = ''
    let totalLength = 0
    let hasModelSignal = true
    const models: string[] = []
    const controller = new AbortController()
    const handle = startSessionCapture({
      spec: PUBLIC_CLI_CAPABILITIES.claude?.session_capture,
      brand: 'claude',
      preset,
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
    const emit = (chunk: string) => {
      output += chunk
      totalLength += chunk.length
      handle.noteOutput()
      vi.advanceTimersByTime(150)
    }

    try {
      handle.flushNow()
      vi.setSystemTime(t0 + 5000)
      emit(`${ESC}[2K  ⎿  Set model to Test Model 1215${ESC}[K${ESC}[12;1H`)
      vi.setSystemTime(t0 + 25_000)
      emit(`${ESC}[2K  ⎿  Set model to Opus 4.6${ESC}[K${ESC}[12;1H`)
      expect(models).toEqual(['test-model-pro-1211-alpha', 'test-model-1215', 'claude-opus-4-6'])

      // A resize repaint of an older confirmation region must not roll Opus back to 1215.
      vi.setSystemTime(t0 + 40_000)
      hasModelSignal = false
      emit(`${ESC}[2J${ESC}[4;1H${ESC}[2K  ⎿  Set model to Test Model 1215${ESC}[K${ESC}[12;1H`)
      expect(models).toEqual(['test-model-pro-1211-alpha', 'test-model-1215', 'claude-opus-4-6'])

      // Running /model again genuinely switches back.
      vi.setSystemTime(t0 + 50_000)
      hasModelSignal = true
      emit(`${ESC}[2K  ⎿  Set model to Test Model 1215${ESC}[K${ESC}[12;1H`)
      expect(models[models.length - 1]).toBe('test-model-1215')
    } finally {
      controller.abort()
      handle.stop(false)
    }
  })

  it('reads Claude local-command-stdout model switches from the bound transcript as a fallback', () => {
    const sessionId = '77777777-8888-4999-8000-111111111111'
    const { cwd, transcript, preset, t0 } = makeClaudeFixture(sessionId)
    const models: string[] = []
    const controller = new AbortController()
    const handle = startSessionCapture({
      spec: PUBLIC_CLI_CAPABILITIES.claude?.session_capture,
      brand: 'claude',
      preset,
      cwd,
      startedAt: t0,
      initialSessionId: sessionId,
      getOutput: () => '',
      signal: controller.signal,
      onCapture: () => {},
      onModelDetected: (model) => models.push(model),
    })

    try {
      handle.flushNow()
      expect(models).toEqual(['test-model-pro-1211-alpha'])

      appendFileSync(
        transcript,
        `${JSON.stringify({
          type: 'assistant',
          timestamp: isoAt(t0 + 4000),
          message: {
            model: 'test-model-pro-1211-alpha',
            content: 'Example: <local-command-stdout>Set model to Opus 4.6</local-command-stdout>',
          },
        })}\n`
      )
      touchAt(transcript, t0 + 4000)
      handle.flushNow()
      expect(models).toEqual(['test-model-pro-1211-alpha'])

      appendFileSync(
        transcript,
        `${JSON.stringify({
          type: 'user',
          isMeta: true,
          timestamp: isoAt(t0 + 5000),
          message: {
            role: 'user',
            content:
              '<local-command-stdout>Set model to Test Model 1215 and saved as your default for new sessions</local-command-stdout>',
          },
        })}\n`
      )
      touchAt(transcript, t0 + 5000)
      handle.flushNow()
      expect(models).toEqual(['test-model-pro-1211-alpha', 'test-model-1215'])
    } finally {
      controller.abort()
      handle.stop(false)
    }
  })

  it('updates StudioDb and broadcasts nodes on an Ink repaint without waiting for an assistant reply', () => {
    const sessionId = '88888888-9999-4000-8111-222222222222'
    const { home, cwd, transcript, preset, t0 } = makeClaudeFixture(sessionId)
    const db = new StudioDb(':memory:')
    const project = db.createProject({ name: 'tui-model', root_dir: home })
    const root: AgentNode = {
      id: 'node-tui-model',
      task_id: 'task-tui-model',
      parent_id: null,
      name: 'worker',
      role: 'worker',
      emoji: null,
      preset_id: 'claude',
      model: 'test-model-pro-1211-alpha',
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
      'token-tui-model'
    )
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
      proc: { pid: 54321 },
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
    entry.sessionCapture = arbiter.startCapture(node, {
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

    try {
      broadcasts.length = 0
      vi.setSystemTime(t0 + 10_000)
      arbiter.recordSubmittedPrompt(entry, '/model')
      vi.setSystemTime(t0 + 12_000)
      entry.bufferChunks.push(
        `${ESC}[?25l${ESC}[18;1H${ESC}[2K  ⎿  Set model to Test Model 1215 and saved as your default for new sessions${ESC}[K${ESC}[19;1H${ESC}[2K╭────╮${ESC}[3A${ESC}[3C${ESC}[?25h`
      )
      entry.totalCharOffset += entry.bufferChunks[0]?.length ?? 0
      entry.sessionCapture?.noteOutput()
      vi.advanceTimersByTime(150)

      const updated = db.getNode(root.id)
      expect(updated?.detected_model).toBe('test-model-1215')
      expect(updated?.detected_model_source).toBe('session')
      expect(updated?.model).toBe('test-model-pro-1211-alpha')
      expect(broadcasts).toEqual([root.task_id])
    } finally {
      arbiter.stop(entry, false)
      db.close()
    }
  })
})
