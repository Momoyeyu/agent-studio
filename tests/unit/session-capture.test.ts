import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { resolveSessionCapturePreset } from '../../src/kernel/presets.ts'
import { PtyOutputPipeline } from '../../src/kernel/pty-output.ts'
import type { LiveNode } from '../../src/kernel/pty-types.ts'
import { startSessionCapture } from '../../src/kernel/session-capture.ts'
import { installAgentStudioSkill } from '../../src/kernel/skill.ts'
import type { CommandPreset } from '../../src/shared/types.ts'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('session capture', () => {
  it('reads only the retained ring range and overlaps a split stdout hint across probes', () => {
    const db = new StudioDb(':memory:')
    const output = new PtyOutputPipeline(
      db,
      () => {},
      () => undefined
    )
    const live = {
      bufferChunks: [],
      bufferChars: 0,
      totalCharOffset: 90_000,
    } as unknown as LiveNode
    const controller = new AbortController()
    const append = (text: string) => {
      output.appendBuffer(live, text)
      live.totalCharOffset += text.length
    }
    const getOutput = vi.fn(() => output.bufferText(live))
    const getOutputSince = vi.fn((offset: number) => output.bufferSince(live, offset))
    const onCapture = vi.fn()
    const handle = startSessionCapture({
      spec: { kind: 'stdout-regex', pattern: 'SESSION_ID=(fixture-[a-z]+)' },
      brand: 'fixture',
      cwd: '/fixture',
      startedAt: Date.now(),
      getOutput,
      getOutputSince,
      getOutputLength: () => live.totalCharOffset,
      signal: controller.signal,
      onCapture,
    })
    try {
      append('中'.repeat(270_000))
      append('\nSESSION_')
      handle.flushNow()
      const firstEnd = live.totalCharOffset
      expect(onCapture).not.toHaveBeenCalled()
      append('ID=fixture-resumed\n')
      handle.flushNow()
      handle.flushNow()
      expect(onCapture).toHaveBeenCalledOnce()
      expect(onCapture).toHaveBeenCalledWith('fixture-resumed', undefined)
      expect(getOutput).not.toHaveBeenCalled()
      expect(getOutputSince).toHaveBeenLastCalledWith(firstEnd - 512)
      expect(output.bufferSince(live, 90_000)).toHaveLength(live.bufferChars)
      expect(output.bufferSince(live, live.totalCharOffset - 4)).toBe('med\n')
      expect(output.bufferSince(live, live.totalCharOffset + 1)).toBe('')
    } finally {
      controller.abort()
      handle.stop(false)
      db.close()
    }
  })

  it('extracts the trailing UUID from Codex rollout files', () => {
    const codexHome = mkdtempSync(join(tmpdir(), 'studio-codex-'))
    tempDirs.push(codexHome)
    const sessionDir = join(codexHome, 'sessions', '2026', '12', '07')
    mkdirSync(sessionDir, { recursive: true })
    const uuid = '123e4567-e89b-42d3-a456-426614174000'

    let captured: string | null = null
    const controller = new AbortController()
    const handle = startSessionCapture({
      spec: { kind: 'glob-newest', pattern: '~/.codex/sessions/**/*.jsonl' },
      brand: 'codex',
      preset: {
        id: 'codex',
        base_preset_id: 'codex',
        command: 'codex',
        args: [],
        env: { CODEX_HOME: codexHome, HOME: codexHome },
      },
      cwd: '/tmp/project',
      startedAt: Date.now(),
      getOutput: () => '',
      signal: controller.signal,
      onCapture: (id) => {
        captured = id
      },
    })
    try {
      writeFileSync(join(sessionDir, `rollout-2026-12-07T10-00-00-${uuid}.jsonl`), '{}\n')
      expect(handle.flushNow()).toBe(uuid)
      expect(captured).toBe(uuid)
    } finally {
      controller.abort()
      handle.stop()
    }
  })

  it('captures agy conversation ID from wrapper-isolated harness cache & ignores internal subagents', () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'studio-agy-wrap-'))
    tempDirs.push(fakeHome)
    const agyRoot = join(
      fakeHome,
      '.mywrap',
      'harnesses',
      'agy',
      'home',
      '.gemini',
      'antigravity-cli'
    )
    mkdirSync(join(agyRoot, 'cache'), { recursive: true })
    mkdirSync(join(agyRoot, 'conversations'), { recursive: true })

    const workspace = join(fakeHome, 'work')
    const oldId = '11111111-1111-4111-8111-111111111111'
    const internalSubagentId = '22222222-2222-4222-8222-222222222222'
    const newMainId = '33333333-3333-4333-8333-333333333333'

    writeFileSync(
      join(agyRoot, 'cache', 'last_conversations.json'),
      JSON.stringify({ [workspace]: oldId })
    )
    writeFileSync(join(agyRoot, 'conversations', `${oldId}.db`), 'old')

    const preset: CommandPreset = {
      id: 'mywrap-agy',
      base_preset_id: 'agy',
      display_name: 'MyWrap AGY',
      command: 'mywrap',
      args: ['agy'],
      env: { HOME: fakeHome },
      is_builtin: false,
      created_at: 0,
      updated_at: 0,
    }

    let captured: string | null = null
    const controller = new AbortController()
    const handle = startSessionCapture({
      spec: { kind: 'stdout-regex', pattern: '--conversation[=\\s]+([0-9a-fA-F-]{36})' },
      brand: 'agy',
      preset,
      cwd: workspace,
      startedAt: Date.now(),
      getOutput: () => '',
      signal: controller.signal,
      onCapture: (id) => {
        captured = id
      },
    })

    // Write an internal subagent DB — must be ignored
    writeFileSync(
      join(agyRoot, 'cache', 'conversation_metadata.json'),
      JSON.stringify({ conversations: { [internalSubagentId]: { is_internal: true } } })
    )
    writeFileSync(join(agyRoot, 'conversations', `${internalSubagentId}.db`), 'sub')
    expect(handle.flushNow()).toBeNull()

    // Write the real workspace conversation update — must capture immediately on flushNow
    writeFileSync(
      join(agyRoot, 'cache', 'last_conversations.json'),
      JSON.stringify({ [workspace]: newMainId })
    )
    expect(handle.flushNow()).toBe(newMainId)
    expect(captured).toBe(newMainId)
    controller.abort()
    handle.stop()
  })

  it('captures --conversation=<uuid> on exit flush', () => {
    let stdout = ''
    let captured: string | null = null
    const controller = new AbortController()
    const handle = startSessionCapture({
      spec: { kind: 'stdout-regex', pattern: '--conversation[=\\s]+([0-9a-fA-F-]{36})' },
      brand: 'agy',
      cwd: '/tmp/empty-ws',
      startedAt: Date.now(),
      getOutput: () => stdout,
      signal: controller.signal,
      onCapture: (id) => {
        captured = id
      },
    })

    const uuid = 'a5cd36f8-37fe-4377-a520-45d2303d2141'
    stdout = `Resume with: agy --conversation=${uuid}\n`
    handle.stop()
    controller.abort()
    expect(captured).toBe(uuid)
  })

  it('syncs global skill into existing wrapper-isolated harness skill dirs', () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'studio-skill-wrap-'))
    tempDirs.push(fakeHome)
    const agyHarness = join(fakeHome, '.mywrap', 'harnesses', 'agy', 'home')
    mkdirSync(join(agyHarness, '.gemini', 'antigravity-cli'), { recursive: true })

    const preset: CommandPreset = {
      id: 'mywrap-agy',
      base_preset_id: 'agy',
      display_name: 'MyWrap AGY',
      command: 'mywrap',
      args: ['agy'],
      env: {},
      is_builtin: false,
      created_at: 0,
      updated_at: 0,
    }
    const res = installAgentStudioSkill(fakeHome, [preset])
    expect(res.installed).toContain(
      join(agyHarness, '.gemini', 'antigravity-cli', 'skills', 'agent-studio', 'SKILL.md')
    )
    expect(res.installed).toContain(
      join(agyHarness, '.gemini', 'skills', 'agent-studio', 'SKILL.md')
    )
  })

  const writeClaudeTranscript = (
    configDir: string,
    workspace: string,
    sessionId: string,
    mtimeMs: number
  ): string => {
    const slug = workspace.replace(/[^a-zA-Z0-9]/g, '-')
    const dir = join(configDir, 'projects', slug)
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `${sessionId}.jsonl`)
    writeFileSync(file, `${JSON.stringify({ sessionId, cwd: workspace, type: 'summary' })}\n`)
    utimesSync(file, mtimeMs / 1000, mtimeMs / 1000)
    return file
  }

  it('tracks Claude session transitions across initial capture, --resume fork, and /clear', () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'studio-claude-life-'))
    tempDirs.push(fakeHome)
    const configDir = join(fakeHome, 'claude-config')
    const workspace = join(fakeHome, 'project')
    mkdirSync(workspace, { recursive: true })

    const startedAt = Date.now()
    const oldId = '00000000-0000-4000-8000-000000000001'
    const initialId = '00000000-0000-4000-8000-000000000002'
    const forkId = '00000000-0000-4000-8000-000000000003'
    const clearId = '00000000-0000-4000-8000-000000000004'

    writeClaudeTranscript(configDir, workspace, oldId, startedAt - 60_000)
    writeClaudeTranscript(configDir, workspace, initialId, startedAt - 30_000)

    const emitted: string[] = []
    const controller = new AbortController()
    const handle = startSessionCapture({
      spec: undefined,
      brand: 'claude',
      preset: {
        id: 'claude',
        base_preset_id: 'claude',
        command: 'claude',
        args: [],
        env: { CLAUDE_CONFIG_DIR: configDir },
      },
      cwd: workspace,
      startedAt,
      initialSessionId: oldId,
      getOutput: () => '',
      signal: controller.signal,
      onCapture: (id) => emitted.push(id),
    })

    try {
      // --resume forks a new session file
      writeClaudeTranscript(configDir, workspace, forkId, startedAt + 500)
      expect(handle.flushNow()).toBe(forkId)

      // Appending to an older file must not move session_id backwards
      writeClaudeTranscript(configDir, workspace, initialId, startedAt + 700)
      expect(handle.flushNow()).toBe(forkId)

      // /clear starts another new session file later in the same PTY lifetime
      writeClaudeTranscript(configDir, workspace, clearId, startedAt + 5000)
      expect(handle.flushNow()).toBe(clearId)
      expect(handle.flushNow()).toBe(clearId)

      expect(emitted).toEqual([forkId, clearId])
    } finally {
      controller.abort()
      handle.stop()
    }
  })

  it('rejects Claude transcripts from another cwd that collides on the same project slug', () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'studio-claude-slug-'))
    tempDirs.push(fakeHome)
    const configDir = join(fakeHome, 'claude-config')
    const myWorkspace = join(fakeHome, 'ws', 'sample-project')
    const otherWorkspace = join(fakeHome, 'ws', 'other-workspace', 'test')
    mkdirSync(myWorkspace, { recursive: true })
    mkdirSync(otherWorkspace, { recursive: true })

    const startedAt = Date.now()
    const foreignId = '10000000-0000-4000-8000-000000000001'
    const ownId = '10000000-0000-4000-8000-000000000002'
    writeClaudeTranscript(configDir, otherWorkspace, foreignId, startedAt + 100)

    const emitted: string[] = []
    const controller = new AbortController()
    const handle = startSessionCapture({
      spec: undefined,
      brand: 'claude',
      preset: {
        id: 'claude',
        base_preset_id: 'claude',
        command: 'claude',
        args: [],
        env: { CLAUDE_CONFIG_DIR: configDir },
      },
      cwd: myWorkspace,
      startedAt,
      getOutput: () => '',
      signal: controller.signal,
      onCapture: (id) => emitted.push(id),
    })

    try {
      expect(handle.flushNow()).toBeNull()
      expect(emitted).toEqual([])

      writeClaudeTranscript(configDir, myWorkspace, ownId, startedAt + 200)
      expect(handle.flushNow()).toBe(ownId)
      expect(emitted).toEqual([ownId])
    } finally {
      controller.abort()
      handle.stop()
    }
  })

  it('skips stale pre-start files and session IDs already claimed by sibling nodes', () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'studio-claude-claim-'))
    tempDirs.push(fakeHome)
    const configDir = join(fakeHome, 'claude-config')
    const workspace = join(fakeHome, 'project')
    mkdirSync(workspace, { recursive: true })

    const startedAt = Date.now()
    const staleId = '20000000-0000-4000-8000-000000000001'
    const siblingId = '20000000-0000-4000-8000-000000000002'
    const ownId = '20000000-0000-4000-8000-000000000003'
    const claimed = new Set([siblingId])

    const emitted: string[] = []
    const controller = new AbortController()
    const handle = startSessionCapture({
      spec: undefined,
      brand: 'claude',
      preset: {
        id: 'claude',
        base_preset_id: 'claude',
        command: 'claude',
        args: [],
        env: { CLAUDE_CONFIG_DIR: configDir },
      },
      cwd: workspace,
      startedAt,
      getOutput: () => '',
      signal: controller.signal,
      isSessionClaimed: (id) => claimed.has(id),
      onCapture: (id) => emitted.push(id),
    })

    try {
      writeClaudeTranscript(configDir, workspace, staleId, startedAt - 10_000)
      writeClaudeTranscript(configDir, workspace, siblingId, startedAt + 300)
      expect(handle.flushNow()).toBeNull()
      expect(emitted).toEqual([])

      writeClaudeTranscript(configDir, workspace, ownId, startedAt + 200)
      expect(handle.flushNow()).toBe(ownId)
      expect(emitted).toEqual([ownId])
    } finally {
      controller.abort()
      handle.stop()
    }
  })

  it('yields a newer startup transcript to an unbound same-cwd peer until the peer claims it', () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'studio-claude-defer-'))
    tempDirs.push(fakeHome)
    const configDir = join(fakeHome, 'claude-config')
    const workspace = join(fakeHome, 'project')
    mkdirSync(workspace, { recursive: true })

    const startedAt = Date.now()
    const prevId = '30000000-0000-4000-8000-000000000001'
    const peerId = '30000000-0000-4000-8000-000000000002'
    const ownId = '30000000-0000-4000-8000-000000000003'
    writeClaudeTranscript(configDir, workspace, prevId, startedAt - 60_000)

    let peerUnbound = true
    const claimed = new Set<string>()
    const emitted: string[] = []
    const controller = new AbortController()
    const handle = startSessionCapture({
      spec: undefined,
      brand: 'claude',
      preset: {
        id: 'claude',
        base_preset_id: 'claude',
        command: 'claude',
        args: [],
        env: { CLAUDE_CONFIG_DIR: configDir },
      },
      cwd: workspace,
      startedAt,
      initialSessionId: prevId,
      getOutput: () => '',
      signal: controller.signal,
      isSessionClaimed: (id) => claimed.has(id),
      shouldDeferNewSession: ({ id }) => peerUnbound && id === peerId,
      onCapture: (id) => emitted.push(id),
    })

    try {
      writeClaudeTranscript(configDir, workspace, peerId, startedAt + 500)
      expect(handle.flushNow()).toBeNull()
      expect(emitted).toEqual([])

      // Peer captures its own transcript; our next poll must skip it even while peerUnbound is true.
      claimed.add(peerId)
      writeClaudeTranscript(configDir, workspace, ownId, startedAt + 400)
      expect(handle.flushNow()).toBe(ownId)

      // Later /clear should be picked up once the peer has bound its own session.
      peerUnbound = false
      const clearId = '30000000-0000-4000-8000-000000000004'
      writeClaudeTranscript(configDir, workspace, clearId, startedAt + 2000)
      expect(handle.flushNow()).toBe(clearId)
      expect(emitted).toEqual([ownId, clearId])
    } finally {
      controller.abort()
      handle.stop()
    }
  })

  const writeClaudeRecords = (
    configDir: string,
    workspace: string,
    sessionId: string,
    records: Array<Record<string, unknown>>,
    mtimeMs: number
  ): string => {
    const slug = workspace.replace(/[^a-zA-Z0-9]/g, '-')
    const dir = join(configDir, 'projects', slug)
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `${sessionId}.jsonl`)
    const lines = records.map((r) => JSON.stringify({ cwd: workspace, sessionId, ...r }))
    writeFileSync(file, `${lines.join('\n')}\n`)
    utimesSync(file, mtimeMs / 1000, mtimeMs / 1000)
    return file
  }

  it('recognizes Claude --resume copy-forks by rootUuid lineage and tolerates outgoing-file flush skew', () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'studio-claude-lineage-'))
    tempDirs.push(fakeHome)
    const configDir = join(fakeHome, 'claude-config')
    const workspace = join(fakeHome, 'project')
    mkdirSync(workspace, { recursive: true })

    const startedAt = Date.now()
    const prevId = '40000000-0000-4000-8000-000000000001'
    const forkId = '40000000-0000-4000-8000-000000000002'
    const rootUuid = 'aaaaaaaa-1111-4111-8111-111111111111'
    const replyUuid = 'bbbbbbbb-2222-4111-8111-222222222222'

    // Real Claude transcripts begin with uuid-less preamble records before the root user message.
    writeClaudeRecords(
      configDir,
      workspace,
      prevId,
      [
        { type: 'mode', mode: 'normal' },
        { type: 'file-history-snapshot', messageId: rootUuid, snapshot: {} },
        { type: 'user', uuid: rootUuid, parentUuid: null },
        { type: 'assistant', uuid: replyUuid, parentUuid: rootUuid },
      ],
      startedAt - 20_000
    )

    const emitted: string[] = []
    const seenCandidates: Array<{ id: string; lineageMatch?: boolean }> = []
    const controller = new AbortController()
    const handle = startSessionCapture({
      spec: undefined,
      brand: 'claude',
      preset: {
        id: 'claude',
        base_preset_id: 'claude',
        command: 'claude',
        args: [],
        env: { CLAUDE_CONFIG_DIR: configDir },
      },
      cwd: workspace,
      startedAt,
      initialSessionId: prevId,
      getOutput: () => '',
      signal: controller.signal,
      shouldDeferNewSession: (candidate) => {
        seenCandidates.push(candidate)
        // Simulate a bound same-cwd peer: only accept lineage forks unless explicitly switched.
        return !candidate.lineageMatch
      },
      onCapture: (id) => emitted.push(id),
    })

    try {
      // `claude --resume` copies the transcript (same rootUuid) into a new session file.
      writeClaudeRecords(
        configDir,
        workspace,
        forkId,
        [
          { type: 'mode', mode: 'normal' },
          { type: 'file-history-snapshot', messageId: rootUuid, snapshot: {} },
          { type: 'user', uuid: rootUuid, parentUuid: null },
          { type: 'assistant', uuid: replyUuid, parentUuid: rootUuid },
        ],
        startedAt + 500
      )
      expect(handle.flushNow()).toBe(forkId)
      expect(seenCandidates.some((c) => c.id === forkId && c.lineageMatch)).toBe(true)

      // A compact fork starting with a compact_boundary links via logicalParentUuid to the tail.
      const compactId = '40000000-0000-4000-8000-000000000004'
      writeClaudeRecords(
        configDir,
        workspace,
        compactId,
        [
          {
            type: 'system',
            subtype: 'compact_boundary',
            uuid: 'cccccccc-3333-4111-8111-333333333333',
            parentUuid: null,
            logicalParentUuid: replyUuid,
          },
        ],
        startedAt + 1200
      )
      expect(handle.flushNow()).toBe(compactId)
      expect(seenCandidates.some((c) => c.id === compactId && c.lineageMatch)).toBe(true)
      expect(emitted).toEqual([forkId, compactId])
    } finally {
      controller.abort()
      handle.stop()
    }
  })

  it('still captures a new Claude session when the outgoing transcript is flushed slightly after it', () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'studio-claude-skew-'))
    tempDirs.push(fakeHome)
    const configDir = join(fakeHome, 'claude-config')
    const workspace = join(fakeHome, 'project')
    mkdirSync(workspace, { recursive: true })

    const startedAt = Date.now()
    const initialId = '50000000-0000-4000-8000-000000000001'
    const clearId = '50000000-0000-4000-8000-000000000002'

    const emitted: string[] = []
    const controller = new AbortController()
    const handle = startSessionCapture({
      spec: undefined,
      brand: 'claude',
      preset: {
        id: 'claude',
        base_preset_id: 'claude',
        command: 'claude',
        args: [],
        env: { CLAUDE_CONFIG_DIR: configDir },
      },
      cwd: workspace,
      startedAt,
      getOutput: () => '',
      signal: controller.signal,
      onCapture: (id) => emitted.push(id),
    })

    try {
      writeClaudeTranscript(configDir, workspace, initialId, startedAt + 100)
      expect(handle.flushNow()).toBe(initialId)

      // /clear creates the new file at +2000ms, then flushes the outgoing session at +2300ms.
      writeClaudeTranscript(configDir, workspace, clearId, startedAt + 2000)
      writeClaudeTranscript(configDir, workspace, initialId, startedAt + 2300)
      expect(handle.flushNow()).toBe(clearId)
      expect(emitted).toEqual([initialId, clearId])
    } finally {
      controller.abort()
      handle.stop()
    }
  })

  it('resolves synthetic session-capture presets for wrapper executables and inline env assignments', () => {
    const db = new StudioDb(':memory:')
    try {
      const wrapper = resolveSessionCapturePreset(
        db,
        {
          preset_id: 'claude',
          startup_command: 'wrapper -- claude --dangerously-skip-permissions',
        },
        'claude'
      )
      expect(wrapper).toMatchObject({
        command: 'wrapper',
        args: ['--', 'claude', '--dangerously-skip-permissions'],
        base_preset_id: 'claude',
      })

      const inline = resolveSessionCapturePreset(
        db,
        {
          preset_id: 'claude',
          startup_command: 'env CLAUDE_CONFIG_DIR=/tmp/custom-claude claude',
        },
        'claude'
      )
      expect(inline?.env.CLAUDE_CONFIG_DIR).toBe('/tmp/custom-claude')

      const fromPreset = resolveSessionCapturePreset(
        db,
        { preset_id: 'codex', startup_command: null },
        'codex'
      )
      expect(fromPreset?.id).toBe('codex')
    } finally {
      db.close()
    }
  })
})
