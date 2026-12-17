import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  type SessionPeerState,
  shouldDeferSameCwdSessionCandidate,
} from '../../src/kernel/pty-manager.ts'
import { startSessionCapture } from '../../src/kernel/session-capture.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'
import {
  extractSessionUserPrompts,
  matchRecentSessionPrompt,
  normalizeSessionPromptText,
} from '../../src/shared/session-prompts.ts'
import type { CommandPreset } from '../../src/shared/types.ts'

const tempDirs: string[] = []
const makeDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const ID_A = 'aaaaaaaa-1111-4111-8111-111111111111'
const ID_B = 'bbbbbbbb-2222-4222-8222-222222222222'
const ID_C = 'cccccccc-3333-4333-8333-333333333333'

const jsonl = (rows: unknown[]): string => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`

const claudeUserRow = (content: unknown, extra: Record<string, unknown> = {}) => ({
  type: 'user',
  isSidechain: false,
  userType: 'external',
  message: { role: 'user', content },
  ...extra,
})

const realisticClearRows = (sessionId: string) => [
  { type: 'mode', sessionId, mode: 'normal' },
  { type: 'file-history-snapshot', sessionId, snapshot: { trackedFileBackups: {} } },
  claudeUserRow('<local-command-caveat>Caveat: local command</local-command-caveat>', {
    isMeta: true,
  }),
  claudeUserRow('<command-name>/clear</command-name>\n<command-message>clear</command-message>', {
    isMeta: true,
  }),
  claudeUserRow('<local-command-stdout></local-command-stdout>', { isMeta: true }),
]

const makePeer = (overrides: Partial<SessionPeerState>): SessionPeerState => ({
  nodeId: 'n-a',
  brand: 'claude',
  startedAt: 1_000_000,
  boundSessionId: ID_A,
  boundAt: 1_000_000,
  hasCapturedSessionSinceStart: true,
  lastSessionSignalAt: 0,
  ...overrides,
})

describe('session prompt extraction & matching', () => {
  it('returns no prompts for lineage-less /clear transcripts containing only meta records', () => {
    const raw = jsonl(realisticClearRows(ID_B))
    expect(extractSessionUserPrompts('claude', raw)).toEqual([])
  })

  it('extracts real user prompts while ignoring sidechains, meta, tool blocks, and system reminders', () => {
    const raw = jsonl([
      ...realisticClearRows(ID_B),
      claudeUserRow('sidechain secret', { isSidechain: true }),
      claudeUserRow([{ type: 'tool_result', content: 'tool output only' }]),
      claudeUserRow(
        '<system-reminder>injected context</system-reminder>  fix the   session swap\nbug please  '
      ),
      claudeUserRow('second prompt'),
      claudeUserRow('third prompt'),
      claudeUserRow('fourth prompt'),
      claudeUserRow('fifth prompt ignored beyond cap'),
    ])
    expect(extractSessionUserPrompts('claude', raw)).toEqual([
      'fix the session swap bug please',
      'second prompt',
      'third prompt',
      'fourth prompt',
    ])
  })

  it('extracts prompts across Codex, Kimi, Gemini/Qwen JSON docs, and agy USER_INPUT records', () => {
    expect(
      extractSessionUserPrompts(
        'codex',
        jsonl([
          {
            type: 'response_item',
            payload: {
              type: 'message',
              role: 'user',
              content: [
                { type: 'input_text', text: '<environment_context>cwd=/x</environment_context>' },
              ],
            },
          },
          {
            type: 'response_item',
            payload: {
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: 'codex real prompt' }],
            },
          },
        ])
      )
    ).toEqual(['codex real prompt'])

    expect(
      extractSessionUserPrompts('kimi', jsonl([{ type: 'turn.prompt', input: 'kimi prompt' }]))
    ).toEqual(['kimi prompt'])

    expect(
      extractSessionUserPrompts(
        'gemini',
        JSON.stringify({ messages: [{ type: 'user', content: 'gemini json prompt' }] }),
        true
      )
    ).toEqual(['gemini json prompt'])

    expect(
      extractSessionUserPrompts(
        'agy',
        jsonl([{ type: 'USER_INPUT', content: '<USER_REQUEST>\nagy prompt text\n</USER_REQUEST>' }])
      )
    ).toEqual(['agy prompt text'])
  })

  it('matches only recent non-slash prompts at or after the anchor timestamp', () => {
    const now = 2_000_000
    const recent = [
      { text: 'stale prompt from before clear', submittedAt: now - 10_000 },
      { text: '/clear', submittedAt: now - 500 },
      { text: 'post clear bravo FALCON-2290', submittedAt: now - 200 },
    ]
    expect(matchRecentSessionPrompt(['post clear bravo FALCON-2290'], recent, now - 1000)).toBe(
      true
    )
    expect(matchRecentSessionPrompt(['post clear bravo'], recent, now - 1000)).toBe(true)
    expect(matchRecentSessionPrompt(['stale prompt from before clear'], recent, now - 1000)).toBe(
      false
    )
    expect(matchRecentSessionPrompt(['post clear charlie MAPLE-5518'], recent, now - 1000)).toBe(
      false
    )
    expect(normalizeSessionPromptText('\u001b[32mhello\u001b[0m   world')).toBe('hello world')
  })
})

describe('same-cwd contested session arbitration', () => {
  it('pins deterministic fresh launches to their own expected UUID and defers sibling files', () => {
    const now = 1_005_000
    const self = makePeer({
      nodeId: 'n-self',
      startedAt: now - 1000,
      boundSessionId: null,
      boundAt: 0,
      hasCapturedSessionSinceStart: false,
      expectedInitialSessionId: ID_A,
    })
    const peer = makePeer({
      nodeId: 'n-peer',
      startedAt: now - 1000,
      boundSessionId: null,
      boundAt: 0,
      hasCapturedSessionSinceStart: false,
      expectedInitialSessionId: ID_B,
    })
    expect(shouldDeferSameCwdSessionCandidate(self, [peer], { id: ID_B, mtimeMs: now }, now)).toBe(
      true
    )
    expect(shouldDeferSameCwdSessionCandidate(self, [peer], { id: ID_A, mtimeMs: now }, now)).toBe(
      false
    )
  })

  it('waits on empty concurrent /clear files, binds each node by its own post-/clear prompt, and falls back to elimination for the last pending peer', () => {
    const clearAt = 1_500_000
    const mkSwitching = (nodeId: string, boundSessionId: string): SessionPeerState =>
      makePeer({
        nodeId,
        boundSessionId,
        boundAt: clearAt - 60_000,
        lastSessionSignalAt: clearAt,
        pendingSwitchAt: clearAt,
      })
    const root = mkSwitching('root', ID_A)
    const w1 = mkSwitching('w1', ID_B)
    const w2 = mkSwitching('w2', ID_C)

    const emptyCandidate = (id: string) => ({ id, mtimeMs: clearAt + 100, userPrompts: [] })
    // All three see three empty lineage-less files: nobody grabs one by mtime.
    for (const self of [root, w1, w2]) {
      const others = [root, w1, w2].filter((p) => p !== self)
      expect(
        shouldDeferSameCwdSessionCandidate(self, others, emptyCandidate('new-1'), clearAt + 200)
      ).toBe(true)
      expect(
        shouldDeferSameCwdSessionCandidate(self, others, emptyCandidate('new-2'), clearAt + 200)
      ).toBe(true)
    }

    // w2 submits its post-/clear prompt and w2's transcript lands first.
    w2.recentPrompts = [{ text: 'post clear charlie MAPLE-5518', submittedAt: clearAt + 400 }]
    const w2Candidate = {
      id: 'new-2',
      mtimeMs: clearAt + 500,
      userPrompts: ['post clear charlie MAPLE-5518'],
    }
    expect(shouldDeferSameCwdSessionCandidate(root, [w1, w2], w2Candidate, clearAt + 550)).toBe(
      true
    )
    expect(shouldDeferSameCwdSessionCandidate(w1, [root, w2], w2Candidate, clearAt + 550)).toBe(
      true
    )
    expect(shouldDeferSameCwdSessionCandidate(w2, [root, w1], w2Candidate, clearAt + 550)).toBe(
      false
    )

    // w2 binds; w1 submits and its transcript lands next.
    w2.boundSessionId = 'new-2'
    w2.boundAt = clearAt + 560
    w2.pendingSwitchAt = 0
    w1.recentPrompts = [{ text: 'post clear bravo FALCON-2290', submittedAt: clearAt + 420 }]
    const w1Candidate = {
      id: 'new-1',
      mtimeMs: clearAt + 600,
      userPrompts: ['post clear bravo FALCON-2290'],
    }
    expect(shouldDeferSameCwdSessionCandidate(root, [w1, w2], w1Candidate, clearAt + 650)).toBe(
      true
    )
    expect(shouldDeferSameCwdSessionCandidate(w1, [root, w2], w1Candidate, clearAt + 650)).toBe(
      false
    )

    // w1 binds; root (bound to its own session) may bind its own promptless post-/clear file
    // once competing peers have settled, rather than staying unbound forever.
    w1.boundSessionId = 'new-1'
    w1.boundAt = clearAt + 660
    w1.pendingSwitchAt = 0
    expect(
      shouldDeferSameCwdSessionCandidate(root, [w1, w2], emptyCandidate('new-3'), clearAt + 700)
    ).toBe(false)
  })

  it('requires lineage, parentId, or unique prompt evidence inside the 10s resume window when same-cwd peers exist', () => {
    const t0 = 2_000_000
    const peers = [makePeer({ nodeId: 'n-peer', boundSessionId: ID_C })]
    const restarted = makePeer({
      nodeId: 'n-restarted',
      startedAt: t0,
      boundSessionId: ID_A,
      hasCapturedSessionSinceStart: false,
    })
    const defersAt = (
      self: SessionPeerState,
      offsetMs: number,
      extra: Partial<Parameters<typeof shouldDeferSameCwdSessionCandidate>[2]> = {},
      peerList = peers
    ) =>
      shouldDeferSameCwdSessionCandidate(
        self,
        peerList,
        { id: ID_B, mtimeMs: t0 + offsetMs, ...extra },
        t0 + offsetMs
      )

    // A sibling's brand-new transcript inside 10s must not be stolen on mtime alone.
    expect(defersAt(restarted, 9_999)).toBe(true)
    expect(defersAt(restarted, 10_000)).toBe(true)
    expect(defersAt({ ...restarted, hasCapturedSessionSinceStart: true }, 1_000)).toBe(true)
    // Positive transcript lineage or fork parentId proves ownership immediately.
    expect(defersAt(restarted, 1_000, { lineageMatch: true })).toBe(false)
    expect(defersAt(restarted, 1_000, { parentId: ID_A })).toBe(false)
    expect(defersAt(restarted, 1_000, { parentId: ID_C })).toBe(true)
    // A unique prompt submitted by this node also proves ownership; a shared prompt does not.
    const prompted = {
      ...restarted,
      recentPrompts: [{ text: 'continue', submittedAt: t0 + 200 }],
    }
    expect(defersAt(prompted, 1_000, { userPrompts: ['continue'] })).toBe(false)
    const bothPrompted = [
      makePeer({
        nodeId: 'n-peer',
        startedAt: t0,
        boundSessionId: ID_C,
        hasCapturedSessionSinceStart: false,
        recentPrompts: [{ text: 'continue', submittedAt: t0 + 250 }],
      }),
    ]
    expect(defersAt(prompted, 1_000, { userPrompts: ['continue'] }, bothPrompted)).toBe(true)
    // With no same-cwd peers, a bound node still requires lineage/parentId proof rather than mtime.
    expect(defersAt(restarted, 5_000, {}, [])).toBe(true)
    expect(defersAt(restarted, 5_000, { lineageMatch: true }, [])).toBe(false)
    expect(defersAt(restarted, 5_000, { parentId: ID_A }, [])).toBe(false)
    // In-place brands (agy/gemini/kimi) never enter a startup resume window for new files.
    expect(defersAt({ ...restarted, brand: 'agy' }, 1_000)).toBe(true)
  })

  it('pins expected --session-id launches for 15s and holds empty /clear claims while a peer is within its 8s startup resume window', () => {
    const t0 = 3_000_000
    const settled = makePeer({ nodeId: 'n-peer', boundSessionId: ID_C })
    const fresh = makePeer({
      nodeId: 'n-fresh',
      startedAt: t0,
      boundSessionId: null,
      boundAt: 0,
      hasCapturedSessionSinceStart: false,
      expectedInitialSessionId: ID_A,
    })
    const defersForeignAt = (
      offsetMs: number,
      self: SessionPeerState = fresh,
      userPrompts?: string[]
    ) =>
      shouldDeferSameCwdSessionCandidate(
        self,
        [settled],
        { id: ID_B, mtimeMs: t0 + offsetMs, userPrompts },
        t0 + offsetMs
      )
    expect(defersForeignAt(14_999)).toBe(true)
    // Past 15s, an expected --session-id launch still never guesses a foreign file on mtime alone;
    // only an exclusive user prompt (e.g. a wrapper dropped --session-id) proves ownership.
    expect(defersForeignAt(15_000)).toBe(true)
    expect(defersForeignAt(15_000, fresh, ['continue'])).toBe(true)
    const promptedFresh: SessionPeerState = {
      ...fresh,
      recentPrompts: [{ text: 'implement login form', submittedAt: t0 + 1_000 }],
    }
    expect(defersForeignAt(15_000, promptedFresh, ['implement login form'])).toBe(false)

    const restartedPeer = makePeer({
      nodeId: 'n-restarted',
      startedAt: t0,
      boundSessionId: ID_A,
      hasCapturedSessionSinceStart: false,
      lastSessionSignalAt: 0,
    })
    const switching = makePeer({
      nodeId: 'n-switching',
      boundSessionId: ID_C,
      pendingSwitchAt: t0 + 7_900,
      lastSessionSignalAt: t0 + 7_900,
      recentPrompts: [{ text: 'post-clear prompt', submittedAt: t0 + 7_950 }],
    })
    const defersClearAt = (offsetMs: number, userPrompts: string[] = []) =>
      shouldDeferSameCwdSessionCandidate(
        switching,
        [restartedPeer],
        { id: ID_B, mtimeMs: t0 + 7_990, userPrompts },
        t0 + offsetMs
      )
    expect(defersClearAt(7_999)).toBe(true)
    expect(defersClearAt(8_000)).toBe(false)
    expect(defersClearAt(7_999, ['post-clear prompt'])).toBe(false)
    expect(defersClearAt(8_000, ['post-clear prompt'])).toBe(false)
  })
})

describe('startSessionCapture with expectedInitialSessionId', () => {
  it('ignores sibling transcripts until the exact pre-assigned UUID file exists on disk', () => {
    const fakeHome = realpathSync(makeDir('studio-expected-home-'))
    const workspace = realpathSync(makeDir('studio-expected-cwd-'))
    const slug = workspace.replace(/[^a-zA-Z0-9]/g, '-')
    const projectDir = join(fakeHome, '.claude', 'projects', slug)
    mkdirSync(projectDir, { recursive: true })
    const startedAt = Date.now()

    const preset: CommandPreset = {
      id: 'claude',
      base_preset_id: 'claude',
      display_name: 'Claude',
      command: 'claude',
      args: [],
      env: { HOME: fakeHome },
      is_builtin: true,
      created_at: 0,
      updated_at: 0,
    }

    const emitted: string[] = []
    const controller = new AbortController()
    const handle = startSessionCapture({
      spec: PUBLIC_CLI_CAPABILITIES.claude?.session_capture,
      brand: 'claude',
      preset,
      cwd: workspace,
      startedAt,
      expectedInitialSessionId: ID_A,
      getOutput: () => '',
      signal: controller.signal,
      onCapture: (id) => emitted.push(id),
    })

    try {
      const sibling = join(projectDir, `${ID_B}.jsonl`)
      writeFileSync(sibling, jsonl([claudeUserRow('sibling first prompt')]))
      utimesSync(sibling, (startedAt + 100) / 1000, (startedAt + 100) / 1000)
      expect(handle.flushNow()).toBeNull()
      expect(emitted).toEqual([])

      const own = join(projectDir, `${ID_A}.jsonl`)
      writeFileSync(own, jsonl([claudeUserRow('my own first prompt')]))
      utimesSync(own, (startedAt + 300) / 1000, (startedAt + 300) / 1000)
      expect(handle.flushNow()).toBe(ID_A)
      expect(emitted).toEqual([ID_A])
    } finally {
      controller.abort()
      handle.stop()
    }
  })
})
