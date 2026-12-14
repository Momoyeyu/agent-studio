import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  type SessionPeerState,
  shouldDeferSameCwdSessionCandidate,
} from '../../src/kernel/pty-manager.ts'
import { inspectSessionFile } from '../../src/kernel/session-capture/glob-probe.ts'
import { locateSessionTranscripts } from '../../src/kernel/session-capture/transcripts.ts'
import {
  type SessionCaptureCandidate,
  startSessionCapture,
} from '../../src/kernel/session-capture.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'
import type { CommandPreset } from '../../src/shared/types.ts'

const tempDirs: string[] = []
const makeDir = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const makePreset = (id: string, home: string): CommandPreset => ({
  id,
  base_preset_id: id,
  display_name: id,
  command: id,
  args: [],
  env: { HOME: home },
  is_builtin: true,
  created_at: 0,
  updated_at: 0,
})

const makePeer = (overrides: Partial<SessionPeerState>): SessionPeerState => ({
  nodeId: 'n-a',
  brand: 'claude',
  startedAt: 1_000_000,
  boundSessionId: null,
  boundAt: 0,
  hasCapturedSessionSinceStart: false,
  lastSessionSignalAt: 0,
  ...overrides,
})

describe('BUG-B: Codex multi-rollout transcript ordering', () => {
  it('returns the newest Codex rollout first while preserving companion-file order for agy and Kimi', () => {
    const home = makeDir('studio-rollouts-home-')
    const cwd = makeDir('studio-rollouts-cwd-')
    const threadId = '66666666-6666-4666-8666-666666666666'
    const day1 = join(home, '.codex', 'sessions', '2026', '12', '12')
    const day2 = join(home, '.codex', 'sessions', '2026', '12', '13')
    mkdirSync(day1, { recursive: true })
    mkdirSync(day2, { recursive: true })
    const older = join(day1, `rollout-2026-12-12T09-00-00-${threadId}.jsonl`)
    const newer = join(day2, `rollout-2026-12-13T10-00-00-${threadId}.jsonl`)
    writeFileSync(older, '{}\n')
    writeFileSync(newer, '{}\n')
    utimesSync(older, 1_700_000_000, 1_700_000_000)
    utimesSync(newer, 1_700_100_000, 1_700_100_000)

    expect(
      locateSessionTranscripts({
        brand: 'codex',
        preset: makePreset('codex', home),
        cwd,
        sessionId: threadId,
        baseHome: home,
      })
    ).toEqual([newer, older])

    // Companion files written milliseconds apart must keep canonical [context, wire] / [compact, full] order.
    const kimiDir = join(home, '.kimi', 'sessions', 'proj', 'kimi-thread')
    mkdirSync(kimiDir, { recursive: true })
    const kimiCtx = join(kimiDir, 'context.jsonl')
    const kimiWire = join(kimiDir, 'wire.jsonl')
    writeFileSync(kimiCtx, '{}\n')
    writeFileSync(kimiWire, '{}\n')
    utimesSync(kimiCtx, 1_700_000_000, 1_700_000_000)
    utimesSync(kimiWire, 1_700_000_001, 1_700_000_001)
    expect(
      locateSessionTranscripts({
        brand: 'kimi',
        preset: makePreset('kimi', home),
        cwd,
        sessionId: 'kimi-thread',
        baseHome: home,
      })
    ).toEqual([kimiCtx, kimiWire])
  })
})

describe('P1-2: auto-recovery continue arbitration & post-window fallback', () => {
  const now = 1_005_000

  it('does not mutually veto when two restored nodes both submitted an automatic continue', () => {
    const autoPrompt = { text: 'continue', submittedAt: 1_001_000, autoRecovery: true }
    const nodeA = makePeer({ nodeId: 'n-a', recentPrompts: [autoPrompt] })
    const nodeB = makePeer({ nodeId: 'n-b', recentPrompts: [autoPrompt] })
    const candidate: SessionCaptureCandidate = {
      id: 'sess-restored',
      mtimeMs: 1_002_000,
      userPrompts: ['continue'],
    }

    // One unbound node may claim its own "continue" transcript even while a peer also sent "continue".
    expect(shouldDeferSameCwdSessionCandidate(nodeA, [nodeB], candidate, now)).toBe(false)

    // Once A is bound and captured, a peer's distinct user prompt still wins over B's auto "continue".
    const userNode = makePeer({
      nodeId: 'n-user',
      startedAt: 1_000_500,
      recentPrompts: [{ text: 'fix the flaky sqlite lock', submittedAt: 1_001_500 }],
    })
    const withUserPrompt: SessionCaptureCandidate = {
      ...candidate,
      userPrompts: ['continue', 'fix the flaky sqlite lock'],
    }
    expect(shouldDeferSameCwdSessionCandidate(nodeB, [userNode], withUserPrompt, now)).toBe(true)
    expect(shouldDeferSameCwdSessionCandidate(userNode, [nodeB], withUserPrompt, now)).toBe(false)
  })

  it('lets a slow startup-resumed node claim its continuation via prompt evidence even after the 10s window', () => {
    const resumed = makePeer({
      nodeId: 'n-resumed',
      brand: 'codex',
      boundSessionId: 'sess-old',
      boundAt: 990_000,
      hasCapturedSessionSinceStart: false,
      recentPrompts: [{ text: 'continue', submittedAt: 1_012_000, autoRecovery: true }],
    })
    const settledPeer = makePeer({
      nodeId: 'n-settled',
      brand: 'codex',
      startedAt: 900_000,
      boundSessionId: 'sess-peer',
      boundAt: 901_000,
      hasCapturedSessionSinceStart: true,
    })
    const candidate: SessionCaptureCandidate = {
      id: 'sess-forked',
      mtimeMs: 1_013_000,
      userPrompts: ['continue'],
    }
    // At +13s (>10s window) the resumed node can still bind its own continuation when no peer competes.
    expect(shouldDeferSameCwdSessionCandidate(resumed, [settledPeer], candidate, 1_013_500)).toBe(
      false
    )
    // Inside the window, while a peer also waits on its own auto-recovery continue, hold back.
    const competingPeer = makePeer({
      nodeId: 'n-competing',
      brand: 'codex',
      boundSessionId: 'sess-other-old',
      boundAt: 990_000,
      hasCapturedSessionSinceStart: false,
      recentPrompts: [{ text: 'continue', submittedAt: 1_001_000, autoRecovery: true }],
    })
    const earlyResumed = {
      ...resumed,
      recentPrompts: [{ text: 'continue', submittedAt: 1_001_000, autoRecovery: true }],
    }
    expect(
      shouldDeferSameCwdSessionCandidate(
        earlyResumed,
        [competingPeer],
        { ...candidate, mtimeMs: 1_002_000 },
        1_005_000
      )
    ).toBe(true)
  })

  it('samples user prompts from the tail of large (>128KB) JSONL transcripts', () => {
    const home = makeDir('studio-tail-home-')
    const cwd = makeDir('studio-tail-cwd-')
    const projectDir = join(home, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
    mkdirSync(projectDir, { recursive: true })
    const sessionId = '77777777-7777-4777-8777-777777777777'
    const rows = [
      {
        type: 'user',
        cwd,
        sessionId,
        uuid: '10000000-0000-4000-8000-000000000001',
        parentUuid: null,
        message: { role: 'user', content: 'head prompt alpha' },
      },
      {
        type: 'assistant',
        cwd,
        sessionId,
        uuid: '10000000-0000-4000-8000-000000000002',
        parentUuid: '10000000-0000-4000-8000-000000000001',
        message: { role: 'assistant', content: `x${'y'.repeat(200_000)}z` },
      },
      {
        type: 'user',
        cwd,
        sessionId,
        uuid: '10000000-0000-4000-8000-000000000003',
        parentUuid: '10000000-0000-4000-8000-000000000002',
        message: { role: 'user', content: 'tail prompt omega' },
      },
    ]
    const seen: SessionCaptureCandidate[] = []
    const captured: string[] = []
    const handle = startSessionCapture({
      spec: PUBLIC_CLI_CAPABILITIES.claude?.session_capture,
      brand: 'claude',
      preset: makePreset('claude', home),
      cwd,
      startedAt: Date.now(),
      initialSessionId: null,
      getOutput: () => '',
      signal: new AbortController().signal,
      isSessionClaimed: () => false,
      shouldDeferNewSession: (candidate) => {
        seen.push(candidate)
        return false
      },
      onCapture: (id) => captured.push(id),
    })
    try {
      writeFileSync(
        join(projectDir, `${sessionId}.jsonl`),
        `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`
      )
      expect(handle.flushNow()).toBe(sessionId)
      expect(captured).toEqual([sessionId])
      expect(seen.at(-1)?.userPrompts).toEqual(
        expect.arrayContaining(['head prompt alpha', 'tail prompt omega'])
      )
    } finally {
      handle.stop(false)
    }
  })
})

describe('P1-4: Gemini/Qwen cross-worktree ownership & multi-unbound defer', () => {
  it('skips Gemini chat files whose directory slug belongs to a different worktree', () => {
    const home = makeDir('studio-gemini-slug-')
    const worktreeA = join(home, 'repo')
    const worktreeB = join(home, 'repo-feature')
    mkdirSync(worktreeA, { recursive: true })
    mkdirSync(worktreeB, { recursive: true })
    const slugB = worktreeB.replace(/[^a-zA-Z0-9]/g, '-')
    const chatsDir = join(home, '.gemini', 'tmp', slugB, 'chats')
    mkdirSync(chatsDir, { recursive: true })
    const foreignChat = join(chatsDir, 'session-2026-12-13T10-00-abcdef.json')
    writeFileSync(foreignChat, JSON.stringify({ sessionId: 'gem-foreign', messages: [] }))

    const ownHash = createHash('sha256').update(realpathSync(worktreeA)).digest('hex')
    const ownDir = join(home, '.gemini', 'tmp', ownHash, 'chats')
    mkdirSync(ownDir, { recursive: true })
    const ownChat = join(ownDir, 'session-2026-12-13T10-01-123456.json')
    writeFileSync(ownChat, JSON.stringify({ sessionId: 'gem-own', messages: [] }))

    expect(inspectSessionFile('gemini', foreignChat, realpathSync(worktreeA))).toEqual({
      kind: 'skip',
    })
    expect(inspectSessionFile('gemini', ownChat, realpathSync(worktreeA))).toMatchObject({
      kind: 'candidate',
    })
  })

  it('defers a promptless candidate when multiple same-cwd nodes are waiting for an initial bind', () => {
    const a = makePeer({ nodeId: 'n-a', brand: 'gemini' })
    const b = makePeer({ nodeId: 'n-b', brand: 'gemini' })
    const promptless: SessionCaptureCandidate = {
      id: 'gem-new',
      mtimeMs: 1_002_000,
      userPrompts: [],
    }
    expect(shouldDeferSameCwdSessionCandidate(a, [b], promptless, 1_005_000)).toBe(true)
    expect(shouldDeferSameCwdSessionCandidate(b, [a], promptless, 1_005_000)).toBe(true)
  })
})
