import { createHash } from 'node:crypto'
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { resolvePresetHomeRoots } from '../../src/kernel/cli-roots.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { buildNodeLaunch } from '../../src/kernel/presets.ts'
import {
  type SessionPeerState,
  shouldDeferSameCwdSessionCandidate,
} from '../../src/kernel/pty-manager.ts'
import { inspectSessionFile } from '../../src/kernel/session-capture/glob-probe.ts'
import {
  locateSessionTranscripts,
  readFirstJsonLine,
  type SessionCaptureCandidate,
  startSessionCapture,
} from '../../src/kernel/session-capture.ts'
import { syncCommandSessionId } from '../../src/shared/handoff-command.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'
import type { CommandPreset } from '../../src/shared/types.ts'

const tempDirs: string[] = []
const savedEnv = new Map<string, string | undefined>()

const makeDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const touchAt = (file: string, mtimeMs: number) => {
  utimesSync(file, mtimeMs / 1000, mtimeMs / 1000)
}

const makePreset = (
  brand: string,
  env: Record<string, string> = {},
  overrides: Partial<CommandPreset> = {}
): CommandPreset => ({
  id: brand,
  base_preset_id: brand,
  display_name: brand,
  command: PUBLIC_CLI_CAPABILITIES[brand]?.command ?? brand,
  args: [],
  env,
  is_builtin: true,
  created_at: 0,
  updated_at: 0,
  ...overrides,
})

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  savedEnv.clear()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('Codex session capture', () => {
  it('uses the thread part of a dual rollout name when metadata has no usable ID', () => {
    const cwd = makeDir('studio-codex-dual-')
    const threadId = '01a1ce4e-1111-4111-8111-111111111111'
    const rolloutId = '01a1ce4e-aaaa-4111-8111-aaaaaaaaaaaa'
    const file = join(cwd, `rollout-2026-12-10T10-00-00-${threadId}_${rolloutId}.jsonl`)
    for (const head of ['{}\n', 'x'.repeat(1024 * 1024)]) {
      writeFileSync(file, head)
      expect(inspectSessionFile('codex', file, cwd)).toMatchObject({
        kind: 'candidate',
        id: threadId,
      })
    }
  })

  it('extracts the thread UUID (not the rollout UUID) from dual-UUID rollouts, skips subagents, and follows /fork + /clear', () => {
    const home = makeDir('studio-codex-home-')
    const codexHome = join(home, 'codex-home')
    const workspace = makeDir('studio-codex-ws-')
    const sessionsDir = join(codexHome, 'sessions', '2026', '12', '10')
    mkdirSync(sessionsDir, { recursive: true })

    const startedAt = Date.now()
    const threadA = '01a1ce4e-1111-4111-8111-111111111111'
    const rolloutA = '01a1ce4e-aaaa-4111-8111-aaaaaaaaaaaa'
    const subagentThread = '01a1ce4e-bbbb-4111-8111-bbbbbbbbbbbb'
    const forkThread = '01a1ce4e-cccc-4111-8111-cccccccccccc'
    const clearThread = '01a1ce4e-dddd-4111-8111-dddddddddddd'
    const clearRollout = '01a1ce4e-eeee-4111-8111-eeeeeeeeeeee'

    const writeRollout = (
      threadId: string,
      rolloutId: string,
      extra: Record<string, unknown>,
      mtimeMs: number
    ) => {
      const file = join(sessionsDir, `rollout-2026-12-10T10-00-00-${threadId}_${rolloutId}.jsonl`)
      writeFileSync(
        file,
        `${JSON.stringify({
          timestamp: '2026-12-10T10:00:00Z',
          type: 'session_meta',
          payload: { session_id: threadId, id: threadId, cwd: workspace, ...extra },
        })}\n`
      )
      touchAt(file, mtimeMs)
      return file
    }

    const initialFile = writeRollout(threadA, rolloutA, {}, startedAt - 30_000)

    const emitted: string[] = []
    const controller = new AbortController()
    const handle = startSessionCapture({
      spec: PUBLIC_CLI_CAPABILITIES.codex?.session_capture,
      brand: 'codex',
      preset: makePreset('codex', { CODEX_HOME: codexHome }),
      cwd: workspace,
      startedAt,
      initialSessionId: threadA,
      getOutput: () => '',
      signal: controller.signal,
      onCapture: (id) => emitted.push(id),
    })

    try {
      expect(handle.boundFile).toBe(initialFile)
      const latest = writeRollout(
        threadA,
        '01a1ce4e-3333-4333-8333-333333333333',
        {},
        startedAt + 200
      )
      expect(handle.flushNow()).toBe(threadA)
      expect(handle.boundFile).toBe(latest)
      writeRollout(threadA, '01a1ce4e-4444-4444-8444-444444444444', {}, startedAt + 100)
      expect(handle.flushNow()).toBe(threadA)
      expect(handle.boundFile).toBe(latest)
      expect(emitted).toEqual([])

      // Subagent rollout spawned by the same process must never steal session_id.
      writeRollout(
        subagentThread,
        subagentThread,
        { parent_thread_id: threadA, subagent_kind: 'worker', agent_nickname: 'researcher' },
        startedAt + 300
      )
      expect(handle.flushNow()).toBe(threadA)
      expect(emitted).toEqual([])

      // Partial first line (still being written) waits rather than guessing a rollout UUID.
      const partialFile = join(
        sessionsDir,
        `rollout-2026-12-10T10-01-00-${forkThread}_${clearRollout}.jsonl`
      )
      const forkHeader = `${JSON.stringify({
        type: 'session_meta',
        payload: {
          session_id: forkThread,
          id: forkThread,
          cwd: workspace,
          forked_from_id: threadA,
        },
      })}\n`
      writeFileSync(partialFile, forkHeader.slice(0, 60))
      touchAt(partialFile, startedAt + 600)
      expect(handle.flushNow()).toBe(threadA)
      writeFileSync(partialFile, forkHeader)
      touchAt(partialFile, startedAt + 700)
      expect(handle.flushNow()).toBe(forkThread)

      // /clear creates a new thread with a different rollout UUID.
      writeRollout(clearThread, clearRollout, {}, startedAt + 2000)
      expect(handle.flushNow()).toBe(clearThread)
      expect(emitted).toEqual([forkThread, clearThread])

      const located = locateSessionTranscripts({
        brand: 'codex',
        preset: makePreset('codex', { CODEX_HOME: codexHome }),
        cwd: workspace,
        sessionId: clearThread,
      })
      expect(located.some((f) => f.includes(`${clearThread}_${clearRollout}`))).toBe(true)
      expect(
        locateSessionTranscripts({
          brand: 'codex',
          preset: makePreset('codex', { CODEX_HOME: codexHome }),
          cwd: workspace,
          sessionId: clearRollout,
        })
      ).toEqual([])
    } finally {
      controller.abort()
      handle.stop()
    }
  })

  it('captures the Codex exit banner resume command', () => {
    const home = makeDir('studio-codex-banner-')
    const uuid = '123e4567-e89b-42d3-a456-426614174000'
    let stdout = ''
    let captured: string | null = null
    const controller = new AbortController()
    const handle = startSessionCapture({
      spec: PUBLIC_CLI_CAPABILITIES.codex?.session_capture,
      brand: 'codex',
      preset: makePreset('codex', { CODEX_HOME: join(home, 'codex') }),
      cwd: home,
      startedAt: Date.now(),
      getOutput: () => stdout,
      signal: controller.signal,
      onCapture: (id) => {
        captured = id
      },
    })
    stdout = `\nTo continue this session, run:\n  codex resume ${uuid}\n`
    handle.stop()
    controller.abort()
    expect(captured).toBe(uuid)
  })

  it('reads >21KB Codex 0.177 session_meta headers, waits for the first newline on partial writes, and filters by cwd', () => {
    const home = makeDir('studio-codex-large-meta-')
    const codexHome = join(home, 'codex-home')
    const workspace = makeDir('studio-codex-large-ws-')
    const otherWorkspace = makeDir('studio-codex-other-ws-')
    const sessionsDir = join(codexHome, 'sessions', '2026', '12', '11')
    mkdirSync(sessionsDir, { recursive: true })

    const startedAt = Date.now()
    const threadId = '01a263a3-86f7-7312-bab1-773d33bdc212'
    const foreignThreadId = '11b374b4-97f8-4323-9ab2-884e44ced323'
    const largeInstructions = { text: 'Base instructions block. '.repeat(900) }
    const buildHeader = (id: string, cwd: string) =>
      `${JSON.stringify({
        timestamp: '2026-12-11T13:46:31.000Z',
        type: 'session_meta',
        payload: {
          cli_version: '0.177.0',
          originator: 'codex_cli_rs',
          source: 'cli',
          base_instructions: largeInstructions,
          id,
          session_id: id,
          cwd,
        },
      })}\n`

    const header = buildHeader(threadId, workspace)
    expect(Buffer.byteLength(header)).toBeGreaterThan(21_000)
    // id and cwd sit past the old 8 KiB window.
    expect(header.slice(0, 8192)).not.toContain(threadId)
    expect(header.slice(0, 8192)).not.toContain(workspace)

    const foreignFile = join(sessionsDir, `rollout-2026-12-11T13-46-30-${foreignThreadId}.jsonl`)
    const targetFile = join(sessionsDir, `rollout-2026-12-11T13-46-31-${threadId}.jsonl`)
    const splitAt = 20_000

    const emitted: string[] = []
    const controller = new AbortController()
    const handle = startSessionCapture({
      spec: PUBLIC_CLI_CAPABILITIES.codex?.session_capture,
      brand: 'codex',
      preset: makePreset('codex', { CODEX_HOME: codexHome }),
      cwd: workspace,
      startedAt,
      getOutput: () => '',
      signal: controller.signal,
      onCapture: (id) => emitted.push(id),
    })

    try {
      writeFileSync(foreignFile, buildHeader(foreignThreadId, otherWorkspace))
      touchAt(foreignFile, startedAt + 100)
      writeFileSync(targetFile, header.slice(0, splitAt))
      touchAt(targetFile, startedAt + 200)

      // Mid-write without a trailing newline: report pending and keep polling.
      const partial = readFirstJsonLine(targetFile)
      expect(partial.pending).toBe(true)
      expect(partial.value).toBeNull()

      expect(handle.flushNow()).toBeNull()
      expect(emitted).toEqual([])

      appendFileSync(targetFile, `${header.slice(splitAt)}{"type":"turn_context"}\n`)
      touchAt(targetFile, startedAt + 400)

      const complete = readFirstJsonLine(targetFile)
      expect(complete.pending).toBe(false)
      expect((complete.value?.payload as Record<string, unknown> | undefined)?.id).toBe(threadId)

      expect(handle.flushNow()).toBe(threadId)
      expect(emitted).toEqual([threadId])
      expect(
        locateSessionTranscripts({
          brand: 'codex',
          preset: makePreset('codex', { CODEX_HOME: codexHome }),
          cwd: workspace,
          sessionId: threadId,
        })
      ).toContain(targetFile)
    } finally {
      controller.abort()
      handle.stop()
    }
  })

  it('caps first-line reads at 1 MiB and still parses a large first line without reading the rest of the file', () => {
    const dir = makeDir('studio-first-line-cap-')

    const oversized = join(dir, 'no-newline.jsonl')
    writeFileSync(oversized, `{"padding":"${'x'.repeat(1100 * 1024)}`)
    const capped = readFirstJsonLine(oversized)
    expect(capped.pending).toBe(false)
    expect(capped.value).toBeNull()
    expect(Buffer.byteLength(capped.head)).toBe(1024 * 1024)

    const multiLine = join(dir, 'large-first-line.jsonl')
    const firstLine = JSON.stringify({ id: 'abc', blob: 'y'.repeat(40 * 1024) })
    writeFileSync(multiLine, `${firstLine}\n${'z'.repeat(2 * 1024 * 1024)}`)
    const parsed = readFirstJsonLine(multiLine)
    expect(parsed.pending).toBe(false)
    expect(parsed.value?.id).toBe('abc')
    expect(Buffer.byteLength(parsed.head)).toBe(Buffer.byteLength(firstLine))
  })
})

describe('Gemini session capture', () => {
  it('captures full sessionId from .jsonl and legacy .json chat files, skips subagents, and follows /clear', () => {
    const fakeHome = makeDir('studio-gemini-home-')
    const geminiHome = join(fakeHome, 'gemini-cli-home')
    const workspace = makeDir('studio-gemini-ws-')
    const projectHash = createHash('sha256').update(realpathSync(workspace)).digest('hex')
    const chatsDir = join(geminiHome, 'tmp', projectHash, 'chats')
    mkdirSync(chatsDir, { recursive: true })

    const startedAt = Date.now()
    const idA = 'aaaaaaaa-1111-4111-8111-111111111111'
    const subagentId = 'bbbbbbbb-2222-4111-8111-222222222222'
    const idClear = 'cccccccc-3333-4111-8111-333333333333'
    const legacyId = 'dddddddd-4444-4111-8111-444444444444'

    const legacyFile = join(chatsDir, `session-1765000000000-${legacyId.slice(0, 8)}.json`)
    writeFileSync(legacyFile, JSON.stringify({ sessionId: legacyId, projectHash, messages: [] }))
    touchAt(legacyFile, startedAt - 60_000)

    const firstFile = join(chatsDir, `session-1765000060000-${idA.slice(0, 8)}.jsonl`)
    writeFileSync(
      firstFile,
      `${JSON.stringify({ sessionId: idA, projectHash, startTime: '2026-12-10T00:00:00Z' })}\n`
    )
    touchAt(firstFile, startedAt - 10_000)

    const emitted: string[] = []
    const controller = new AbortController()
    const handle = startSessionCapture({
      spec: PUBLIC_CLI_CAPABILITIES.gemini?.session_capture,
      brand: 'gemini',
      preset: makePreset('gemini', { GEMINI_CLI_HOME: geminiHome }),
      cwd: workspace,
      startedAt,
      initialSessionId: idA,
      getOutput: () => '',
      signal: controller.signal,
      onCapture: (id) => emitted.push(id),
    })

    try {
      const subFile = join(chatsDir, `session-1765000070000-${subagentId.slice(0, 8)}.jsonl`)
      writeFileSync(
        subFile,
        `${JSON.stringify({ sessionId: subagentId, kind: 'subagent', projectHash })}\n`
      )
      touchAt(subFile, startedAt + 200)
      // A chat file from a different project/worktree hash (without cwd) must never be adopted.
      const foreignDir = join(geminiHome, 'tmp', 'f'.repeat(64), 'chats')
      mkdirSync(foreignDir, { recursive: true })
      const foreignFile = join(foreignDir, 'session-1765000075000-99999999.jsonl')
      writeFileSync(
        foreignFile,
        `${JSON.stringify({ sessionId: '99999999-9999-4111-8111-999999999999', projectHash: 'f'.repeat(64) })}\n`
      )
      touchAt(foreignFile, startedAt + 500)
      expect(handle.flushNow()).toBe(idA)
      expect(emitted).toEqual([])

      const clearFile = join(chatsDir, `session-1765000080000-${idClear.slice(0, 8)}.jsonl`)
      writeFileSync(clearFile, `${JSON.stringify({ sessionId: idClear, projectHash })}\n`)
      touchAt(clearFile, startedAt + 1500)
      expect(handle.flushNow()).toBe(idClear)
      expect(emitted).toEqual([idClear])

      const preset = makePreset('gemini', { GEMINI_CLI_HOME: geminiHome })
      expect(resolvePresetHomeRoots(preset, 'gemini').roots).toContain(geminiHome)
      const prevHome = process.env.HOME
      process.env.HOME = fakeHome
      try {
        expect(resolvePresetHomeRoots(makePreset('agy', {}), 'agy').roots).toContain(fakeHome)
      } finally {
        if (prevHome === undefined) delete process.env.HOME
        else process.env.HOME = prevHome
      }
      expect(
        locateSessionTranscripts({ brand: 'gemini', preset, cwd: workspace, sessionId: idClear })
      ).toContain(clearFile)
      expect(
        locateSessionTranscripts({ brand: 'gemini', preset, cwd: workspace, sessionId: legacyId })
      ).toContain(legacyFile)
    } finally {
      controller.abort()
      handle.stop()
    }
  })

  it('captures Gemini sessionId from .jsonl files whose first line exceeds 16 KiB', () => {
    const fakeHome = makeDir('studio-gemini-large-line-')
    const geminiHome = join(fakeHome, 'gemini-cli-home')
    const workspace = makeDir('studio-gemini-large-ws-')
    const chatsDir = join(geminiHome, 'tmp', 'project-hash-large', 'chats')
    mkdirSync(chatsDir, { recursive: true })

    const sessionId = 'eeeeeeee-5555-4111-8111-555555555555'
    const chatFile = join(chatsDir, `session-1765000090000-${sessionId.slice(0, 8)}.jsonl`)
    const startedAt = Date.now()

    const emitted: string[] = []
    const controller = new AbortController()
    const handle = startSessionCapture({
      spec: PUBLIC_CLI_CAPABILITIES.gemini?.session_capture,
      brand: 'gemini',
      preset: makePreset('gemini', { GEMINI_CLI_HOME: geminiHome }),
      cwd: workspace,
      startedAt,
      getOutput: () => '',
      signal: controller.signal,
      onCapture: (id) => emitted.push(id),
    })
    try {
      writeFileSync(
        chatFile,
        `${JSON.stringify({ systemContext: 'm'.repeat(20 * 1024), sessionId, cwd: workspace })}\n`
      )
      touchAt(chatFile, startedAt + 100)
      expect(handle.flushNow()).toBe(sessionId)
      expect(emitted).toEqual([sessionId])
    } finally {
      controller.abort()
      handle.stop()
    }
  })
})

describe('Qwen session capture', () => {
  it('reads sessionId from sessions/<pid>.json (never the PID), ignores ledger sidecars, and follows in-place /clear switches', () => {
    const fakeHome = makeDir('studio-qwen-home-')
    const qwenHome = join(fakeHome, 'qwen-home')
    const qwenRuntime = join(fakeHome, 'qwen-runtime')
    const workspace = makeDir('studio-qwen-ws-')
    const otherWorkspace = makeDir('studio-qwen-other-')
    const registryDir = join(qwenHome, 'sessions')
    const chatsDir = join(qwenRuntime, 'projects', 'proj-1', 'chats')
    mkdirSync(registryDir, { recursive: true })
    mkdirSync(chatsDir, { recursive: true })

    const startedAt = Date.now()
    const idA = '11111111-aaaa-4111-8111-111111111111'
    const idOtherWs = '22222222-bbbb-4111-8111-222222222222'
    const idClear = '33333333-cccc-4111-8111-333333333333'

    const ownRegistry = join(registryDir, '43210.json')
    writeFileSync(
      ownRegistry,
      JSON.stringify({ schemaVersion: 1, pid: 43210, sessionId: idA, cwd: workspace })
    )
    touchAt(ownRegistry, startedAt - 5000)
    const firstChat = join(chatsDir, `${idA}.jsonl`)
    writeFileSync(firstChat, `${JSON.stringify({ sessionId: idA, cwd: workspace })}\n`)
    touchAt(firstChat, startedAt - 5000)

    const emitted: string[] = []
    const controller = new AbortController()
    const preset = makePreset('qwen', { QWEN_HOME: qwenHome, QWEN_RUNTIME_DIR: qwenRuntime })
    const handle = startSessionCapture({
      spec: PUBLIC_CLI_CAPABILITIES.qwen?.session_capture,
      brand: 'qwen',
      preset,
      cwd: workspace,
      startedAt,
      initialSessionId: idA,
      getChildPid: () => 43210,
      getOutput: () => '',
      signal: controller.signal,
      onCapture: (id) => emitted.push(id),
    })

    try {
      expect(handle.flushNow()).toBe(idA)
      expect(emitted).toEqual([])

      // Another cwd's registry + a ledger sidecar must be ignored.
      const foreignRegistry = join(registryDir, '55555.json')
      writeFileSync(
        foreignRegistry,
        JSON.stringify({ schemaVersion: 1, pid: 55555, sessionId: idOtherWs, cwd: otherWorkspace })
      )
      touchAt(foreignRegistry, startedAt + 300)
      writeFileSync(join(chatsDir, `${idClear}.ledger.jsonl`), '{}\n')
      touchAt(join(chatsDir, `${idClear}.ledger.jsonl`), startedAt + 400)
      expect(handle.flushNow()).toBe(idA)
      expect(emitted).toEqual([])

      // /clear patches sessions/<pid>.json in place and creates projects/<id>/chats/<uuid>.jsonl.
      writeFileSync(
        ownRegistry,
        JSON.stringify({ schemaVersion: 1, pid: 43210, sessionId: idClear, cwd: workspace })
      )
      touchAt(ownRegistry, startedAt + 1200)
      const clearChat = join(chatsDir, `${idClear}.jsonl`)
      writeFileSync(clearChat, `${JSON.stringify({ sessionId: idClear, cwd: workspace })}\n`)
      touchAt(clearChat, startedAt + 1200)

      expect(handle.flushNow()).toBe(idClear)
      expect(emitted).toEqual([idClear])
      expect(
        locateSessionTranscripts({ brand: 'qwen', preset, cwd: workspace, sessionId: idClear })
      ).toContain(clearChat)
    } finally {
      controller.abort()
      handle.stop()
    }
  })

  it('detects Qwen models from chats/<sid>.jsonl after binding sessions/<pid>.json sidecar', () => {
    const fakeHome = makeDir('studio-qwen-model-home-')
    const qwenHome = join(fakeHome, 'qwen-home')
    const qwenRuntime = join(fakeHome, 'qwen-runtime')
    const workspace = makeDir('studio-qwen-model-ws-')
    const registryDir = join(qwenHome, 'sessions')
    const chatsDir = join(qwenRuntime, 'projects', 'proj-1', 'chats')
    mkdirSync(registryDir, { recursive: true })
    mkdirSync(chatsDir, { recursive: true })

    const startedAt = Date.now()
    const sessionId = '44444444-dddd-4111-8111-444444444444'
    const ownRegistry = join(registryDir, '43211.json')

    const captured: string[] = []
    const models: string[] = []
    const controller = new AbortController()
    const handle = startSessionCapture({
      spec: PUBLIC_CLI_CAPABILITIES.qwen?.session_capture,
      brand: 'qwen',
      preset: makePreset('qwen', { QWEN_HOME: qwenHome, QWEN_RUNTIME_DIR: qwenRuntime }),
      cwd: workspace,
      startedAt,
      getChildPid: () => 43211,
      getOutput: () => '',
      signal: controller.signal,
      onCapture: (id) => captured.push(id),
      onModelDetected: (model) => models.push(model),
    })

    try {
      writeFileSync(
        ownRegistry,
        JSON.stringify({ schemaVersion: 1, pid: 43211, sessionId, cwd: workspace })
      )
      touchAt(ownRegistry, startedAt + 100)
      expect(handle.flushNow()).toBe(sessionId)
      expect(captured).toEqual([sessionId])
      expect(models).toEqual([])

      const chat = join(chatsDir, `${sessionId}.jsonl`)
      writeFileSync(chat, `${JSON.stringify({ type: 'user', content: 'hi' })}\n`)
      touchAt(chat, startedAt + 200)
      handle.flushNow()
      expect(models).toEqual([])

      appendFileSync(chat, `${JSON.stringify({ type: 'assistant', model: 'qwen3.7-max' })}\n`)
      touchAt(chat, startedAt + 300)
      handle.flushNow()
      expect(models).toEqual(['qwen3.7-max'])

      appendFileSync(chat, `${JSON.stringify({ type: 'assistant', model: 'qwen3-coder-plus' })}\n`)
      touchAt(chat, startedAt + 400)
      handle.flushNow()
      expect(models).toEqual(['qwen3.7-max', 'qwen3-coder-plus'])
    } finally {
      controller.abort()
      handle.stop()
    }
  })

  it('falls back to located transcripts for models when sessionId came without a bound file', () => {
    const geminiHome = makeDir('studio-gemini-model-')
    const workspace = makeDir('studio-gemini-model-ws-')
    const chatsDir = join(geminiHome, 'tmp', 'proj-1', 'chats')
    mkdirSync(chatsDir, { recursive: true })
    const sessionId = '55555555-eeee-4111-8111-555555555555'
    const chat = join(chatsDir, `session-1700000000000-${sessionId.slice(0, 8)}.json`)
    writeFileSync(
      chat,
      JSON.stringify({
        sessionId,
        messages: [{ type: 'gemini', model: 'gemini-2.5-pro', content: 'hello' }],
      })
    )
    touchAt(chat, Date.now())

    const models: string[] = []
    const controller = new AbortController()
    const handle = startSessionCapture({
      spec: PUBLIC_CLI_CAPABILITIES.gemini?.session_capture,
      brand: 'gemini',
      preset: makePreset('gemini', { GEMINI_CLI_HOME: geminiHome }),
      cwd: workspace,
      startedAt: Date.now(),
      initialSessionId: sessionId,
      getOutput: () => '',
      signal: controller.signal,
      onCapture: () => {},
      onModelDetected: (model) => models.push(model),
    })
    try {
      handle.flushNow()
      expect(models).toEqual(['gemini-2.5-pro'])
    } finally {
      controller.abort()
      handle.stop()
    }
  })
})

describe('Kimi session capture', () => {
  it('tracks session_<uuid> across resume and /clear via session_index.jsonl and state.json', () => {
    const fakeHome = makeDir('studio-kimi-home-')
    const kimiHome = join(fakeHome, 'kimi-home')
    const workspace = makeDir('studio-kimi-ws-')
    const startedAt = Date.now()
    const idA = 'session_11111111-1111-4111-8111-111111111111'
    const idNew = 'session_22222222-2222-4111-8111-222222222222'

    const writeKimiSession = (id: string, mtimeMs: number) => {
      const dir = join(kimiHome, 'sessions', 'ws-hash', id)
      mkdirSync(join(dir, 'agents', 'main'), { recursive: true })
      const stateFile = join(dir, 'state.json')
      writeFileSync(stateFile, JSON.stringify({ id, cwd: workspace }))
      touchAt(stateFile, mtimeMs)
      writeFileSync(
        join(kimiHome, 'session_index.jsonl'),
        `${JSON.stringify({ sessionId: id, sessionDir: dir, workDir: workspace })}\n`
      )
      touchAt(join(kimiHome, 'session_index.jsonl'), mtimeMs)
    }

    writeKimiSession(idA, startedAt - 10_000)

    const emitted: string[] = []
    const controller = new AbortController()
    const handle = startSessionCapture({
      spec: PUBLIC_CLI_CAPABILITIES.kimi?.session_capture,
      brand: 'kimi',
      preset: makePreset('kimi', { KIMI_CODE_HOME: kimiHome }),
      cwd: workspace,
      startedAt,
      initialSessionId: idA,
      getOutput: () => '',
      signal: controller.signal,
      onCapture: (id) => emitted.push(id),
    })

    try {
      expect(handle.flushNow()).toBe(idA)
      // /clear writes a new state.json and appends to session_index.jsonl
      const newDir = join(kimiHome, 'sessions', 'ws-hash', idNew)
      mkdirSync(join(newDir, 'agents', 'main'), { recursive: true })
      writeFileSync(join(newDir, 'state.json'), JSON.stringify({ id: idNew, cwd: workspace }))
      touchAt(join(newDir, 'state.json'), startedAt + 1500)
      writeFileSync(
        join(kimiHome, 'session_index.jsonl'),
        `${JSON.stringify({ sessionId: idNew, sessionDir: newDir, workDir: workspace })}\n`,
        { flag: 'a' }
      )
      touchAt(join(kimiHome, 'session_index.jsonl'), startedAt + 1500)

      expect(handle.flushNow()).toBe(idNew)
      expect(emitted).toEqual([idNew])
    } finally {
      controller.abort()
      handle.stop()
    }
  })
})

describe('OpenCode session capture', () => {
  const createOpenCodeDb = (dbPath: string) => {
    mkdirSync(join(dbPath, '..'), { recursive: true })
    const db = new DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE session (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        parent_id TEXT,
        directory TEXT NOT NULL,
        title TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL
      )
    `)
    return db
  }

  it('discovers channel DBs (opencode-<ver>.db) and OPENCODE_DB, skips subagents, and follows /new', () => {
    const fakeHome = makeDir('studio-oc-home-')
    const workspace = makeDir('studio-oc-ws-')
    const dataDir = join(fakeHome, '.local', 'share', 'opencode')
    const channelDb = createOpenCodeDb(join(dataDir, 'opencode-1.19.6.db'))
    const startedAt = Date.now()
    const sesA = 'ses_000000000001ffeAAAA'
    const sesSub = 'ses_000000000002ffeSUB'
    const sesNew = 'ses_000000000003ffeNEW'

    channelDb
      .prepare(
        'INSERT INTO session (id, project_id, parent_id, directory, title, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(sesA, 'p1', null, workspace, 'Initial', startedAt - 20_000, startedAt - 20_000)
    channelDb.close()

    const emitted: string[] = []
    const controller = new AbortController()
    const handle = startSessionCapture({
      spec: undefined,
      brand: 'opencode',
      preset: makePreset('opencode', { HOME: fakeHome }),
      cwd: workspace,
      startedAt,
      initialSessionId: sesA,
      getOutput: () => '',
      signal: controller.signal,
      onCapture: (id) => emitted.push(id),
    })

    try {
      const db = new DatabaseSync(join(dataDir, 'opencode-1.19.6.db'))
      const insert = db.prepare(
        'INSERT INTO session (id, project_id, parent_id, directory, title, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      insert.run(sesSub, 'p1', sesA, workspace, 'Subagent', startedAt + 200, startedAt + 200)
      db.close()
      expect(handle.flushNow()).toBe(sesA)
      expect(emitted).toEqual([])

      const db2 = new DatabaseSync(join(dataDir, 'opencode-1.19.6.db'))
      db2
        .prepare(
          'INSERT INTO session (id, project_id, parent_id, directory, title, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?)'
        )
        .run(sesNew, 'p1', null, workspace, 'New session', startedAt + 1500, startedAt + 1500)
      db2.close()
      expect(handle.flushNow()).toBe(sesNew)
      expect(emitted).toEqual([sesNew])
    } finally {
      controller.abort()
      handle.stop()
    }

    // Explicit OPENCODE_DB override (custom filename)
    const customDbPath = join(fakeHome, 'custom-oc.sqlite')
    const customDb = createOpenCodeDb(customDbPath)
    customDb
      .prepare(
        'INSERT INTO session (id, project_id, parent_id, directory, title, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run('ses_custom', 'p1', null, workspace, 'Custom', startedAt - 1000, startedAt - 1000)
    customDb.close()
    const located = locateSessionTranscripts({
      brand: 'opencode',
      preset: makePreset('opencode', { HOME: fakeHome, OPENCODE_DB: customDbPath }),
      cwd: workspace,
      sessionId: 'ses_custom',
    })
    expect(located[0]).toBe(customDbPath)
  })
})

describe('agy stdout banners vs chat quotes', () => {
  it('captures official Resume with / Conversation ID banners and ignores chat messages quoting --conversation', () => {
    const fakeHome = makeDir('studio-agy-stdout-')
    const boundId = '11111111-1111-4111-8111-111111111111'
    const quotedId = '22222222-2222-4111-8111-222222222222'
    const exitId = '33333333-3333-4111-8111-333333333333'
    let stdout = ''
    const emitted: string[] = []
    const controller = new AbortController()
    const handle = startSessionCapture({
      spec: PUBLIC_CLI_CAPABILITIES.agy?.session_capture,
      brand: 'agy',
      preset: makePreset('agy', { HOME: fakeHome }),
      cwd: fakeHome,
      startedAt: Date.now(),
      initialSessionId: boundId,
      getOutput: () => stdout,
      signal: controller.signal,
      onCapture: (id) => emitted.push(id),
    })

    try {
      // Model chat output quoting another node's resume command mid-line must NOT hijack session_id.
      stdout = `I saw another agent run agy --conversation=${quotedId} in the logs.\n> `
      expect(handle.flushNow()).toBe(boundId)
      expect(emitted).toEqual([])

      // Official agy 1.5.18 exit banner.
      stdout += `\nResume with -c (or command below):\nagy --conversation=${exitId}\n`
      expect(handle.flushNow()).toBe(exitId)
      expect(emitted).toEqual([exitId])
    } finally {
      controller.abort()
      handle.stop()
    }
  })
})

describe('Same-cwd agy 3-node anti-collision (pdf / ppt / 3d)', () => {
  const uuidPdf = 'aaaaaaaa-0001-4111-8111-000000000001'
  const uuidPpt = 'bbbbbbbb-0002-4111-8111-000000000002'
  const uuid3d = 'cccccccc-0003-4111-8111-000000000003'
  const uuidPdfNew = 'dddddddd-0004-4111-8111-000000000004'

  it('keeps bound peers on their own conversation when one same-cwd agy node starts a new conversation, and captures the new UUID on the switching node', () => {
    const fakeHome = makeDir('studio-agy-trio-home-')
    const workspace = join(fakeHome, 'Projects', 'other-workspace')
    const agyRoot = join(fakeHome, '.gemini', 'antigravity-cli')
    mkdirSync(workspace, { recursive: true })
    mkdirSync(join(agyRoot, 'cache'), { recursive: true })
    mkdirSync(join(agyRoot, 'conversations'), { recursive: true })

    const startedAt = Date.now()
    const lastConvFile = join(agyRoot, 'cache', 'last_conversations.json')
    for (const id of [uuidPdf, uuidPpt, uuid3d]) {
      const dbFile = join(agyRoot, 'conversations', `${id}.db`)
      writeFileSync(dbFile, `conv-${id}`)
      touchAt(dbFile, startedAt - 60_000)
    }
    // Only the most recent conversation for this cwd is recorded in the cache.
    writeFileSync(lastConvFile, JSON.stringify({ [workspace]: uuid3d }))
    touchAt(lastConvFile, startedAt - 60_000)

    // Simulate both long-running nodes AND freshly restarted nodes (hasCapturedSessionSinceStart=false).
    const peers: Record<'pdf' | 'ppt' | '3d', SessionPeerState> = {
      pdf: {
        nodeId: 'n-pdf',
        brand: 'agy',
        startedAt: startedAt - 3600_000,
        boundSessionId: uuidPdf,
        boundAt: startedAt - 3600_000,
        hasCapturedSessionSinceStart: true,
        lastSessionSignalAt: 0,
      },
      ppt: {
        nodeId: 'n-ppt',
        brand: 'agy',
        startedAt,
        boundSessionId: uuidPpt,
        boundAt: startedAt,
        hasCapturedSessionSinceStart: false,
        lastSessionSignalAt: 0,
      },
      '3d': {
        nodeId: 'n-3d',
        brand: 'agy',
        startedAt,
        boundSessionId: uuid3d,
        boundAt: startedAt,
        hasCapturedSessionSinceStart: false,
        lastSessionSignalAt: 0,
      },
    }
    const outputs: Record<'pdf' | 'ppt' | '3d', string> = { pdf: '', ppt: '', '3d': '' }
    const emitted: Record<'pdf' | 'ppt' | '3d', string[]> = { pdf: [], ppt: [], '3d': [] }
    const controllers: AbortController[] = []
    const preset = makePreset('agy', { HOME: fakeHome })

    const handles = (Object.keys(peers) as Array<'pdf' | 'ppt' | '3d'>).map((name) => {
      const controller = new AbortController()
      controllers.push(controller)
      const me = peers[name]!
      return startSessionCapture({
        spec: PUBLIC_CLI_CAPABILITIES.agy?.session_capture,
        brand: 'agy',
        preset,
        cwd: workspace,
        startedAt: me.startedAt,
        initialSessionId: me.boundSessionId,
        getOutput: () => outputs[name],
        signal: controller.signal,
        isSessionClaimed: (id) =>
          Object.entries(peers).some(
            ([otherName, p]) => otherName !== name && p.boundSessionId === id
          ),
        shouldDeferNewSession: (candidate: SessionCaptureCandidate) =>
          shouldDeferSameCwdSessionCandidate(
            me,
            Object.entries(peers)
              .filter(([otherName]) => otherName !== name)
              .map(([, p]) => p),
            candidate
          ),
        onCapture: (id) => {
          me.boundSessionId = id
          me.boundAt = Date.now()
          me.hasCapturedSessionSinceStart = true
          emitted[name].push(id)
        },
      })
    })

    try {
      // pdf actively writes to its own DB (normal turn) -> nobody changes session.
      touchAt(join(agyRoot, 'conversations', `${uuidPdf}.db`), startedAt + 500)
      for (const h of handles) h.flushNow()
      expect(emitted).toEqual({ pdf: [], ppt: [], '3d': [] })

      // pdf runs /clear: agy updates last_conversations.json[cwd] and creates conversations/<uuidPdfNew>.db
      peers.pdf!.lastSessionSignalAt = Date.now()
      const switchAt = Date.now()
      writeFileSync(lastConvFile, JSON.stringify({ [workspace]: uuidPdfNew }))
      touchAt(lastConvFile, switchAt + 100)
      const newDb = join(agyRoot, 'conversations', `${uuidPdfNew}.db`)
      writeFileSync(newDb, `conv-${uuidPdfNew}`)
      touchAt(newDb, switchAt + 100)

      // Poll in adversarial order: ppt and 3d see the shared cache/new DB BEFORE pdf does.
      handles[1]!.flushNow()
      handles[2]!.flushNow()
      expect(peers.ppt!.boundSessionId).toBe(uuidPpt)
      expect(peers['3d']!.boundSessionId).toBe(uuid3d)
      expect(emitted.ppt).toEqual([])
      expect(emitted['3d']).toEqual([])

      handles[0]!.flushNow()
      expect(peers.pdf!.boundSessionId).toBe(uuidPdfNew)
      expect(emitted.pdf).toEqual([uuidPdfNew])

      // Subsequent writes to pdf's new conversation DB still don't disturb ppt or 3d.
      touchAt(newDb, switchAt + 2000)
      handles[1]!.flushNow()
      handles[2]!.flushNow()
      expect(peers.ppt!.boundSessionId).toBe(uuidPpt)
      expect(peers['3d']!.boundSessionId).toBe(uuid3d)
    } finally {
      for (const c of controllers) c.abort()
      for (const h of handles) h.stop()
    }
  })

  it('routes Codex forks with parentId to the owning node and never steals an absent peer fork', () => {
    const now = Date.now()
    const nodeA: SessionPeerState = {
      nodeId: 'n-a',
      brand: 'codex',
      startedAt: now - 100_000,
      boundSessionId: uuidPdf,
      boundAt: now - 100_000,
      hasCapturedSessionSinceStart: true,
      lastSessionSignalAt: 0,
    }
    const nodeB: SessionPeerState = {
      ...nodeA,
      nodeId: 'n-b',
      boundSessionId: uuidPpt,
    }
    const forkCandidate = { id: uuid3d, mtimeMs: now, parentId: uuidPdf }
    expect(shouldDeferSameCwdSessionCandidate(nodeA, [nodeB], forkCandidate, now)).toBe(false)
    expect(shouldDeferSameCwdSessionCandidate(nodeB, [nodeA], forkCandidate, now)).toBe(true)
    expect(shouldDeferSameCwdSessionCandidate(nodeA, [], forkCandidate, now)).toBe(false)
    expect(shouldDeferSameCwdSessionCandidate(nodeB, [], forkCandidate, now)).toBe(true)
  })
})

describe('Custom startup_command session continuity', () => {
  it('replaces stale embedded resume flags, appends missing ones, and leaves shell-wrapped commands untouched', () => {
    const oldId = '11111111-1111-4111-8111-111111111111'
    const newId = '22222222-2222-4111-8111-222222222222'
    const agyResume = PUBLIC_CLI_CAPABILITIES.agy!.resume_args!
    const kimiResume = PUBLIC_CLI_CAPABILITIES.kimi!.resume_args!

    expect(
      syncCommandSessionId(`mywrapper agy --mode auto --conversation=${oldId}`, newId, agyResume)
    ).toBe(`mywrapper agy --mode auto --conversation ${newId}`)
    expect(syncCommandSessionId('mywrapper agy --mode auto', newId, agyResume)).toBe(
      `mywrapper agy --mode auto --conversation ${newId}`
    )
    expect(
      syncCommandSessionId(`mywrapper agy --conversation ${newId} --mode auto`, newId, agyResume)
    ).toBe(`mywrapper agy --conversation ${newId} --mode auto`)
    expect(
      syncCommandSessionId(`kimi --session ${oldId} --auto`, `session_${newId}`, kimiResume)
    ).toBe(`kimi --auto --session session_${newId}`)
    expect(syncCommandSessionId(`bash -lc "agy --conversation=${oldId}"`, newId, agyResume)).toBe(
      `bash -lc "agy --conversation=${oldId}"`
    )
    expect(syncCommandSessionId(`agy --conversation=${oldId} && echo done`, newId, agyResume)).toBe(
      `agy --conversation=${oldId} && echo done`
    )

    const db = new StudioDb(':memory:')
    try {
      const resumed = buildNodeLaunch(db, {
        preset_id: 'agy',
        model: null,
        mode: 'default',
        session_id: newId,
        startup_command: `mywrapper agy --conversation=${oldId} --mode auto`,
      })
      expect(resumed.args.at(-1)).toBe(`mywrapper agy --mode auto --conversation ${newId}`)

      const freshLaunch = buildNodeLaunch(
        db,
        {
          preset_id: 'agy',
          model: null,
          mode: 'default',
          session_id: newId,
          startup_command: `mywrapper agy --conversation=${oldId} --mode auto`,
        },
        { resume: false }
      )
      expect(freshLaunch.args.at(-1)).toBe(`mywrapper agy --conversation=${oldId} --mode auto`)
    } finally {
      db.close()
    }
  })
})
